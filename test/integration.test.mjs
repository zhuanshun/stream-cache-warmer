import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { environment, serve, playlist } from './helpers.mjs';
import { CacheStore } from '../src/store.mjs';
import { runRound } from '../src/warmer.mjs';
import { Downloader } from '../src/download.mjs';

test('completed jobs survive restart, are skipped without HTTP, and redownload only on explicit request', async (t) => {
  const counts = {};
  const routes = {
    '/video/master.m3u8': '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",URI="audio.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2\nhigh.m3u8',
    '/video/low.m3u8': playlist('shared.ts', 'low.ts'),
    '/video/high.m3u8': playlist('shared.ts', 'high.ts'),
    '/video/audio.m3u8': playlist('audio.ts'),
  };
  const env = await environment(t, (req, res) => {
    counts[req.url] = (counts[req.url] ?? 0) + 1;
    assert.equal(req.headers.range, undefined);
    assert.equal(req.headers['cache-control'], undefined);
    if (req.url === '/master.m3u8') { res.writeHead(302, { Location: '/video/master.m3u8' }); res.end(); }
    else { res.setHeader('X-Cache', 'HIT'); res.end(routes[req.url] ?? 'segment-data'); }
  });
  const first = await runRound(env.config, env.store);
  assert.equal(first.completedJobs, 1);
  assert.equal(first.failedJobs, 0);
  assert.equal(counts['/video/shared.ts'], 1);
  assert.ok(first.cache.hit > 0);
  const before = { ...counts };
  const second = await runRound(env.config, env.store);
  assert.equal(second.skippedJobs, 1);
  assert.deepEqual(counts, before);
  await env.store.close();
  const reopened = await CacheStore.open(env.config.downloadDir, env.config.disk);
  try {
  assert.equal((await runRound(env.config, reopened)).skippedJobs, 1);
  assert.deepEqual(counts, before);
  assert.equal((await runRound(env.config, reopened, { force: true })).completedJobs, 1);
  assert.equal(counts['/video/shared.ts'], 2);
  assert.equal(counts['/master.m3u8'], 2);
  assert.equal((await runRound(env.config, reopened)).skippedJobs, 1);
  assert.deepEqual(await readdir(path.join(env.config.downloadDir, 'objects')), []);
  assert.deepEqual(await readdir(path.join(env.config.downloadDir, 'partials')), []);
  } finally { await reopened.close(); }
});

test('URL text file accepts a batch and newly appended URLs without repeating completed jobs', async (t) => {
  const counts = {};
  const env = await environment(t, (req, res) => {
    counts[req.url] = (counts[req.url] ?? 0) + 1;
    res.end(req.url.endsWith('.m3u8') ? playlist('shared.ts') : 'abc');
  }, { urls: [], urlFile: './urls.txt' });
  const file = path.join(env.dir, 'urls.txt');
  await writeFile(file, `# batch\n${env.origin}/a.m3u8\n${env.origin}/b.m3u8\n${env.origin}/a.m3u8\n`);
  assert.equal((await runRound(env.config, env.store)).completedJobs, 2);
  assert.equal(counts['/shared.ts'], 1);
  await writeFile(file, `${env.origin}/a.m3u8\n${env.origin}/b.m3u8\n${env.origin}/c.m3u8\n`);
  const next = await runRound(env.config, env.store);
  assert.equal(next.skippedJobs, 2);
  assert.equal(next.completedJobs, 1);
  assert.equal(counts['/a.m3u8'], 1);
  assert.equal(counts['/shared.ts'], 1);
});

test('failed resources resume without refetching the playlist or successful segments', async (t) => {
  let available = false;
  const counts = {};
  const env = await environment(t, (req, res) => {
    counts[req.url] = (counts[req.url] ?? 0) + 1;
    if (req.url === '/master.m3u8') res.end(playlist('ok.ts', 'missing.ts'));
    else if (req.url === '/missing.ts' && !available) { res.writeHead(404); res.end(); }
    else res.end('abc');
  });
  assert.equal((await runRound(env.config, env.store)).failedJobs, 1);
  assert.equal(env.store.hasJob(`${env.origin}/master.m3u8`), false);
  available = true;
  assert.equal((await runRound(env.config, env.store)).completedJobs, 1);
  assert.equal(counts['/master.m3u8'], 1);
  assert.equal(counts['/ok.ts'], 1);
  assert.equal(counts['/missing.ts'], 2);
});

