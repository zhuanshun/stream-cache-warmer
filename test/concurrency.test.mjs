import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { environment, playlist } from './helpers.mjs';
import { runRound } from '../src/warmer.mjs';
import { startManager } from '../src/manager.mjs';

async function blockedVideos(t, count = 3) {
  const roots = new Set(), waiting = new Set();
  let released = false, reached;
  const twoVideos = new Promise(resolve => { reached = resolve; });
  const env = await environment(t, (req, res) => {
    if (req.url.endsWith('.m3u8')) { res.end(playlist(req.url.slice(1, -5) + '/0.ts', req.url.slice(1, -5) + '/1.ts')); return; }
    roots.add(req.url.split('/')[1]);
    res.write('partial');
    waiting.add(res); res.once('close', () => waiting.delete(res));
    if (roots.size >= 2) reached();
    if (released) res.end('complete');
  }, { urls: [], concurrency: 2, requestTimeoutSeconds: 5 });
  env.config.taskConcurrency = 2;
  env.config.urls = Array.from({ length: count }, (_, i) => `${env.origin}/video-${i}.m3u8`);
  const release = () => { released = true; for (const res of waiting) res.end('complete'); };
  t.after(release);
  return { ...env, roots, twoVideos, release };
}

test('two different videos download before either one finishes and completed jobs still skip on the next round', async (t) => {
  const env = await blockedVideos(t);
  const controller = new AbortController();
  const phases = [];
  let report;
  const running = runRound(env.config, env.store, { signal: controller.signal, onProgress: event => { if (event.type === 'job') phases.push(new URL(event.url).pathname + ':' + event.phase); } });
  const concurrent = await Promise.race([env.twoVideos.then(() => true), delay(1000).then(() => false)]);
  const beforeRelease = [...phases];
  env.release();
  try { report = await running; } finally { controller.abort(); }
  assert.equal(concurrent, true, 'a second video must start while the first video is unfinished: ' + beforeRelease.join(', '));
  assert.equal(report.completedJobs, 3);
  assert.equal(report.failedJobs, 0);
  const repeated = await runRound(env.config, env.store);
  assert.equal(repeated.skippedJobs, 3);
  assert.equal(repeated.downloadedFiles, 0);
});

test('all concurrent videos share one request ceiling and one bandwidth budget including playlists', async (t) => {
  let active = 0, maximum = 0;
  const env = await environment(t, (req, res) => {
    active++; maximum = Math.max(maximum, active);
    res.once('finish', () => { active--; });
    setTimeout(() => res.end(req.url.endsWith('.m3u8') ? playlist(req.url.slice(1) + '/a.ts', req.url.slice(1) + '/b.ts') : Buffer.alloc(256)), 20);
  }, { urls: [], concurrency: 2, maxBytesPerSecond: 1024, requestTimeoutSeconds: 5 });
  env.config.taskConcurrency = 3;
  env.config.urls = ['a', 'b', 'c'].map(name => `${env.origin}/${name}.m3u8`);
  const started = performance.now();
  const report = await runRound(env.config, env.store);
  assert.equal(report.completedJobs, 3);
  assert.equal(maximum, 2, 'playlist and media requests from all tasks share the configured ceiling');
  assert.ok(performance.now() - started >= 1400, '1536 media bytes alone require at least 1.5 seconds at the global 1024 B/s rate');
});

test('concurrent videos sharing the same segment request it only once', async (t) => {
  const calls = new Map();
  const env = await environment(t, (req, res) => {
    calls.set(req.url, (calls.get(req.url) ?? 0) + 1);
    setTimeout(() => res.end(req.url.endsWith('.m3u8') ? playlist('/shared.ts', req.url.slice(1) + '/own.ts') : 'media'), 25);
  }, { urls: [], concurrency: 3, requestTimeoutSeconds: 5 });
  env.config.taskConcurrency = 2;
  env.config.urls = ['a', 'b'].map(name => `${env.origin}/${name}.m3u8`);
  const report = await runRound(env.config, env.store);
  assert.equal(report.completedJobs, 2);
  assert.equal(calls.get('/shared.ts'), 1);
  assert.equal(report.failedJobs, 0);
});

