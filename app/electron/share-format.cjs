'use strict';

const { transferKey } = require('./share-link-parser.cjs');
const HOSTS = Object.freeze({ baidu: ['pan.baidu.com', 'yun.baidu.com'], quark: ['pan.quark.cn'], uc:['drive.uc.cn'], xunlei:['pan.xunlei.com'], mobile:['yun.139.com','caiyun.139.com'] });
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;

function validateUrl(provider, value) {
  if (!Object.hasOwn(HOSTS, provider)) {
    throw new Error('Unsupported share provider.');
  }
  if (typeof value !== 'string' || !value || /\s/u.test(value) || value.includes('\\')) {
    throw new Error('Share URL must be an HTTPS URL without whitespace or backslashes.');
  }
  if (CONTROL_CHARACTERS.test(value)) {
    throw new Error('Share URL contains control characters.');
  }

  let url;
  try {
    url = new URL(value);
    if (CONTROL_CHARACTERS.test(decodeURIComponent(value))) {
      throw new Error('Control characters');
    }
  } catch {
    throw new Error('Share URL is malformed or contains encoded control characters.');
  }

  const authority = /^https:\/\/([^/?#]*)/i.exec(value)?.[1];
  if (!authority || authority.includes('@') || url.username || url.password) {
    throw new Error('Share URL must not contain user information.');
  }
  if (url.protocol !== 'https:' || !HOSTS[provider].includes(url.hostname) || url.port) {
    throw new Error('Share URL must use the provider official HTTPS host.');
  }

  const isShortShare = provider!=='mobile' && /^\/s\/[A-Za-z0-9_-]+\/?$/.test(url.pathname);
  let isBaiduInit = false;
  if (provider === 'baidu' && /^\/share\/(?:init|link)\/?$/.test(url.pathname)) {
    const surl = url.searchParams.get('surl');
    const shareId = url.searchParams.get('shareid');
    const userId = url.searchParams.get('uk');
    isBaiduInit = (typeof surl === 'string' && /^[A-Za-z0-9_-]+$/.test(surl)) ||
      (/^\d+$/.test(shareId || '') && /^\d+$/.test(userId || ''));
  }
  const isMobileShare=provider==='mobile' && transferKey(url.href).startsWith('mobile:');
  if (!isShortShare && !isBaiduInit && !isMobileShare) {
    throw new Error('URL is not an official share link with a share identifier.');
  }
  return url.href;
}

function formatShare(share) {
  if (!share || typeof share !== 'object' || Array.isArray(share)) {
    throw new TypeError('A share record is required.');
  }
  if (share.status !== undefined && !['active', 'expired', 'revoked', 'unknown'].includes(share.status)) {
    throw new Error('Share status is invalid.');
  }
  if (share.status === 'expired' || share.status === 'revoked') {
    throw new Error(`Cannot format a ${share.status} share. Update the selection before copying or exporting.`);
  }
  if (share.expiresAt !== undefined && share.expiresAt !== null) {
    const expiresAt = typeof share.expiresAt === 'string' ? Date.parse(share.expiresAt) : NaN;
    if (!Number.isFinite(expiresAt)) {
      throw new Error('Share expiry is invalid.');
    }
    if (expiresAt <= Date.now()) {
      throw new Error('Cannot format an expired share. Update the selection before copying or exporting.');
    }
  }

  const url = validateUrl(share.provider, share.url);
  const code = share.code ?? '';
  if (typeof code !== 'string' || (code !== '' && !/^[A-Za-z0-9]+$/.test(code))) {
    throw new Error('Share extraction code must contain only letters and digits, without labels or whitespace.');
  }
  return code ? `${url}\n${code}` : url;
}

function formatShares(shares) {
  if (!Array.isArray(shares)) {
    throw new TypeError('Shares must be an array.');
  }
  const formatted = [];
  for (const share of shares) {
    formatted.push(formatShare(share));
  }
  return formatted.join('\n\n');
}

function formatSharesCsv(shares, { cards = [], accounts = [] } = {}) {
  if (!Array.isArray(shares) || !Array.isArray(cards) || !Array.isArray(accounts)) {
    throw new TypeError('Shares, cards and accounts must be arrays.');
  }
  const cardTitles = new Map(cards.map((card) => [card.id, card.title]));
  const accountNames = new Map(accounts.map((account) => [account.id, account.name]));
  const providers = new Map([['baidu', '百度网盘'], ['quark', '夸克网盘'], ['uc','UC网盘'], ['xunlei','迅雷云盘'], ['mobile','中国移动云盘']]);
  const statuses = new Map([
    ['active', '\u6709\u6548'], ['expired', '\u5df2\u8fc7\u671f'],
    ['revoked', '\u5df2\u64a4\u9500'], ['unknown', '\u5f85\u6838\u9a8c'],
  ]);
  const header = '\u5361\u7247\u540d\u79f0,\u6587\u4ef6\u540d,\u7f51\u76d8,\u8d26\u53f7,\u8def\u5f84,\u5206\u4eab\u94fe\u63a5,\u63d0\u53d6\u7801,\u72b6\u6001,\u8fc7\u671f\u65f6\u95f4,\u521b\u5efa\u65f6\u95f4';
  function field(value) {
    let result = String(value ?? '');
    // HTTPS URLs never match these formula prefixes and remain unchanged.
    if (/^[=+\-@\t\r]/.test(result)) result = `'${result}`;
    return /[",\r\n]/.test(result) ? `"${result.replace(/"/g, '""')}"` : result;
  }
  const withStats = shares.some(share => share?.stats);
  const lines = [withStats ? `${header},下载量,转存量,浏览量,统计同步时间` : header];
  for (const share of shares) {
    if (!share || typeof share !== 'object' || Array.isArray(share)) {
      throw new TypeError('A share record is required.');
    }
    lines.push([
      cardTitles.get(share.cardId), share.name, providers.get(share.provider) ?? share.provider,
      accountNames.get(share.accountId), share.path, share.url, share.code,
      statuses.get(share.status) ?? share.status, share.expiresAt, share.createdAt,
      ...(withStats ? [share.stats?.downloads,share.stats?.saves,share.stats?.views,share.stats?.syncedAt] : []),
    ].map(field).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}`;
}

module.exports = { formatShare, formatShares, formatSharesCsv };
