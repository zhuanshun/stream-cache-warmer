import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readdir, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve, playlist } from './helpers.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));

async function run(args, cwd, env = {}) {
  const child = spawn(process.execPath, [cli, ...args], { cwd, windowsHide: true, env: { ...process.env, ...env } });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  return { code, stdout, stderr };
}

async function configDirectory(t, config) {
  const dir = await mkdtemp(path.join(tmpdir(), 'warmer-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'config.json'), JSON.stringify({ urlFile: null, ...config }));
  return dir;
}

test('help works without configuration; invalid config never creates a download directory', async (t) => {
  const dir = await configDirectory(t, { concurrency: 0 });
  assert.equal((await run(['--help'], dir)).code, 0);
  assert.equal((await run(['--check'], dir)).code, 1);
  await assert.rejects(access(path.join(dir, 'downloads')), { code: 'ENOENT' });
  assert.equal((await run(['--unknown'], dir)).code, 1);
});

test('UI preflight validates the actual password even with an empty URL queue', async (t) => {
  const dir = await configDirectory(t, { urls: [] });
  assert.equal((await run(['--ui', '--check'], dir, { WARMER_UI_PASSWORD: 'short' })).code, 1);
  assert.equal((await run(['--ui', '--check'], dir, { WARMER_UI_PASSWORD: 'valid-ui-password-12345' })).code, 0);
  await assert.rejects(access(path.join(dir, 'downloads')), { code: 'ENOENT' });
});

test('check is read-only; once persists progress, and redownload performs exactly one extra pass', async (t) => {
  let requests = 0;
  const origin = await serve(t, (req, res) => { requests++; res.end(req.url.startsWith('/list') ? playlist('a.ts') : 'abc'); });
  const dir = await configDirectory(t, { urls: [`${origin}/list?secret=hidden`], maxBytesPerSecond: 0, retries: 0, disk: { minFreeBytes: 0, highWaterPercent: 99.9, lowWaterPercent: 99 } });
  assert.equal((await run(['--check'], dir)).code, 0);
  assert.equal(requests, 0);
  await assert.rejects(access(path.join(dir, 'downloads')), { code: 'ENOENT' });
  const first = await run(['--once'], dir);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(requests, 2);
  assert.ok(!first.stdout.includes('secret=hidden'));
  assert.equal((await run(['--once'], dir)).code, 0);
  assert.equal(requests, 2);
  assert.equal((await run(['--redownload'], dir)).code, 0);
  assert.equal(requests, 4);
  assert.equal((await run(['--once'], dir)).code, 0);
  assert.equal(requests, 4);
  assert.deepEqual(await readdir(path.join(dir, 'downloads', 'objects')), []);
  await access(path.join(dir, 'downloads', 'status.json'));
});

test('a failed job returns nonzero and can later resume', async (t) => {
  const origin = await serve(t, (req, res) => { res.writeHead(404); res.end(); });
  const dir = await configDirectory(t, { urls: [`${origin}/missing`], maxBytesPerSecond: 0, retries: 0, disk: { minFreeBytes: 0, highWaterPercent: 99.9, lowWaterPercent: 99 } });
  const result = await run(['--once'], dir);
  assert.equal(result.code, 1);
  assert.match(result.stdout, /HTTP 404/);
  await assert.rejects(access(path.join(dir, 'downloads', '.lock')), { code: 'ENOENT' });
});

test('a selected URL file restricts an explicit redownload to that batch', async (t) => {
  const counts = {};
  const origin = await serve(t, (req, res) => {
    counts[req.url] = (counts[req.url] ?? 0) + 1;
    res.end(req.url.endsWith('.m3u8') ? playlist(`${req.url.slice(1)}.ts`) : 'abc');
  });
  const dir = await configDirectory(t, { urls: [`${origin}/a.m3u8`, `${origin}/b.m3u8`], maxBytesPerSecond: 0, disk: { minFreeBytes: 0, highWaterPercent: 99.9, lowWaterPercent: 99 } });
  await writeFile(path.join(dir, 'selected.txt'), `${origin}/b.m3u8\n`);
  assert.equal((await run(['--once'], dir)).code, 0);
  assert.equal((await run(['--url-file', 'selected.txt', '--redownload'], dir)).code, 0);
  assert.equal(counts['/a.m3u8'], 1);
  assert.equal(counts['/a.m3u8.ts'], 1);
  assert.equal(counts['/b.m3u8'], 2);
  assert.equal(counts['/b.m3u8.ts'], 2);
});

test('watch mode notices a newly imported batch without repeating the earlier URLs', { timeout: 8000 }, async (t) => {
  const counts = {};
  const origin = await serve(t, (req, res) => {
    counts[req.url] = (counts[req.url] ?? 0) + 1;
    res.end(req.url.endsWith('.m3u8') ? playlist(`${req.url.slice(1)}.ts`) : 'abc');
  });
  const dir = await configDirectory(t, { urlFile: './urls.txt', intervalSeconds: 1, maxBytesPerSecond: 0, disk: { minFreeBytes: 0, highWaterPercent: 99.9, lowWaterPercent: 99 } });
  await writeFile(path.join(dir, 'urls.txt'), `${origin}/a.m3u8\n`);
  const child = spawn(process.execPath, [cli], { cwd: dir, windowsHide: true });
  let output = '';
  const listeners = new Set();
  child.stdout.on('data', chunk => { output += chunk; for (const listener of listeners) listener(); });
  const completed = count => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { listeners.delete(check); reject(new Error(`watch timed out: ${output}`)); }, 5000);
    const check = () => {
      if ((output.match(/"event":"job_completed"/g) ?? []).length >= count) {
        clearTimeout(timer); listeners.delete(check); resolve();
      }
    };
    listeners.add(check); check();
  });
  try {
    await completed(1);
    await writeFile(path.join(dir, 'urls.txt'), `${origin}/a.m3u8\n${origin}/b.m3u8\n`);
    await completed(2);
    assert.equal(counts['/a.m3u8'], 1);
    assert.equal(counts['/b.m3u8'], 1);
  } finally {
    const stopped = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGTERM'); await stopped;
  }
});
