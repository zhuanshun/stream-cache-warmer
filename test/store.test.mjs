import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, readdir, rename, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CacheStore, DiskPressureError } from '../src/store.mjs';
import { DEFAULT_DISK } from '../src/config.mjs';

async function fixture(t, overrides = {}) {
  const parent = await mkdtemp(path.join(tmpdir(), 'warmer-store-'));
  const root = path.join(parent, 'downloads');
  const options = { ...DEFAULT_DISK, minFreeBytes: 0, ...overrides };
  const services = { diskInfo: async () => ({ total: 1000000, free: 1000000 }) };
  const store = await CacheStore.open(root, options, services);
  t.after(async () => { await store.close(); await rm(parent, { recursive: true, force: true }); });
  return { parent, root, store, options, services };
}

test('downloaded files are removed while durable history survives a restart', async (t) => {
  const { root, store, options, services } = await fixture(t);
  const handle = await store.begin('https://cdn.test/a.ts?token=1');
  await store.write(handle, Buffer.from('abcdef'));
  await store.commit(handle, { remember: true, deleteAfterDownload: true });
  assert.equal(store.hasResource('https://cdn.test/a.ts?token=1'), true);
  assert.equal(store.hasResource('https://cdn.test/a.ts?token=2'), false);
  assert.deepEqual(await readdir(path.join(root, 'objects')), []);
  assert.deepEqual(await readdir(path.join(root, 'partials')), []);
  await store.rememberJob('https://cdn.test/list.m3u8');
  await store.close();
  const reopened = await CacheStore.open(root, options, services);
  try {
    assert.equal(reopened.hasResource('https://cdn.test/a.ts?token=1'), true);
    assert.equal(reopened.hasJob('https://cdn.test/list.m3u8'), true);
  } finally { await reopened.close(); }
});

test('cache quota evicts the oldest managed file and leaves unrelated files alone', async (t) => {
  const { root, store } = await fixture(t, { maxCacheBytes: 12 });
  const a = await store.begin('https://cdn.test/a.ts');
  await store.write(a, Buffer.from('12345678'));
  const oldPath = await store.commit(a, { remember: false, deleteAfterDownload: false });
  await writeFile(path.join(root, 'objects', 'important.txt'), 'keep me');
  const b = await store.begin('https://cdn.test/b.ts');
  await store.write(b, Buffer.from('abcdef'));
  const newPath = await store.commit(b, { remember: false, deleteAfterDownload: false });
  await assert.rejects(readFile(oldPath), { code: 'ENOENT' });
  assert.equal(await readFile(newPath, 'utf8'), 'abcdef');
  assert.equal(await readFile(path.join(root, 'objects', 'important.txt'), 'utf8'), 'keep me');
});

test('insufficient free space blocks a write without deleting unknown data', async (t) => {
  const { store } = await fixture(t, { minFreeBytes: 999999 });
  const h = await store.begin('https://cdn.test/a.ts');
  await assert.rejects(store.write(h, Buffer.alloc(10)), DiskPressureError);
  await store.abort(h);
});

test('management metadata can save a pause while media downloads are blocked by disk policy', async (t) => {
  const { root, store } = await fixture(t);
  store.diskInfo = async () => ({ total: 100 * 1024 ** 2, free: 4 * 1024 ** 2 });
  await store.writeManagerState({ paused: true });
  assert.equal(JSON.parse(await readFile(path.join(root, 'manager.json'), 'utf8')).paused, true);
  const handle = await store.begin('https://cdn.test/blocked.ts');
  await assert.rejects(store.write(handle, Buffer.alloc(1024)), DiskPressureError);
  await store.abort(handle);
});

test('atomic replacement publishes only complete files; abort removes partials', async (t) => {
  const { root, store } = await fixture(t);
  const h = await store.begin('https://cdn.test/a.ts');
  await store.write(h, Buffer.from('partial'));
  assert.deepEqual(await readdir(path.join(root, 'objects')), []);
  await store.abort(h);
  assert.deepEqual(await readdir(path.join(root, 'partials')), []);
  for (const content of ['first', 'replacement']) {
    const next = await store.begin('https://cdn.test/a.ts');
    await store.write(next, Buffer.from(content));
    const file = await store.commit(next, { remember: false, deleteAfterDownload: false });
    assert.equal(await readFile(file, 'utf8'), content);
  }
});

test('a second live instance cannot use the same directory', async (t) => {
  const { root, options, services } = await fixture(t);
  await assert.rejects(CacheStore.open(root, options, services), /占用|运行|锁/);
});

test('an unmarked nonempty directory is never adopted or cleaned', async (t) => {
  const parent = await mkdtemp(path.join(tmpdir(), 'warmer-userdata-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  await writeFile(path.join(parent, 'user.txt'), 'keep');
  await assert.rejects(CacheStore.open(parent, DEFAULT_DISK), /空目录|标识/);
  assert.equal(await readFile(path.join(parent, 'user.txt'), 'utf8'), 'keep');
});

test('cleanup refuses a replaced managed directory that points outside the root', async (t) => {
  const { parent, root, store } = await fixture(t);
  const outside = path.join(parent, 'outside');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(outside);
  await writeFile(path.join(outside, 'precious.txt'), 'keep');
  await rename(path.join(root, 'objects'), path.join(root, 'objects-backup'));
  try {
    await symlink(outside, path.join(root, 'objects'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
    t.skip('当前 Windows 沙箱不允许创建符号链接/junction，需在 Linux 或有权限环境验证');
    return;
  }
  await assert.rejects(store.cleanup(), /符号链接|目录/);
  assert.equal(await readFile(path.join(outside, 'precious.txt'), 'utf8'), 'keep');
});

test('saved job manifests survive restart and completed jobs do not need the manifest', async (t) => {
  const { root, store, options, services } = await fixture(t);
  const url = 'https://cdn.test/list.m3u8';
  const manifest = { url, resources: [{ url: 'https://cdn.test/a.ts', kind: 'segment' }], warnings: [] };
  await store.saveJob(url, manifest);
  await store.close();
  const reopened = await CacheStore.open(root, options, services);
  try {
    assert.deepEqual(await reopened.loadJob(url), manifest);
    await reopened.rememberJob(url);
    assert.equal(await reopened.loadJob(url), null);
  } finally { await reopened.close(); }
});
