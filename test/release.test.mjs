import test from 'node:test';
import assert from 'node:assert/strict';
import { environment } from './helpers.mjs';
import { startManager } from '../src/manager.mjs';

async function setup(t, overrides = {}) {
  const env = await environment(t, (req, res) => res.end('unused'), { urls: [], ...overrides });
  await env.store.writeManagerState({ paused: true, urls: [], hiddenUrls: [], taskRules: {}, settings: {} });
  const password = 'release-regression-password';
  const ui = await startManager(env.config, { store: env.store, password, port: 0, host: '127.0.0.1' });
  const login = await fetch(ui.url + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const api = async (route, body) => {
    const result = await fetch(ui.url + route, { method: body === undefined ? 'GET' : 'POST', headers: { Cookie: cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: result.status, data: await result.json() };
  };
  return { ...env, ui, api };
}

test('missing or unknown group IDs cannot delete ungrouped tasks', async (t) => {
  const f = await setup(t);
  try {
    await f.api('/api/import', { text: 'https://cdn.test/a.m3u8\nhttps://cdn.test/b.m3u8' });
    for (const id of [undefined, '', 'not-a-group']) {
      assert.equal((await f.api('/api/groups/delete', { id, removeTasks: true })).status, 400);
      assert.equal((await f.api('/api/tasks')).data.total, 2);
    }
  } finally { await f.ui.close(); }
});

test('domain replacement rejects destination collisions without changing either task', async (t) => {
  const f = await setup(t);
  try {
    await f.api('/api/import', { text: 'https://a.test/movie.m3u8\nhttps://b.test/movie.m3u8' });
    const result = await f.api('/api/domains', { urls: ['https://a.test/movie.m3u8'], from: 'a.test', to: 'https://b.test', includeSegments: true });
    assert.equal(result.status, 400);
    const tasks = (await f.api('/api/tasks')).data.items;
    assert.equal(tasks.length, 2);
    assert.deepEqual(tasks.find(item => item.url === 'https://b.test/movie.m3u8').domainRules, []);
  } finally { await f.ui.close(); }
});

test('global and task domain rules use canonical URLs and reject combined cycles atomically', async (t) => {
  const f = await setup(t, { domainRules: [{ from: 'a.test', to: 'https://b.test' }, { from: 'c.test', to: 'https://d.test' }] });
  try {
    await f.api('/api/import', { text: 'https://a.test/one.m3u8' });
    assert.equal((await f.api('/api/domains', { urls: ['https://b.test/one.m3u8'], from: 'b.test', to: 'https://a.test' })).status, 400);
    assert.equal((await f.api('/api/tasks')).data.items[0].url, 'https://b.test/one.m3u8');
    const imported = await f.api('/api/import', { text: 'https://source.test/two.m3u8', newGroupName: '映射分组', domain: { from: 'source.test', to: 'https://c.test', includeSegments: true } });
    assert.equal(imported.status, 200);
    const task = (await f.api('/api/tasks?group=' + imported.data.groupId)).data.items[0];
    assert.equal(task.url, 'https://d.test/two.m3u8');
    assert.deepEqual(task.domainRules, [{ from: 'source.test', to: 'https://c.test' }]);
  } finally { await f.ui.close(); }
});

test('failed management saves do not apply imports, removals, settings or redownload intents', async (t) => {
  const f = await setup(t);
  const actualWrite = f.store.writeManagerState.bind(f.store);
  try {
    const url = 'https://cdn.test/completed.m3u8';
    await f.api('/api/import', { text: url });
    await f.store.rememberJob(url);
    f.store.writeManagerState = async () => { throw new Error('simulated disk-full'); };
    for (const [route, payload] of [
      ['/api/import', { text: 'https://cdn.test/should-not-start.m3u8' }],
      ['/api/remove', { urls: [url] }],
      ['/api/redownload', { urls: [url] }],
      ['/api/settings', { concurrency: 2 }],
      ['/api/groups/create', { name: 'should-not-persist' }],
    ]) {
      assert.equal((await f.api(route, payload)).status, 400, route);
      const tasks = (await f.api('/api/tasks')).data;
      assert.equal(tasks.total, 1, route);
      assert.equal(tasks.items[0].status, 'completed', route);
      assert.equal((await f.api('/api/state')).data.settings.concurrency, 4, route);
      assert.equal((await f.api('/api/state')).data.groups.length, 0, route);
    }
  } finally { f.store.writeManagerState = actualWrite; await f.ui.close(); }
});
