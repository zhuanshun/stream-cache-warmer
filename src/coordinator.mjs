import { randomUUID } from 'node:crypto';
import { loadTargets, httpUrl } from './config.mjs';
import { normalizeRules, rewriteUrl } from './domains.mjs';
import { runRound } from './warmer.mjs';
import { errorText } from './util.mjs';
import { SpeedWindow } from './metrics.mjs';
import { inspectImport } from './web/import-policy.js';

export function publicSettings(config) {
  const { minFreeBytes, maxCacheBytes, highWaterPercent, lowWaterPercent } = config.disk;
  return { maxBytesPerSecond: config.maxBytesPerSecond, taskConcurrency: config.taskConcurrency, concurrency: config.concurrency, deleteAfterDownload: config.deleteAfterDownload, disk: { minFreeBytes, maxCacheBytes, highWaterPercent, lowWaterPercent } };
}

function settings(config, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('设置格式无效');
  for (const key of Object.keys(patch)) if (!['maxBytesPerSecond', 'taskConcurrency', 'concurrency', 'deleteAfterDownload', 'disk'].includes(key)) throw new Error(`不支持的设置：${key}`);
  const result = { ...publicSettings(config), ...patch, disk: { ...config.disk, ...patch.disk } };
  if (!Number.isSafeInteger(result.maxBytesPerSecond) || result.maxBytesPerSecond < 0) throw new Error('总限速必须是非负整数 bytes/s');
  if (!Number.isInteger(result.concurrency) || result.concurrency < 1 || result.concurrency > 64) throw new Error('并发数必须为 1 到 64');
  if (!Number.isInteger(result.taskConcurrency) || result.taskConcurrency < 1 || result.taskConcurrency > 64) throw new Error('同时预热任务数必须为 1 到 64');
  if (typeof result.deleteAfterDownload !== 'boolean') throw new Error('清理选项必须为布尔值');
  if (patch.disk) {
    if (typeof patch.disk !== 'object' || Array.isArray(patch.disk)) throw new Error('磁盘设置格式无效');
    for (const key of Object.keys(patch.disk)) if (!['minFreeBytes', 'maxCacheBytes', 'highWaterPercent', 'lowWaterPercent'].includes(key)) throw new Error(`不支持的磁盘设置：${key}`);
  }
  const d = result.disk;
  if (!Number.isFinite(d.highWaterPercent) || d.highWaterPercent < 1 || d.highWaterPercent > 99.9 || !Number.isFinite(d.lowWaterPercent) || d.lowWaterPercent < 0 || d.lowWaterPercent >= d.highWaterPercent) throw new Error('磁盘水位需满足 0 ≤ 低水位 < 高水位 < 100');
  if (!Number.isSafeInteger(d.minFreeBytes) || d.minFreeBytes < 0 || !Number.isSafeInteger(d.maxCacheBytes) || d.maxCacheBytes < 1) throw new Error('磁盘容量设置无效');
  return result;
}

export class Coordinator {
  constructor(config, store, log = () => {}) {
    this.base = config; this.store = store; this.log = log;
    this.operations = Promise.resolve(); this.saves = Promise.resolve(); this.active = null; this.suspended = false; this.closed = false;
    this.rows = new Map(); this.logs = []; this.speedWindow = new SpeedWindow(); this.sourceError = '';
    this.activeJobs = new Set(); this.activeRequests = 0;
  }

  async initialize() {
    const saved = await this.store.readControl('manager.json', {});
    this.state = { paused: false, urls: [], hiddenUrls: [], taskRules: {}, redownloads: {}, groups: [], taskGroups: {}, settings: {}, metrics: { bytes: 0, files: 0 }, rows: {}, ...saved };
    if (typeof this.state.paused !== 'boolean' || !Array.isArray(this.state.urls) || !Array.isArray(this.state.hiddenUrls)) throw new Error('网页管理状态文件损坏');
    this.state.urls = this.state.urls.map(httpUrl);
    this.state.hiddenUrls = this.state.hiddenUrls.map(httpUrl);
    // Early UI snapshots included two internal disk timers; they are not UI overrides.
    if (this.state.settings.disk) {
      this.state.settings.disk = { ...this.state.settings.disk };
      delete this.state.settings.disk.checkIntervalSeconds;
      delete this.state.settings.disk.retrySeconds;
    }
    this.effective = { ...this.base, ...settings(this.base, this.state.settings) };
    this.store.options = this.effective.disk;
    this.rows = new Map(Object.entries(this.state.rows ?? {}));
    this.speedWindow.add(this.state.metrics.bytes);
    this.timer = setInterval(() => this.tick(), Math.max(1000, this.base.intervalSeconds * 1000));
    this.timer.unref();
    this.maintenance = setInterval(() => this.store.cleanup().catch(error => this.writeLog('warn', 'cleanup_waiting', { message: errorText(error) })), this.base.disk.checkIntervalSeconds * 1000);
    this.maintenance.unref();
    this.tick();
  }

