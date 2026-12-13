'use strict';

// Public desktop clients: https://g.alicdn.com/uc-cloud-drive-web-system/cloud-drive-web/
// 2.21.6/share.js (UC) and 4.6.11/share.js (Quark). Both POST /file/download
// with fids and, for shares, pwd_id, stoken and fids_token (not fid_token_list).
const PAGE_SIZE = 50;
const MAX_PAGES = 1000;
const MAX_DEPTH = 64;
const INCOMPLETE = '分享目录不完整或已变更，请重新读取';
const UNAVAILABLE = '分享已失效或不允许下载';
const MISMATCH = '分享与原文件不匹配';
const BAD_CODE = '提取码缺失或错误';

function checkAbort(signal) {
  if (signal?.aborted) throw Object.assign(new Error('已取消下载'), { name: 'AbortError', code: 'ABORT_ERR' });
}

function count(value) {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function validName(name) {
  return typeof name === 'string' && name.trim() && name.length <= 255 && name !== '.' && name !== '..'
    && !/[\x5c/:*?"<>|\u0000-\u001f\u007f]/.test(name);
}

function directory(raw) {
  const types = [];
  if ([0, 1, '0', '1', true, false].includes(raw.dir)) types.push(Number(raw.dir) === 1);
  if (typeof raw.file === 'boolean') types.push(!raw.file);
  if ([0, 1, '0', '1'].includes(raw.file_type)) types.push(Number(raw.file_type) === 0);
  if (!types.length || types.some(type => type !== types[0])) throw new Error(INCOMPLETE);
  return types[0];
}

function checkAccess(share, pwdId) {
  if (!share) return;
  if (share.pwd_id !== undefined && share.pwd_id !== pwdId) throw new Error(MISMATCH);
  if ([true, 1, '1'].includes(share.need_passcode)) throw new Error(BAD_CODE);
  if ([true, 1, '1'].includes(share.partial_violation) || [false, 0, '0'].includes(share.allow_download)
    || [2, 3, 5, 6, 7].includes(count(share.status)) || [2, 3].includes(count(share.audit_status))
    || (share.download_pvlimited && count(share.dl_limit) > 0 && count(share.download_pv) >= count(share.dl_limit))) {
    throw new Error(UNAVAILABLE);
  }
}

function pageInfo(payload, page, size) {
  const data = payload.data;
  const rows = data?.list;
  const meta = payload.metadata ?? data?.metadata ?? {};
  const totals = [meta._total, meta.total, data?.total, data?._total].filter(v => v !== undefined);
  const more = [meta._has_more, meta.has_more, data?.has_more, data?._has_more].filter(v => v !== undefined);
  const total = count(totals[0]);
  const hasMore = more.length ? Boolean(Number(more[0])) : undefined;
  const pageSize = meta._size === undefined ? size : count(meta._size);
  if (!Array.isArray(rows) || !pageSize || pageSize > size || (page > 1 && pageSize !== size) || rows.length > pageSize
    || (meta._page !== undefined && count(meta._page) !== page)
    || totals.some(v => total === undefined || count(v) !== total)
    || more.some(v => ![0, 1, '0', '1', true, false].includes(v) || Boolean(Number(v)) !== hasMore)) {
    throw new Error(INCOMPLETE);
  }
  return { rows, total, hasMore, pageSize };
}

function createDownloadResolver({ account, session, request, shareId, identifier, validatePasscode, validShareToken }) {
  const { provider } = account;
  const quark = provider === 'quark';
  const referer = quark ? 'https://pan.quark.cn/' : 'https://drive.uc.cn/';

  function link(url, code = '') {
    let pwdId, codes;
    try {
      if (typeof url !== 'string' || /[\s\x5c]/.test(url)) throw new Error();
      pwdId = shareId(url);
      codes = new URL(url).searchParams.getAll('pwd');
    } catch { throw new Error('分享链接无效'); }
    try {
      const normalize = value => quark ? validatePasscode(value).toLowerCase() : validatePasscode(value);
      const passcode = normalize(code) || normalize(codes[0] ?? '');
      if (codes.some(value => normalize(value) !== passcode)) throw new Error();
      return { pwdId, passcode };
    } catch { throw new Error(BAD_CODE); }
  }

  function confirmOwner(entry, share, pwdId, passcode) {
    const id = identifier(entry?.id);
    if (!id || id === '0' || !validName(entry.name) || typeof entry.isDirectory !== 'boolean'
      || (!entry.isDirectory && count(entry.size) === undefined) || entry.provider !== provider || entry.accountId !== account.id
      || share?.provider !== provider || share.accountId !== account.id || share.status !== 'active'
      || identifier(share.remoteId) !== id || (share.name !== undefined && share.name !== entry.name)
      || (share.path !== undefined && share.path !== entry.path)) throw new Error(MISMATCH);
    const stored = link(share.url, share.code);
    if (stored.pwdId !== pwdId) throw new Error(MISMATCH);
    if (stored.passcode !== passcode) throw new Error(BAD_CODE);
    if (share.expiresAt && !(Date.parse(share.expiresAt) > Date.now())) throw new Error(UNAVAILABLE);
    return { id, name: entry.name, size: count(entry.size), isDirectory: entry.isDirectory };
  }

  async function read(path, options, signal) {
    checkAbort(signal);
    let abort;
    try {
      const pending = request(path, { ...options, readOnly: true, downloadRead: true, signal });
      // UC executes a bounded fetch in another JS context; stop waiting on cancel.
      if (!signal || quark) return await pending;
      return await Promise.race([pending, new Promise((_, reject) => {
        abort = () => reject(new Error());
        signal.addEventListener('abort', abort, { once: true });
      })]);
    } catch (error) {
      checkAbort(signal);
      const remote = Number(error?.remoteCode);
      if (error?.loginRequired || error?.code === 'UC_PAGE_REQUIRED') throw new Error('请打开原网盘页面并登录');
      if (error?.rateLimited || [41021, 45058].includes(remote)) throw new Error('网盘已限制访问，请稍后再试');
      if ([41002, 41007, 41008].includes(remote)) throw new Error(BAD_CODE);
      throw new Error(path === '/file/download' ? '网盘未提供可用的下载地址' : '无法读取分享，请检查链接和提取码');
    } finally {
      if (abort) signal.removeEventListener('abort', abort);
    }
  }

  function file({ id, name, size }, access) {
    async function open(signal) {
      const { data } = await read('/file/download', { method: 'POST', body: { fids: [id], ...access } }, signal);
      checkAbort(signal);
      const item = Array.isArray(data) && data.length === 1 ? data[0] : null;
      if (identifier(item?.fid) !== id || (item.file_name !== undefined && item.file_name !== name)
        || (item.size !== undefined && count(item.size) !== size)) throw new Error(MISMATCH);
      try {
        const url = new URL(item.download_url);
        if (url.protocol !== 'https:' || url.username || url.password || url.port) throw new Error();
        // Only the relay validates CDN hosts and redirects and opens the byte stream.
        const { fetchDriveFile } = require('../relay-fetch.cjs');
        return await fetchDriveFile({ session, provider, url: url.href, referer, signal });
      } catch {
        checkAbort(signal);
        throw new Error('无法下载文件，请检查网盘下载权限');
      }
    }
    return { id, name, size, isDirectory: false, open };
  }

  return async function resolveDownload({ url, code, ownedEntry, ownedShare, signal } = {}) {
    checkAbort(signal);
    if (!session) throw new Error('请打开原网盘页面并登录');
    const { pwdId, passcode } = link(url, code);
    const owner = ownedEntry != null || ownedShare != null ? confirmOwner(ownedEntry, ownedShare, pwdId, passcode) : null;
    const token = await read('/share/sharepage/token', { method: 'POST', body: {
      pwd_id: pwdId, passcode, ...(quark ? { support_visit_limit_private_share: true } : {}),
    } }, signal);
    checkAbort(signal);
    checkAccess(token.data, pwdId);
    const stoken = token.data?.stoken;
    if (!validShareToken(stoken)) throw new Error('无法验证分享，请检查链接和提取码');

    // The parent binds this active link to exactly one stored remoteId. Never
    // infer ownership from a filename, a share-page flag or a failed share read.
    if (owner && !owner.isDirectory) return [file(owner)];

    const seen = new Set();
    let pages = 0;
    async function list(parent, depth) {
      if (depth > MAX_DEPTH) throw new Error('分享目录层级过多');
      const nodes = [];
      let size = PAGE_SIZE, expected;
      for (let page = 1; ; page++) {
        if (++pages > MAX_PAGES) throw new Error('分享目录过大，无法完整读取');
        const payload = await read('/share/sharepage/detail', { query: {
          ...(quark ? { ver: 2 } : {}), pwd_id: pwdId, stoken, pdir_fid: parent, force: 0,
          _page: page, _size: size, _fetch_banner: 0, _fetch_share: parent === '0' ? 1 : 0,
          _fetch_total: 1, _sort: 'file_type:asc,file_name:asc',
        } }, signal);
        checkAbort(signal);
        checkAccess(payload.data?.share, pwdId);
        const { rows, total, hasMore, pageSize } = pageInfo(payload, page, size);
        size = pageSize;
        if (page === 1) expected = total;
        const end = nodes.length + rows.length;
        if (expected !== total || end > total || (total !== undefined && hasMore !== undefined && hasMore !== (end < total))
          || (!rows.length && (end < total || hasMore))) throw new Error(INCOMPLETE);
        if (owner && !depth && (end !== 1 || total > 1 || hasMore)) throw new Error(MISMATCH);
        for (const row of rows) {
          const id = identifier(row?.fid), name = row?.file_name;
          if (!id || id === '0' || seen.has(id) || !validName(name)
            || (depth && row.pdir_fid !== undefined && identifier(row.pdir_fid) !== parent)) throw new Error(INCOMPLETE);
          seen.add(id);
          const isDirectory = directory(row);
          if (owner && !depth && (owner.id !== id || owner.name !== name || !isDirectory)) throw new Error(MISMATCH);
          if (isDirectory) {
            nodes.push({ id, name, isDirectory, children: await list(id, depth + 1) });
          } else {
            const bytes = count(row.size);
            if (bytes === undefined || !validShareToken(row.share_fid_token)) throw new Error('分享文件信息不完整，无法下载');
            nodes.push(file({ id, name, size: bytes }, { pwd_id: pwdId, stoken, fids_token: [row.share_fid_token] }));
          }
        }
        if (total !== undefined ? end === total : !(hasMore ?? (rows.length === size))) return nodes;
      }
    }
    const nodes = await list('0', 0);
    if (!nodes.length) throw new Error('分享中没有文件');
    return nodes;
  };
}

module.exports = { createDownloadResolver };
