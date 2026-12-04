import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';
import { loadConfig, loadTargets } from './config.mjs';
import { CacheStore } from './store.mjs';
import { runRound } from './warmer.mjs';
import { logger, wait, errorText } from './util.mjs';

const HELP = `Stream Cache Warmer · M3U8 CDN 预热工具（Node.js 24.15+）

用法：node src/cli.mjs [选项]
  --config <文件>     配置文件，默认 ./config.json
  --url-file <文件>   本次只处理该清单中的 URL，覆盖配置中的 urls/urlFile
  --ui                启动网页管理界面，默认 127.0.0.1:8787
  --once              批量处理未完成任务后退出
  --redownload        显式重新下载当前整批 URL，处理一轮后退出
  --check             仅检查配置及批量 URL，不下载、不写入
  --status            查看最后一轮统计，不下载、不加锁
  --verbose           输出每个文件的下载日志
  --help              查看帮助

不带 --once 时持续监控 URL 文件中的新任务；已成功任务永久跳过。
文件默认下载完成立即删除，history.log 独立保存去重进度。
运行 --redownload 前需停止使用同一下载目录的后台实例。
`;

function options(args) {
  const result = { config: './config.json' };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--config' || arg === '--url-file') {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw new Error(`${arg} 缺少文件路径`);
      result[arg === '--config' ? 'config' : 'urlFile'] = value;
    } else if (['--ui', '--once', '--redownload', '--check', '--status', '--verbose', '--help'].includes(arg)) result[arg.slice(2)] = true;
    else throw new Error(`未知参数：${arg}`);
  }
  if ([result.check, result.status, result.redownload].filter(Boolean).length > 1) throw new Error('--check、--status、--redownload 不能同时使用');
  if (result.ui && (result.once || result.redownload || result.status || result.urlFile)) throw new Error('网页模式请在界面中进行批量操作，不与 --once/--redownload/--status/--url-file 组合');
  return result;
}

export async function main(args = process.argv.slice(2)) {
  const opts = options(args);
  if (opts.help) { process.stdout.write(HELP); return 0; }
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 24 || (major === 24 && minor < 15)) throw new Error('需要 Node.js 24.15 或更高版本');
  const config = await loadConfig(opts.config);
  if (opts.urlFile) { config.urlFile = path.resolve(opts.urlFile); config.urls = []; }
  if (opts.status) {
    process.stdout.write(`${await readFile(path.join(config.downloadDir, 'status.json'), 'utf8')}`);
    return 0;
  }
  const targets = await loadTargets(config, { allowEmpty: Boolean(opts.ui) });
  const log = logger(opts.verbose);
  if (opts.check) {
    if (opts.ui) {
      const { validateManagerOptions } = await import('./manager.mjs');
      validateManagerOptions();
    }
    log('info', 'config_valid', { totalJobs: targets.length, downloadDir: config.downloadDir, maxBytesPerSecond: config.maxBytesPerSecond, taskConcurrency: config.taskConcurrency, concurrency: config.concurrency, deleteAfterDownload: config.deleteAfterDownload });
    return 0;
  }
  const controller = new AbortController();
  if (opts.ui) {
    const { startManager } = await import('./manager.mjs');
    const manager = await startManager(config, { log });
    let stop;
    try {
      await new Promise(resolve => {
        stop = () => resolve();
        process.once('SIGINT', stop); process.once('SIGTERM', stop);
      });
      return 0;
    } finally {
      if (stop) { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
      await manager.close();
    }
  }
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  let store;
  let maintenance;
  try {
    store = await CacheStore.open(config.downloadDir, config.disk, { log });
    maintenance = setInterval(() => {
      store.cleanup().catch(error => log('warn', 'cleanup_waiting', { message: errorText(error) }));
    }, config.disk.checkIntervalSeconds * 1000);
    maintenance.unref();
    log('info', 'started', { downloadDir: config.downloadDir, mode: opts.redownload ? 'redownload-once' : opts.once ? 'once' : 'watch', maxBytesPerSecond: config.maxBytesPerSecond, taskConcurrency: config.taskConcurrency, concurrency: config.concurrency });
    while (!controller.signal.aborted) {
      let code = 0;
      try {
        const report = await runRound(config, store, { signal: controller.signal, log, force: Boolean(opts.redownload) });
        await store.writeStatus(report);
        code = report.failedJobs ? 1 : 0;
      } catch (error) {
        if (controller.signal.aborted) break;
        log('error', 'round_failed', { message: errorText(error) });
        code = 1;
      }
      if (opts.once || opts.redownload) return code;
      try { await wait(config.intervalSeconds * 1000, controller.signal); }
      catch (error) { if (!controller.signal.aborted) throw error; }
    }
    log('info', 'stopped');
    return 0;
  } finally {
    clearInterval(maintenance);
    await store?.close();
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then(code => { process.exitCode = code; }).catch(error => {
    process.stderr.write(`${JSON.stringify({ level: 'error', event: 'startup_failed', message: errorText(error) })}\n`);
    process.exitCode = 1;
  });
}
