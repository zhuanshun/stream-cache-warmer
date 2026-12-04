import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { environment, playlist } from './helpers.mjs';
import { startManager } from '../src/manager.mjs';

const password = 'test-password-with-enough-length';
async function login(ui) {
  const response = await fetch(`${ui.url}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
  assert.equal(response.status, 200);
  return response.headers.get('set-cookie').split(';')[0];
}
async function api(ui, cookie, route, body) {
  return fetch(`${ui.url}${route}`, { method: body === undefined ? 'GET' : 'POST', headers: { Cookie: cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
async function waitUntil(check) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) { if (await check()) return; await delay(20); }
  assert.fail('manager state did not reach expected result');
}

test('web API requires login, rejects cross-origin mutations, and supports an empty queue', async (t) => {
  const env = await environment(t, (req, res) => res.end('unused'), { urls: [] });
  const ui = await startManager(env.config, { store: env.store, password, port: 0, host: '127.0.0.1' });
  try {
    const health = await fetch(ui.url + '/healthz');
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);
    assert.equal((await fetch(`${ui.url}/api/state`)).status, 401);
    const cookie = await login(ui);
    assert.match(cookie, /^scw_session=/);
    const state = await (await api(ui, cookie, '/api/state')).json();
    assert.equal(state.stats.total, 0);
    const blocked = await fetch(`${ui.url}/api/import`, { method: 'POST', headers: { Cookie: cookie, Origin: 'https://evil.test', 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'https://cdn.test/a.m3u8' }) });
    assert.equal(blocked.status, 403);
    assert.notEqual((await fetch(`${ui.url}/..%2fconfig.json`)).status, 200);
  } finally { await ui.close(); }
});

test('web bulk import validates lines, deduplicates, downloads and never repeats completed URLs', async (t) => {
  let calls = 0;
  const env = await environment(t, (req, res) => { calls++; res.end(req.url.endsWith('.m3u8') ? playlist(`${req.url.slice(1)}.ts`) : 'abc'); }, { urls: [] });
  const ui = await startManager(env.config, { store: env.store, password, port: 0, host: '127.0.0.1' });
  try {
    const cookie = await login(ui);
    const response = await api(ui, cookie, '/api/import', { text: `\uFEFF# batch\r\n${env.origin}/a.m3u8\r\n${env.origin}/b.m3u8\r\n${env.origin}/a.m3u8\r\nnot-a-url` });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.added, 2); assert.equal(result.duplicates, 1); assert.equal(result.invalid.length, 1);
    await waitUntil(async () => (await (await api(ui, cookie, '/api/state')).json()).stats.completed === 2);
    assert.equal(calls, 4);
    await api(ui, cookie, '/api/import', { text: `${env.origin}/a.m3u8` });
    await delay(50);
    assert.equal(calls, 4);
    assert.deepEqual(await readdir(path.join(env.config.downloadDir, 'objects')), []);
    const page = await (await api(ui, cookie, '/api/tasks?search=a.m3u8&perPage=1')).json();
    assert.equal(page.total, 1); assert.equal(page.items[0].status, 'completed');
  } finally { await ui.close(); }
});

test('web batch redownload is explicit and removing jobs keeps successful history', async (t) => {
  const counts = {};
  const env = await environment(t, (req, res) => { counts[req.url] = (counts[req.url] ?? 0) + 1; res.end(req.url.endsWith('.m3u8') ? playlist(`${req.url.slice(1)}.ts`) : 'abc'); }, { urls: [] });
  const ui = await startManager(env.config, { store: env.store, password, port: 0, host: '127.0.0.1' });
  try {
    const cookie = await login(ui);
    const a = `${env.origin}/a.m3u8`, b = `${env.origin}/b.m3u8`;
    await api(ui, cookie, '/api/import', { text: `${a}\n${b}` });
    await waitUntil(() => Promise.resolve(env.store.hasJob(a) && env.store.hasJob(b)));
    assert.equal((await api(ui, cookie, '/api/redownload', { urls: [b] })).status, 200);
    await waitUntil(() => Promise.resolve(counts['/b.m3u8.ts'] === 2 && env.store.hasJob(b)));
    assert.equal(counts['/a.m3u8'], 1);
    await api(ui, cookie, '/api/remove', { urls: [a, b] });
    assert.equal((await (await api(ui, cookie, '/api/tasks')).json()).total, 0);
    assert.equal(env.store.hasJob(a), true);
  } finally { await ui.close(); }
});

