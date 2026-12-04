import test from 'node:test';
import assert from 'node:assert/strict';
import { environment } from './helpers.mjs';
import { startManager } from '../src/manager.mjs';
import { inspectImport } from '../src/web/import-policy.js';

test('import inspection counts complete CRLF lines and UTF-8 bytes without altering input', () => {
  const input = '\uFEFFhttps://a.test/你\r\n# 注释\r\nhttps://b.test/x\r\n';
  const result = inspectImport(input);
  assert.equal(result.count, 2);
  assert.equal(result.bytes, 51);
  assert.equal(result.first, 'https://a.test/你');
  assert.equal(result.error, null);
});

test('exactly 100000 URL lines with a final newline are accepted and an additional line is rejected', () => {
  const input = 'https://cdn.test/a.m3u8\n'.repeat(100000);
  assert.equal(inspectImport(input).error, null);
  assert.equal(inspectImport(input).count, 100000);
  assert.match(inspectImport(input + 'https://cdn.test/b.m3u8\n').error, /100000 行/);
});

test('the import size limit uses UTF-8 bytes and reports an explicit error', () => {
  assert.match(inspectImport('你'.repeat(4 * 1024 ** 2)).error, /10 MiB/);
});

async function workspace(t) {
  const env = await environment(t, (req, res) => res.end('unused'), { urls: [] });
  await env.store.writeManagerState({ paused: true, urls: [], settings: {} });
  const password = 'large-import-test-password';
  const ui = await startManager(env.config, { store: env.store, password, host: '127.0.0.1', port: 0 });
  const response = await fetch(ui.url + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
  const cookie = response.headers.get('set-cookie').split(';')[0];
  const api = (route, payload) => fetch(ui.url + route, { method: payload === undefined ? 'GET' : 'POST', headers: { Cookie: cookie, ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
  return { ...env, ui, api };
}

test('bulk import accepts more than 20000 URLs and a payload larger than 2 MiB without losing the last URL', async (t) => {
  const f = await workspace(t);
  try {
    const urls = Array.from({ length: 25000 }, (_, index) => `https://cdn.example.test/${'a'.repeat(90)}/video-${index}/index.m3u8`);
    const response = await f.api('/api/import', { text: urls.join('\n'), newGroupName: '大批量导入' });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal((await response.json()).added, 25000);
    const list = await (await f.api('/api/task-urls')).json();
    assert.equal(list.total, 25000);
    assert.equal(list.urls.at(-1), urls.at(-1));
  } finally { await f.ui.close(); }
});

test('an import beyond the text size limit returns an explicit error without changing the queue', async (t) => {
  const f = await workspace(t);
  try {
    const response = await f.api('/api/import', { text: 'https://cdn.example.test/' + 'a'.repeat(10 * 1024 ** 2) });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /10 MiB/);
    assert.equal((await (await f.api('/api/tasks')).json()).total, 0);
  } finally { await f.ui.close(); }
});
