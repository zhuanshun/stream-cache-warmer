import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { CacheStore } from './store.mjs';
import { Coordinator } from './coordinator.mjs';
import { errorText } from './util.mjs';

const hash = value => createHash('sha256').update(value).digest();
const MAX_BODY = 16 * 1024 ** 2;
const assets = new Map([['/', ['index.html', 'text/html']], ['/app.js', ['app.js', 'text/javascript']], ['/query-state.js', ['query-state.js', 'text/javascript']], ['/import-policy.js', ['import-policy.js', 'text/javascript']], ['/styles.css', ['styles.css', 'text/css']], ['/workspace.css', ['workspace.css', 'text/css']]]);

async function body(req, limit = MAX_BODY) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) throw Object.assign(new Error('需要 application/json 请求'), { status: 415 });
  const chunks = []; let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > limit) throw Object.assign(new Error(limit === MAX_BODY ? '请求内容不能超过 16 MiB' : '请求内容过大'), { status: 413 });
    chunks.push(chunk);
  }
  try { const result = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error(); return result; }
  catch { throw new Error('JSON 格式无效'); }
}

export function validateManagerOptions({ password = process.env.WARMER_UI_PASSWORD, port = Number(process.env.WARMER_UI_PORT ?? 8787) } = {}) {
  if (typeof password !== 'string' || password.length < 12) throw new Error('请先设置至少 12 位的 WARMER_UI_PASSWORD，或使用 install.sh 自动生成');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('网页端口无效');
}

