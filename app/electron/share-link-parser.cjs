'use strict';

const { parse: parseCsv } = require('csv-parse/sync');

const LINK_LIMIT = 200;
const MOBILE_HOSTS = new Set(['yun.139.com', 'caiyun.139.com']);
const UNSUPPORTED_TRANSFER_HOSTS = new Set(['pan.uc.cn', 'caiyun.feixin.10086.cn',...MOBILE_HOSTS]);
const IMPORT_CANDIDATES = /(?:\b[a-z][a-z0-9+.-]*:\/\/|\bhttps?:\/|\/\/)(?:[^\s<>"'`,;\u3000-\u303f\uff00-\uffef\u3400-\u9fff]|[,;](?!https?:\/\/))*/giu;
const URL_CANDIDATES = /[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`\u3000-\u303f\uff00-\uffef\u3400-\u9fff]+/giu;
const TRAILING_PUNCTUATION = /[.,;:!?)\]}>]+$/u;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;
const EXTRACTION_CODE = /(?:\u63d0\u53d6\u7801|\u63d0\u53d6\u78bc|\u63d0\u53d6\u5bc6\u7801|\u8bbf\u95ee\u7801|\u8bbf\u95ee\u5bc6\u7801|\u5bc6\u7801|\u5bc6\u78bc|\bcode|\bpwd)\s*[:\uff1a=]?\s*([a-z0-9]{4})(?![a-z0-9])/iu;

function normalizeCode(value,provider) {
  return /^[a-z0-9]{4}$/i.test(value ?? '') ? (['baidu','quark'].includes(provider)?value.toLowerCase():value) : '';
}

function readUrl(value) {
  if (!value || typeof value !== 'string' || /[\s\\]/u.test(value) || CONTROL_CHARACTERS.test(value)) return null;
  let url;
  try {
    url = new URL(value);
    if (CONTROL_CHARACTERS.test(decodeURIComponent(value))) return null;
  } catch {
    return null;
  }
  const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/iu.exec(value)?.[1];
  if (!authority || authority.includes('@') || url.username || url.password || url.protocol !== 'https:' || url.port) {
    return null;
  }
  return url;
}

function readLink(url) {
  if (!url) return null;
  if (MOBILE_HOSTS.has(url.hostname)) {
    // A legacy /m/i URL uses the first query component as a bare ID; modern
    // routes carry the same identity (and sometimes a code) in the hash.
    const route=/^https:\/\/(?:yun\.139\.com\/(?:shareweb\/#\/w\/i\/|w\/#\/share\/)|(?:caiyun|yun)\.139\.com\/m\/i\?)([A-Za-z0-9_-]{1,256})\/?(?:[?&](?:(?:code|pwd|passwd)=)?([A-Za-z0-9]{4}))?$/.exec(url.href);
    if (!route) return null;
    return {provider:'mobile', url:url.href, baseUrl:`https://yun.139.com/shareweb/#/w/i/${route[1]}`,
      key:`mobile:${route[1]}`,code:route[2] || ''};
  }
  let provider;
  if (url.hostname === 'pan.baidu.com' || url.hostname === 'yun.baidu.com') provider = 'baidu';
  else if (url.hostname === 'pan.quark.cn') provider = 'quark';
  else if (url.hostname === 'drive.uc.cn') provider = 'uc';
  else if (url.hostname === 'pan.xunlei.com') provider = 'xunlei';
  else return null;

  const shortShare = /^\/s\/([A-Za-z0-9_-]+)\/?$/.exec(url.pathname);
  let baseUrl, id;
  if (shortShare) {
    baseUrl = `${url.origin}/s/${shortShare[1]}`;
    // Baidu transferShare removes one route prefix, never a leading 1 in surl itself.
    id = provider === 'baidu' ? shortShare[1].replace(/^1/, '') : shortShare[1];
  } else {
    const surl = url.searchParams.get('surl');
    if (url.hostname !== 'pan.baidu.com' || !/^\/share\/init\/?$/.test(url.pathname) || !/^[a-z0-9_-]+$/i.test(surl ?? '')) {
      return null;
    }
    baseUrl = `${url.origin}/share/init?surl=${surl}`;
    id = surl;
  }
  return {
    provider, url: url.href, baseUrl,
    key: id ? `${provider}:${id}` : '',
    code: normalizeCode(url.searchParams.get('pwd') ?? (provider==='xunlei' ? url.searchParams.get('pass_code') : null),provider),
  };
}

function transferKey(value) {
  return readLink(readUrl(value))?.key ?? '';
}

function nearbyCode(value) {
  const labeled = EXTRACTION_CODE.exec(value)?.[1];
  const standalone = /^[\s.,;:!?)\]}>"'\u3002\u3009\u300b\u3011\uff09\uff0c]*([a-z0-9]{4})[ \t]*(?=\r?\n|$)/i.exec(value)?.[1];
  return labeled || standalone || '';
}

