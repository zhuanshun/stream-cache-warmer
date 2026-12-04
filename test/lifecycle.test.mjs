import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { environment, playlist } from './helpers.mjs';
import { runRound } from '../src/warmer.mjs';

test('cancellation waits for every download worker to remove its partial file', async (t) => {
  let started = 0;
  let ready;
  const connected = new Promise(resolve => { ready = resolve; });
  const env = await environment(t, (req, res) => {
    if (req.url.endsWith('.m3u8')) { res.end(playlist('1.ts', '2.ts')); return; }
    res.writeHead(200); res.write('partial');
    if (++started === 2) ready();
  }, { concurrency: 2, requestTimeoutSeconds: 1 });
  const realAbort = env.store.abort.bind(env.store);
  let aborts = 0;
  env.store.abort = async handle => {
    if (++aborts === 1) await delay(100);
    return realAbort(handle);
  };
  const controller = new AbortController();
  const round = runRound(env.config, env.store, { signal: controller.signal });
  await connected;
  controller.abort();
  await assert.rejects(round);
  const remaining = await readdir(path.join(env.config.downloadDir, 'partials'));
  await delay(120);
  assert.deepEqual(remaining, []);
});
