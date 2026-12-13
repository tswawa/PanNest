'use strict';

const { posix } = require('node:path');
const { fetchDriveFile } = require('../relay-fetch.cjs');

const ORIGIN = 'https://pan.baidu.com';
const WEB_DOWNLOAD_BYTES = 50 * 1024 * 1024;

function createDownloadResolver({ account, session, request, requireToken, assertOwned, shareUrl, remoteId, failure }) {
  function downloadLink(value, code = '') {
    const url = shareUrl(value, true);
    const short = url?.pathname.startsWith('/s/');
    const surl = short ? url.pathname.split('/')[2].replace(/^1/, '') : url?.searchParams.get('surl');
    if (!surl || url.searchParams.getAll('surl').length !== (short ? 0 : 1)) {
      throw failure('请使用百度网盘官方 HTTPS 分享链接');
    }
    const embedded = url.searchParams.get('pwd') || '';
    if (url.searchParams.getAll('pwd').length > 1 || typeof code !== 'string' ||
        [code, embedded].some(item => item && !/^[a-z0-9]{4}$/i.test(item)) ||
        (code && embedded && code.toLowerCase() !== embedded.toLowerCase())) {
      throw failure('百度提取码无效或与链接不一致');
    }
    return { surl, password: (code || embedded).toLowerCase() };
  }

  function checkPermission(data) {
    if ([false, 0, '0'].includes(data?.can_download) || [true, 1, '1'].includes(data?.forbid_download)) {
      throw failure('百度网盘不允许下载此文件，请检查分享权限', 'BAIDU_DOWNLOAD_UNAVAILABLE');
    }
  }

  function downloadFile(id, name, size, isDirectory) {
    // The web download plugin sends folders, large selections and executables to the desktop client.
    if ([1, '1', true].includes(isDirectory)) {
      throw failure('百度网页端不支持下载整个文件夹，请单独分享文件', 'BAIDU_DOWNLOAD_UNAVAILABLE');
    }
    if (typeof size === 'string' && /^\d+$/.test(size)) size = Number(size);
    if (![0, '0', false].includes(isDirectory) || !Number.isSafeInteger(size) || size < 0 ||
        typeof name !== 'string' || !name.trim() || name === '.' || name === '..' || /[\x5c/\x00-\x1f]/.test(name)) {
      throw failure('百度网盘返回的文件信息不完整');
    }
    if (size > WEB_DOWNLOAD_BYTES || /\.(exe|apk)$/i.test(name)) {
      throw failure('百度网页端不支持下载超过 50 MB 的文件或安装包，请使用官方客户端', 'BAIDU_DOWNLOAD_UNAVAILABLE');
    }
    return { id: remoteId(id), name, size, isDirectory: false };
  }

  async function downloadRequest(endpoint, query, form, referer, signal) {
    const { data } = await request(endpoint, { channel: 'chunlei', app_id: '250528', ...query }, form, referer, { signal, download: true });
    checkPermission(data);
    return data;
  }

  async function openDownload(rows, file, signal) {
    const row = Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
    checkPermission(row);
    if (!row || remoteId(row.fs_id) !== file.id ||
        (row.size !== undefined && ![file.size, String(file.size)].includes(row.size)) ||
        (row.isdir !== undefined && ![false, 0, '0'].includes(row.isdir)) ||
        (row.server_filename !== undefined && row.server_filename !== file.name)) {
      throw failure('百度网盘返回的下载文件与所选分享不一致');
    }
    if (typeof row.dlink !== 'string' || !row.dlink || shareUrl(row.dlink)) {
      throw failure('百度网盘未提供网页下载，请在官网检查下载权限', 'BAIDU_DOWNLOAD_UNAVAILABLE');
    }
    const response = await fetchDriveFile({ session, provider: 'baidu', url: row.dlink, referer: `${ORIGIN}/`, signal });
    if (/^(?:text\/html|application\/json)\b/i.test(response.headers.get('content-type') || '') &&
        !/^attachment\b/i.test(response.headers.get('content-disposition') || '')) {
      await response.body?.cancel().catch(() => {});
      throw failure('百度网盘未返回原文件，请到官网检查登录或完成验证');
    }
    return response;
  }

  return async function resolveDownload({ url, code, ownedEntry, ownedShare, signal } = {}) {
    signal?.throwIfAborted();
    const { surl, password } = downloadLink(url, code);
    // Always use share authorization, including for a link from our own library.
    let expected;
    if (ownedEntry != null || ownedShare != null) {
      const { id, path } = assertOwned(ownedEntry);
      const saved = downloadLink(ownedShare?.url, ownedShare?.code);
      if (ownedShare.provider !== 'baidu' || ownedShare.accountId !== account.id || ownedShare.status !== 'active' ||
          remoteId(ownedShare.remoteId) !== id || saved.surl !== surl || saved.password !== password ||
          (ownedShare.expiresAt && !(Date.parse(ownedShare.expiresAt) > Date.now())) || posix.basename(path) !== ownedEntry.name) {
        throw failure('请重新选择与百度账号和原文件匹配的有效分享');
      }
      expected = downloadFile(id, ownedEntry.name, ownedEntry.size, ownedEntry.isDirectory);
    }

    const bdstoken = await requireToken();
    const referer = `${ORIGIN}/s/1${surl}`;
    let sekey;
    if (password) {
      const verified = await downloadRequest('/share/verify', { surl, bdstoken }, {
        pwd: password, vcode: '', vcode_str: '',
      }, `${ORIGIN}/share/init?surl=${surl}`, signal);
      sekey = verified.randsk;
      if (sekey !== undefined && (typeof sekey !== 'string' || !sekey || sekey.length > 4096 || /[\x00-\x1f]/.test(sekey))) {
        throw failure('百度分享验证失败，请检查提取码');
      }
    }
    const data = await downloadRequest('/share/list', {
      shorturl: surl, root: '1', page: 1, num: 100, ...(sekey ? { sekey } : {}),
    }, undefined, referer, signal);
    const rows = data.list;
    if (!Array.isArray(rows) || !rows.length || rows.length >= 100 ||
        (data.has_more !== undefined && ![false, 0, '0'].includes(data.has_more)) ||
        (data.page !== undefined && ![1, '1'].includes(data.page)) ||
        (data.total !== undefined && ![rows.length, String(rows.length)].includes(data.total)) ||
        (data.has_more === undefined && data.total === undefined && rows.length >= Number(data.num))) {
      throw failure('百度分享清单不完整，请按每条分享最多 99 个文件分批转存');
    }
    const uk = remoteId(data.uk ?? data.share_uk);
    const primaryid = remoteId(data.shareid ?? data.share_id);
    const files = rows.map(row => {
      checkPermission(row);
      const name = row?.server_filename || row?.filename || (typeof row?.path === 'string' && posix.basename(row.path));
      return downloadFile(row?.fs_id, name, row?.size, row?.isdir);
    });
    if (new Set(files.map(file => file.id)).size !== files.length) throw failure('百度分享清单包含重复的文件标识');
    if (expected && (files.length !== 1 || files[0].id !== expected.id || files[0].name !== expected.name ||
        files[0].size !== expected.size || (ownedShare.remoteShareId && primaryid !== ownedShare.remoteShareId))) {
      throw failure('百度分享内容与仓库记录不一致，请重新选择分享');
    }
    if (files.reduce((sum, file) => sum + file.size, 0) > WEB_DOWNLOAD_BYTES) {
      throw failure('百度分享文件总量超过 50 MB，请分批分享转存', 'BAIDU_DOWNLOAD_UNAVAILABLE');
    }
    return files.map(file => ({ ...file, async open(openSignal = signal) {
      openSignal?.throwIfAborted();
      const config = await downloadRequest('/share/tplconfig', {
        surl: `1${surl}`, fields: 'sign,timestamp', bdstoken,
      }, undefined, referer, openSignal);
      const { sign, timestamp } = config.data || {};
      if (typeof sign !== 'string' || !sign || sign.length > 4096 || !/^[1-9]\d*$/.test(String(timestamp))) {
        throw failure('百度分享未获网页下载授权，请在官网检查下载权限', 'BAIDU_DOWNLOAD_UNAVAILABLE');
      }
      const result = await downloadRequest('/api/sharedownload', { sign, timestamp, bdstoken }, {
        product: 'share', encrypt: '0', uk, primaryid, fid_list: `[${file.id}]`,
        ...(sekey ? { extra: JSON.stringify({ sekey }) } : {}),
      }, referer, openSignal);
      return openDownload(result.list ?? result.dlink, file, openSignal);
    } }));
  };
}

module.exports = { createDownloadResolver };
