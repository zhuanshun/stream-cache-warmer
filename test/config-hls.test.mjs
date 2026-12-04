import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig, loadTargets } from '../src/config.mjs';
import { parsePlaylist } from '../src/hls.mjs';

test('configuration resolves paths next to the config and reads a BOM/CRLF URL list', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'warmer-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'config.json'), JSON.stringify({ urlFile: './list.txt', urls: ['https://cdn.test/a.m3u8'] }));
  await writeFile(path.join(dir, 'list.txt'), '\uFEFF# comment\r\nhttps://cdn.test/b.m3u8?token=a%2Fb\r\nhttps://cdn.test/a.m3u8\r\n');
  const config = await loadConfig(path.join(dir, 'config.json'));
  assert.equal(config.downloadDir, path.join(dir, 'downloads'));
  assert.equal(config.concurrency, 4);
  assert.deepEqual(await loadTargets(config), ['https://cdn.test/a.m3u8', 'https://cdn.test/b.m3u8?token=a%2Fb']);
});

test('invalid settings, headers and non-HTTP URLs are rejected before downloading', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'warmer-invalid-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const input of [
    { concurrency: 0 }, { concurency: 4 }, { maxBytesPerSecond: -1 },
    { disk: { highWaterPercent: 75, lowWaterPercent: 85 } },
    { disk: { minFreeBytes: -1 } }, { urls: ['file:///etc/passwd'] },
    { headers: { Range: 'bytes=0-1' } }, { headers: { 'Cache-Control': 'no-cache' } },
    { headers: { Cookie: 'abc\r\nx: y' } }, { intervalSeconds: '30' },
  ]) {
    const file = path.join(dir, 'config.json');
    await writeFile(file, JSON.stringify(input));
    await assert.rejects(loadConfig(file), undefined, JSON.stringify(input));
  }
});

test('discovers every variant, independent audio, subtitles and session keys', () => {
  const p = parsePlaylist(`#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English, Main",URI="audio?id=1"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="中文",URI="sub.m3u8"
#EXT-X-SESSION-KEY:METHOD=AES-128,URI="key.bin?k=1"
#EXT-X-STREAM-INF:BANDWIDTH=100,CODECS="a,b"
low/list.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=200
//cdn.test/high.m3u8?sign=abc
#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=10,URI="iframe.m3u8"
`, 'https://cdn.test/video/master.m3u8?auth=secret');
  assert.deepEqual(p.playlists, [
    'https://cdn.test/video/audio?id=1', 'https://cdn.test/video/sub.m3u8',
    'https://cdn.test/video/low/list.m3u8', 'https://cdn.test/high.m3u8?sign=abc',
    'https://cdn.test/video/iframe.m3u8',
  ]);
  assert.deepEqual(p.resources, [{ url: 'https://cdn.test/video/key.bin?k=1', kind: 'key' }]);
});

test('BYTERANGE resources use one full-file GET, including init maps and relative segments', () => {
  const p = parsePlaylist(`\uFEFF#EXTM3U
#EXT-X-MAP:URI="movie.mp4",BYTERANGE="100@0"
#EXT-X-KEY:METHOD=AES-128,URI="../key?a=1&b=2"
#EXT-X-BYTERANGE:50@100
movie.mp4
#EXT-X-BYTERANGE:50
movie.mp4
../../seg.ts?x=%2F
#EXT-X-ENDLIST
`, 'https://cdn.test/a/b/list.m3u8');
  assert.deepEqual(p.resources, [
    { url: 'https://cdn.test/a/b/movie.mp4', kind: 'init' },
    { url: 'https://cdn.test/a/key?a=1&b=2', kind: 'key' },
    { url: 'https://cdn.test/seg.ts?x=%2F', kind: 'segment' },
  ]);
  assert.equal(p.endList, true);
});

test('invalid playlists fail clearly and unsupported key schemes generate a warning', () => {
  for (const text of ['<html>error</html>', '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1', '#EXTM3U\n{$host}/a.ts']) {
    assert.throws(() => parsePlaylist(text, 'https://cdn.test/list.m3u8'));
  }
  const p = parsePlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://asset"\na.ts\n#EXT-X-ENDLIST', 'https://cdn.test/list.m3u8');
  assert.equal(p.resources.length, 1);
  assert.equal(p.warnings.length, 1);
});