  writeLog(level, event, fields = {}) {
    this.logs.push({ time: new Date().toISOString(), level, event, ...fields });
    if (this.logs.length > 200) this.logs.shift();
    this.log(level, event, fields);
  }

  async targets() {
    let base = [];
    try { base = await loadTargets(this.base, { allowEmpty: true }); this.sourceError = ''; }
    catch (error) { this.sourceError = errorText(error); }
    const hidden = new Set(this.state.hiddenUrls);
    return [...new Set([...base, ...this.state.urls].map(url => rewriteUrl(url, this.base.domainRules)))].filter(url => !hidden.has(url));
  }

  get control() { return this.draft ?? this.state; }
  get editRows() { return this.draftRows ?? this.rows; }

  save(commitDraft = false) {
    const draft = commitDraft ? this.draft : null;
    const draftRows = commitDraft ? this.draftRows : null;
    if (commitDraft && !draft) throw new Error('管理状态事务不存在');
    const result = this.saves.then(async () => {
      const source = draft ?? this.state;
      const snapshot = structuredClone({ ...source, rows: Object.fromEntries(draftRows ?? this.rows) });
      await this.store.writeManagerState(snapshot);
      if (draft) { this.state = draft; if (draftRows) this.rows = draftRows; }
    });
    this.saves = result.catch(() => {});
    return result;
  }

  tick() {
    if (this.closed || this.suspended || this.state.paused || this.active) return this.active;
    const controller = new AbortController();
    this.controller = controller;
    let lastFiles = 0;
    this.active = (async () => {
      const targets = await this.targets();
      controller.signal.throwIfAborted();
      if (!targets.length) return;
      const report = await runRound(this.effective, this.store, {
        targets, includePending: false, allowEmpty: true, taskRules: this.state.taskRules, forceGenerations: { ...this.state.redownloads }, signal: controller.signal,
        log: (level, event, fields) => this.writeLog(level, event, fields),
        onProgress: event => {
          if (event.type === 'job') {
            if (['discovering', 'downloading'].includes(event.phase)) this.activeJobs.add(event.url);
            else this.activeJobs.delete(event.url);
            this.rows.set(event.url, { ...event });
          }
          else if (event.type === 'requests') this.activeRequests = event.active;
          else if (event.type === 'bytes') {
            this.state.metrics.bytes += event.bytes;
            this.speedWindow.add(this.state.metrics.bytes);
          } else if (event.type === 'totals') {
            this.state.metrics.files += event.report.downloadedFiles - lastFiles;
            lastFiles = event.report.downloadedFiles;
          }
        },
      });
      for (const [url, generation] of Object.entries(this.state.redownloads)) if (this.store.hasGenerationJob(url, generation)) delete this.state.redownloads[url];
      await this.store.writeStatus(report);
    })().catch(error => {
      if (!controller.signal.aborted) this.writeLog('error', 'round_failed', { message: errorText(error) });
    }).finally(async () => {
      this.activeJobs.clear(); this.activeRequests = 0;
      try { await this.save(); } catch (error) { this.writeLog('warn', 'state_save_failed', { message: errorText(error) }); }
      this.active = null;
    });
    return this.active;
  }

  operate(action, { interrupt = true } = {}) {
    const result = this.operations.then(async () => {
      if (interrupt) { this.suspended = true; this.controller?.abort(); await this.active; }
      this.draft = { ...structuredClone(this.state), metrics: this.state.metrics };
      this.draftRows = interrupt ? new Map(this.rows) : null;
      try { return await action(); }
      finally { this.draft = null; this.draftRows = null; if (interrupt) this.suspended = false; this.tick(); }
    });
    this.operations = result.catch(() => {});
    return result;
  }

