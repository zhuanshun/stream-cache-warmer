import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import { normalizeRules, rewriteUrl } from './domains.mjs';

export const DEFAULT_DISK = Object.freeze({
  highWaterPercent: 85, lowWaterPercent: 75, minFreeBytes: 5 * 1024 ** 3,
  maxCacheBytes: 20 * 1024 ** 3, checkIntervalSeconds: 30, retrySeconds: 30,
});

const DEFAULTS = {
  urls: [], urlFile: './urls.txt', downloadDir: './downloads', deleteAfterDownload: true,
  intervalSeconds: 30, taskConcurrency: 4, concurrency: 4, maxBytesPerSecond: 5 * 1024 ** 2,
  requestTimeoutSeconds: 30, maxDownloadSeconds: 3600, retries: 3, retryBaseSeconds: 2,
  maxFileBytes: 1024 ** 3, maxPlaylistBytes: 2 * 1024 ** 2,
  maxResourcesPerRound: 100000, maxPlaylistDepth: 8,
  headers: {}, credentialHosts: [], allowedHosts: [], domainRules: [], disk: DEFAULT_DISK,
};

function object(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} 必须是对象`);
}

function number(value, name, min, max, integer = false) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isSafeInteger(value))) {
    throw new Error(`${name} 必须是 ${min} 到 ${max} 之间的${integer ? '整数' : '数字'}`);
  }
}

export function httpUrl(input) {
  if (typeof input !== 'string' || !input.trim()) throw new Error('URL 必须是非空字符串');
  let url;
  try { url = new URL(input.trim()); } catch { throw new Error('URL 格式无效'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('只允许不含用户名密码的 HTTP(S) URL，请使用 headers 配置认证');
  }
  url.hash = '';
  return url.href;
}

export async function loadConfig(filename) {
  const configPath = path.resolve(filename);
  const input = JSON.parse((await readFile(configPath, 'utf8')).replace(/^\uFEFF/, ''));
  object(input, '配置');
  for (const key of Object.keys(input)) if (!(key in DEFAULTS)) throw new Error(`未知配置项：${key}`);
  if (input.disk !== undefined) object(input.disk, 'disk');
  for (const key of Object.keys(input.disk ?? {})) if (!(key in DEFAULT_DISK)) throw new Error(`未知配置项：disk.${key}`);
  const config = { ...DEFAULTS, ...input, disk: { ...DEFAULT_DISK, ...input.disk } };
  number(config.intervalSeconds, 'intervalSeconds', 1, 86400);
  number(config.concurrency, 'concurrency', 1, 64, true);
  number(config.taskConcurrency, 'taskConcurrency', 1, 64, true);
  number(config.maxBytesPerSecond, 'maxBytesPerSecond', 0, Number.MAX_SAFE_INTEGER, true);
  number(config.requestTimeoutSeconds, 'requestTimeoutSeconds', 0.05, 3600);
  number(config.maxDownloadSeconds, 'maxDownloadSeconds', 1, 86400);
  number(config.retries, 'retries', 0, 20, true);
  number(config.retryBaseSeconds, 'retryBaseSeconds', 0, 300);
  number(config.maxFileBytes, 'maxFileBytes', 1, Number.MAX_SAFE_INTEGER, true);
  number(config.maxPlaylistBytes, 'maxPlaylistBytes', 1, 64 * 1024 ** 2, true);
  number(config.maxResourcesPerRound, 'maxResourcesPerRound', 1, 1000000, true);
  number(config.maxPlaylistDepth, 'maxPlaylistDepth', 1, 32, true);
  const disk = config.disk;
  number(disk.highWaterPercent, 'disk.highWaterPercent', 1, 99.9);
  number(disk.lowWaterPercent, 'disk.lowWaterPercent', 0, disk.highWaterPercent - 0.01);
  number(disk.minFreeBytes, 'disk.minFreeBytes', 0, Number.MAX_SAFE_INTEGER, true);
  number(disk.maxCacheBytes, 'disk.maxCacheBytes', 1, Number.MAX_SAFE_INTEGER, true);
  number(disk.checkIntervalSeconds, 'disk.checkIntervalSeconds', 1, 3600);
  number(disk.retrySeconds, 'disk.retrySeconds', 1, 3600);
  if (typeof config.deleteAfterDownload !== 'boolean') throw new Error('deleteAfterDownload 必须是布尔值');
  if (!Array.isArray(config.urls)) throw new Error('urls 必须是数组');
  config.urls = config.urls.map(httpUrl);
  config.domainRules = normalizeRules(config.domainRules);
  for (const key of ['allowedHosts', 'credentialHosts']) {
    if (!Array.isArray(config[key])) throw new Error(`${key} 必须是域名数组`);
    config[key] = config[key].map(host => {
      if (typeof host !== 'string' || !host || /[\s/@?#]/.test(host)) throw new Error(`${key} 包含无效域名`);
      const lower = host.toLowerCase();
      try { if (new URL(`https://${lower}`).host !== lower) throw new Error(); }
      catch { throw new Error(`${key} 包含无效域名`); }
      return lower;
    });
  }
  object(config.headers, 'headers');
  const forbidden = new Set(['range', 'host', 'connection', 'content-length', 'cache-control', 'pragma', 'if-none-match', 'if-modified-since', 'accept-encoding']);
  for (const [name, value] of Object.entries(config.headers)) {
    validateHeaderName(name);
    if (typeof value !== 'string') throw new Error('请求头的值必须是字符串');
    validateHeaderValue(name, value);
    if (forbidden.has(name.toLowerCase())) throw new Error(`不允许覆盖请求头 ${name}，需要完整 GET 并使用正常 CDN 缓存`);
  }
  const base = path.dirname(configPath);
  if (typeof config.downloadDir !== 'string' || !config.downloadDir.trim()) throw new Error('downloadDir 必须是非空路径');
  if (config.urlFile !== null && (typeof config.urlFile !== 'string' || !config.urlFile.trim())) throw new Error('urlFile 必须是路径或 null');
  config.downloadDir = path.resolve(base, config.downloadDir);
  config.urlFile = config.urlFile === null ? null : path.resolve(base, config.urlFile);
  return config;
}

export async function loadTargets(config, { allowEmpty = false } = {}) {
  const targets = [...config.urls];
  if (config.urlFile) {
    const text = (await readFile(config.urlFile, 'utf8')).replace(/^\uFEFF/, '');
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      const value = line.trim();
      if (!value || value.startsWith('#')) continue;
      try { targets.push(httpUrl(value)); }
      catch { throw new Error(`URL 文件第 ${index + 1} 行无效，请填写完整 HTTP(S) URL`); }
    }
  }
  const unique = [...new Set(targets.map(url => rewriteUrl(url, config.domainRules)))];
  if (!unique.length && !allowEmpty) throw new Error('未配置 URL：请在 urls 或 URL 文件中添加 M3U8 地址');
  for (const url of unique) {
    if (config.allowedHosts.length && !config.allowedHosts.includes(new URL(url).host.toLowerCase())) {
      throw new Error('入口 URL 域名不在 allowedHosts 白名单中');
    }
  }
  return unique;
}
