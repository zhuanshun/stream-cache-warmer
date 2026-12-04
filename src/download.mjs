import { performance } from 'node:perf_hooks';
import { httpUrl } from './config.mjs';
import { DiskPressureError } from './store.mjs';
import { wait, throwIfAborted, safeUrl, errorText } from './util.mjs';

export class RateLimiter {
  constructor(bytesPerSecond) { this.rate = bytesPerSecond; this.next = 0; }
  async consume(bytes, signal) {
    throwIfAborted(signal);
    if (!this.rate) return;
    this.next = Math.max(performance.now(), this.next) + bytes * 1000 / this.rate;
    await wait(Math.max(0, this.next - performance.now()), signal);
  }
}

function failure(message, permanent = false) {
  const error = new Error(message);
  error.permanent = permanent;
  return error;
}

function cacheResult(headers) {
  const value = ['cf-cache-status', 'x-cache', 'x-cache-status'].map(name => headers.get(name) ?? '').join(' ');
  if (/\b(HIT|STALE|REVALIDATED)\b/i.test(value) || Number(headers.get('age')) > 0) return 'hit';
  if (/\b(MISS|BYPASS|DYNAMIC|EXPIRED)\b/i.test(value)) return 'miss';
  return 'unknown';
}

function retryAfter(headers) {
  const value = headers.get('retry-after');
  if (value === null) return 0;
  if (/^\d+$/.test(value)) return Math.min(Number(value) * 1000, Number.MAX_SAFE_INTEGER - Date.now());
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

export class Downloader {
  constructor(config, store, { signal, log = () => {}, origins = [], onBytes = () => {}, onActivity = () => {} } = {}) {
    this.config = config;
    this.store = store;
    this.signal = signal;
    this.log = log;
    this.onBytes = onBytes;
    this.onActivity = onActivity;
    this.inFlight = 0;
    this.waiters = new Map();
    this.waitingOwners = [];
    this.taskOwners = new Set();
    this.ownerSlots = new Map();
    this.sharedWaits = new Map();
    this.origins = new Set([...config.urls.map(url => new URL(url).origin), ...origins]);
    this.limiter = new RateLimiter(config.maxBytesPerSecond);
  }

  checkUrl(input) {
    const url = new URL(httpUrl(input));
    if (this.config.allowedHosts.length && !this.config.allowedHosts.includes(url.host.toLowerCase())) {
      throw failure('请求域名不在 allowedHosts 白名单中', true);
    }
    return url;
  }

  requestHeaders(url) {
    const headers = new Headers({ 'User-Agent': 'm3u8-cdn-warmer/1.0' });
    if (this.origins.has(url.origin) || this.config.credentialHosts.includes(url.host.toLowerCase())) {
      for (const [name, value] of Object.entries(this.config.headers)) headers.set(name, value);
    }
    headers.set('Accept-Encoding', 'identity');
    return headers;
  }

  async networkStep(action, controller) {
    const timer = setTimeout(() => controller.abort(failure('网络请求超时')), this.config.requestTimeoutSeconds * 1000);
    try { return await action(); } finally { clearTimeout(timer); }
  }

  startTask(owner) { this.taskOwners.add(owner); this.pumpSlots(); }
  finishTask(owner) { this.taskOwners.delete(owner); this.pumpSlots(); }

  async shared(owner, promise) {
    this.sharedWaits.set(owner, (this.sharedWaits.get(owner) ?? 0) + 1);
    this.pumpSlots();
    try { return await promise; }
    finally {
      const count = this.sharedWaits.get(owner) - 1;
      if (count) this.sharedWaits.set(owner, count); else this.sharedWaits.delete(owner);
      this.pumpSlots();
    }
  }

  pumpSlots() {
    const reserved = [...this.taskOwners].filter(owner => !this.sharedWaits.has(owner) || this.ownerSlots.has(owner) || this.waiters.has(owner));
    const owners = [...new Set([...reserved, ...this.ownerSlots.keys(), ...this.waitingOwners])];
    const limit = this.config.concurrency;
    const quotas = new Map(owners.map((owner, index) => [owner, Math.max(1, Math.floor(limit / owners.length) + Number(index < limit % owners.length))]));
    while (this.inFlight < limit && this.waitingOwners.length) {
      const index = this.waitingOwners.findIndex(owner => (this.ownerSlots.get(owner) ?? 0) < quotas.get(owner));
      if (index < 0) break;
      const [owner] = this.waitingOwners.splice(index, 1);
      const queue = this.waiters.get(owner), resume = queue.shift();
      if (queue.length) this.waitingOwners.push(owner); else this.waiters.delete(owner);
      this.inFlight++;
      this.ownerSlots.set(owner, (this.ownerSlots.get(owner) ?? 0) + 1);
      resume();
    }
  }

  async withSlot(owner, action) {
    await new Promise(resolve => {
      if (!this.waiters.has(owner)) { this.waiters.set(owner, []); this.waitingOwners.push(owner); }
      this.waiters.get(owner).push(resolve);
      this.pumpSlots();
    });
    try {
      this.onActivity(this.inFlight);
      throwIfAborted(this.signal);
      return await action();
    } finally {
      this.inFlight--;
      const count = this.ownerSlots.get(owner) - 1;
      if (count) this.ownerSlots.set(owner, count); else this.ownerSlots.delete(owner);
      this.pumpSlots();
      this.onActivity(this.inFlight);
    }
  }

  async get(url, { playlist = false, generation = '', owner = url } = {}) {
    let failures = 0;
    while (true) {
      throwIfAborted(this.signal);
      const until = this.store.deferredUntil(url);
      if (until > Date.now()) {
        const error = failure('目标仍处于重试冷却期，先处理其他任务');
        error.retryAt = until;
        error.deferred = true;
        throw error;
      }
      try { return await this.withSlot(owner, () => this.attempt(url, { playlist, generation })); }
      catch (error) {
        throwIfAborted(this.signal);
        if (error instanceof DiskPressureError || error.code === 'ENOSPC' || error.code === 'EDQUOT') {
          this.log('warn', 'disk_paused', { message: errorText(error), retrySeconds: this.config.disk.retrySeconds });
          await wait(this.config.disk.retrySeconds * 1000, this.signal);
          continue;
        }
        if (error.retryAfterMs > 0) {
          error.retryAt = Math.floor(Date.now() + error.retryAfterMs);
          await this.store.defer(url, error.retryAt);
          if (error.retryAfterMs > 5000 || failures >= this.config.retries) { error.deferred = true; throw error; }
        }
        if (error.permanent || failures >= this.config.retries) throw error;
        const backoff = Math.min(60000, this.config.retryBaseSeconds * 1000 * 2 ** failures) * (0.8 + Math.random() * 0.4);
        const delay = Math.max(backoff, error.retryAfterMs ?? 0);
        if (delay > 5000) {
          error.retryAt = Math.ceil(Date.now() + delay);
          error.deferred = true;
          await this.store.defer(url, error.retryAt);
          throw error;
        }
        this.log('warn', 'download_retry', { url: safeUrl(url), attempt: ++failures, delayMs: Math.round(delay), message: errorText(error) });
        await wait(delay, this.signal);
      }
    }
  }

  async attempt(input, { playlist, generation }) {
    let current = this.checkUrl(input);
    const controller = new AbortController();
    const signal = this.signal ? AbortSignal.any([this.signal, controller.signal]) : controller.signal;
    const timer = setTimeout(() => controller.abort(failure('单文件下载总时长超限')), this.config.maxDownloadSeconds * 1000);
    let handle;
    let response;
    let reader;
    try {
      handle = await this.store.begin(input, generation);
      for (let redirects = 0; ; redirects++) {
        response = await this.networkStep(() => fetch(current, { method: 'GET', headers: this.requestHeaders(current), redirect: 'manual', signal }), controller);
        if (![301, 302, 303, 307, 308].includes(response.status)) break;
        await response.body?.cancel();
        const location = response.headers.get('location');
        if (!location || redirects >= 5) throw failure('重定向无效或次数超过 5 次', true);
        current = this.checkUrl(new URL(location, current).href);
      }
      if (response.status !== 200) {
        const error = failure(`HTTP ${response.status}`, response.status < 500 && ![408, 425, 429].includes(response.status));
        error.retryAfterMs = retryAfter(response.headers);
        throw error;
      }
      const limit = playlist ? this.config.maxPlaylistBytes : this.config.maxFileBytes;
      const encoded = response.headers.get('content-encoding');
      const lengthHeader = response.headers.get('content-length');
      const expected = lengthHeader !== null && (!encoded || encoded === 'identity') ? Number(lengthHeader) : null;
      if (expected !== null && (!Number.isSafeInteger(expected) || expected < 0)) throw failure('Content-Length 无效', true);
      if (expected !== null && expected > limit) throw failure(`响应超过文件大小上限 ${limit} bytes`, true);
      if (!playlist && /text\/html/i.test(response.headers.get('content-type') ?? '')) throw failure('分片响应为 HTML，可能是错误页或鉴权页面', true);
      reader = response.body?.getReader();
      if (!reader) throw failure('响应缺少正文');
      let bytes = 0;
      const chunks = [];
      while (true) {
        const { done, value } = await this.networkStep(() => reader.read(), controller);
        if (done) break;
        bytes += value.byteLength;
        if (bytes > limit) throw failure(`响应超过文件大小上限 ${limit} bytes`, true);
        // Throttling is shared by every concurrent resource, including playlists.
        await this.limiter.consume(value.byteLength, signal);
        throwIfAborted(signal);
        await this.store.write(handle, value);
        this.onBytes(value.byteLength);
        if (playlist) chunks.push(Buffer.from(value));
      }
      if (expected !== null && bytes !== expected) throw failure('响应被截断，下载长度不匹配');
      if (!bytes) throw failure('响应正文为空');
      throwIfAborted(signal);
      await this.store.commit(handle, { remember: !playlist, deleteAfterDownload: this.config.deleteAfterDownload });
      const result = { url: current.href, bytes, cache: cacheResult(response.headers) };
      if (playlist) result.buffer = Buffer.concat(chunks);
      this.log('debug', 'downloaded', { url: safeUrl(input), bytes, cache: result.cache });
      return result;
    } catch (error) {
      controller.abort(error);
      await reader?.cancel().catch(() => {});
      if (!reader) await response?.body?.cancel().catch(() => {});
      await this.store.abort(handle);
      throw error;
    } finally { clearTimeout(timer); }
  }
}
