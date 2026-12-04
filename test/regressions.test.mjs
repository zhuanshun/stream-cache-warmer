import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile, readdir, stat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { environment, serve, playlist } from './helpers.mjs';
import { runRound } from '../src/warmer.mjs';
import { CacheStore } from '../src/store.mjs';

test('custom API credentials are not forwarded to untrusted redirected origins', async (t) => {
  let leaked;
  const other = await serve(t, (req, res) => { leaked = req.headers['x-api-key']; res.end(playlist('a.ts')); });
  const env = await environment(t, (req, res) => { res.writeHead(302, { Location: `${other}/list` }); res.end(); }, { headers: { 'X-API-Key': 'private-key' } });
  env.config.maxPlaylistDepth = 1;
  await runRound(env.config, env.store);
  assert.equal(leaked, undefined);
});

test('a resource-limit failure cannot poison the budget of a healthy following job', async (t) => {
  const env = await environment(t, (req, res) => res.end(req.url === '/large' ? playlist('1.ts', '2.ts', '3.ts') : req.url === '/small' ? playlist('ok.ts') : 'ok'), { maxResourcesPerRound: 3 });
  env.config.urls = [`${env.origin}/large`, `${env.origin}/small`];
  const report = await runRound(env.config, env.store);
  assert.equal(report.failedJobs, 1);
  assert.equal(report.completedJobs, 1);
});

test('redownload discovery failure remains pending despite older successful job history', async (t) => {
  let fail = false;
  let files = 0;
  const env = await environment(t, (req, res) => {
    if (req.url === '/master.m3u8') { if (fail) res.writeHead(503); res.end(fail ? '' : playlist('a.ts')); }
    else { files++; res.end('a'); }
  });
  assert.equal((await runRound(env.config, env.store)).completedJobs, 1);
  fail = true;
  assert.equal((await runRound(env.config, env.store, { force: true })).failedJobs, 1);
  fail = false;
  assert.equal((await runRound(env.config, env.store)).completedJobs, 1);
  assert.equal(files, 2);
});

test('an interrupted forced batch preserves intent for every selected URL before the first HTTP request', async (t) => {
  let interrupt = false;
  const controller = new AbortController();
  const env = await environment(t, (req, res) => {
    if (req.url.endsWith('.m3u8')) {
      if (interrupt) { interrupt = false; controller.abort(); }
      res.end(playlist(`${req.url.slice(1)}.ts`));
    } else res.end('abc');
  });
  env.config.urls = [`${env.origin}/a.m3u8`, `${env.origin}/b.m3u8`];
  assert.equal((await runRound(env.config, env.store)).completedJobs, 2);
  interrupt = true;
  await assert.rejects(runRound(env.config, env.store, { force: true, signal: controller.signal }));
  // The normal URL file can change; previously selected forced work must still resume.
  env.config.urls = [`${env.origin}/a.m3u8`];
  const report = await runRound(env.config, env.store);
  assert.equal(report.completedJobs, 2);
  assert.equal(report.skippedJobs, 0);
});

test('resources first seen in a forced batch also count as successful for later ordinary jobs', async (t) => {
  let files = 0;
  const env = await environment(t, (req, res) => {
    if (req.url.endsWith('.m3u8')) res.end(playlist('shared.ts'));
    else { files++; res.end('abc'); }
  });
  assert.equal((await runRound(env.config, env.store, { force: true })).completedJobs, 1);
  env.config.urls = [`${env.origin}/other.m3u8`];
  assert.equal((await runRound(env.config, env.store)).completedJobs, 1);
  assert.equal(files, 1);
});

test('a long Retry-After persists a cooldown while healthy jobs continue immediately', async (t) => {
  let limitedCalls = 0;
  const env = await environment(t, (req, res) => {
    if (req.url === '/limited') { limitedCalls++; res.writeHead(429, { 'Retry-After': '3600' }); res.end(); }
    else res.end(req.url === '/healthy' ? playlist('a.ts') : 'a');
  }, { retries: 1 });
  env.config.urls = [`${env.origin}/limited`, `${env.origin}/healthy`];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1000);
  let report;
  try { report = await runRound(env.config, env.store, { signal: controller.signal }); }
  finally { clearTimeout(timer); }
  assert.equal(report.completedJobs, 1);
  assert.equal(report.deferredJobs, 1);
  await env.store.close();
  const reopened = await CacheStore.open(env.config.downloadDir, env.config.disk);
  try {
    await runRound(env.config, reopened);
    assert.equal(limitedCalls, 1);
  } finally { await reopened.close(); }
});

test('an instance lock recovers after process termination and ignores stale container PID metadata', async (t) => {
  const env = await environment(t, (req, res) => res.end('unused'));
  await env.store.close();
  const script = path.join(env.dir, 'lock-child.mjs');
  const module = new URL('../src/store.mjs', import.meta.url).href;
  await writeFile(script, `import { CacheStore } from ${JSON.stringify(module)}; const store=await CacheStore.open(process.argv[2],${JSON.stringify(env.config.disk)}); console.log('ready'); setInterval(()=>{},1000);`);
  const child = spawn(process.execPath, [script, env.config.downloadDir], { windowsHide: true });
  let stopped = false;
  t.after(async () => { if (!stopped) { const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited; } });
  await new Promise((resolve, reject) => {
    child.stdout.once('data', resolve);
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`lock child exited ${code}`)));
  });
  const exited = once(child, 'exit');
  child.kill('SIGKILL'); await exited; stopped = true;
  await writeFile(path.join(env.config.downloadDir, '.lock'), JSON.stringify({ host: 'old-container', pid: process.pid, token: 'old' }));
  const restarted = await CacheStore.open(env.config.downloadDir, env.config.disk);
  await restarted.close();
});

test('circular master playlists without media are not marked as successful jobs', async (t) => {
  const env = await environment(t, (req, res) => res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nmaster.m3u8'));
  const report = await runRound(env.config, env.store);
  assert.equal(report.failedJobs, 1);
  assert.equal(env.store.hasJob(`${env.origin}/master.m3u8`), false);
});

test('high-water cleanup removes oldest objects until the low-water target is reached', async (t) => {
  const env = await environment(t, (req, res) => res.end('unused'));
  env.store.diskInfo = async () => ({ total: 1000, free: 1000 });
  const names = [];
  for (let i = 0; i < 4; i++) {
    const h = await env.store.begin(`https://cdn.test/${i}.ts`);
    await env.store.write(h, Buffer.alloc(40));
    names.push(await env.store.commit(h, { remember: false, deleteAfterDownload: false }));
  }
  env.store.options = { ...env.store.options, highWaterPercent: 85, lowWaterPercent: 75 };
  env.store.diskInfo = async () => {
    const files = await readdir(path.join(env.config.downloadDir, 'objects'));
    let bytes = 0;
    for (const file of files) bytes += (await stat(path.join(env.config.downloadDir, 'objects', file))).size;
    return { total: 1000, free: 290 - bytes };
  };
  assert.equal(await env.store.cleanup(), 3);
  assert.equal((await readFile(names[3])).length, 40);
});