test('videos sharing every segment can still use all request slots without downloading duplicates', async (t) => {
  const calls = new Map();
  let active = 0, maximum = 0;
  const env = await environment(t, (req, res) => {
    calls.set(req.url, (calls.get(req.url) ?? 0) + 1);
    active++; maximum = Math.max(maximum, active);
    res.once('finish', () => { active--; });
    setTimeout(() => res.end('shared-media'), 25);
  }, { urls: [], concurrency: 4, requestTimeoutSeconds: 5 });
  env.config.taskConcurrency = 4;
  env.config.urls = ['a', 'b', 'c', 'd'].map(name => `${env.origin}/${name}.m3u8`);
  for (const url of env.config.urls) {
    await env.store.saveJob(url, { url, generation: '', warnings: [], resources: Array.from({ length: 16 }, (_, index) => ({ url: `${env.origin}/shared-${index}.ts`, kind: 'segment' })) });
  }
  const report = await runRound(env.config, env.store);
  assert.equal(report.completedJobs, 4);
  assert.equal(maximum, 4, 'waiting for another task’s transfer must not reserve idle slots');
  assert.equal(calls.size, 16);
  assert.ok([...calls.values()].every(count => count === 1));
});

test('the last remaining video can use every global request slot after another video finishes', async (t) => {
  const pending = new Set();
  let released = false, reached, started = 0;
  const saturated = new Promise(resolve => { reached = resolve; });
  const env = await environment(t, (req, res) => {
    if (req.url === '/short.m3u8') { res.end(playlist('/short.ts')); return; }
    if (req.url === '/long.m3u8') { res.end(playlist('/long/0.ts', '/long/1.ts', '/long/2.ts', '/long/3.ts')); return; }
    if (req.url === '/short.ts') { res.end('short'); return; }
    res.write('partial'); pending.add(res); res.once('close', () => pending.delete(res));
    if (++started >= 3) reached();
    if (released) res.end('complete');
  }, { urls: [], concurrency: 3, requestTimeoutSeconds: 5 });
  env.config.taskConcurrency = 2;
  env.config.urls = [`${env.origin}/short.m3u8`, `${env.origin}/long.m3u8`];
  const round = runRound(env.config, env.store);
  const allSlotsUsed = await Promise.race([saturated.then(() => true), delay(1000).then(() => false)]);
  released = true; for (const res of pending) res.end('complete');
  const result = await round;
  assert.equal(allSlotsUsed, true, 'request capacity must adapt when the active task count shrinks');
  assert.equal(result.completedJobs, 2);
});

test('a failed concurrent task releases only its own budget and retains resources owned by another active task', async (t) => {
  let shared, aResponse, aPlanned = false, released = false, terminal;
  const dFinished = new Promise(resolve => { terminal = resolve; });
  const calls = new Set();
  const env = await environment(t, (req, res) => {
    calls.add(req.url);
    if (req.url === '/b.ts') { res.writeHead(404); res.end(); return; }
    if (req.url === '/shared.ts') { shared = res; if (aPlanned) res.end('shared'); return; }
    if (req.url === '/a.ts') { aResponse = res; res.write('partial'); if (released) res.end('complete'); return; }
    res.end('complete');
  }, { urls: [], concurrency: 3, maxResourcesPerRound: 3, requestTimeoutSeconds: 5 });
  env.config.taskConcurrency = 2;
  env.config.urls = ['b', 'a', 'c', 'd'].map(name => `${env.origin}/${name}.m3u8`);
  for (const [name, resources] of [['b', ['shared', 'b']], ['a', ['shared', 'a']], ['c', ['c']], ['d', ['d']]]) {
    await env.store.saveJob(`${env.origin}/${name}.m3u8`, { url: `${env.origin}/${name}.m3u8`, generation: '', warnings: [], resources: resources.map(value => ({ url: `${env.origin}/${value}.ts`, kind: 'segment' })) });
  }
  const round = runRound(env.config, env.store, { onProgress: event => {
    if (event.type !== 'job') return;
    if (event.url.endsWith('/a.m3u8') && event.phase === 'downloading') { aPlanned = true; shared?.end('shared'); }
    if (event.url.endsWith('/d.m3u8') && ['pending', 'failed', 'completed'].includes(event.phase)) terminal();
  } });
  await Promise.race([dFinished, delay(1000)]);
  released = true; aResponse?.end('complete');
  const report = await round;
  assert.equal(report.completedJobs, 2);
  assert.equal(report.failedJobs, 2);
  assert.equal(calls.has('/c.ts'), true);
  assert.equal(calls.has('/d.ts'), false, 'A and C retain all three resource budget entries after B fails');
});

