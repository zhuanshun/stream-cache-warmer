function origin(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label}不能为空`);
  let url;
  try { url = new URL(value.includes('://') ? value.trim() : `https://${value.trim()}`); }
  catch { throw new Error(`${label}格式无效`); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error(`${label}必须是 HTTP(S) 域名，可含端口，不能含路径、参数或用户名密码`);
  }
  return url;
}

export function rewriteUrl(input, rules = []) {
  let url = new URL(input);
  const seen = new Set([url.origin]);
  for (let i = 0; i <= rules.length; i++) {
    const rule = rules.find(item => item.from.includes('://') ? item.from === url.origin : item.from === url.host.toLowerCase());
    if (!rule) return url.href;
    const target = new URL(rule.to);
    if (target.origin === url.origin) return url.href;
    if (seen.has(target.origin)) throw new Error('域名映射存在循环');
    seen.add(target.origin);
    url = new URL(`${target.origin}${url.pathname}${url.search}`);
  }
  throw new Error('域名映射链过长');
}

export function normalizeRules(input = []) {
  if (!Array.isArray(input) || input.length > 32) throw new Error('域名映射必须是数组，最多 32 条');
  const rules = input.map(item => {
    if (!item || typeof item !== 'object') throw new Error('域名映射格式无效');
    const from = origin(item.from, '旧域名');
    return { from: item.from.includes('://') ? from.origin : from.host.toLowerCase(), to: origin(item.to, '新域名').origin };
  });
  if (new Set(rules.map(item => item.from)).size !== rules.length) throw new Error('旧域名不能重复');
  for (const rule of rules) {
    const samples = rule.from.includes('://') ? [rule.from] : [`https://${rule.from}`, `http://${rule.from}`];
    for (const sample of samples) rewriteUrl(`${sample}/__validate`, rules);
  }
  return rules;
}