function* textEntries(text, importing = false) {
  const candidates = Array.from(text.matchAll(importing ? IMPORT_CANDIDATES : URL_CANDIDATES), (match) => ({
    value: match[0], start: match.index, end: match.index + match[0].length,
  }));
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    const preceding = text[candidate.start - 1] ?? '';
    const lineStart = text.lastIndexOf('\n', candidate.start - 1) + 1;
    const previous = candidates[index - 1];
    const separated = importing && previous && /[,;\u3001\u3002\uff0c\uff1b]/u.test(text[previous.end]);
    const context = text.slice(Math.max(lineStart, candidate.start - 256, separated ? previous.end : 0), candidate.start);
    if (/\b(?:javascript|data|vbscript|file|ftp|mailto|blob|about|https?):[^\s]*$/i.test(context) ||
        /[a-z0-9_@/?&=.%\\+\-]/i.test(preceding) ||
        (preceding === ':' && !/(?:\u94fe\u63a5|\u9023\u7d50|\u5730\u5740|url|link):$/i.test(context))) {
      yield { value: '' };
      continue;
    }

    // Bound nearby codes by the next URL, including rejected URLs, to avoid batch cross-talk.
    const next = candidates[index + 1];
    let nextStart = next?.start ?? text.length;
    if (importing && next) {
      // A code before a URL on the next line belongs to that URL, not this one.
      const nextLine = text.lastIndexOf('\n', nextStart - 1) + 1;
      if (nextLine > candidate.end) nextStart = nextLine;
    }
    const following = text.slice(candidate.end, Math.min(nextStart, candidate.end + 256));
    const prefix = previous && previous.end > lineStart ? '' : context;
    yield { value: candidate.value.replace(TRAILING_PUNCTUATION, ''), code: nearbyCode(following) || nearbyCode(prefix) };
  }
}

function parseShareLinks(text) {
  if (typeof text !== 'string') throw new TypeError('Share link text must be a string.');
  const links = new Map();
  for (const entry of textEntries(text)) {
    const link = readLink(readUrl(entry.value));
    if (!link) continue;
    const code = link.code || normalizeCode(entry.code,link.provider);
    const key = `${link.provider}:${link.baseUrl}`;
    const existing = links.get(key);
    if (existing) {
      if (!existing.code && code) existing.code = code;
    } else if (links.size < LINK_LIMIT) {
      links.set(key, { provider: link.provider, url: link.url, code });
    }
  }
  return Array.from(links.values());
}

const URL_HEADERS = new Set([
  'url', 'link', 'shareurl', 'sharelink', '\u94fe\u63a5', '\u5206\u4eab\u94fe\u63a5', '\u7f51\u76d8\u94fe\u63a5',
  '\u5730\u5740', '\u5206\u4eab\u5730\u5740', '\u7f51\u5740', '\u5206\u4eaburl',
]);
const CODE_HEADERS = new Set([
  'code', 'pwd', 'password', 'passcode', 'sharecode', 'accesscode', 'extractcode', 'extractioncode',
  '\u63d0\u53d6\u7801', '\u63d0\u53d6\u5bc6\u7801', '\u5bc6\u7801', '\u8bbf\u95ee\u7801', '\u8bbf\u95ee\u5bc6\u7801',
]);
const NAME_HEADERS = new Set(['name', 'filename', '\u6587\u4ef6\u540d', '\u6587\u4ef6\u540d\u79f0', '\u540d\u79f0']);

function* csvEntries(text) {
  let rows;
  try {
    rows = parseCsv(text, { bom: true, trim: true, skip_empty_lines: true, relax_column_count: true });
  } catch {
    // csv-parse errors may include the raw record, including unrelated private fields.
    throw new Error('Invalid CSV format.');
  }
  if (!rows.length) return;
  const headers = rows[0].map((field) => field.toLowerCase().replace(/[\s_-]+/g, ''));
  const urlIndex = rows[0][0].includes('://') ? -1 : headers.findIndex((field) => URL_HEADERS.has(field));
  const hasHeader = urlIndex !== -1;
  const codeIndex = hasHeader ? headers.findIndex((field) => CODE_HEADERS.has(field)) : 1;
  const nameIndex = hasHeader ? headers.findIndex((field) => NAME_HEADERS.has(field)) : -1;
  for (let i = hasHeader ? 1 : 0; i < rows.length; i += 1) {
    const row = rows[i];
    yield {
      value: row[hasHeader ? urlIndex : 0]?.trim(),
      code: normalizeCode(row[codeIndex]?.trim()),
      name: row[nameIndex]?.trim(),
    };
  }
}

function parseTransferImport(input) {
  if (typeof input?.text !== 'string') throw new TypeError('Transfer import text must be a string.');
  const { text, format } = input;
  if (format !== 'text' && format !== 'csv') throw new TypeError('Transfer import format must be text or csv.');
  const entries = format === 'csv' ? csvEntries(text) : textEntries(text, true);
  const links = [];
  const seen = new Map();
  const conflicts = new Set();
  let duplicates = 0, invalid = 0, unsupported = 0;
  for (const entry of entries) {
    const url = readUrl(entry.value);
    const link = readLink(url);
    if (!link && UNSUPPORTED_TRANSFER_HOSTS.has(url?.hostname)) {
      unsupported += 1;
      continue;
    }
    if (!link?.key) {
      invalid += 1;
      continue;
    }
    if (seen.has(link.key)) {
      duplicates += 1;
    } else if (links.length < LINK_LIMIT) {
      const item = { provider: link.provider, url: link.url, code: '' };
      links.push(item);
      seen.set(link.key, item);
    } else {
      // Remember only the key so repeats beyond the limit don't inflate overflow.
      seen.set(link.key, null);
    }
    const first = seen.get(link.key);
    if (!first) continue;
    if (!first.name && entry.name) first.name = entry.name;
    for (const code of [link.code, normalizeCode(entry.code,link.provider)]) {
      if (!code) continue;
      if (!first.code) first.code = code;
      else if (first.code !== code) conflicts.add(first.url);
    }
  }
  return { links, duplicates, invalid, unsupported, overflow: seen.size - links.length, conflicts: [...conflicts] };
}

module.exports = { parseShareLinks, parseTransferImport, transferKey };
