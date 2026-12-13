'use strict';

const { randomInt } = require('node:crypto');
const { createDownloadResolver } = require('./uc-quark-download.cjs');

const ORIGIN = 'https://drive.uc.cn';
const API = 'https://pc-api.uc.cn/1/clouddrive';
const HOME = `${ORIGIN}/list#/list/all`;
const ROOT = Object.freeze({ id: '0', name: '/', path: '/' });
const PAGE_SIZE = 100;
const MAX_PAGES = 1000;
const TIMEOUT = 15000;
// UC desktop API references, pinned to the web client version.
// index.js: cloudDriveConfig = { cloudDriveHost: "https://pc-api.uc.cn",
// paramInfo: { pr: "UCBrowser", fr: "pc" } }. Its service functions specify
// /file/{sort,search,info,rename,move,delete}, POST /file, /member, /task,
// /share, /share/password, /share/mypage/detail and /share/sharepage/{token,detail,save}.
// It defines task statuses 0/1/2/3/4, SYNC=1, ASYNC=2, public/private=1/2,
// expiry forever/oneDay/sevenDay/thirtyDay=1/2/3/4, and UC share error codes.
// types.go independently documents fid/file_name/file/size/pdir_fid and _total.
const EVIDENCE = Object.freeze([
  'https://g.alicdn.com/uc-cloud-drive-web-system/cloud-drive-web/2.21.6/index.js',
  'https://g.alicdn.com/uc-cloud-drive-web-system/cloud-drive-web/2.21.6/share.js',
  'https://raw.githubusercontent.com/alist-org/alist/main/drivers/quark_uc/types.go',
]);
const FEATURES = Object.freeze({ list: true, search: true, createFolder: true, rename: true, move: true, remove: true,
  upload: true, share: true, transfer: true, shareStats: true });
const CAPABILITIES = Object.freeze({
  passwordModes: Object.freeze(['none', 'random', 'custom']),
  expireDays: Object.freeze([0, 1, 7, 30]),
  transport: 'authenticated-page-fetch',
  source: `UC desktop: ${EVIDENCE[0]}`,
  evidence: EVIDENCE,
});