test('web domain replacement affects only selected tasks and preserves signatures and nested addresses', async (t) => {
  const received = [];
  const env = await environment(t, (req, res) => { received.push(req.url); res.end(req.url.startsWith('/a.m3u8') ? playlist('https://old.invalid/a.ts?token=a%2Fb') : 'abc'); }, { urls: [] });
  await env.store.writeManagerState({ paused: true, urls: ['https://old.invalid/a.m3u8?sign=x%2Fy', 'https://old.invalid/b.m3u8'], hiddenUrls: [], taskRules: {}, settings: {} });
  const ui = await startManager(env.config, { store: env.store, password, port: 0, host: '127.0.0.1' });
  try {
    const cookie = await login(ui);
    const changed = await api(ui, cookie, '/api/domains', { urls: ['https://old.invalid/a.m3u8?sign=x%2Fy'], from: 'old.invalid', to: env.origin, includeSegments: true });
    assert.equal(changed.status, 200, await changed.clone().text());
    const tasks = await (await api(ui, cookie, '/api/tasks')).json();
    assert.ok(tasks.items.some(item => item.url === `${env.origin}/a.m3u8?sign=x%2Fy`));
    assert.ok(tasks.items.some(item => item.url === 'https://old.invalid/b.m3u8'));
    await api(ui, cookie, '/api/remove', { urls: ['https://old.invalid/b.m3u8'] });
    await api(ui, cookie, '/api/queue', { running: true });
    await waitUntil(() => Promise.resolve(env.store.hasJob(`${env.origin}/a.m3u8?sign=x%2Fy`)));
    assert.deepEqual(received, ['/a.m3u8?sign=x%2Fy', '/a.ts?token=a%2Fb']);
  } finally { await ui.close(); }
});

test('web settings persist and pause stops all partial downloads before responding', async (t) => {
  let downloading;
  const started = new Promise(resolve => { downloading = resolve; });
  const env = await environment(t, (req, res) => {
    if (req.url.endsWith('.m3u8')) res.end(playlist('a.ts'));
    else { res.write('partial'); downloading(); }
  }, { urls: [] });
  const ui = await startManager(env.config, { store: env.store, password, port: 0, host: '127.0.0.1' });
  try {
    const cookie = await login(ui);
    assert.equal((await api(ui, cookie, '/api/settings', { maxBytesPerSecond: 1048576, concurrency: 2, deleteAfterDownload: true })).status, 200);
    assert.equal((await api(ui, cookie, '/api/settings', { concurrency: 0 })).status, 400);
    await api(ui, cookie, '/api/import', { text: `${env.origin}/master.m3u8` });
    await started;
    assert.equal((await api(ui, cookie, '/api/queue', { running: false })).status, 200);
    assert.deepEqual(await readdir(path.join(env.config.downloadDir, 'partials')), []);
    const state = await (await api(ui, cookie, '/api/state')).json();
    assert.equal(state.running, false); assert.equal(state.settings.maxBytesPerSecond, 1048576);
    const persisted = JSON.parse(await readFile(path.join(env.config.downloadDir, 'manager.json'), 'utf8'));
    assert.equal(persisted.paused, true); assert.equal(persisted.settings.concurrency, 2);
  } finally { await ui.close(); }
});

test('the manager starts again after saving network and disk settings', async (t) => {
  const env = await environment(t, (req, res) => res.end('unused'), { urls: [] });
  const first = await startManager(env.config, { store: env.store, password, port: 0, host: '127.0.0.1' });
  const cookie = await login(first);
  await api(first, cookie, '/api/settings', { maxBytesPerSecond: 2097152, concurrency: 3, disk: { minFreeBytes: 0, maxCacheBytes: 1073741824, highWaterPercent: 90, lowWaterPercent: 80 } });
  await first.close();
  const second = await startManager(env.config, { store: env.store, password, port: 0, host: '127.0.0.1' });
  try {
    const nextCookie = await login(second);
    const state = await (await api(second, nextCookie, '/api/state')).json();
    assert.equal(state.settings.maxBytesPerSecond, 2097152);
    assert.equal(state.settings.disk.highWaterPercent, 90);
  } finally { await second.close(); }
});