export async function startManager(config, { store: suppliedStore, password = process.env.WARMER_UI_PASSWORD, host = process.env.WARMER_UI_HOST ?? '127.0.0.1', port = Number(process.env.WARMER_UI_PORT ?? 8787), log = () => {} } = {}) {
  validateManagerOptions({ password, port });
  const passwordHash = hash(password);
  const store = suppliedStore ?? await CacheStore.open(config.downloadDir, config.disk, { log });
  const coordinator = new Coordinator(config, store, log);
  try { await coordinator.initialize(); } catch (error) { if (!suppliedStore) await store.close(); throw error; }
  const sessions = new Map(), attempts = new Map();
  function authenticated(req) {
    const cookie = (req.headers.cookie ?? '').split(';').map(item => item.trim()).find(item => item.startsWith('scw_session='));
    const token = cookie?.slice('scw_session='.length);
    const until = sessions.get(token);
    if (!until || until < Date.now()) { if (token) sessions.delete(token); return false; }
    return true;
  }
  const server = createServer(async (req, res) => {
    const send = (status, result) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(result)); };
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/healthz') { send(200, { ok: true, service: 'stream-cache-warmer' }); return; }
      if (req.method === 'GET' && assets.has(url.pathname)) {
        const [file, type] = assets.get(url.pathname);
        const content = await readFile(new URL(`./web/${file}`, import.meta.url));
        res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` });
        res.end(content);
        return;
      }
      if (req.method === 'POST') {
        const origin = req.headers.origin;
        if (origin && new URL(origin).host !== req.headers.host) { send(403, { error: '不允许跨站操作' }); return; }
      }
      if (req.method === 'POST' && url.pathname === '/api/login') {
        const ip = req.socket.remoteAddress;
        const now = Date.now();
        const entry = attempts.get(ip) ?? { count: 0, reset: now + 60000 };
        if (entry.reset <= now) { entry.count = 0; entry.reset = now + 60000; }
        if (entry.count >= 8) { send(429, { error: '尝试过于频繁，请一分钟后重试' }); return; }
        const input = await body(req, 4096);
        if (typeof input.password !== 'string' || !timingSafeEqual(hash(input.password), passwordHash)) {
          entry.count++; attempts.set(ip, entry);
          if (attempts.size > 1024) attempts.delete(attempts.keys().next().value);
          send(401, { error: '登录密码不正确' }); return;
        }
        attempts.delete(ip);
        const token = randomBytes(32).toString('hex');
        sessions.set(token, now + 12 * 3600000);
        if (sessions.size > 128) sessions.delete(sessions.keys().next().value);
        res.setHeader('Set-Cookie', `scw_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${req.socket.encrypted ? '; Secure' : ''}`);
        send(200, { ok: true }); return;
      }
      if (!url.pathname.startsWith('/api/')) { send(404, { error: '页面不存在' }); return; }
      if (!authenticated(req)) { send(401, { error: '请先登录' }); return; }
      if (req.method === 'GET' && url.pathname === '/api/state') { send(200, await coordinator.snapshot(url.searchParams.get('group') ?? 'all')); return; }
      if (req.method === 'GET' && ['/api/tasks', '/api/task-urls'].includes(url.pathname)) {
        const search = (url.searchParams.get('search') ?? '').toLowerCase().slice(0, 500);
        const status = url.searchParams.get('status') ?? 'all';
        const group = url.searchParams.get('group') ?? 'all';
        let tasks = await coordinator.tasks();
        tasks = tasks.filter(item => (!search || item.url.toLowerCase().includes(search)) && (status === 'all' || item.status === status) && (group === 'all' || (group === 'ungrouped' ? !item.groupId : item.groupId === group)));
        if (url.pathname === '/api/task-urls') { send(200, { urls: tasks.map(item => item.url), total: tasks.length }); return; }
        const perPage = Math.min(200, Math.max(1, Number(url.searchParams.get('perPage')) || 50));
        const page = Math.max(1, Math.floor(Number(url.searchParams.get('page')) || 1));
        send(200, { items: tasks.slice((page - 1) * perPage, page * perPage), total: tasks.length, page, perPage }); return;
      }
      if (req.method === 'GET' && url.pathname === '/api/export') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': 'attachment; filename="stream-cache-warmer-urls.txt"' });
        res.end((await coordinator.targets()).join('\n') + '\n'); return;
      }
      if (req.method === 'POST') {
        const input = await body(req);
        if (url.pathname === '/api/logout') {
          const token = (req.headers.cookie ?? '').split(';').map(item => item.trim()).find(item => item.startsWith('scw_session='))?.slice(12);
          sessions.delete(token); res.setHeader('Set-Cookie', 'scw_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0'); send(200, { ok: true }); return;
        }
        const actions = {
          '/api/import': () => coordinator.importText(input.text, input),
          '/api/redownload': () => coordinator.redownload(input.urls),
          '/api/remove': () => coordinator.remove(input.urls),
          '/api/domains': () => coordinator.replaceDomains(input),
          '/api/settings': () => coordinator.updateSettings(input),
          '/api/queue': () => coordinator.setRunning(input.running),
          '/api/groups/create': () => coordinator.createGroup(input.name),
          '/api/groups/rename': () => coordinator.renameGroup(input.id, input.name),
          '/api/groups/delete': () => coordinator.deleteGroup(input.id, input.removeTasks ?? false),
          '/api/groups/move': () => coordinator.moveGroup(input.urls, input.groupId || null, input.newGroupName),
        };
        if (actions[url.pathname]) { send(200, await actions[url.pathname]()); return; }
      }
      send(404, { error: '接口不存在' });
    } catch (error) {
      if (!res.headersSent && !res.destroyed) send(error.status ?? 400, { error: errorText(error) });
      else if (!res.destroyed) res.end();
    }
  });
  server.headersTimeout = 15000; server.requestTimeout = 30000;
  try { await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); }); }
  catch (error) { await coordinator.close(); if (!suppliedStore) await store.close(); throw error; }
  const address = server.address();
  let closing;
  const result = {
    url: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${address.port}`, server, coordinator,
    close() {
      if (closing) return closing;
      closing = (async () => {
        server.closeIdleConnections();
        const closed = new Promise(resolve => server.close(resolve));
        await coordinator.close();
        server.closeAllConnections(); await closed;
        if (!suppliedStore) await store.close();
      })();
      return closing;
    },
  };
  log('info', 'ui_started', { host, port: address.port });
  return result;
}
