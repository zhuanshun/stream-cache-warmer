import { httpUrl } from './config.mjs';

function attributes(line) {
  const result = {};
  let text = line.slice(line.indexOf(':') + 1);
  while (text) {
    const match = /^([A-Z0-9-]+)=/.exec(text);
    if (!match) throw new Error('M3U8 属性格式无效');
    const key = match[1];
    text = text.slice(match[0].length);
    let value;
    if (text.startsWith('"')) {
      const end = text.indexOf('"', 1);
      if (end < 0) throw new Error('M3U8 属性引号未闭合');
      value = text.slice(1, end);
      text = text.slice(end + 1);
    } else {
      const comma = text.indexOf(',');
      value = comma < 0 ? text : text.slice(0, comma);
      text = comma < 0 ? '' : text.slice(comma);
    }
    if (key in result) throw new Error('M3U8 含重复属性');
    result[key] = value;
    if (text && !text.startsWith(',')) throw new Error('M3U8 属性分隔符无效');
    text = text.slice(1);
  }
  return result;
}

export function parsePlaylist(text, baseUrl) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines[0] !== '#EXTM3U') throw new Error('响应不是有效的 M3U8 清单');
  if (text.includes('{$')) throw new Error('暂不支持 M3U8 变量替换，请提供已展开的清单');
  const playlists = new Set();
  const resources = new Map();
  const warnings = [];
  let pendingVariant = false;
  const resolve = uri => httpUrl(new URL(uri, baseUrl).href);
  const addResource = (uri, kind) => {
    if (!uri) throw new Error('M3U8 资源缺少 URI');
    if (kind === 'key' && !/^https?:/i.test(new URL(uri, baseUrl).protocol)) {
      warnings.push('跳过非 HTTP(S) 密钥，程序不处理 DRM 许可证');
      return;
    }
    const url = resolve(uri);
    if (!resources.has(url)) resources.set(url, { url, kind });
  };
  for (const line of lines.slice(1)) {
    if (!line.startsWith('#')) {
      if (pendingVariant) playlists.add(resolve(line));
      else addResource(line, 'segment');
      pendingVariant = false;
      continue;
    }
    const tag = line.split(':', 1)[0];
    if (tag === '#EXT-X-STREAM-INF') {
      if (pendingVariant) throw new Error('码率清单缺少 URL');
      attributes(line);
      pendingVariant = true;
    } else if (tag === '#EXT-X-MEDIA' || tag === '#EXT-X-I-FRAME-STREAM-INF') {
      const attr = attributes(line);
      if (attr.URI) playlists.add(resolve(attr.URI));
      else if (tag === '#EXT-X-I-FRAME-STREAM-INF') throw new Error('I 帧清单缺少 URI');
    } else if (tag === '#EXT-X-MAP') {
      addResource(attributes(line).URI, 'init');
    } else if (tag === '#EXT-X-KEY' || tag === '#EXT-X-SESSION-KEY') {
      const attr = attributes(line);
      if (attr.METHOD !== 'NONE') addResource(attr.URI, 'key');
    }
  }
  if (pendingVariant) throw new Error('码率清单缺少 URL');
  if (!playlists.size && !resources.size) throw new Error('M3U8 没有可下载的清单或资源');
  return { playlists: [...playlists], resources: [...resources.values()], warnings, endList: lines.includes('#EXT-X-ENDLIST') };
}
