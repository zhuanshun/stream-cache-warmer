import test from 'node:test';
import assert from 'node:assert/strict';
import { environment } from './helpers.mjs';
import { startManager } from '../src/manager.mjs';

const password = 'groups-test-password-long';
async function setup(t) {
  const env = await environment(t, (req, res) => res.end('unused'), { urls: [] });
  await env.store.writeManagerState({ paused: true, urls: [], hiddenUrls: [], taskRules: {}, settings: {} });
  const ui = await startManager(env.config, { store: env.store, password, port: 0, host: '127.0.0.1' });
  const response = await fetch(ui.url + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
  const cookie = response.headers.get('set-cookie').split(';')[0];
  const api = async (route, body) => {
    const result = await fetch(ui.url + route, { method: body === undefined ? 'GET' : 'POST', headers: { Cookie: cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: result.status, data: await result.json() };
  };
  return { ...env, ui, api };
}

test('import can replace domains and assign a new group before any download is scheduled', async (t) => {
  const f = await setup(t);
  try {
    const result = await f.api('/api/import', { text: 'https://old.test/a/master.m3u8?sig=a%2Fb\nhttps://old.test/b/master.m3u8', newGroupName: '第一批 · 影视资源', domain: { from: 'old.test', to: 'https://cdn.test', includeSegments: true } });
    assert.equal(result.status, 200);
    assert.equal(result.data.added, 2);
    const state = (await f.api('/api/state')).data;
    assert.equal(state.groups[0].name, '第一批 · 影视资源');
    assert.equal(state.groups[0].count, 2);
    const tasks = (await f.api('/api/tasks?group=' + state.groups[0].id)).data;
    assert.equal(tasks.total, 2);
    assert.equal(tasks.items[0].url, 'https://cdn.test/a/master.m3u8?sig=a%2Fb');
    assert.deepEqual(tasks.items[0].domainRules, [{ from: 'old.test', to: 'https://cdn.test' }]);
  } finally { await f.ui.close(); }
});

test('groups support bulk moves, renaming and both deletion modes without clearing successful history', async (t) => {
  const f = await setup(t);
  try {
    const a = (await f.api('/api/groups/create', { name: '活动 A' })).data;
    const b = (await f.api('/api/groups/create', { name: '活动 B' })).data;
    await f.api('/api/import', { text: 'https://cdn.test/1.m3u8\nhttps://cdn.test/2.m3u8\nhttps://cdn.test/3.m3u8', groupId: a.id });
    const moved = await f.api('/api/groups/move', { urls: ['https://cdn.test/1.m3u8', 'https://cdn.test/2.m3u8'], groupId: b.id });
    assert.equal(moved.status, 200);
    assert.equal((await f.api('/api/tasks?group=' + b.id)).data.total, 2);
    await f.api('/api/groups/rename', { id: b.id, name: '已整理资源' });
    assert.ok((await f.api('/api/state')).data.groups.some(group => group.name === '已整理资源'));
    await f.store.rememberJob('https://cdn.test/1.m3u8');
    await f.api('/api/groups/delete', { id: a.id, removeTasks: false });
    assert.equal((await f.api('/api/tasks?group=ungrouped')).data.total, 1);
    await f.api('/api/groups/delete', { id: b.id, removeTasks: true });
    assert.equal((await f.api('/api/tasks')).data.total, 1);
    assert.equal(f.store.hasJob('https://cdn.test/1.m3u8'), true);
  } finally { await f.ui.close(); }
});

test('a thousand-task group supports 200 rows per page and selecting every filtered task', async (t) => {
  const f = await setup(t);
  try {
    const group = (await f.api('/api/groups/create', { name: '千条批次' })).data;
    const urls = Array.from({ length: 1000 }, (_, i) => 'https://cdn.test/item-' + String(i).padStart(4, '0') + '/master.m3u8');
    await f.api('/api/import', { text: urls.join('\n'), groupId: group.id });
    const page = (await f.api('/api/tasks?group=' + group.id + '&perPage=200&page=3')).data;
    assert.equal(page.items.length, 200);
    assert.equal(page.items[0].url, 'https://cdn.test/item-0400/master.m3u8');
    assert.equal(page.total, 1000);
    const all = (await f.api('/api/task-urls?group=' + group.id)).data;
    assert.equal(all.urls.length, 1000);
    const changed = await f.api('/api/domains', { urls: all.urls, from: 'cdn.test', to: 'https://new.test', includeSegments: true });
    assert.equal(changed.status, 200);
    assert.equal((await f.api('/api/tasks?group=' + group.id)).data.total, 1000);
    assert.equal((await f.api('/api/tasks?group=' + group.id)).data.items[0].url, 'https://new.test/item-0000/master.m3u8');
  } finally { await f.ui.close(); }
});