test('temporary resource-budget contention from a failing task cannot starve a valid video every round', async (t) => {
  let blockedFailure, healthyContended = false;
  const calls = new Map();
  const env = await environment(t, (req, res) => {
    calls.set(req.url, (calls.get(req.url) ?? 0) + 1);
    if (req.url === '/bad.m3u8') {
      blockedFailure = res;
      if (healthyContended) { res.writeHead(404); res.end(); }
    } else res.end(req.url === '/good.m3u8' ? playlist('/a.ts', '/b.ts') : 'media');
  }, { urls: [], concurrency: 2, maxResourcesPerRound: 3, requestTimeoutSeconds: 5 });
  env.config.taskConcurrency = 2;
  env.config.urls = [`${env.origin}/bad.m3u8`, `${env.origin}/good.m3u8`];
  const report = await runRound(env.config, env.store, { onProgress: event => {
    if (event.type === 'job' && event.url.endsWith('/good.m3u8') && ['pending', 'failed'].includes(event.phase)) {
      healthyContended = true;
      blockedFailure?.writeHead(404); blockedFailure?.end();
    }
  } });
  assert.equal(report.completedJobs, 1, 'the healthy video must complete after the bad task releases its provisional budget');
  assert.equal(report.failedJobs, 1);
  assert.equal(calls.get('/good.m3u8'), 1, 'the retry reuses the already fetched playlist');
  assert.equal(env.store.hasJob(`${env.origin}/good.m3u8`), true);
});

test('the web workspace shows multiple active videos and pausing drains every active and queued request', async (t) => {
  const env = await blockedVideos(t);
  const ui = await startManager(env.config, { store: env.store, password: 'concurrency-test-password', port: 0, host: '127.0.0.1' });
  try {
    const concurrent = await Promise.race([env.twoVideos.then(() => true), delay(1000).then(() => false)]);
    const during = await ui.coordinator.snapshot();
    await ui.coordinator.setRunning(false);
    assert.equal(concurrent, true, 'multiple videos must be active before pause');
    assert.equal(during.stats.downloading, 2);
    assert.equal(during.activity.tasks, 2);
    assert.equal(during.activity.requests, 2);
    const after = await ui.coordinator.snapshot();
    assert.equal(after.stats.downloading, 0);
    assert.equal(after.activity.tasks, 0);
    assert.equal(after.activity.requests, 0);
    assert.deepEqual(await readdir(path.join(env.config.downloadDir, 'partials')), []);
    assert.ok(env.config.urls.every(url => !env.store.hasJob(url)));
  } finally { await ui.close(); }
});

test('task and global request concurrency are validated and persist independently across a web restart', async (t) => {
  const env = await environment(t, (req, res) => res.end('unused'), { urls: [] });
  assert.equal(env.config.taskConcurrency, 4);
  await env.store.writeManagerState({ paused: true, urls: [], settings: { concurrency: 3 } });
  const ui = await startManager(env.config, { store: env.store, password: 'concurrency-test-password', port: 0, host: '127.0.0.1' });
  try {
    assert.equal((await ui.coordinator.snapshot()).settings.taskConcurrency, 4, 'old settings retain the new default');
    await assert.rejects(async () => ui.coordinator.updateSettings({ taskConcurrency: 0 }));
    await assert.rejects(async () => ui.coordinator.updateSettings({ taskConcurrency: 65 }));
    await ui.coordinator.updateSettings({ taskConcurrency: 2, concurrency: 7 });
  } finally { await ui.close(); }
  const second = await startManager(env.config, { store: env.store, password: 'concurrency-test-password', port: 0, host: '127.0.0.1' });
  try {
    const snapshot = await second.coordinator.snapshot();
    assert.equal(snapshot.settings.taskConcurrency, 2);
    assert.equal(snapshot.settings.concurrency, 7);
    const persisted = JSON.parse(await readFile(path.join(env.config.downloadDir, 'manager.json'), 'utf8'));
    assert.equal(persisted.settings.taskConcurrency, 2);
    assert.equal(persisted.settings.concurrency, 7);
  } finally { await second.close(); }
});
