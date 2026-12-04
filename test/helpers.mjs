import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig } from '../src/config.mjs';
import { CacheStore } from '../src/store.mjs';

export async function serve(t, handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

export async function environment(t, handler, overrides = {}) {
  const origin = await serve(t, handler);
  const dir = await mkdtemp(path.join(tmpdir(), 'warmer-http-'));
  const file = path.join(dir, 'config.json');
  await writeFile(file, JSON.stringify({
    urls: [`${origin}/master.m3u8`], urlFile: null, maxBytesPerSecond: 0,
    retries: 0, retryBaseSeconds: 0, requestTimeoutSeconds: 0.2, maxDownloadSeconds: 10,
    ...overrides, disk: { minFreeBytes: 0, highWaterPercent: 99.9, lowWaterPercent: 99, ...overrides.disk },
  }));
  const config = await loadConfig(file);
  const store = await CacheStore.open(config.downloadDir, config.disk);
  t.after(async () => { await store.close(); await rm(dir, { recursive: true, force: true }); });
  return { origin, dir, file, config, store };
}

export const playlist = (...urls) => `#EXTM3U\n${urls.map(url => `#EXTINF:5,\n${url}`).join('\n')}\n#EXT-X-ENDLIST\n`;