test('a bad playlist does not prevent a separate valid job from completing', async (t) => {
  const env = await environment(t, (req, res) => res.end(req.url === '/bad' ? '<html>error</html>' : req.url === '/good' ? playlist('a.ts') : 'a'));
  env.config.urls = [`${env.origin}/bad`, `${env.origin}/good`];
  const report = await runRound(env.config, env.store);
  assert.equal(report.completedJobs, 1);
  assert.equal(report.failedJobs, 1);
});

test('transient 429 is retried, but truncated or oversized responses are never remembered', async (t) => {
  let calls = 0;
  const env = await environment(t, (req, res) => {
    if (req.url === '/retry.ts' && calls++ === 0) { res.writeHead(429, { 'Retry-After': '0' }); res.end(); }
    else if (req.url === '/short.ts') { res.writeHead(200, { 'Content-Length': '100' }); res.end('short'); }
    else if (req.url === '/large.ts') res.end('12345678901');
    else res.end('hello');
  }, { retries: 1, maxFileBytes: 10 });
  const downloader = new Downloader(env.config, env.store);
  assert.equal((await downloader.get(`${env.origin}/retry.ts`)).bytes, 5);
  assert.equal(calls, 2);
  await assert.rejects(new Downloader({ ...env.config, maxFileBytes: 1000 }, env.store).get(`${env.origin}/short.ts`));
  await assert.rejects(downloader.get(`${env.origin}/large.ts`));
  assert.equal(env.store.hasResource(`${env.origin}/short.ts`), false);
  assert.equal(env.store.hasResource(`${env.origin}/large.ts`), false);
  assert.deepEqual(await readdir(path.join(env.config.downloadDir, 'partials')), []);
});

test('cross-origin redirects strip credentials and resolve children from the final playlist URL', async (t) => {
  const seen = [];
  const other = await serve(t, (req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization, cookie: req.headers.cookie });
    res.end(req.url === '/dir/master' ? playlist('a.ts') : 'abc');
  });
  const env = await environment(t, (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer secret');
    res.writeHead(302, { Location: `${other}/dir/master` }); res.end();
  }, { headers: { Authorization: 'Bearer secret', Cookie: 'session=secret' } });
  assert.equal((await runRound(env.config, env.store)).completedJobs, 1);
  assert.deepEqual(seen, [{ url: '/dir/master', auth: undefined, cookie: undefined }, { url: '/dir/a.ts', auth: undefined, cookie: undefined }]);
});

test('the worker pool respects configured concurrency and global byte rate', async (t) => {
  let active = 0;
  let maximum = 0;
  const env = await environment(t, (req, res) => {
    if (req.url.endsWith('.m3u8')) { res.end(playlist('1.ts', '2.ts', '3.ts', '4.ts')); return; }
    active++; maximum = Math.max(maximum, active);
    setTimeout(() => { active--; res.end(Buffer.alloc(256)); }, 50);
  }, { concurrency: 2, maxBytesPerSecond: 1024, requestTimeoutSeconds: 1 });
  const start = performance.now();
  const report = await runRound(env.config, env.store);
  assert.equal(report.failedJobs, 0);
  assert.ok(maximum <= 2 && maximum > 0);
  assert.ok(performance.now() - start >= 950, 'all concurrent downloads share one rate budget');
});

test('timeouts and cancellation do not leave partial files or successful history', async (t) => {
  const env = await environment(t, (req, res) => {
    res.writeHead(200); res.write('start');
  });
  await assert.rejects(new Downloader(env.config, env.store).get(`${env.origin}/stall.ts`), /超时|timeout|abort/i);
  const controller = new AbortController();
  const download = new Downloader(env.config, env.store, { signal: controller.signal }).get(`${env.origin}/cancel.ts`);
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(download);
  assert.equal(env.store.hasResource(`${env.origin}/stall.ts`), false);
  assert.deepEqual(await readdir(path.join(env.config.downloadDir, 'partials')), []);
});
