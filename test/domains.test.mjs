import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeRules, rewriteUrl } from '../src/domains.mjs';
import { environment, playlist } from './helpers.mjs';
import { runRound } from '../src/warmer.mjs';

test('domain replacement preserves encoded path and query while replacing scheme and port', () => {
  const rules = normalizeRules([{ from: 'old.test:8080', to: 'https://new.test:8443' }]);
  assert.equal(rewriteUrl('http://old.test:8080/a%2Fb/list.m3u8?token=a%2Fb&x=1', rules), 'https://new.test:8443/a%2Fb/list.m3u8?token=a%2Fb&x=1');
  assert.equal(rewriteUrl('https://other.test/a', rules), 'https://other.test/a');
  assert.equal(rewriteUrl('https://new.test:8443/a', rules), 'https://new.test:8443/a');
});

test('domain rules follow a chain, stay idempotent, and reject cycles or non-origin destinations', () => {
  const rules = normalizeRules([{ from: 'old.test', to: 'https://mid.test' }, { from: 'mid.test', to: 'new.test' }]);
  assert.equal(rewriteUrl('https://old.test/a.ts?s=1', rules), 'https://new.test/a.ts?s=1');
  for (const input of [
    [{ from: 'a.test', to: 'https://a.test/path' }],
    [{ from: 'a.test', to: 'file:///tmp' }],
    [{ from: 'a.test', to: 'https://user:pass@b.test' }],
    [{ from: 'a.test', to: 'https://b.test' }, { from: 'b.test', to: 'https://a.test' }],
  ]) assert.throws(() => normalizeRules(input));
});

test('per-task rules rewrite absolute playlists and segments before durable deduplication', async (t) => {
  const received = [];
  const env = await environment(t, (req, res) => {
    received.push(req.url);
    res.end(req.url === '/master.m3u8' ? playlist('https://old.invalid/media.ts?sign=a%2Fb') : 'segment');
  });
  const target = `${env.origin}/master.m3u8`;
  // A prior successful origin URL must not suppress warming the new CDN URL.
  const prior = await env.store.begin('https://old.invalid/media.ts?sign=a%2Fb');
  await env.store.write(prior, Buffer.from('old'));
  await env.store.commit(prior);
  const report = await runRound(env.config, env.store, { taskRules: { [target]: [{ from: 'old.invalid', to: env.origin }] } });
  assert.equal(report.completedJobs, 1);
  assert.deepEqual(received, ['/master.m3u8', '/media.ts?sign=a%2Fb']);
  assert.equal(env.store.hasResource(`${env.origin}/media.ts?sign=a%2Fb`), true);
});
