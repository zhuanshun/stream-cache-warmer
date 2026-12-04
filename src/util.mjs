import { createHash } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';

export const digest = value => createHash('sha256').update(value).digest('hex');
export const resourceId = (url, generation = '') => digest(`${generation}\0${url}`);
export const wait = (ms, signal) => setTimeout(ms, undefined, { signal });
export const throwIfAborted = signal => signal?.throwIfAborted();

export function safeUrl(value) {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}${url.search ? '?[hidden]' : ''}`;
  } catch { return '[invalid URL]'; }
}

export function errorText(error) {
  return String(error?.message ?? error).replace(/https?:\/\/[^\s"'<>]+/g, safeUrl).slice(0, 500);
}

export function logger(verbose = false) {
  return (level, event, fields = {}) => {
    if (level === 'debug' && !verbose) return;
    process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), level, event, ...fields })}\n`);
  };
}
