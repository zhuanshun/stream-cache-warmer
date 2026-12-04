import { randomUUID } from 'node:crypto';
import { loadTargets, httpUrl } from './config.mjs';
import { parsePlaylist } from './hls.mjs';
import { Downloader } from './download.mjs';
import { normalizeRules, rewriteUrl } from './domains.mjs';
import { safeUrl, errorText, throwIfAborted, resourceId } from './util.mjs';

async function pool(items, concurrency, action) {
  let cursor = 0;
  const outcomes = await Promise.allSettled(Array.from({ length: Math.min(items.length, concurrency) }, async () => {
    while (cursor < items.length) await action(items[cursor++]);
  }));
  const rejected = outcomes.find(result => result.status === 'rejected');
  if (rejected) throw rejected.reason;
}

export async function runRound(config, store, { signal, log = () => {}, force = false, targets: explicitTargets, includePending = true, allowEmpty = false, taskRules = {}, forceGenerations = {}, onProgress = () => {} } = {}) {
  let targets = explicitTargets ? [...new Set(explicitTargets.map(httpUrl))] : await loadTargets(config, { allowEmpty });
  if (force) await store.queueRedownload(targets, randomUUID());
  if (includePending) targets = [...new Set([...targets, ...store.pendingForceTargets()])];
  const report = {
    startedAt: new Date().toISOString(), totalJobs: targets.length, completedJobs: 0, skippedJobs: 0,
    failedJobs: 0, deferredJobs: 0, downloadedFiles: 0, skippedFiles: 0, bytes: 0,
    cache: { hit: 0, miss: 0, unknown: 0 }, warnings: 0, errors: [],
  };
  const downloader = new Downloader(config, store, {
    signal, log, origins: targets.map(url => new URL(url).origin),
    onBytes: bytes => onProgress({ type: 'bytes', bytes }),
    onActivity: active => onProgress({ type: 'requests', active }),
  });
  const playlistCache = new Map();
  const transfers = new Map();
  const budget = new Map();
  const register = (url, owned) => {
    if (owned.has(url)) return;
    if (!budget.has(url) && budget.size >= config.maxResourcesPerRound) throw Object.assign(new Error('本轮资源数超过 maxResourcesPerRound 上限'), { code: 'RESOURCE_BUDGET' });
    budget.set(url, (budget.get(url) ?? 0) + 1);
    owned.add(url);
  };
  const releaseBudget = owned => {
    for (const url of owned) {
      const count = budget.get(url) - 1;
      if (count) budget.set(url, count); else budget.delete(url);
    }
    owned.clear();
  };
  const record = result => {
    report.downloadedFiles++;
    report.bytes += result.bytes;
    report.cache[result.cache]++;
    onProgress({ type: 'totals', report: { ...report } });
    return result;
  };
  const recordError = (url, error) => {
    const info = { url: safeUrl(url), message: errorText(error), ...(error.retryAt ? { retryAt: error.retryAt } : {}) };
    if (report.errors.length < 20) report.errors.push(info);
    log('error', 'download_failed', info);
  };
  async function discover(root, generation = '', owned) {
    const combined = [...(taskRules[root] ?? []), ...(config.domainRules ?? [])];
    const rules = normalizeRules(combined.filter((item, index) => combined.findIndex(other => other.from === item.from) === index));
    const resources = new Map();
    const visited = new Set();
    const warnings = [];
    async function visit(input, depth) {
      const url = rewriteUrl(input, rules);
      throwIfAborted(signal);
      if (depth > config.maxPlaylistDepth) throw new Error('清单嵌套超过 maxPlaylistDepth 上限');
      if (visited.has(url)) return;
      visited.add(url);
      register(url, owned);
      const cacheKey = url;
      if (!playlistCache.has(cacheKey)) {
        playlistCache.set(cacheKey, downloader.get(url, { playlist: true, owner: root }).then(result => {
          record(result);
          return parsePlaylist(result.buffer.toString('utf8'), result.url);
        }));
      }
      const parsed = await playlistCache.get(cacheKey);
      warnings.push(...parsed.warnings);
      for (const resource of parsed.resources) { const changed = { ...resource, url: rewriteUrl(resource.url, rules) }; register(changed.url, owned); resources.set(changed.url, changed); }
      for (const child of parsed.playlists) await visit(child, depth + 1);
    }
    await visit(root, 0);
    if (![...resources.values()].some(resource => resource.kind !== 'key')) throw new Error('清单中没有媒体资源，可能存在循环引用');
    return { url: root, generation, resources: [...resources.values()], warnings };
  }

  log('info', 'round_started', { totalJobs: targets.length, redownload: force });
  const budgetRetries = [];
  const processTarget = async (target, retryingBudget = false) => {
    throwIfAborted(signal);
    const requestedGeneration = forceGenerations[target];
    const complete = requestedGeneration
      ? store.hasGenerationJob(target, requestedGeneration)
      : store.hasJob(target) || (store.hasOrdinaryJob(target) && !store.hasPendingForce(target));
    if (!force && complete) { report.skippedJobs++; return; }
    const progress = { type: 'job', url: target, phase: 'discovering', completed: 0, total: 0, bytes: 0, updatedAt: new Date().toISOString() };
    const emit = patch => { Object.assign(progress, patch, { updatedAt: new Date().toISOString() }); onProgress({ ...progress }); };
    const ownedBudget = new Set();
    downloader.startTask(target);
    try {
      emit({});
      let manifest = await store.loadJob(target);
      if (requestedGeneration && manifest?.generation !== requestedGeneration) manifest = { url: target, generation: requestedGeneration, resources: null };
      if (!manifest || manifest.resources === null) { manifest = await discover(target, manifest?.generation ?? '', ownedBudget); await store.saveJob(target, manifest); }
      if (manifest.resources.length > config.maxResourcesPerRound || (manifest.generation !== undefined && typeof manifest.generation !== 'string')) throw new Error('任务进度文件资源数或格式无效');
      for (const resource of manifest.resources) { resource.url = httpUrl(resource.url); register(resource.url, ownedBudget); }
      for (const warning of manifest.warnings ?? []) { report.warnings++; log('warn', 'playlist_warning', { url: safeUrl(target), message: String(warning) }); }
      emit({ phase: 'downloading', total: manifest.resources.length });
      let failed = false;
      let deferred = false;
      await pool(manifest.resources, config.concurrency, async resource => {
        throwIfAborted(signal);
        const epoch = manifest.generation ?? '';
        if (store.hasResource(resource.url, epoch)) { report.skippedFiles++; emit({ completed: progress.completed + 1 }); return; }
        const id = resourceId(resource.url, epoch);
        try {
          let result;
          if (transfers.has(id)) { report.skippedFiles++; result = await downloader.shared(target, transfers.get(id)); }
          else {
            const promise = downloader.get(resource.url, { generation: epoch, owner: target }).then(record);
            transfers.set(id, promise);
            result = await promise;
          }
          emit({ completed: progress.completed + 1, bytes: progress.bytes + result.bytes });
        } catch (error) {
          throwIfAborted(signal);
          failed = true;
          if (error.deferred) deferred = true;
          recordError(resource.url, error);
          emit({ error: errorText(error), retryAt: error.retryAt });
        }
      });
      if (failed) { report.failedJobs++; if (deferred) report.deferredJobs++; releaseBudget(ownedBudget); emit({ phase: deferred ? 'deferred' : 'failed' }); }
      else { await store.rememberJob(target, manifest.generation ?? ''); report.completedJobs++; emit({ phase: 'completed' }); log('info', 'job_completed', { url: safeUrl(target), resources: manifest.resources.length }); }
    } catch (error) {
      throwIfAborted(signal);
      releaseBudget(ownedBudget);
      if (error.code === 'RESOURCE_BUDGET' && !retryingBudget) {
        budgetRetries.push(target);
        emit({ phase: 'pending', error: null, retryAt: null });
        log('info', 'resource_budget_wait', { url: safeUrl(target) });
        return;
      }
      report.failedJobs++;
      if (error.deferred) report.deferredJobs++;
      recordError(target, error);
      emit({ phase: error.deferred ? 'deferred' : 'failed', error: errorText(error), retryAt: error.retryAt });
    } finally { downloader.finishTask(target); }
  };
  await pool(targets, config.taskConcurrency, target => processTarget(target));
  // Failed discoveries release provisional reservations; retry contenders once
  // after they have drained, while completed resources still count toward the cap.
  for (const target of budgetRetries) await processTarget(target, true);
  report.finishedAt = new Date().toISOString();
  report.durationSeconds = (Date.parse(report.finishedAt) - Date.parse(report.startedAt)) / 1000;
  log('info', 'round_finished', report);
  return report;
}