function fail(message, code = 'UC_INVALID_RESPONSE', details = {}) {
  return Object.assign(new Error(`UC ${message}`), { code, ...details });
}
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function id(value) {
  if (Number.isSafeInteger(value) && value >= 0) return String(value);
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value) ? value : null;
}
function count(value) {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
function path(value) {
  return typeof value === 'string' && value.startsWith('/') && !/[\u0000-\u001f\\]/.test(value)
    && !value.split('/').some(part => part === '.' || part === '..') && !value.includes('//');
}
function name(value) {
  return typeof value === 'string' && value.trim() && value.length <= 255
    && !['.', '..'].includes(value) && !/[\\/:*?"<>|\u0000-\u001f]/.test(value);
}
function join(parent, child) { return `${parent === '/' ? '' : parent}/${child}`; }
function iso(value) {
  const n = count(value);
  if (!n) return undefined;
  const date = new Date(n < 1e12 ? n * 1000 : n);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}
function official(value) {
  try {
    const url = new URL(value);
    return url.origin === ORIGIN && !url.username && !url.password ? url : null;
  } catch { return null; }
}
function shareId(value) {
  const url = official(value);
  const match = url && /^\/s\/([A-Za-z0-9]+)\/?$/.exec(url.pathname);
  if (!match) throw new TypeError('UC requires an official HTTPS drive.uc.cn share URL.');
  return match[1];
}
function passcode(value) {
  if (typeof value !== 'string' || (value !== '' && !/^[A-Za-z0-9]{4}$/.test(value))) {
    throw new TypeError('UC extraction code must be empty or four ASCII letters or digits.');
  }
  return value;
}
function shareToken(value) {
  return typeof value === 'string' && value.trim() && value.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(value);
}
function fileType(raw) {
  const types = [];
  if (typeof raw.file === 'boolean') types.push(!raw.file);
  if (typeof raw.dir === 'boolean') types.push(raw.dir);
  if ([0, 1, '0', '1'].includes(raw.file_type)) types.push(Number(raw.file_type) === 0);
  if (!types.length || types.some(value => value !== types[0])) throw fail('file type is missing or inconsistent.', 'UC_INVALID_ENTRY');
  return types[0];
}
function envelope(payload, accountInfo = false) {
  if (!object(payload) || payload.success === false) return false;
  if (accountInfo) return payload.success === true && (payload.code === undefined || [0, '0', 'OK'].includes(payload.code));
  return [0, '0'].includes(payload.code) && (payload.status === undefined || [200, '200'].includes(payload.status));
}
function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

// This function runs inside the authenticated UC page. The browser attaches its
// credentials; neither this code nor the main process reads account credentials.
async function pageFetch(spec) {
  if (location.origin !== 'https://drive.uc.cn') return { pageRequired: true };
  const url = new URL(spec.url);
  if (!((url.origin === 'https://pc-api.uc.cn' && url.pathname.startsWith('/1/clouddrive/'))
    || (url.origin === location.origin && url.pathname === '/account/info'))) return { pageRequired: true };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(url.href, {
      method: spec.method, credentials: 'include', cache: 'no-store', redirect: 'error', signal: controller.signal,
      headers: { Accept: 'application/json', ...(spec.body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(spec.body === undefined ? {} : { body: JSON.stringify(spec.body) }),
    });
    let text = await response.text();
    if (url.origin === location.origin && url.pathname === '/account/info') {
      // The account endpoint also returns credential fields. Project only these
      // identity fields inside the page; never return the full account payload.
      try {
        const payload = JSON.parse(text, (key, value, source) => key === 'uid' && typeof value === 'number'
          ? source?.source && /^\d+$/.test(source.source) ? source.source : Number.isSafeInteger(value) ? String(value) : null : value);
        text = JSON.stringify({ success: payload.success, code: payload.code,
          data: payload.data && { uid: payload.data.uid, nickname: payload.data.nickname } });
      } catch { text = ''; }
    }
    return { status: response.status, ...(text.length <= 2 * 1024 * 1024 ? { text } : { tooLarge: true }) };
  } catch { return { networkError: true }; }
  finally { clearTimeout(timer); }
}

// UC uses Ant Table's rowKey="fid". Read only selected DOM row IDs, then
// resolve them against a fresh API list; no global stores or credential state.
function readSelection() {
  const rows = new Set(document.querySelectorAll('.ant-table-row-selected,[role="row"][aria-selected="true"],[data-fid][aria-selected="true"]'));
  for (const input of document.querySelectorAll('input[type="checkbox"]:checked,[role="checkbox"][aria-checked="true"],.ant-checkbox-checked')) {
    const row = input.closest('[data-row-key],[data-fid],[role="row"]');
    if (row && !row.querySelector('th,[role="columnheader"]')) rows.add(row);
  }
  const ids = [];
  let incomplete = rows.size > 5000;
  for (const row of Array.from(rows).slice(0, 5000)) {
    const value = row.getAttribute('data-row-key') || row.getAttribute('data-fid');
    if (!value || !/^[A-Za-z0-9_-]{1,256}$/.test(value) || value === '0') incomplete = true;
    else ids.push(value);
  }
  return { url: location.href, ids, incomplete };
}

function createAdapter(context) {
  const { account, webContents } = context || {};
  if (account?.provider !== 'uc' || typeof account.id !== 'string' || !account.id || typeof webContents?.executeJavaScript !== 'function' || typeof webContents?.getURL !== 'function') {
    throw new TypeError('UC adapter requires a UC account and its authenticated page webContents.');
  }
  const directories = new Map([['0', ROOT]]);

  async function execute(fn, value) {
    if (!official(webContents.getURL()) || webContents.isDestroyed?.()) throw fail('open the original UC page first.', 'UC_PAGE_REQUIRED');
    let timer;
    try {
      return await Promise.race([
        webContents.executeJavaScript(`(${fn.toString()})(${value === undefined ? '' : JSON.stringify(value)})`, false),
        new Promise((_, reject) => { timer = setTimeout(() => reject(fail('page request timed out.', 'UC_NETWORK_ERROR')), TIMEOUT + 2000); }),
      ]);
    } finally { clearTimeout(timer); }
  }

  async function request(endpoint, { method = 'GET', query = {}, body, accountInfo = false, readOnly = false } = {}) {
    const write = method !== 'GET' && !readOnly;
    const url = new URL(accountInfo ? `${ORIGIN}/account/info` : `${API}${endpoint}`);
    for (const [key, value] of Object.entries({ ...(accountInfo ? {} : { pr: 'UCBrowser', fr: 'pc' }), ...query })) url.searchParams.set(key, String(value));
    let response;
    try { response = await execute(pageFetch, { url: url.href, method, ...(body === undefined ? {} : { body }) }); }
    catch (error) {
      if (error.code === 'UC_PAGE_REQUIRED') throw error;
      throw fail('page request failed or timed out. Refresh before retrying a write.', 'UC_NETWORK_ERROR', { retryable: true, uncertain: write });
    }
    if (response?.pageRequired) throw fail('open the original UC page first.', 'UC_PAGE_REQUIRED');
    if (response?.networkError) throw fail('network request failed or timed out. Refresh before retrying a write.', 'UC_NETWORK_ERROR', { retryable: true, uncertain: write });
    let payload;
    try {
      // Numeric share IDs can exceed 2^53. Preserve their original JSON token.
      payload = JSON.parse(response.text, (key, value, source) => key === 'share_id' && typeof value === 'number'
        ? source?.source && /^\d+$/.test(source.source) ? source.source : Number.isSafeInteger(value) ? String(value) : null : value);
    } catch { /* HTTP classification below also applies to login HTML. */ }
    const status = response?.status;
    const remoteCode = object(payload) && ['string', 'number'].includes(typeof payload.code) ? payload.code : undefined;
    const message = typeof payload?.message === 'string' ? payload.message : typeof payload?.msg === 'string' ? payload.msg : '';
    const loginRequired = status === 401 || [401, '401', 31001, '31001', 'NOT_LOGIN'].includes(remoteCode)
      || /not\s*log(?:ged)?\s*in|require.*login|login.*(?:required|expired)|未登录|请.{0,10}登录|登录.{0,6}(?:失效|过期)/i.test(message);
    const rateLimited = status === 429 || [41017, '41017'].includes(remoteCode) || /频繁|验证码|captcha|rate.?limit|too many/i.test(message);
    if (loginRequired || rateLimited || !(status >= 200 && status < 300) || !envelope(payload, accountInfo)) {
      // Do not propagate server messages, URLs, bodies or share access keys.
      throw fail(`request failed (HTTP ${Number.isInteger(status) ? status : 'unknown'}).`,
        rateLimited ? 'UC_RATE_LIMITED' : loginRequired ? 'UC_LOGIN_REQUIRED' : payload ? 'UC_API_ERROR' : 'UC_INVALID_RESPONSE', {
          ...(remoteCode !== undefined && /^[A-Za-z0-9_-]{1,40}$/.test(String(remoteCode)) ? { remoteCode } : {}),
          loginRequired, rateLimited, retryable: status >= 500, uncertain: write && (!payload || status >= 500),
        });
    }
    return payload;
  }

  function targetDirectory(value) {
    if (!object(value) || !id(value.id) || !path(value.path) || typeof value.name !== 'string') throw new TypeError('UC requires a real directory id, absolute path and name.');
    const directory = { id: id(value.id), path: value.path.replace(/\/$/, '') || '/', name: value.name };
    if ((directory.id === '0') !== (directory.path === '/') || (directory.id !== '0' && (!name(directory.name) || directory.path.split('/').at(-1) !== directory.name))) throw new TypeError('UC directory id, name and path disagree.');
    directories.set(directory.id, directory);
    return directory;
  }

  function record(raw, directory) {
    if (!object(raw) || !id(raw.fid) || id(raw.fid) === '0' || !name(raw.file_name)) throw fail('file response omitted a real fid or name.', 'UC_INVALID_ENTRY');
    const isDirectory = fileType(raw);
    const size = raw.size === undefined && isDirectory ? 0 : count(raw.size);
    if (size === undefined || (raw.pdir_fid !== undefined && id(raw.pdir_fid) !== directory.id)) throw fail('file size or parent directory is invalid.', 'UC_INVALID_ENTRY');
    const entry = { id: id(raw.fid), provider: 'uc', accountId: account.id, parentId: directory.id, name: raw.file_name,
      path: join(directory.path, raw.file_name), isDirectory, size };
    const modifiedAt = iso(raw.updated_at ?? raw.l_updated_at);
    if (modifiedAt) entry.modifiedAt = modifiedAt;
    if (isDirectory) directories.set(entry.id, { id: entry.id, name: entry.name, path: entry.path });
    return entry;
  }

  async function resolveDirectory(value, visited = new Set()) {
    const fid = id(value);
    if (!fid || visited.has(fid) || visited.size >= 64) throw fail('directory ancestry is invalid.', 'UC_DIRECTORY_UNAVAILABLE');
    if (directories.has(fid)) return { ...directories.get(fid) };
    visited.add(fid);
    const payload = await request('/file/info', { query: { fid } });
    const raw = payload.data;
    if (!object(raw) || id(raw.fid) !== fid || !id(raw.pdir_fid) || !fileType(raw)) throw fail('directory ancestry could not be confirmed.', 'UC_DIRECTORY_UNAVAILABLE');
    const parent = await resolveDirectory(raw.pdir_fid, visited);
    const entry = record(raw, parent);
    return { id: entry.id, name: entry.name, path: entry.path };
  }

  async function currentDirectory() {
    const url = official(webContents.getURL());
    if (!url) throw fail('open a UC personal directory first.', 'UC_DIRECTORY_UNAVAILABLE');
    const route = url.hash ? url.hash.slice(1).split('?')[0] : url.pathname;
    if (route === '/list' || route === '/list/' || /^\/list\/all\/?$/.test(route)) return { ...ROOT };
    const match = /^\/list\/all\/(.+?)\/?$/.exec(route);
    if (!match) throw fail('open a UC personal directory first.', 'UC_DIRECTORY_UNAVAILABLE');
    let last;
    for (const segment of match[1].split('/')) {
      const fid = id(segment.split('-')[0]);
      if (!fid) throw fail('directory URL is invalid.', 'UC_DIRECTORY_UNAVAILABLE');
      last = fid;
    }
    return resolveDirectory(last);
  }

  function pageData(payload, page) {
    if (!object(payload.data) || !Array.isArray(payload.data.list)) throw fail('listing omitted data.list.');
    const metadata = payload.metadata ?? {};
    if (!object(metadata)) throw fail('listing metadata is invalid.');
    if (metadata._page !== undefined && count(metadata._page) !== page) throw fail('server returned the wrong page.', 'UC_PAGINATION_ERROR');
    if (metadata._total !== undefined && count(metadata._total) === undefined) throw fail('listing total is invalid.');
    if (metadata._size !== undefined && (!count(metadata._size) || count(metadata._size) > PAGE_SIZE)) throw fail('listing page size is invalid.');
    return { rows: payload.data.list, total: count(metadata._total), size: count(metadata._size) || PAGE_SIZE };
  }

  async function pages(endpoint, query, convert) {
    const entries = new Map();
    let firstTotal;
    let consistent = true;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const payload = await request(endpoint, { query: { ...query, _page: page, _size: PAGE_SIZE, _fetch_total: 1 } });
      const { rows, total, size } = pageData(payload, page);
      if (page === 1) firstTotal = total;
      else if (firstTotal !== total) consistent = false;
      const before = entries.size;
      for (const raw of rows) {
        const entry = await convert(raw);
        if (!entry || !id(entry.id)) throw fail('listing entry has no real fid.', 'UC_INVALID_ENTRY');
        if (entries.has(entry.id)) consistent = false;
        entries.set(entry.id, entry);
      }
      if (total !== undefined && entries.size >= total) return { entries: [...entries.values()], complete: consistent && entries.size === total };
      if (!rows.length || (total === undefined && rows.length < size)) return { entries: [...entries.values()], complete: consistent && total === undefined };
      if (entries.size === before) return { entries: [...entries.values()], complete: false };
    }
    return { entries: [...entries.values()], complete: false };
  }

  async function list(value) {
    const directory = targetDirectory(value);
    return pages('/file/sort', { pdir_fid: directory.id, _fetch_sub_dirs: 1, _sort: 'file_type:asc,file_name:asc' }, raw => record(raw, directory));
  }

  async function quota() {
    const payload = await request('/member', { query: { fetch_subscribe: true, _ch: 'home' } });
    const used = count(payload.data?.use_capacity);
    const total = count(payload.data?.total_capacity);
    if (used === undefined || total === undefined) throw fail('quota omitted valid use_capacity or total_capacity.');
    return { used, total, updatedAt: new Date().toISOString() };
  }

  async function inspectIdentity() {
    const directory = await currentDirectory().catch(() => ({ ...ROOT }));
    // A page navigation can interrupt the signed-in profile check. Only retry its GETs.
    async function readIdentity(endpoint, options) {
      try { return await request(endpoint, options); }
      catch (error) {
        if (error.code !== 'UC_NETWORK_ERROR') throw error;
        await delay(450);
        return request(endpoint, options);
      }
    }
    try {
      const info = await readIdentity('', { accountInfo: true });
      if (!object(info.data)) throw fail('account response omitted data.');
      // The nickname is not a stable account identifier.
      const remoteUserId = id(info.data.uid);
      const nickname = typeof info.data.nickname === 'string' ? info.data.nickname.trim() : '';
      const probe = await readIdentity('/file/sort', { query: { pdir_fid: '0', _page: 1, _size: 1, _fetch_total: 1 } });
      if (!Array.isArray(probe.data?.list)) throw fail('login probe omitted directory data.');
      return { connection: remoteUserId && remoteUserId !== '0' ? 'connected' : 'unknown', directory,
        ...(remoteUserId && remoteUserId !== '0' ? { remoteUserId } : { identityUnavailable: true }), ...(nickname ? { name: nickname } : {}) };
    } catch (error) {
      if (error.loginRequired) return { connection: 'login_required', directory };
      if (error.code === 'UC_NETWORK_ERROR') throw fail('账号检查超时，请检查网络后重试', 'UC_NETWORK_ERROR');
      throw error;
    }
  }

  async function search(query, { limit = PAGE_SIZE } = {}) {
    if (typeof query !== 'string' || !query.trim() || query.trim().length > 200) throw new TypeError('UC search requires 1 to 200 characters.');
    if (count(limit) === undefined || Number(limit) < 1) throw new TypeError('UC search limit must be a positive integer.');
    limit = Math.min(PAGE_SIZE, Number(limit));
    const payload = await request('/file/search', { query: { q: query.trim(), _page: 1, _size: limit, _fetch_total: 1, _is_hl: 0, _sort: 'file_type:asc,updated_at:desc' } });
    const { rows, total } = pageData(payload, 1);
    const entries = [];
    for (const raw of rows) {
      if (!id(raw?.pdir_fid)) throw fail('search omitted the real parent fid.', 'UC_INVALID_ENTRY');
      entries.push(record(raw, await resolveDirectory(raw.pdir_fid)));
    }
    return { entries, complete: new Set(entries.map(entry => entry.id)).size === entries.length && (total === undefined ? rows.length < limit : rows.length === total) };
  }

  function owned(entry) {
    if (!object(entry) || entry.provider !== 'uc' || entry.accountId !== account.id || !id(entry.id) || id(entry.id) === '0'
      || !name(entry.name) || !path(entry.path) || entry.path.split('/').at(-1) !== entry.name || !id(entry.parentId)
      || typeof entry.isDirectory !== 'boolean' || count(entry.size) === undefined) throw new TypeError('UC entry must have real metadata and belong to this account.');
    return { ...entry, id: id(entry.id), parentId: id(entry.parentId) };
  }
  function ownedEntries(values) {
    if (!Array.isArray(values) || !values.length || values.length > 200) throw new TypeError('UC requires 1 to 200 owned entries.');
    const entries = Array.from(values, owned);
    if (new Set(entries.map(entry => entry.id)).size !== entries.length) throw new TypeError('UC entries must have distinct fids.');
    return entries;
  }

  async function pollTask(value, ready = data => Number(data.status) === 2) {
    const taskId = id(value);
    if (!taskId || taskId === '0') throw fail('write returned no valid task id. Refresh before retrying.', 'UC_INVALID_RESPONSE', { uncertain: true });
    try {
      for (let attempt = 0; attempt < 20; attempt++) {
        if (attempt) await delay(500);
        const payload = await request('/task', { query: { task_id: taskId, retry_index: attempt } });
        const data = payload.data;
        if (!object(data) || ![0, 1, 2, 3, 4].includes(count(data.status))) throw fail('task returned an invalid status.');
        if (Number(data.status) === 3) throw fail('remote task failed.', 'UC_TASK_FAILED');
        if (ready(data)) return data;
        if (Number(data.status) === 4) break;
      }
      throw fail('task is still pending. Retain its id and refresh before retrying.', 'UC_TASK_PENDING');
    } catch (error) { throw Object.assign(error, { taskId, uncertain: true }); }
  }
  async function finishWrite(payload) {
    if (payload.data?.task_id !== undefined) await pollTask(payload.data.task_id);
  }
  function forget(entries) {
    for (const [fid, directory] of directories) if (fid !== '0' && entries.some(entry => directory.path === entry.path || directory.path.startsWith(`${entry.path}/`))) directories.delete(fid);
  }

  async function createFolder(value, folderName) {
    const directory = targetDirectory(value);
    if (!name(folderName)) throw new TypeError('UC folder name is invalid.');
    const payload = await request('/file', { method: 'POST', body: { pdir_fid: directory.id, file_name: folderName, dir_path: '', dir_init_lock: false } });
    try {
      const raw = payload.data;
      if (!object(raw) || !id(raw.fid) || (raw.file_name !== undefined && raw.file_name !== folderName)
        || (raw.file !== undefined && raw.file !== false) || (raw.file_type !== undefined && ![0, '0'].includes(raw.file_type))) throw fail('created folder metadata is inconsistent.');
      return record({ ...raw, file_name: folderName, file: false, size: 0 }, directory);
    } catch (error) { throw Object.assign(error, { uncertain: true }); }
  }

  async function rename(value, newName) {
    const entry = owned(value);
    if (!name(newName)) throw new TypeError('UC file name is invalid.');
    const payload = await request('/file/rename', { method: 'POST', body: { fid: entry.id, file_name: newName } });
    await finishWrite(payload);
    forget([entry]);
    const updated = { ...entry, name: newName, path: join(entry.path.slice(0, entry.path.lastIndexOf('/')) || '/', newName) };
    if (updated.isDirectory) targetDirectory(updated);
    return updated;
  }
  async function move(values, value) {
    const entries = ownedEntries(values);
    const directory = targetDirectory(value);
    if (entries.some(entry => entry.id === directory.id || directory.path === entry.path || directory.path.startsWith(`${entry.path}/`))) throw new TypeError('UC cannot move an entry into itself or its descendants.');
    const payload = await request('/file/move', { method: 'POST', body: { action_type: 1, to_pdir_fid: directory.id, filelist: entries.map(entry => entry.id), exclude_fids: [] } });
    await finishWrite(payload);
    forget(entries);
    return { moved: entries.length };
  }
  async function remove(values) {
    const entries = ownedEntries(values);
    const payload = await request('/file/delete', { method: 'POST', body: { action_type: 2, filelist: entries.map(entry => entry.id), exclude_fids: [] } });
    await finishWrite(payload);
    forget(entries);
    return { removed: entries.length };
  }

  async function selection() {
    const state = await execute(readSelection);
    const valid = state => object(state) && !state.incomplete && Array.isArray(state.ids) && state.ids.length > 0
      && state.ids.length <= 5000 && state.ids.every(value => id(value) && value !== '0') && new Set(state.ids).size === state.ids.length;
    if (!valid(state) || state.url !== webContents.getURL()) throw fail('select readable files in the original page and refresh selection.', 'UC_SELECTION_REQUIRED');
    const directory = await currentDirectory();
    const listing = await list(directory);
    const after = await execute(readSelection);
    if (!valid(after) || state.url !== after.url || after.url !== webContents.getURL() || state.ids.length !== after.ids.length || state.ids.some(value => !after.ids.includes(value))) throw fail('selection or navigation changed. Refresh selection.', 'UC_SELECTION_REQUIRED');
    const entries = state.ids.map(fid => listing.entries.find(entry => entry.id === fid));
    if (entries.some(entry => !entry)) throw fail('selected rows could not be resolved to real fids.', 'UC_SELECTION_REQUIRED');
    return entries;
  }

  async function createShare(value, options, checkpoint) {
    const entry = owned(value);
    if (!object(options) || !CAPABILITIES.passwordModes.includes(options.passwordMode) || !CAPABILITIES.expireDays.includes(options.expireDays)) throw new TypeError('UC share options require none/random/custom and expiry 0/1/7/30 days.');
    let code = options.passwordMode === 'none' ? '' : options.password;
    if (options.passwordMode === 'custom' || code !== undefined) passcode(code);
    if (options.passwordMode === 'custom' && !code) throw new TypeError('UC custom extraction code must contain four characters.');
    if (options.passwordMode === 'random' && !code && !checkpoint) {
      const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
      code = Array.from({ length: 4 }, () => alphabet[randomInt(alphabet.length)]).join('');
    }
    let taskId = checkpoint && id(checkpoint.taskId);
    let remoteShareId = checkpoint && id(checkpoint.remoteShareId);
    try {
      if (!taskId) {
        const created = await request('/share', { method: 'POST', body: { fid_list: [entry.id], title: entry.name,
          url_type: options.passwordMode === 'none' ? 1 : 2, expired_type: { 0: 1, 1: 2, 7: 3, 30: 4 }[options.expireDays],
          ...(code ? { passcode: code } : {}) } });
        taskId = id(created.data?.task_id);
        remoteShareId = id(created.data?.share_id);
        if (!taskId) throw fail('share creation omitted task_id. Check original shares before retrying.', 'UC_INVALID_RESPONSE', { uncertain: true });
      }
      const task = await pollTask(taskId);
      const taskShareId = id(task.share_id);
      if (remoteShareId && taskShareId && remoteShareId !== taskShareId) throw fail('task returned inconsistent share ids.');
      remoteShareId ||= taskShareId;
      if (!remoteShareId) throw fail('share task omitted share_id.');
      const payload = await request('/share/password', { method: 'POST', readOnly: true, body: { share_id: remoteShareId } });
      const data = payload.data;
      shareId(data?.share_url);
      if (data.share_id !== undefined && id(data.share_id) !== remoteShareId) throw fail('link belongs to another share.');
      const url = new URL(data.share_url);
      const actualCode = data.passcode ?? url.searchParams.get('pwd') ?? '';
      passcode(actualCode);
      if ((code !== undefined && actualCode !== code) || (options.passwordMode !== 'none' && !actualCode)
        || url.searchParams.getAll('pwd').some(value => value !== actualCode)
        || (data.expired_type !== undefined && Number(data.expired_type) !== { 0: 1, 1: 2, 7: 3, 30: 4 }[options.expireDays])) throw fail('server changed the requested share options.', 'UC_SHARE_OPTIONS_MISMATCH');
      const expiresAt = options.expireDays === 0 ? undefined : iso(data.expired_at);
      return { remoteShareId, taskId, url: url.href, code: actualCode, ...(expiresAt ? { expiresAt } : {}) };
    } catch (error) {
      if (taskId) Object.assign(error, { taskId, uncertain: true });
      if (remoteShareId) error.remoteShareId = remoteShareId;
      throw error;
    }
  }

  async function shareStats(values) {
    if (!Array.isArray(values) || values.some(value => !id(value))) throw new TypeError('UC statistics require real share ids.');
    const remaining = new Set(values.map(id));
    const results = [];
    let scanned = 0;
    for (let page = 1; page <= 5 && remaining.size; page++) {
      const payload = await request('/share/mypage/detail', { query: { _page: page, _size: PAGE_SIZE, _fetch_total: 1, _order_field: 'created_at', _order_type: 'desc' } });
      const { rows, total, size } = pageData(payload, page);
      for (const row of rows) {
        const remoteShareId = id(row?.share_id);
        if (!remaining.delete(remoteShareId)) continue;
        const counters = {};
        for (const [metric, key] of [['views', 'click_pv'], ['saves', 'save_pv'], ['downloads', 'download_pv']]) {
          const value = count(row[key]);
          if (value !== undefined) counters[metric] = value;
        }
        if (Object.keys(counters).length) results.push({ remoteShareId, ...counters });
      }
      scanned += rows.length;
      if (!rows.length || (total !== undefined ? scanned >= total : rows.length < size)) break;
    }
    return results;
  }

  async function checkShare(share) {
    if (!object(share) || share.provider !== 'uc' || (share.accountId !== undefined && share.accountId !== account.id)) throw new TypeError('UC share belongs to another account/provider.');
    const pwdId = shareId(share.url);
    const code = passcode(share.code ?? '');
    let status = 'unknown';
    let reason;
    try {
      const payload = await request('/share/sharepage/token', { method: 'POST', readOnly: true, body: { pwd_id: pwdId, passcode: code } });
      if (shareToken(payload.data?.stoken)) status = 'active';
    } catch (error) {
      if (error.code !== 'UC_API_ERROR' || error.loginRequired || error.rateLimited) throw error;
      const remote = Number(error.remoteCode);
      if (remote === 41019) status = 'expired';
      else if ([41006, 41009, 41010, 41011, 41012, 41026, 41028, 41029].includes(remote)) status = 'revoked';
      else if ([41007, 41008, 41016].includes(remote)) { status = 'active'; reason = 'Extraction code is required or incorrect.'; }
    }
    return { status, checkedAt: new Date().toISOString(), ...(reason ? { reason } : {}) };
  }

  async function transferShare({ url, code = '', target, onSubmitting } = {}) {
    const pwdId = shareId(url);
    passcode(code);
    const directory = targetDirectory(target);
    // Share-scoped access keys come only from these API responses. They are
    // ephemeral and never read from account cookies, storage or page globals.
    const token = await request('/share/sharepage/token', { method: 'POST', readOnly: true, body: { pwd_id: pwdId, passcode: code } });
    const stoken = token.data?.stoken;
    if (!shareToken(stoken)) throw fail('share response omitted its access key.');
    const sources = await pages('/share/sharepage/detail', { pwd_id: pwdId, stoken, pdir_fid: '0', force: 0, _fetch_banner: 0, _fetch_share: 1, _sort: 'file_type:asc,file_name:asc' }, raw => {
      if (!object(raw) || !id(raw.fid) || raw.fid === '0' || !shareToken(raw.share_fid_token) || !name(raw.file_name)) throw fail('share entry omitted real file metadata or access key.');
      return { id: id(raw.fid), name: raw.file_name, isDirectory: fileType(raw), size: count(raw.size), accessKey: raw.share_fid_token };
    });
    if (!sources.complete || !sources.entries.length || sources.entries.length > 200) throw fail('share listing must be complete and contain 1 to 200 entries.', 'UC_PAGINATION_ERROR');
    const before = await list(directory);
    if (!before.complete) throw fail('target listing is incomplete; no files were saved.', 'UC_PAGINATION_ERROR');
    const beforeIds = new Set(before.entries.map(entry => entry.id));
    const beforeNames = new Set(before.entries.map(entry => entry.name));
    if (onSubmitting) await onSubmitting();
    let taskId;
    try {
      const saved = await request('/share/sharepage/save', { method: 'POST', body: { to_pdir_fid: directory.id,
        fid_list: sources.entries.map(entry => entry.id), fid_token_list: sources.entries.map(entry => entry.accessKey), pwd_id: pwdId, stoken, pdir_fid: '0' } });
      taskId = id(saved.data?.task_id);
      await pollTask(taskId);
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt) await delay(300);
        const after = await list(directory);
        const added = after.entries.filter(entry => !beforeIds.has(entry.id));
        const matched = new Set();
        for (const source of sources.entries) {
          const suffix = source.isDirectory ? / ?\([1-9]\d*\)$/ : / ?\([1-9]\d*\)(?=(?:\.[^.]*)?$)/;
          const matches = added.filter(entry => entry.isDirectory === source.isDirectory && (source.isDirectory || source.size === undefined || entry.size === source.size)
            && (entry.name === source.name || (beforeNames.has(source.name) && entry.name.replace(suffix, '') === source.name)));
          if (matches.length !== 1 || matched.has(matches[0])) break;
          matched.add(matches[0]);
        }
        if (after.complete && matched.size === sources.entries.length) return { entries: [...matched] };
      }
      throw fail('saved files could not be confirmed. Refresh the target before retrying.');
    } catch (error) { throw Object.assign(error, { ...(taskId ? { taskId } : {}), uncertain: true }); }
  }

  function directoryUrl(value) {
    const directory = targetDirectory(value);
    return directory.id === '0' ? HOME : `${ORIGIN}/list#/list/all/${encodeURIComponent(directory.id)}-${encodeURIComponent(directory.name)}`;
  }

  async function navigationSnapshot(value,{since}={}){
    const directory=targetDirectory(value),current=await currentDirectory();
    const observations=typeof context.getObserved==='function'?context.getObserved().responses:[];
    const listed=observations.some(response=>{
      let url;try{url=new URL(response.url);}catch{return false;}
      return response.at>=since&&url.origin==='https://pc-api.uc.cn'&&url.pathname==='/1/clouddrive/file/sort'&&(url.searchParams.get('pdir_fid')||'0')===directory.id&&envelope(response.body)&&Array.isArray(response.body.data?.list);
    });
    return {directory:current,ready:current.id===directory.id&&current.path===directory.path&&listed};
  }

  async function locate(value) {
    const entry = owned(value);
    const directory = entry.isDirectory ? targetDirectory(entry) : await resolveDirectory(entry.parentId);
    if (typeof webContents.loadURL !== 'function') throw fail('original page cannot navigate.', 'UC_PAGE_REQUIRED');
    await webContents.loadURL(directoryUrl(directory));
  }

  return {
    homeUrl: HOME, capabilities: CAPABILITIES,
    rootDirectory: { ...ROOT }, directoryUrl,
    features: FEATURES,
    inspect: inspectIdentity, inspectIdentity, currentDirectory, navigationSnapshot, list, quota, search, createFolder, rename, move, remove,
    selection, createShare, shareStats, checkShare, transferShare, locate,
    resolveDownload: createDownloadResolver({ account, session: context.session, request, shareId,
      identifier: id, validatePasscode: passcode, validShareToken: shareToken }),
    resumeShare: (entry, options, checkpoint) => {
      if (!id(checkpoint?.taskId) || checkpoint.taskId === '0') throw new TypeError('UC requires a real pending share task id.');
      return createShare(entry, options, checkpoint);
    },
    uploadInputSelector: () => 'input[type="file"]:not([webkitdirectory])',
  };
}

module.exports = { createAdapter, FEATURES };