  async importText(text, options = {}) {
    if (typeof text !== 'string') throw new Error('请提供 URL 文本');
    const inspection = inspectImport(text);
    if (inspection.error) throw new Error(inspection.error);
    const domain = options.domain ? normalizeRules([{ from: options.domain.from, to: options.domain.to }])[0] : null;
    const importRules = this.mergeRules(domain ? [domain] : [], this.base.domainRules);
    const parsed = [], invalid = [];
    let invalidCount = 0;
    const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      const value = line.trim();
      if (!value || value.startsWith('#')) continue;
      try {
        const original = rewriteUrl(httpUrl(value), this.base.domainRules);
        parsed.push({ original, url: rewriteUrl(httpUrl(value), importRules) });
      } catch { invalidCount++; if (invalid.length < 50) invalid.push({ line: index + 1, message: '不是有效的 HTTP(S) URL' }); }
    }
    return this.operate(async () => {
      const existing = new Set(await this.targets());
      let added = 0, duplicates = 0, changed = 0;
      const additions = [];
      for (const item of parsed) {
        if (existing.has(item.url)) { duplicates++; continue; }
        if (this.base.allowedHosts.length && !this.base.allowedHosts.includes(new URL(item.url).host.toLowerCase())) throw new Error('URL 域名不在 allowedHosts 白名单中');
        additions.push(item); existing.add(item.url);
      }
      if (existing.size > 100000) throw new Error('最多保存 100000 个任务，请先移除旧任务');
      let groupId = options.groupId || null;
      if (options.newGroupName) {
        const name = this.groupName(options.newGroupName);
        let group = this.control.groups.find(item => item.name.toLowerCase() === name.toLowerCase());
        if (!group) { group = this.makeGroup(name); this.control.groups.push(group); }
        groupId = group.id;
      }
      this.checkGroup(groupId);
      for (const item of additions) {
        const url = item.url;
        this.control.urls.push(url); this.control.hiddenUrls = this.control.hiddenUrls.filter(value => value !== url);
        if (groupId) this.control.taskGroups[url] = groupId;
        if (domain && options.domain.includeSegments !== false) this.control.taskRules[url] = [domain];
        if (item.original !== url) changed++;
        added++;
      }
      this.control.urls = [...new Set(this.control.urls)];
      await this.save(true);
      return { added, duplicates, invalid, invalidCount, changed, groupId };
    });
  }

  selection(urls) {
    if (!Array.isArray(urls) || !urls.length || urls.length > 100000) throw new Error('请选择任务');
    return [...new Set(urls.map(httpUrl))];
  }

  redownload(urls) {
    const selected = this.selection(urls);
    return this.operate(async () => {
      const available = new Set(await this.targets());
      if (selected.some(url => !available.has(url))) throw new Error('所选任务已被移除，请刷新列表');
      const generation = randomUUID();
      for (const url of selected) this.control.redownloads[url] = generation;
      for (const url of selected) this.editRows.delete(url);
      await this.save(true);
      return { queued: selected.length };
    });
  }

  remove(urls) {
    const selected = this.selection(urls);
    return this.operate(() => this.removeWithin(selected));
  }

  async removeWithin(selected) {
    const removed = new Set(selected);
    this.control.urls = this.control.urls.filter(url => !removed.has(url));
    this.control.hiddenUrls = [...new Set([...this.control.hiddenUrls, ...selected])];
    for (const url of selected) { this.editRows.delete(url); delete this.control.taskRules[url]; delete this.control.taskGroups[url]; delete this.control.redownloads[url]; }
    await this.save(true);
    await this.store.removePendingJobs(selected).catch(error => this.writeLog('warn', 'plan_cleanup_deferred', { message: errorText(error) }));
    return { removed: selected.length };
  }

  groupName(value) {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > 64 || /[\u0000-\u001f]/.test(value)) throw new Error('分组名称需为 1–64 个字符');
    return value.trim();
  }

  makeGroup(name) {
    if (this.control.groups.length >= 2000) throw new Error('最多创建 2000 个分组');
    return { id: randomUUID(), name, createdAt: new Date().toISOString() };
  }

  checkGroup(id, required = false) {
    if (required && (typeof id !== 'string' || !id)) throw new Error('请选择有效分组');
    if (id && !this.control.groups.some(group => group.id === id)) throw new Error('分组不存在，请刷新后重试');
  }

  createGroup(name) {
    name = this.groupName(name);
    return this.operate(async () => {
      if (this.control.groups.some(item => item.name.toLowerCase() === name.toLowerCase())) throw new Error('已存在同名分组');
      const group = this.makeGroup(name); this.control.groups.push(group); await this.save(true); return group;
    }, { interrupt: false });
  }

  renameGroup(id, name) {
    name = this.groupName(name);
    return this.operate(async () => {
      this.checkGroup(id, true);
      if (this.control.groups.some(item => item.id !== id && item.name.toLowerCase() === name.toLowerCase())) throw new Error('已存在同名分组');
      const group = this.control.groups.find(item => item.id === id); group.name = name; await this.save(true); return group;
    }, { interrupt: false });
  }

  moveGroup(urls, groupId, newGroupName) {
    const selected = this.selection(urls);
    return this.operate(async () => {
      const available = new Set(await this.targets());
      if (selected.some(url => !available.has(url))) throw new Error('部分任务已被移除，请刷新列表');
      if (newGroupName) {
        const name = this.groupName(newGroupName);
        let group = this.control.groups.find(item => item.name.toLowerCase() === name.toLowerCase());
        if (!group) { group = this.makeGroup(name); this.control.groups.push(group); }
        groupId = group.id;
      }
      this.checkGroup(groupId);
      for (const url of selected) { if (groupId) this.control.taskGroups[url] = groupId; else delete this.control.taskGroups[url]; }
      await this.save(true); return { moved: selected.length };
    }, { interrupt: false });
  }

  deleteGroup(id, removeTasks = false) {
    if (typeof removeTasks !== 'boolean') throw new Error('删除方式无效');
    return this.operate(async () => {
      this.checkGroup(id, true);
      const urls = (await this.targets()).filter(url => this.control.taskGroups[url] === id);
      this.control.groups = this.control.groups.filter(group => group.id !== id);
      if (removeTasks && urls.length) await this.removeWithin(urls);
      else { for (const url of urls) delete this.control.taskGroups[url]; await this.save(true); }
      return { deleted: id, removed: removeTasks ? urls.length : 0 };
    }, { interrupt: removeTasks });
  }

  replaceDomains({ urls, from, to, includeSegments = true }) {
    const selected = this.selection(urls);
    const rule = normalizeRules([{ from, to }])[0];
    return this.operate(async () => {
      const available = new Set(await this.targets());
      if (selected.some(url => !available.has(url))) throw new Error('所选任务已被移除，请刷新列表');
      const rules = this.mergeRules([rule], this.base.domainRules);
      const changes = selected.map(url => ({ old: url, next: rewriteUrl(url, rules) })).filter(item => item.old !== item.next);
      if (!changes.length) throw new Error('所选 URL 中没有匹配旧域名的地址');
      if (changes.some(item => available.has(item.next)) || new Set(changes.map(item => item.next)).size !== changes.length) throw new Error('目标 URL 已存在或转换后产生重复地址；未修改任何任务，请换用其他域名或先整理重复任务');
      const nextRules = { ...this.control.taskRules };
      for (const item of changes) {
        const previous = nextRules[item.old] ?? [];
        if (includeSegments) {
          nextRules[item.next] = normalizeRules([...previous.filter(value => value.from !== rule.from), rule]);
          this.mergeRules(nextRules[item.next], this.base.domainRules);
        }
        else if (previous.length) nextRules[item.next] = previous;
        delete nextRules[item.old];
        if (this.base.allowedHosts.length && !this.base.allowedHosts.includes(new URL(item.next).host.toLowerCase())) throw new Error('新域名不在 allowedHosts 白名单中');
      }
      const old = new Set(changes.map(item => item.old));
      this.control.urls = [...new Set([...this.control.urls.filter(url => !old.has(url)), ...changes.map(item => item.next)])];
      this.control.hiddenUrls = [...new Set([...this.control.hiddenUrls, ...old])].filter(url => !changes.some(item => item.next === url));
      this.control.taskRules = nextRules;
      for (const item of changes) {
        if (!available.has(item.next) && this.control.taskGroups[item.old]) this.control.taskGroups[item.next] = this.control.taskGroups[item.old];
        delete this.control.taskGroups[item.old];
      }
      for (const url of old) { this.editRows.delete(url); delete this.control.redownloads[url]; }
      await this.save(true);
      await this.store.removePendingJobs([...old]).catch(error => this.writeLog('warn', 'plan_cleanup_deferred', { message: errorText(error) }));
      return { changed: changes.length };
    });
  }

  updateSettings(patch) {
    settings(this.effective, patch);
    return this.operate(async () => {
      const updated = settings(this.effective, patch);
      this.control.settings = publicSettings({ ...this.base, ...updated });
      await this.save(true);
      this.effective = { ...this.base, ...updated };
      this.store.options = updated.disk;
      return publicSettings(this.effective);
    });
  }

  setRunning(running) {
    if (typeof running !== 'boolean') throw new Error('队列运行状态无效');
    return this.operate(async () => { this.control.paused = !running; await this.save(true); return { running }; });
  }

  mergeRules(primary = [], secondary = []) {
    const combined = [...primary, ...secondary];
    return normalizeRules(combined.filter((rule, index) => combined.findIndex(item => item.from === rule.from) === index));
  }

  async tasks() {
    const urls = await this.targets();
    const groupIndex = new Map(this.state.groups.map(item => [item.id, item]));
    return urls.map(url => {
      const row = this.rows.get(url) ?? {};
      const generation = this.state.redownloads[url];
      const completed = generation ? this.store.hasGenerationJob(url, generation) : this.store.hasJob(url) || (this.store.hasOrdinaryJob(url) && !this.store.hasPendingForce(url));
      let status = completed ? 'completed' : row.phase ?? 'pending';
      if (['discovering', 'downloading'].includes(status)) status = this.active && this.activeJobs.has(url) && !this.state.paused ? 'downloading' : 'pending';
      let label;
      try { const parts = new URL(url).pathname.split('/').filter(Boolean); label = decodeURIComponent(parts.slice(-2).join('/')) || new URL(url).hostname; } catch { label = url; }
      const group = groupIndex.get(this.state.taskGroups[url]);
      return { url, label, status, groupId: group?.id ?? null, groupName: group?.name ?? '未分组', completed: row.completed ?? 0, total: row.total ?? 0, bytes: row.bytes ?? 0, progress: completed ? 100 : row.total ? Math.floor(row.completed / row.total * 100) : 0, updatedAt: row.updatedAt ?? null, error: row.error ?? '', retryAt: row.retryAt ?? null, domainRules: this.state.taskRules[url] ?? [] };
    });
  }

  async snapshot(groupId = 'all') {
    const allTasks = await this.tasks();
    const tasks = allTasks.filter(task => groupId === 'all' || (groupId === 'ungrouped' ? !task.groupId : task.groupId === groupId));
    const stats = { total: tasks.length, completed: 0, pending: 0, downloading: 0, failed: 0, deferred: 0 };
    for (const task of tasks) stats[task.status] = (stats[task.status] ?? 0) + 1;
    const speed = this.active ? this.speedWindow.rate(this.state.metrics.bytes) : 0;
    const disk = await this.store.diskInfo();
    const counts = new Map(); for (const task of allTasks) counts.set(task.groupId, (counts.get(task.groupId) ?? 0) + 1);
    return { running: !this.state.paused, active: Boolean(this.active && this.activeJobs.size), activity: { tasks: this.activeJobs.size, requests: this.activeRequests }, stats, totalTasks: allTasks.length, ungrouped: counts.get(null) ?? 0, groups: this.state.groups.map(group => ({ ...group, count: counts.get(group.id) ?? 0 })), metrics: { ...this.state.metrics, speed }, disk: { ...disk, cachedBytes: this.store.cacheBytes + [...this.store.active.values()].reduce((sum, handle) => sum + handle.size, 0) }, settings: publicSettings(this.effective), sourceError: this.sourceError, logs: this.logs.slice(-50) };
  }

  async close() {
    this.closed = true; this.suspended = true;
    clearInterval(this.timer); clearInterval(this.maintenance);
    this.controller?.abort();
    await this.operations;
    await this.active;
    await this.save();
  }
}
