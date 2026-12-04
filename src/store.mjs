import { mkdir, lstat, realpath, readdir, readFile, writeFile, open, rename, unlink, statfs } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { digest, resourceId } from './util.mjs';

const MARKER = 'm3u8-cdn-warmer:1\n';
const OBJECT = /^[a-f0-9]{64}\.blob$/;
const PART = /^[a-f0-9]{64}\.[0-9]+\.[a-f0-9]{16}\.part$/;
const JOB = /^[a-f0-9]{64}\.json$/;

export class DiskPressureError extends Error {
  constructor() { super('磁盘空间不足，等待自动清理或外部释放空间'); this.name = 'DiskPressureError'; }
}

async function optionalStat(file) {
  try { return await lstat(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function regularFile(file) {
  const stat = await optionalStat(file);
  if (stat && (!stat.isFile() || stat.isSymbolicLink())) throw new Error('管理文件不能是符号链接或目录');
  return stat;
}

export class CacheStore {
  static async open(root, options, services = {}) {
    const store = new CacheStore(root, options, services);
    try { await store.initialize(); return store; }
    catch (error) { await store.close(); throw error; }
  }

  constructor(root, options, { log = () => {}, diskInfo } = {}) {
    this.root = path.resolve(root);
    this.options = options;
    this.log = log;
    this.diskInfo = diskInfo ?? (async () => {
      const stat = await statfs(this.root);
      return { total: stat.blocks * stat.bsize, free: stat.bavail * stat.bsize };
    });
    this.files = new Map();
    this.active = new Map();
    this.resources = new Set();
    this.jobs = new Set();
    this.generations = new Set();
    this.pendingJobs = new Set();
    this.forcedJobs = new Map();
    this.cooldowns = new Map();
    this.cacheBytes = 0;
    this.queue = Promise.resolve();
  }

  serial(action) {
    const next = this.queue.then(action);
    this.queue = next.catch(() => {});
    return next;
  }

  async checkDirectories() {
    for (const dir of [this.root, this.objectsDir, this.partsDir, this.jobsDir].filter(Boolean)) {
      const stat = await lstat(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(dir) !== dir) {
        throw new Error('管理目录不能是符号链接，目录路径必须保持不变');
      }
    }
  }

  async initialize() {
    if (this.root === path.parse(this.root).root) throw new Error('下载目录不能是磁盘根目录');
    const existing = await optionalStat(this.root);
    if (existing?.isSymbolicLink()) throw new Error('下载目录不能是符号链接');
    await mkdir(this.root, { recursive: true });
    this.root = await realpath(this.root);
    const marker = path.join(this.root, '.m3u8-warmer');
    if (!await optionalStat(marker)) {
      if ((await readdir(this.root)).length) throw new Error('请使用空目录；已有目录缺少程序标识，拒绝接管');
      try { await writeFile(marker, MARKER, { flag: 'wx', mode: 0o600 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    await regularFile(marker);
    if (await readFile(marker, 'utf8') !== MARKER) throw new Error('下载目录程序标识无效');
    await this.acquireLock();
    for (const [property, folder] of [['objectsDir', 'objects'], ['partsDir', 'partials'], ['jobsDir', 'jobs']]) {
      this[property] = path.join(this.root, folder);
      await mkdir(this[property], { recursive: true });
    }
    await this.checkDirectories();
    for (const name of await readdir(this.objectsDir)) {
      const stat = await lstat(path.join(this.objectsDir, name));
      if (OBJECT.test(name) && stat.isFile() && !stat.isSymbolicLink()) {
        this.files.set(name, { size: stat.size, mtime: stat.mtimeMs });
        this.cacheBytes += stat.size;
      }
    }
    for (const name of await readdir(this.partsDir)) {
      if (PART.test(name) && (await lstat(path.join(this.partsDir, name))).isFile()) await unlink(path.join(this.partsDir, name));
    }
    for (const name of await readdir(this.jobsDir)) {
      if (JOB.test(name)) { await regularFile(path.join(this.jobsDir, name)); this.pendingJobs.add(name.slice(0, -5)); }
    }
    const historyPath = path.join(this.root, 'history.log');
    await regularFile(historyPath);
    this.history = await open(historyPath, 'a+', 0o600);
    let carry = '';
    let validBytes = 0;
    for await (const buffer of createReadStream(historyPath)) {
      const lines = (carry + buffer.toString('ascii')).split('\n');
      carry = lines.pop();
      for (const line of lines) {
        if (!/^[rjg] [a-f0-9]{64}$/.test(line)) throw new Error('history.log 损坏，拒绝丢失历史后重复下载');
        (line[0] === 'r' ? this.resources : line[0] === 'g' ? this.generations : this.jobs).add(line.slice(2));
        validBytes += line.length + 1;
      }
    }
    // An incomplete final append cannot be a committed success record.
    if (carry) await this.history.truncate(validBytes);
    const forced = await this.readControl('redownload.json', []);
    if (!Array.isArray(forced)) throw new Error('重新下载批次文件损坏');
    for (const item of forced) {
      if (typeof item.url !== 'string' || typeof item.generation !== 'string' || !item.generation) throw new Error('重新下载批次文件损坏');
      this.forcedJobs.set(item.url, item.generation);
    }
    const cooldowns = await this.readControl('cooldowns.json', {});
    for (const [id, until] of Object.entries(cooldowns)) {
      if (!/^[a-f0-9]{64}$/.test(id) || !Number.isSafeInteger(until)) throw new Error('重试时间记录损坏');
      if (until > Date.now()) this.cooldowns.set(id, until);
    }
  }

  async acquireLock() {
    const file = path.join(this.root, '.instance.sqlite');
    for (const suffix of ['', '-journal', '-wal', '-shm']) await regularFile(`${file}${suffix}`);
    try {
      // SQLite holds an OS file lock. The kernel releases it even after SIGKILL,
      // container recreation, PID reuse or a changed container hostname.
      this.instanceLock = new DatabaseSync(file);
      this.instanceLock.exec('PRAGMA busy_timeout=0; CREATE TABLE IF NOT EXISTS instance_guard(id INTEGER); BEGIN EXCLUSIVE;');
    } catch (error) {
      this.instanceLock?.close();
      this.instanceLock = null;
      if (error.errcode === 5 || /locked|busy/i.test(error.message)) throw new Error('下载目录已被运行中的进程占用');
      throw error;
    }
  }

  hasResource(url, generation = '') { return this.resources.has(resourceId(url, generation)); }
  hasJob(url) { const id = digest(url); return this.jobs.has(id) && !this.pendingJobs.has(id) && !this.forcedJobs.has(url); }
  hasOrdinaryJob(url) { return this.jobs.has(digest(url)); }
  hasGenerationJob(url, generation) { return Boolean(generation) && this.generations.has(resourceId(url, generation)); }
  hasPendingForce(url) { return this.forcedJobs.has(url); }
  pendingForceTargets() { return [...this.forcedJobs.keys()]; }
  deferredUntil(url) { return this.cooldowns.get(digest(url)) ?? 0; }

  async readControl(name, fallback) {
    const file = path.join(this.root, name);
    if (!await regularFile(file)) return fallback;
    return JSON.parse(await readFile(file, 'utf8'));
  }

  queueRedownload(targets, generation) {
    return this.serial(async () => {
      const next = new Map(this.forcedJobs);
      for (const url of targets) next.set(url, generation);
      await this.atomicJson(path.join(this.root, 'redownload.json'), [...next].map(([url, value]) => ({ url, generation: value })));
      this.forcedJobs = next;
    });
  }

  defer(url, until) {
    return this.serial(async () => {
      const next = new Map([...this.cooldowns].filter(([, value]) => value > Date.now()));
      const id = digest(url);
      next.set(id, Math.max(until, next.get(id) ?? 0));
      await this.atomicJson(path.join(this.root, 'cooldowns.json'), Object.fromEntries(next));
      this.cooldowns = next;
    });
  }

  async appendHistory(type, id) {
    const set = type === 'r' ? this.resources : type === 'g' ? this.generations : this.jobs;
    if (set.has(id)) return;
    await this.history.writeFile(`${type} ${id}\n`);
    await this.history.sync();
    set.add(id);
  }

  async maintain(extra = 0) {
    await this.checkDirectories();
    const opts = this.options;
    const partBytes = () => [...this.active.values()].reduce((sum, item) => sum + item.size, 0);
    const usage = () => this.cacheBytes + partBytes() + extra;
    let disk = await this.diskInfo();
    if (!(disk.total > 0) || !Number.isFinite(disk.free) || disk.free < 0) throw new Error('无法取得有效磁盘容量');
    const usedPercent = () => (1 - (disk.free - extra) / disk.total) * 100;
    const diskPressure = usedPercent() >= opts.highWaterPercent || disk.free - extra < opts.minFreeBytes;
    const quotaPressure = usage() > opts.maxCacheBytes;
    if (!diskPressure && !quotaPressure) return 0;
    const targetFree = Math.max(opts.minFreeBytes + extra, disk.total * (1 - opts.lowWaterPercent / 100) + extra);
    const targetCache = opts.maxCacheBytes * 0.8;
    const activeNames = new Set([...this.active.values()].map(item => item.name));
    const candidates = [...this.files.entries()].filter(([name]) => !activeNames.has(name)).sort((a, b) => a[1].mtime - b[1].mtime);
    let removed = 0;
    for (const [name, info] of candidates) {
      if ((!diskPressure || disk.free >= targetFree) && (!quotaPressure || usage() <= targetCache)) break;
      const file = path.join(this.objectsDir, name);
      const stat = await optionalStat(file);
      if (stat?.isFile() && !stat.isSymbolicLink()) { await unlink(file); removed++; }
      this.files.delete(name);
      this.cacheBytes -= info.size;
      disk = await this.diskInfo();
    }
    if (removed) this.log('info', 'cleanup', { removed, cachedBytes: this.cacheBytes, freeBytes: disk.free });
    if (usedPercent() >= opts.highWaterPercent || disk.free - extra < opts.minFreeBytes || usage() > opts.maxCacheBytes) throw new DiskPressureError();
    return removed;
  }

  cleanup() { return this.serial(() => this.maintain()); }

  begin(url, generation = '') {
    return this.serial(async () => {
      await this.checkDirectories();
      const id = resourceId(url, generation);
      const name = `${id}.blob`;
      if ([...this.active.values()].some(item => item.name === name)) throw new Error('同一资源已有进行中的下载');
      const token = `${id}.${process.pid}.${randomBytes(8).toString('hex')}.part`;
      const handle = { id, genericId: resourceId(url), name, token, size: 0, file: await open(path.join(this.partsDir, token), 'wx', 0o600) };
      this.active.set(token, handle);
      return handle;
    });
  }

  write(handle, buffer) {
    return this.serial(async () => {
      if (!this.active.has(handle.token)) throw new Error('下载句柄已关闭');
      if (handle.size + buffer.length > this.options.maxCacheBytes) {
        const error = new Error('单个文件超过磁盘缓存上限，请提高 disk.maxCacheBytes');
        error.permanent = true;
        throw error;
      }
      await this.maintain(buffer.length);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesWritten } = await handle.file.write(buffer, offset, buffer.length - offset);
        if (!bytesWritten) throw new Error('文件写入未取得进展');
        offset += bytesWritten;
        handle.size += bytesWritten;
      }
    });
  }

  commit(handle, { remember = true, deleteAfterDownload = true } = {}) {
    return this.serial(async () => {
      await this.checkDirectories();
      if (!this.active.has(handle.token)) throw new Error('下载句柄已关闭');
      await handle.file.close();
      const finalPath = path.join(this.objectsDir, handle.name);
      await regularFile(finalPath);
      await rename(path.join(this.partsDir, handle.token), finalPath);
      this.active.delete(handle.token);
      this.cacheBytes += handle.size - (this.files.get(handle.name)?.size ?? 0);
      this.files.set(handle.name, { size: handle.size, mtime: Date.now() });
      if (remember) {
        await this.appendHistory('r', handle.id);
        await this.appendHistory('r', handle.genericId);
      }
      if (deleteAfterDownload) {
        await unlink(finalPath);
        this.files.delete(handle.name);
        this.cacheBytes -= handle.size;
      }
      return finalPath;
    });
  }

  abort(handle) {
    return this.serial(async () => {
      if (!handle || !this.active.has(handle.token)) return;
      await handle.file.close().catch(() => {});
      await this.checkDirectories();
      await unlink(path.join(this.partsDir, handle.token)).catch(error => { if (error.code !== 'ENOENT') throw error; });
      this.active.delete(handle.token);
    });
  }

  async atomicJson(file, data) {
    await this.checkDirectories();
    await regularFile(file);
    const bytes = Buffer.from(`${JSON.stringify(data)}\n`);
    try { await this.maintain(bytes.length); }
    catch (error) {
      if (!(error instanceof DiskPressureError)) throw error;
      const disk = await this.diskInfo();
      // Keep pause/settings/history controls writable while media is suspended.
      if (disk.free < bytes.length + 1024 ** 2) throw error;
    }
    const temp = path.join(this.partsDir, `${digest(file)}.${process.pid}.${randomBytes(8).toString('hex')}.part`);
    try {
      const output = await open(temp, 'wx', 0o600);
      try { await output.writeFile(bytes); await output.sync(); } finally { await output.close(); }
      await rename(temp, file);
    }
    finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  }

  saveJob(url, manifest) {
    return this.serial(async () => {
      const id = digest(url);
      await this.atomicJson(path.join(this.jobsDir, `${id}.json`), manifest);
      this.pendingJobs.add(id);
    });
  }

  loadJob(url) {
    return this.serial(async () => {
      await this.checkDirectories();
      const file = path.join(this.jobsDir, `${digest(url)}.json`);
      const generation = this.forcedJobs.get(url);
      if (!await regularFile(file)) return generation ? { url, generation, resources: null } : null;
      const value = JSON.parse(await readFile(file, 'utf8'));
      if (value.url !== url || !Array.isArray(value.resources)) throw new Error('任务进度文件损坏');
      if (generation && value.generation !== generation) return { url, generation, resources: null };
      return value;
    });
  }

  rememberJob(url, generation = '') {
    return this.serial(async () => {
      await this.checkDirectories();
      const id = digest(url);
      await this.appendHistory('j', id);
      if (generation) await this.appendHistory('g', resourceId(url, generation));
      if (this.forcedJobs.has(url)) {
        const next = new Map(this.forcedJobs);
        next.delete(url);
        await this.atomicJson(path.join(this.root, 'redownload.json'), [...next].map(([key, value]) => ({ url: key, generation: value })));
        this.forcedJobs = next;
      }
      const file = path.join(this.jobsDir, `${id}.json`);
      if (await regularFile(file)) await unlink(file);
      this.pendingJobs.delete(id);
    });
  }

  writeStatus(report) { return this.serial(() => this.atomicJson(path.join(this.root, 'status.json'), report)); }

  writeManagerState(state) { return this.serial(() => this.atomicJson(path.join(this.root, 'manager.json'), state)); }

  removePendingJobs(urls) {
    return this.serial(async () => {
      const next = new Map(this.forcedJobs);
      for (const url of urls) next.delete(url);
      await this.atomicJson(path.join(this.root, 'redownload.json'), [...next].map(([url, generation]) => ({ url, generation })));
      this.forcedJobs = next;
      for (const url of urls) {
        const file = path.join(this.jobsDir, `${digest(url)}.json`);
        if (await regularFile(file)) await unlink(file);
        this.pendingJobs.delete(digest(url));
      }
    });
  }

  async close() {
    await this.queue;
    for (const handle of [...this.active.values()]) await this.abort(handle).catch(() => {});
    await this.history?.close().catch(() => {});
    this.history = null;
    this.instanceLock?.close();
    this.instanceLock = null;
  }
}
