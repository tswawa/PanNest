'use strict';

const { createHash, randomInt } = require('node:crypto');
const { cleanName } = require('./profile-utils.cjs');
const { createDownloadResolver } = require('./uc-quark-download.cjs');

const HOME_URL = 'https://pan.quark.cn/#/list/all/0';
const API_ORIGIN = 'https://drive-pc.quark.cn';
const ROOT = Object.freeze({ id: '0', path: '/', name: '/' });
const PAGE_SIZE = 100;
const MAX_LIST_PAGES = 1000;
const MAX_SHARE_STATS_PAGES = 5;
// Own-share visits, saves and downloads: https://github.com/lich0821/QuarkPan/blob/ca311f6eaf3a50374371ad0e6900d85c992c7788/quark_client/cli/commands/share_commands.py#L320-L325
const SHARE_COUNTERS = { downloads: 'download_pv', saves: 'save_pv', views: 'click_pv' };
const MAX_TASK_POLLS = 20;
const REQUEST_TIMEOUT = 15000;
const SELECTION_MESSAGE = '\u8bf7\u5728\u539f\u7f51\u9875\u9009\u62e9\u6587\u4ef6\u5e76\u5237\u65b0\u9009\u62e9';
const CAPABILITIES = Object.freeze({
  passwordModes: Object.freeze(['none', 'random', 'custom']),
  expireDays: Object.freeze([0, 1, 7, 30]),
  source: 'Source-code reference, not live-account verified: https://github.com/ihmily/QuarkPanTool/blob/0ecfbb0152da0d3364bbee32cbf30a1b0ab31b4a/quark.py#L507',
});

// Read only bounded file-list state; never inspect cookies, storage, or app-wide stores.
const PAGE_STATE_SCRIPT = String.raw`(() => {
  const LIMIT = 5000;
  const ids = new Set();
  const entries = new Map();
  let incomplete = false;
  const idOf = value => {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
    return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(value) ? value : null;
  };
  const own = (object, key) => {
    if (!object || typeof object !== 'object') return undefined;
    try { const d = Object.getOwnPropertyDescriptor(object, key); return d && 'value' in d ? d.value : undefined; }
    catch { return undefined; }
  };
  const record = value => {
    const fid = idOf(own(value, 'fid'));
    if (!fid) return null;
    const result = { fid };
    for (const key of ['pdir_fid', 'file_name', 'name', 'size', 'dir', 'isDirectory', 'file_type', 'updated_at', 'l_updated_at']) {
      const field = own(value, key);
      if (typeof field === 'string' || typeof field === 'boolean' || (typeof field === 'number' && Number.isFinite(field))) {
        result[key] = typeof field === 'string' ? field.slice(0, 4096) : field;
      }
    }
    return result;
  };
  const add = value => {
    const item = record(value);
    const id = item ? item.fid : idOf(value);
    if (!id) { incomplete = true; return false; }
    if (ids.size >= LIMIT && !ids.has(id)) { incomplete = true; return false; }
    ids.add(id);
    if (item) entries.set(id, item);
    return true;
  };
  const rowRecord = props => {
    for (const key of ['record', 'item', 'file', 'rowData', 'data']) {
      const item = record(own(props, key));
      if (item) return item;
    }
    return record(props);
  };
  const rows = new Set(document.querySelectorAll(
    '[role="row"][aria-selected="true"],[data-fid][aria-selected="true"],[data-row-key][aria-selected="true"],' +
    '[data-file-id][aria-selected="true"],' +
    '[data-fid][data-selected="true"],.ant-table-row-selected,.ant-list-item-selected,' +
    '.file-item.selected,.file-list-item.selected'
  ));
  for (const input of document.querySelectorAll('input[type="checkbox"]:checked,[role="checkbox"][aria-checked="true"],.ant-checkbox-checked')) {
    const row = input.closest('[data-row-key],[data-fid],[data-file-id],.ant-table-row,.ant-list-item,.file-item,.file-list-item,[role="row"]');
    if (row && !row.querySelector('th,[role="columnheader"]')) rows.add(row);
  }
  if (rows.size > LIMIT) incomplete = true;
  for (const row of Array.from(rows).slice(0, LIMIT)) {
    let found = false;
    let attributeId;
    for (const attr of ['data-fid', 'data-file-id', 'data-row-key']) {
      const id = idOf(row.getAttribute(attr));
      if (id) { add(id); attributeId = id; found = true; break; }
    }
    let keys = [];
    try { keys = Object.keys(row).slice(0, 100); } catch {}
    const propsKey = keys.find(key => key.startsWith('__reactProps$'));
    let item = rowRecord(own(row, propsKey));
    const fiberKey = keys.find(key => key.startsWith('__reactFiber$') || key.startsWith('__reactInternalInstance$'));
    let fiber = own(row, fiberKey);
    for (let i = 0; !item && fiber && i < 6; i++, fiber = own(fiber, 'return')) item = rowRecord(own(fiber, 'memoizedProps'));
    let component = own(row, '__vueParentComponent');
    for (let i = 0; !item && component && i < 4; i++, component = own(component, 'parent')) item = rowRecord(own(component, 'props'));
    if (item) {
      if (attributeId && attributeId !== item.fid) incomplete = true;
      else add(item);
      found = true;
    }
    if (!found) incomplete = true;
  }
  if (!rows.size) {
    const selectionKeys = ['selectedRowKeys', 'selectedKeys', 'selectedFileIds', 'selectedFids', 'checkedFids', 'selectedFiles', 'selectedFileList', 'selectedRows'];
    let selectionGroup;
    const inspect = value => {
      for (const key of selectionKeys) {
        const selected = own(value, key);
        if (!Array.isArray(selected)) continue;
        if (selected.length > LIMIT) incomplete = true;
        const group = selected.slice(0, LIMIT).map(item => record(item)?.fid || idOf(item));
        if (group.some(id => !id)) { incomplete = true; continue; }
        const distinct = Array.from(new Set(group)).sort();
        if (selectionGroup && (distinct.length !== selectionGroup.length || distinct.some((id, i) => id !== selectionGroup[i]))) {
          incomplete = true;
          continue;
        }
        selectionGroup = distinct;
        for (const item of selected.slice(0, LIMIT)) add(item);
      }
    };
    for (const node of Array.from(document.querySelectorAll('.ant-table-wrapper,[role="grid"],.file-list,[class*="file-list-container"]')).slice(0, 8)) {
      let keys = [];
      try { keys = Object.keys(node).slice(0, 100); } catch {}
      inspect(own(node, keys.find(key => key.startsWith('__reactProps$'))));
      let fiber = own(node, keys.find(key => key.startsWith('__reactFiber$')));
      for (let i = 0; fiber && i < 6; i++, fiber = own(fiber, 'return')) {
        inspect(own(fiber, 'memoizedProps'));
        let hook = own(fiber, 'memoizedState');
        inspect(hook);
        for (let h = 0; hook && h < 8; h++, hook = own(hook, 'next')) inspect(own(hook, 'memoizedState'));
      }
      let component = own(node, '__vueParentComponent');
      for (let i = 0; component && i < 4; i++, component = own(component, 'parent')) {
        inspect(own(component, 'props'));
        inspect(own(component, 'setupState'));
      }
    }
  }
  const breadcrumbs = [];
  const container = document.querySelector('.ant-breadcrumb,[aria-label="breadcrumb"],[aria-label="Breadcrumb"],.breadcrumb,[class*="breadcrumb"]');
  if (container) {
    const parts = container.querySelectorAll('.ant-breadcrumb-link,.breadcrumb-item,[class*="breadcrumb-item"],a');
    const seen = new Set();
    for (const part of Array.from(parts).slice(0, 64)) {
      const link = part.matches('a') ? part : part.querySelector('a');
      const name = (part.innerText || part.textContent || '').trim().slice(0, 1024);
      const href = link ? link.href : '';
      const id = idOf(part.getAttribute('data-fid')) || idOf(part.getAttribute('data-row-key'));
      const key = id + ':' + href + ':' + name;
      if (name && !seen.has(key)) { breadcrumbs.push({ id, name, href }); seen.add(key); }
    }
  }
  return { url: location.href, selectedIds: Array.from(ids), selectedEntries: Array.from(entries.values()), selectionIncomplete: incomplete, breadcrumbs };
})()`;

class QuarkError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'QuarkError';
    Object.assign(this, details);
  }
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function envelopeOK(payload, { allowOkCode = false } = {}) {
  if (!object(payload) || payload.success === false) return false;
  const hasCode = payload.code !== undefined;
  const hasStatus = payload.status !== undefined;
  const okCode = payload.code === 0 || payload.code === '0' || (allowOkCode && payload.success === true && payload.code === 'OK');
  if (hasCode && !okCode) return false;
  if (hasStatus && payload.status !== 200 && payload.status !== '200') return false;
  return hasCode || hasStatus || payload.success === true;
}

function identifier(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value) ? value : null;
}

function identityField(key, value, context) {
  if (typeof value === 'number' && /^(?:uid|user_id|userId|member_id|open_id)$/.test(key) && /^\d+$/.test(context?.source)) return context.source;
  return value;
}

function accountProfile(data) {
  const user = object(data.user_info) ? data.user_info : object(data.user) ? data.user : {};
  const remoteUserId = [data.uid, data.user_id, data.userId, user.uid, user.user_id, user.userId,
    data.open_id, data.member_id, user.open_id].map(identifier).find(id => id && id !== '0');
  const name = [data.nickname, user.nickname, data.nick_name, data.user_name, user.name].map(cleanName).find(Boolean);
  return {remoteUserId, name};
}

// Some logged-in Quark profiles omit uid entirely. Bind only after /file/sort
// succeeds; combine the member marker and creation time, never mutable names or space usage.
function memberFingerprint(data) {
  if (typeof data.uhx6 !== 'string' || !/^[A-Za-z0-9_-]{6}$/.test(data.uhx6)) return;
  const created = Number(data.created_at);
  if (!Number.isSafeInteger(created) || created <= 0) return;
  return 'quark-member-' + createHash('sha256').update(`${data.uhx6}:${created}`).digest('hex');
}

function validPath(value) {
  return typeof value === 'string' && value.startsWith('/') && !/[\u0000-\u001f]/.test(value)
    && !value.split('/').some(part => part === '.' || part === '..');
}

function joinPath(parent, name) {
  return `${parent === '/' ? '' : parent.replace(/\/$/, '')}/${name}`;
}

function timestamp(value) {
  if (value === undefined || value === null || value === '' || value === 0 || value === '0') return undefined;
  const numeric = typeof value === 'number' || /^\d+(?:\.\d+)?$/.test(String(value));
  const date = numeric ? new Date(Number(value) * (Number(value) < 1e12 ? 1000 : 1)) : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function safeMessage(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\b(cookie|set-cookie|authorization)\s*[:=].*/gi, '$1=[redacted]')
    .replace(/\b([\w-]*(?:token|secret)|__pus|__puus|passcode|password)\s*["']?\s*[:=]\s*["']?[^\s,;"'}]+/gi, '$1=[redacted]')
    .slice(0, 240);
}

function authFailure(status, code, message) {
  return Number(status) === 401 || Number(code) === 401 || Number(code) === 31001
    || /require\s+login|not\s+log(?:ged)?\s*in|login\s*(?:required|expired)|unauthori[sz]ed|\u672a\u767b\u5f55|\u8bf7.{0,12}\u767b\u5f55|\u767b\u5f55.{0,6}(?:\u5931\u6548|\u8fc7\u671f)/i.test(message || '');
}

function rateLimitFailure(status, code, message) {
  return Number(status) === 429 || [31005, 41012, 40001, 41017].includes(Number(code))
    || /too\s*many|rate\s*limit|\u9891\u7e41|\u9a8c\u8bc1\u7801|captcha/i.test(message || '');
}

function shareIdFromUrl(value) {
  let url;
  try { if (typeof value === 'string') url = new URL(value); } catch {}
  const match = url && /^\/s\/([A-Za-z0-9]{1,256})\/?$/.exec(url.pathname);
  if (!url || url.origin !== 'https://pan.quark.cn' || url.username || url.password || !match) {
    throw new TypeError('Quark requires an official HTTPS share-page URL.');
  }
  return match[1];
}

function validShareToken(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(value);
}

function validatePasscode(value) {
  if (typeof value !== 'string' || (value !== '' && (value.length !== 4 || !/^[A-Za-z0-9]{4}$/.test(value)))) {
    throw new TypeError('Quark share passcode must be empty or exactly four ASCII letters or digits.');
  }
  return value;
}

function directoryRoute(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.origin !== 'https://pan.quark.cn') return null;
  const match = /^#\/list\/all(?:\/([^/?#]+))?\/?$/.exec(url.hash.split('?')[0]);
  if (!match) return null;
  if (!match[1] || match[1] === '0') return { id: '0', name: '/' };
  let segment;
  try { segment = decodeURIComponent(match[1]); } catch { return null; }
  const split = segment.indexOf('-');
  const id = identifier(split === -1 ? segment : segment.slice(0, split));
  const name = split === -1 ? undefined : segment.slice(split + 1);
  return id ? { id, name } : null;
}

function directoryUrl(id, name) {
  if (id === '0') return HOME_URL;
  return `https://pan.quark.cn/#/list/all/${encodeURIComponent(id)}${name ? `-${encodeURIComponent(name)}` : ''}`;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function createAdapter(context) {
  if (!context || !context.account || context.account.provider !== 'quark' || !context.session || typeof context.session.fetch !== 'function') {
    throw new TypeError('Quark adapter requires a quark account and its isolated Electron session.');
  }
  const { account, session, webContents } = context;
  const known = new Map();
  const directoryHints = new Map([['0', ROOT]]);
  let latestObservedDirectory = null;

  async function request(path, { method = 'GET', query = {}, body, operation = path, accountInfo = false, readOnly = false, reviver, downloadRead = false, signal } = {}) {
    const origin = downloadRead && path.startsWith('/share/sharepage/') ? 'https://drive-h.quark.cn' : API_ORIGIN;
    const url = new URL(accountInfo ? '/account/info' : `/1/clouddrive${path}`, accountInfo ? 'https://pan.quark.cn' : origin);
    const params = accountInfo ? { fr: 'pc', platform: 'pc' } : { pr: 'ucpro', fr: 'pc', uc_param_str: '' };
    for (const [key, value] of Object.entries({ ...params, ...query })) url.searchParams.set(key, String(value));
    const write = method !== 'GET' && !readOnly;
    const attempts = write || downloadRead ? 1 : 2;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        url.searchParams.set('__t', String(Date.now()));
        let response;
        try {
          response = await session.fetch(url.href, {
            method,
            credentials: 'include',
            cache: 'no-store',
            redirect: 'error',
            signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT)]) : AbortSignal.timeout(REQUEST_TIMEOUT),
            headers: {
              Accept: 'application/json',
              Origin: 'https://pan.quark.cn',
              Referer: 'https://pan.quark.cn/',
              ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          });
        } catch {
          throw new QuarkError(`Quark ${operation}: network request failed or timed out.${write ? ' The write outcome is unknown; refresh the original page before retrying.' : ''}`, {
            code: 'QUARK_NETWORK_ERROR', retryable: true, uncertain: write,
          });
        }
        let payload;
        try { payload = reviver ? JSON.parse(await response.text(), reviver) : await response.json(); } catch {
          const rateLimited = Number(response.status) === 429;
          throw new QuarkError(`Quark ${operation}: HTTP ${response.status}, invalid JSON response. Open the original page to check login or verification.`, {
            code: rateLimited ? 'QUARK_RATE_LIMITED' : Number(response.status) === 401 ? 'QUARK_LOGIN_REQUIRED' : 'QUARK_INVALID_RESPONSE',
            loginRequired: Number(response.status) === 401,
            retryable: !rateLimited && Number(response.status) >= 500,
            ...(rateLimited ? { rateLimited: true } : {}),
            uncertain: write,
          });
        }
        const remoteCode = object(payload) ? payload.code : undefined;
        const remoteMessage = object(payload) ? payload.message || payload.msg || payload.error : '';
        const rateLimited = rateLimitFailure(response.status, remoteCode, typeof remoteMessage === 'string' ? remoteMessage : '');
        if (!response.ok || !envelopeOK(payload, { allowOkCode: accountInfo }) || rateLimited) {
          const remoteStatus = object(payload) ? payload.status : undefined;
          const message = safeMessage(remoteMessage);
          const loginRequired = authFailure(response.status, remoteCode, message) || authFailure(remoteStatus, remoteCode, message);
          const data = object(payload) && object(payload.data) ? payload.data : {};
          throw new QuarkError(`Quark ${operation} failed (HTTP ${response.status}, status=${remoteStatus ?? 'missing'}, code=${remoteCode ?? 'missing'})${message ? `: ${message}` : '.'}`, {
            code: rateLimited ? 'QUARK_RATE_LIMITED' : loginRequired ? 'QUARK_LOGIN_REQUIRED' : 'QUARK_API_ERROR',
            remoteCode, remoteStatus, loginRequired,
            retryable: !rateLimited && (response.status === 408 || response.status >= 500),
            ...(rateLimited ? { rateLimited: true } : {}),
            ...(identifier(data.task_id) ? { taskId: identifier(data.task_id) } : {}),
            ...(identifier(data.share_id) ? { remoteShareId: identifier(data.share_id) } : {}),
          });
        }
        return payload;
      } catch (error) {
        if (attempt + 1 >= attempts || !error.retryable || error.loginRequired) throw error;
        await sleep(300 * (attempt + 1));
      }
    }
  }

  function remember(raw, parentId, forceDirectory = false) {
    if (!object(raw)) return null;
    const id = identifier(raw.fid ?? raw.id);
    const name = raw.file_name ?? raw.name;
    if (!id || typeof name !== 'string' || !name || /[\u0000/]/.test(name)) return null;
    let isDirectory;
    if (forceDirectory) isDirectory = true;
    else if (typeof raw.dir === 'boolean') isDirectory = raw.dir;
    else if (raw.dir === 0 || raw.dir === 1 || raw.dir === '0' || raw.dir === '1') isDirectory = Number(raw.dir) === 1;
    else if (typeof raw.isDirectory === 'boolean') isDirectory = raw.isDirectory;
    else if ([0, 1, '0', '1'].includes(raw.file_type)) isDirectory = Number(raw.file_type) === 0;
    const parentValue = raw.pdir_fid ?? raw.parentId ?? parentId;
    const parent = identifier(parentValue);
    if (parentValue !== undefined && !parent) return null;
    const sizeValue = raw.size === undefined && isDirectory ? 0 : raw.size;
    const size = typeof sizeValue === 'number' || (typeof sizeValue === 'string' && /^\d+$/.test(sizeValue)) ? Number(sizeValue) : NaN;
    const item = {
      id, name, parentId: parent, isDirectory,
      size: Number.isSafeInteger(size) && size >= 0 ? size : undefined,
      modifiedAt: timestamp(raw.updated_at ?? raw.l_updated_at ?? raw.modifiedAt),
      ...(validPath(raw.path) ? { path: raw.path } : {}),
    };
    known.set(id, item);
    if (known.size > 20000) known.delete(known.keys().next().value);
    return item;
  }

  function knownDirectory(id, visited = new Set()) {
    if (directoryHints.has(id)) return { ...directoryHints.get(id) };
    if (visited.has(id)) return null;
    visited.add(id);
    const item = known.get(id);
    if (!item || !item.isDirectory) return null;
    if (item.path) return { id, path: item.path, name: item.name };
    const parent = item.parentId && knownDirectory(item.parentId, visited);
    return parent ? { id, path: joinPath(parent.path, item.name), name: item.name } : null;
  }

  function ingestBreadcrumbs(items) {
    if (!Array.isArray(items) || items.length > 64) return;
    let parentId = '0';
    for (const item of items) {
      if (!object(item)) continue;
      const id = identifier(item.fid ?? item.id);
      if (id === '0') { parentId = '0'; continue; }
      const remembered = remember(item, parentId, true);
      if (remembered) parentId = remembered.id;
    }
  }

  function ingestObserved() {
    if (typeof context.getObserved !== 'function') return { url: '' };
    let observed;
    try { observed = context.getObserved(); } catch { return { url: '' }; }
    if (!object(observed)) return { url: '' };
    const responses = Array.isArray(observed.responses) ? observed.responses.slice(-128) : [];
    responses.sort((a, b) => Number(a.at || 0) - Number(b.at || 0));
    for (const response of responses) {
      let url;
      try { url = new URL(response.url); } catch { continue; }
      if (url.protocol !== 'https:' || !['drive-pc.quark.cn', 'drive.quark.cn'].includes(url.hostname)
        || url.pathname !== '/1/clouddrive/file/sort') continue;
      let payload = response.body;
      if (typeof payload === 'string' && payload.length <= 2 * 1024 * 1024) {
        try { payload = JSON.parse(payload); } catch { continue; }
      }
      if (!envelopeOK(payload) || !object(payload.data) || !Array.isArray(payload.data.list)) continue;
      const parentId = identifier(url.searchParams.get('pdir_fid'));
      if (!parentId) continue;
      for (const raw of payload.data.list.slice(0, 1000)) remember(raw, parentId);
      ingestBreadcrumbs(payload.data.breadcrumbs ?? payload.data.breadcrumb ?? payload.data.path);
      const info = payload.data.current_directory ?? payload.data.dir_info;
      if (object(info)) remember(info, undefined, true);
      const at = Number(response.at) || 0;
      if (!latestObservedDirectory || at >= latestObservedDirectory.at) latestObservedDirectory = { id: parentId, at };
    }
    return observed;
  }

  function liveUrl(fallback = '') {
    try { return webContents && typeof webContents.getURL === 'function' ? webContents.getURL() || fallback : fallback; }
    catch { return fallback; }
  }

  async function pageState() {
    const observed = ingestObserved();
    const fallback = liveUrl(observed.url || '');
    let pageUrl;
    try { pageUrl = new URL(fallback); } catch {}
    if (!pageUrl || pageUrl.origin !== 'https://pan.quark.cn' || !webContents || typeof webContents.executeJavaScript !== 'function') return { url: fallback };
    let timer;
    try {
      const result = await Promise.race([
        webContents.executeJavaScript(PAGE_STATE_SCRIPT, false),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Page inspection timed out.')), 5000); }),
      ]);
      return { ...(object(result) ? result : {}), url: liveUrl(object(result) && result.url ? result.url : fallback) };
    } catch {
      return { url: liveUrl(fallback), selectionIncomplete: true };
    } finally { clearTimeout(timer); }
  }

  function pageDirectory(state) {
    let route = directoryRoute(state.url);
    if (!route && latestObservedDirectory && Date.now() - latestObservedDirectory.at < 120000) {
      let url;
      try { url = new URL(state.url); } catch {}
      if (url && url.origin === 'https://pan.quark.cn' && url.pathname === '/' && (!url.hash || url.hash === '#/')) route = { id: latestObservedDirectory.id };
    }
    if (!route) throw new QuarkError('Quark current directory is unavailable. Open a directory in the original drive page and refresh.', { code: 'QUARK_DIRECTORY_UNAVAILABLE' });
    if (route.id === '0') return { ...ROOT };
    const crumbs = Array.isArray(state.breadcrumbs) ? state.breadcrumbs.slice(0, 64) : [];
    const resolvedCrumbs = [];
    let completeBreadcrumbs = true;
    for (let index = 0; index < crumbs.length; index++) {
      const crumb = crumbs[index];
      if (!object(crumb) || typeof crumb.name !== 'string' || !crumb.name || (crumb.name.includes('/') && !(index === 0 && crumb.name === '/'))) { completeBreadcrumbs = false; continue; }
      const linked = directoryRoute(crumb.href);
      let id = identifier(crumb.id) || (linked && linked.id);
      if (!id && index === 0 && /^(?:\/|All files|\u5168\u90e8\u6587\u4ef6|\u6211\u7684\u6587\u4ef6|\u6839\u76ee\u5f55|\u5168\u90e8)$/i.test(crumb.name.trim())) id = '0';
      if (!id && index === crumbs.length - 1 && (!route.name || route.name === crumb.name)) id = route.id;
      if (!id || (linked && linked.id !== id)) completeBreadcrumbs = false;
      if (id && (!resolvedCrumbs.length || resolvedCrumbs.at(-1).id !== id)) resolvedCrumbs.push({ id, name: crumb.name });
    }
    if (completeBreadcrumbs && resolvedCrumbs[0]?.id === '0' && resolvedCrumbs.at(-1)?.id === route.id) ingestBreadcrumbs(resolvedCrumbs);
    const directory = knownDirectory(route.id);
    if (!directory) throw new QuarkError(`Quark directory ${route.id}: its full path cannot be confirmed. Open its parent directory in the original page, then refresh.`, { code: 'QUARK_DIRECTORY_UNAVAILABLE' });
    return directory;
  }

  async function currentDirectory() {
    return pageDirectory(await pageState());
  }

  function targetDirectory(value) {
    if (!object(value) || !identifier(value.id) || !validPath(value.path) || typeof value.name !== 'string') {
      throw new TypeError('Quark requires a directory with a real id, absolute path, and name.');
    }
    const directory = { id: identifier(value.id), path: value.path === '/' ? '/' : value.path.replace(/\/$/, ''), name: value.name };
    if ((directory.id === '0') !== (directory.path === '/')) throw new TypeError('Quark root directory must have id 0 and path /.');
    directoryHints.set(directory.id, directory);
    return directory;
  }

  function entryFrom(item, directory) {
    if (!item || !item.id || typeof item.isDirectory !== 'boolean' || item.size === undefined) {
      throw new QuarkError('Quark file response omitted a real fid, file type, name, or valid size.', { code: 'QUARK_INVALID_ENTRY' });
    }
    if (item.parentId && item.parentId !== directory.id) throw new QuarkError(`Quark entry ${item.id} belongs to another directory. Refresh the original page.`, { code: 'QUARK_DIRECTORY_CHANGED' });
    return {
      id: item.id, provider: 'quark', accountId: account.id, parentId: directory.id,
      name: item.name, path: joinPath(directory.path, item.name), isDirectory: item.isDirectory, size: item.size,
      ...(item.modifiedAt ? { modifiedAt: item.modifiedAt } : {}),
    };
  }

  async function list(value) {
    const directory = targetDirectory(value);
    const entries = new Map();
    let firstTotal;
    let consistent = true;
    for (let page = 1; page <= MAX_LIST_PAGES; page++) {
      const payload = await request('/file/sort', {
        operation: 'list directory', query: {
          pdir_fid: directory.id, _page: page, _size: PAGE_SIZE, _fetch_total: 1,
          _fetch_sub_dirs: 1, fetch_all_file: 1, fetch_risk_file_name: 1, _sort: 'file_type:asc,file_name:asc',
        },
      });
      if (!object(payload.data) || !Array.isArray(payload.data.list)) throw new QuarkError('Quark directory response omitted data.list.', { code: 'QUARK_INVALID_RESPONSE' });
      ingestBreadcrumbs(payload.data.breadcrumbs ?? payload.data.breadcrumb ?? payload.data.path);
      const rawEntries = payload.data.list;
      const metadata = object(payload.metadata) ? payload.metadata : object(payload.data.metadata) ? payload.data.metadata : {};
      const total = metadata._total === undefined ? undefined : Number(metadata._total);
      if (total !== undefined && (metadata._total === null || metadata._total === '' || !Number.isSafeInteger(total) || total < 0)) throw new QuarkError('Quark directory response returned an invalid total.', { code: 'QUARK_INVALID_RESPONSE' });
      if (metadata._page !== undefined && Number(metadata._page) !== page) throw new QuarkError('Quark returned the wrong directory page; the listing is incomplete.', { code: 'QUARK_PAGINATION_ERROR' });
      if (page === 1) firstTotal = total;
      else if (total !== firstTotal) consistent = false;
      const before = entries.size;
      for (const raw of rawEntries) {
        const entry = entryFrom(remember(raw, directory.id), directory);
        if (entries.has(entry.id)) consistent = false;
        entries.set(entry.id, entry);
      }
      if (total !== undefined && entries.size >= total) return { entries: [...entries.values()], complete: consistent && entries.size === total };
      if (!rawEntries.length) return { entries: [...entries.values()], complete: consistent && total === undefined };
      if (entries.size === before) return { entries: [...entries.values()], complete: false };
    }
    return { entries: [...entries.values()], complete: false };
  }

  async function quota() {
    const payload = await request('/member', { query: { fetch_subscribe: 'true', fetch_identity: 'true' }, operation: 'quota' });
    const data = object(payload.data) ? payload.data : {};
    const capacities = [data.total_capacity, data.use_capacity];
    if (capacities.some(value => !['number', 'string'].includes(typeof value) || String(value).trim() === '' || !Number.isFinite(Number(value)) || Number(value) < 0)) {
      throw new QuarkError('Quark quota response omitted valid total_capacity or use_capacity.', { code: 'QUARK_INVALID_RESPONSE' });
    }
    return { used: Number(data.use_capacity), total: Number(data.total_capacity), updatedAt: new Date().toISOString() };
  }

  async function search(query, { limit = PAGE_SIZE } = {}) {
    if (typeof query !== 'string' || !query.trim() || query.trim().length > 200) {
      throw new TypeError('Quark search query must contain between 1 and 200 characters.');
    }
    if (!Number.isFinite(Number(limit))) throw new TypeError('Quark search limit must be a finite number.');
    limit = Math.max(1, Math.min(PAGE_SIZE, Math.trunc(Number(limit))));
    ingestObserved();
    const payload = await request('/file/search', {
      query: { q: query.trim(), _page: '1', _size: String(limit), _fetch_total: '1', _sort: 'file_type:asc,updated_at:desc' },
      operation: 'search',
    });
    if (!object(payload.data) || !Array.isArray(payload.data.list)) {
      throw new QuarkError('Quark search response omitted data.list.', { code: 'QUARK_INVALID_RESPONSE' });
    }
    const metadata = object(payload.metadata) ? payload.metadata : object(payload.data.metadata) ? payload.data.metadata : {};
    const totalValue = metadata._total === undefined ? payload.data.total : metadata._total;
    const total = totalValue === undefined ? undefined : Number(totalValue);
    if (total !== undefined && (!['number', 'string'].includes(typeof totalValue) || String(totalValue).trim() === '' || !Number.isSafeInteger(total) || total < 0)) {
      throw new QuarkError('Quark search response returned an invalid total.', { code: 'QUARK_INVALID_RESPONSE' });
    }
    if (metadata._page !== undefined && Number(metadata._page) !== 1) {
      throw new QuarkError('Quark returned the wrong search page; the results are incomplete.', { code: 'QUARK_PAGINATION_ERROR' });
    }
    const items = payload.data.list.map(raw => remember(raw));
    const entries = items.map(item => {
      const parentId = item?.parentId || '0';
      return entryFrom(item, knownDirectory(parentId) || { id: parentId, path: '/' });
    });
    return { entries, complete: payload.data.list.length < limit && (total === undefined || entries.length >= total) };
  }

  // Login redirects through /list before the directory component mounts. Only
  // the two authenticated API reads, not the current route, establish identity.
  async function inspectIdentity(directory = ROOT) {
    let info;
    try { info = await request('', { accountInfo: true, operation: 'inspect account', reviver:identityField }); }
    catch (error) {
      if (error.loginRequired) return { connection: 'login_required', directory: directory || { ...ROOT } };
      throw error;
    }
    if (!object(info.data)) return { connection: 'login_required', directory: directory || { ...ROOT } };
    const probeDirectory = directory || { ...ROOT };
    try {
      const probe = await request('/file/sort', { operation: 'verify drive access', query: { pdir_fid: probeDirectory.id, _page: 1, _size: 1, _fetch_total: 1 } });
      if (!object(probe.data) || !Array.isArray(probe.data.list)) throw new QuarkError('Quark login check omitted directory data.', { code: 'QUARK_INVALID_RESPONSE' });
      for (const raw of probe.data.list) remember(raw, probeDirectory.id);
    } catch (error) {
      if (error.loginRequired) return { connection: 'login_required', directory: directory || { ...ROOT } };
      throw error;
    }
    let {remoteUserId,name} = accountProfile(info.data);
    const boundByMember=account.remoteUserId?.startsWith('quark-member-');
    if (!remoteUserId || boundByMember) {
      const member = await request('/member', { query:{fetch_identity:'true',fetch_subscribe:'true'}, operation:'verify member identity', reviver:identityField });
      const data=member.data || {};
      const profile=accountProfile(data);
      remoteUserId=boundByMember?memberFingerprint(data):profile.remoteUserId||memberFingerprint(data);
      name ||= profile.name;
    }
    return {
      connection: remoteUserId ? 'connected' : 'unknown', directory:{...probeDirectory},
      ...(remoteUserId ? { remoteUserId } : {}), ...(name ? { name } : {}),
    };
  }

  async function inspect() {
    let directory, directoryError;
    try { directory = await currentDirectory(); } catch (error) { directoryError = error; }
    const result=await inspectIdentity(directory);
    if (result.connection==='login_required')return result;
    if (directoryError) {
      let url;
      try { url = new URL(liveUrl()); } catch { /* A closed or foreign page cannot supply a fallback. */ }
      const nonDirectoryPage = url?.origin === 'https://pan.quark.cn' && url.pathname === '/'
        && !/^#\/list\/all(?:[/?#]|$)/.test(url.hash);
      if (directoryError.code !== 'QUARK_DIRECTORY_UNAVAILABLE' || !nonDirectoryPage) throw directoryError;
    }
    return result;
  }

  async function createFolder(value, name) {
    const directory = targetDirectory(value);
    if (typeof name !== 'string' || !name.trim() || name === '.' || name === '..' || name.length > 255 || /[\\/\u0000-\u001f]/.test(name)) {
      throw new TypeError('Quark folder name must be nonempty, at most 255 characters, and contain no path separators or control characters.');
    }
    const payload = await request('/file', {
      method: 'POST', operation: 'create folder',
      body: { pdir_fid: directory.id, file_name: name, dir_path: '', dir_init_lock: false },
    });
    const raw = object(payload.data) && object(payload.data.file) ? payload.data.file : payload.data;
    if (!object(raw) || !identifier(raw.fid)) throw new QuarkError('Quark accepted folder creation but returned no fid. Refresh the original directory before retrying.', { code: 'QUARK_INVALID_RESPONSE', uncertain: true });
    const item = remember({ ...raw, file_name: raw.file_name ?? name, pdir_fid: raw.pdir_fid ?? directory.id, size: 0 }, directory.id, true);
    return entryFrom(item, directory);
  }

  function selectedIds(state) {
    if (state.selectionIncomplete) throw new QuarkError(SELECTION_MESSAGE, { code: 'QUARK_SELECTION_REQUIRED' });
    const ids = Array.isArray(state.selectedIds) ? state.selectedIds.map(identifier) : [];
    if (!ids.length || ids.some(id => !id || id === '0') || ids.length > 5000) throw new QuarkError(SELECTION_MESSAGE, { code: 'QUARK_SELECTION_REQUIRED' });
    return [...new Set(ids)];
  }

  async function selection() {
    const state = await pageState();
    const ids = selectedIds(state);
    const directory = pageDirectory(state);
    if (Array.isArray(state.selectedEntries)) for (const raw of state.selectedEntries.slice(0, 5000)) {
      if (object(raw) && ids.includes(identifier(raw.fid))) remember(raw, directory.id);
    }
    let result;
    try { result = ids.map(id => entryFrom(known.get(id), directory)); }
    catch {
      const listing = await list(directory);
      const byId = new Map(listing.entries.map(entry => [entry.id, entry]));
      result = ids.map(id => byId.get(id));
      if (result.some(entry => !entry)) throw new QuarkError(SELECTION_MESSAGE, { code: 'QUARK_SELECTION_REQUIRED' });
      const refreshed = await pageState();
      const refreshedIds = selectedIds(refreshed);
      if (pageDirectory(refreshed).id !== directory.id || refreshedIds.length !== ids.length || refreshedIds.some(id => !ids.includes(id))) {
        throw new QuarkError(SELECTION_MESSAGE, { code: 'QUARK_SELECTION_REQUIRED' });
      }
    }
    return result;
  }

  function validateEntry(entry) {
    if (!object(entry) || !identifier(entry.id) || entry.provider !== 'quark' || entry.accountId !== account.id || typeof entry.name !== 'string' || !entry.name) {
      throw new TypeError('Quark entry must have a real id and belong to this account.');
    }
    return { ...entry, id: identifier(entry.id) };
  }

  function validateEntries(values) {
    if (!Array.isArray(values) || !values.length || values.length > 200) {
      throw new TypeError('Quark requires between 1 and 200 owned entries.');
    }
    const entries = Array.from(values, validateEntry);
    if (entries.some(entry => entry.id === '0' || !validPath(entry.path) || entry.path === '/')) {
      throw new TypeError('Quark root cannot be renamed, moved, or deleted; entries require real absolute paths.');
    }
    if (new Set(entries.map(entry => entry.id)).size !== entries.length) throw new TypeError('Quark entries must have distinct real ids.');
    return entries;
  }

  function relocateEntry(entry, name, path, parentId = entry.parentId) {
    if (entry.isDirectory) {
      const prefix = `${entry.path.replace(/\/+$/, '')}/`;
      for (const item of known.values()) if (item.path?.startsWith(prefix)) item.path = `${path}/${item.path.slice(prefix.length)}`;
      for (const [id, directory] of directoryHints) {
        if (directory.path.startsWith(prefix)) directoryHints.set(id, { ...directory, path: `${path}/${directory.path.slice(prefix.length)}` });
      }
      directoryHints.set(entry.id, { id: entry.id, name, path });
    }
    const updated = { ...entry, parentId, name, path };
    remember(updated);
    return updated;
  }

  async function rename(value, newName) {
    const [entry] = validateEntries([value]);
    const name = typeof newName === 'string' ? newName.trim() : '';
    if (!name || name === '.' || name === '..' || name.length > 255 || /[\\/:*?"<>|\u0000-\u001f]/.test(newName)) {
      throw new TypeError('Quark file name must be nonempty, at most 255 characters, and contain no reserved characters.');
    }
    await request('/file/rename', { method: 'POST', body: { fid: entry.id, file_name: name }, operation: 'rename' });
    const parentPath = entry.path.slice(0, entry.path.lastIndexOf('/')) || '/';
    return relocateEntry(entry, name, joinPath(parentPath, name));
  }

  async function pollTask(value, {
    operation, onData, ready = (data, status) => status === 2,
    pendingMessage = `Quark ${operation} task is not ready after bounded polling. Its task id has been retained; do not repeat the write automatically.`,
  }) {
    const taskId = identifier(value);
    if (!taskId) throw new QuarkError(`Quark ${operation} returned an invalid task id. Refresh the original page before retrying.`, { code: 'QUARK_INVALID_RESPONSE', uncertain: true });
    try {
      for (let attempt = 0; attempt < MAX_TASK_POLLS; attempt++) {
        if (attempt) await sleep(Math.min(250 * attempt, 1000));
        const task = await request('/task', { operation: `poll ${operation} task`, query: { task_id: taskId, retry_index: attempt } });
        if (!object(task.data)) throw new QuarkError(`Quark ${operation} task response omitted data.`, { code: 'QUARK_INVALID_RESPONSE' });
        if (onData) onData(task.data);
        const status = task.data.status === undefined ? undefined : Number(task.data.status);
        if (status !== undefined && (task.data.status === null || ![0, 1, 2].includes(status))) {
          const message = safeMessage(task.data.error_message || task.data.message);
          throw new QuarkError(`Quark ${operation} task failed (task status=${status})${message ? `: ${message}` : '.'}`, { code: 'QUARK_TASK_FAILED', taskStatus: status });
        }
        if (ready(task.data, status)) return task.data;
      }
      throw new QuarkError(pendingMessage, { code: 'QUARK_TASK_PENDING', uncertain: true });
    } catch (error) {
      error.taskId = taskId;
      throw error;
    }
  }

  async function move(values, value) {
    const entries = validateEntries(values);
    const target = targetDirectory(value);
    if (entries.some(entry => {
      const path = entry.path.replace(/\/+$/, '');
      return entry.id === target.id || target.path === path || target.path.startsWith(`${path}/`);
    })) throw new TypeError('Quark cannot move an entry into itself or one of its descendants.');
    const payload = await request('/file/move', {
      method: 'POST', body: { action_type: 1, to_pdir_fid: target.id, filelist: entries.map(entry => entry.id), exclude_fids: [] }, operation: 'move',
    });
    if (object(payload.data) && payload.data.task_id !== undefined) await pollTask(payload.data.task_id, { operation: 'move' });
    for (const entry of entries) relocateEntry(entry, entry.name, joinPath(target.path, entry.name), target.id);
    return { moved: entries.length };
  }

  async function remove(values) {
    const entries = validateEntries(values);
    const payload = await request('/file/delete', {
      method: 'POST', body: { action_type: 2, filelist: entries.map(entry => entry.id), exclude_fids: [] }, operation: 'delete',
    });
    if (object(payload.data) && payload.data.task_id !== undefined) await pollTask(payload.data.task_id, { operation: 'delete' });
    for (const entry of entries) {
      known.delete(entry.id);
      directoryHints.delete(entry.id);
    }
    return { removed: entries.length };
  }

  async function shareStats(remoteShareIds) {
    if (!Array.isArray(remoteShareIds)) throw new TypeError('Quark share statistics require an array of share ids.');
    const remaining = new Set(remoteShareIds.filter(id => typeof id === 'string' && identifier(id)));
    const results = [];
    let scanned = 0;
    function count(value) {
      if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
      return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    }

    for (let page = 1; remaining.size && page <= MAX_SHARE_STATS_PAGES; page++) {
      if (page > 1) await sleep(300);
      let payload;
      try {
        payload = await request('/share/mypage/detail', {
          operation: 'read own share statistics',
          query: { _page: page, _size: PAGE_SIZE, _fetch_total: 1, _order_field: 'created_at', _order_type: 'desc' },
          reviver(key, value, context) {
            // Read integer IDs from the original JSON token, before JS number rounding.
            if (key !== 'share_id' || typeof value !== 'number' || !context?.source) return value;
            return /^\d+$/.test(context.source) ? context.source : null;
          },
        });
      } catch (error) {
        // Remote errors can echo share ids, links and account details.
        const { code, loginRequired, rateLimited, retryable } = error;
        throw new QuarkError('Quark share statistics request failed.', { code, loginRequired, rateLimited, retryable });
      }
      const list = payload.data?.list;
      if (!Array.isArray(list)) throw new QuarkError('Quark share statistics omitted data.list.', { code: 'QUARK_INVALID_RESPONSE' });
      const metadata = payload.metadata ?? payload.data.metadata ?? {};
      if (metadata._page !== undefined && count(metadata._page) !== page) {
        throw new QuarkError('Quark returned the wrong share page.', { code: 'QUARK_PAGINATION_ERROR' });
      }
      for (const row of list) {
        const remoteShareId = identifier(row?.share_id);
        if (!remaining.delete(remoteShareId)) continue;
        const counters = {};
        for (const [name, field] of Object.entries(SHARE_COUNTERS)) {
          const value = count(row[field]);
          if (value !== undefined) counters[name] = value;
        }
        if (Object.keys(counters).length) results.push({ remoteShareId, ...counters });
      }
      scanned += list.length;
      const total = count(metadata._total);
      const more = metadata._has_more ?? payload.data.has_more;
      if (!list.length || (total !== undefined && scanned >= total) || [false, 0, '0'].includes(more)) break;
      if (total === undefined && more === undefined && list.length < (count(metadata._size) || PAGE_SIZE)) break;
    }
    return results;
  }

  async function checkShare(share) {
    if (!object(share) || share.provider !== 'quark') throw new TypeError('Quark share must belong to this provider.');
    const pwdId = shareIdFromUrl(share.url);
    const passcode = validatePasscode(share.code || '');
    let status = 'unknown';
    let reason;
    try {
      const payload = await request('/share/sharepage/token', { method: 'POST', body: { pwd_id: pwdId, passcode }, operation: 'check share' });
      if ((payload.code === 0 || payload.code === '0') && object(payload.data) && validShareToken(payload.data.stoken)) status = 'active';
    } catch (error) {
      if (!(error instanceof QuarkError) || error.rateLimited || error.loginRequired) throw error;
      if (error.code === 'QUARK_API_ERROR') {
        const code = Number(error.remoteCode);
        if ([41004, 41008, 41010].includes(code)) status = 'expired';
        else if ([41003, 41006, 41009, 41011, 41028].includes(code)) status = 'revoked';
        else if (code === 41002) { status = 'active'; reason = '\u63d0\u53d6\u7801\u4e0d\u5339\u914d'; }
        else if (/\u8fc7\u671f|expired/i.test(error.message)) status = 'expired';
        else if (/\u63d0\u53d6\u7801\u9519\u8bef|passcode/i.test(error.message)) { status = 'active'; reason = '\u63d0\u53d6\u7801\u4e0d\u5339\u914d'; }
        else if (/\u53d6\u6d88|\u5220\u9664|\u8fdd\u89c4|\u4e0d\u5b58\u5728|invalid|deleted|cancelled/i.test(error.message)) status = 'revoked';
      }
    }
    return { status, checkedAt: new Date().toISOString(), ...(reason ? { reason } : {}) };
  }

  function matchNewShareEntries(sources, added, before) {
    const namesBefore = new Set(before.map(entry => entry.name));
    const matched = new Set();
    for (const source of sources) {
      const name = source.file_name ?? source.name;
      const dir = source.dir ?? source.isDirectory;
      const isDirectory = [0, 1, '0', '1', false, true].includes(dir) ? Number(dir) === 1
        : [0, 1, '0', '1'].includes(source.file_type) ? Number(source.file_type) === 0 : undefined;
      if (typeof name !== 'string' || !name || isDirectory === undefined) return [];
      const suffix = isDirectory ? / ?\([1-9]\d*\)$/ : / ?\([1-9]\d*\)(?=(?:\.[^.]*)?$)/;
      const matches = added.filter(entry => entry.isDirectory === isDirectory &&
        (isDirectory || source.size === undefined || entry.size === Number(source.size)) &&
        (entry.name === name || (namesBefore.has(name) && entry.name.replace(suffix, '') === name)));
      if (matches.length !== 1 || matched.has(matches[0])) return [];
      matched.add(matches[0]);
    }
    return [...matched];
  }

  async function transferShare({ url, code = '', target, onSubmitting }) {
    const pwdId = shareIdFromUrl(url);
    const directory = targetDirectory(target);
    validatePasscode(code);
    const token = await request('/share/sharepage/token', { method: 'POST', body: { pwd_id: pwdId, passcode: code }, operation: 'read share token' });
    const stoken = object(token.data) ? token.data.stoken : undefined;
    if (!validShareToken(stoken)) throw new QuarkError('Quark share token response omitted a valid stoken.', { code: 'QUARK_INVALID_RESPONSE' });
    const detail = await request('/share/sharepage/detail', {
      query: { pwd_id: pwdId, stoken, pdir_fid: '0', force: '0', _page: '1', _size: PAGE_SIZE, _fetch_banner: '0', _fetch_share: '1', _fetch_total: '1', _sort: 'file_type:asc,updated_at:desc' },
      operation: 'read share detail',
    });
    if (!object(detail.data) || !Array.isArray(detail.data.list) || !detail.data.list.length) {
      throw new QuarkError('Quark share detail returned no files to save.', { code: 'QUARK_INVALID_RESPONSE' });
    }
    const metadata = detail.metadata ?? detail.data.metadata ?? {};
    const count = detail.data.list.length;
    const totals = [metadata._total, metadata.total, detail.data.total, detail.data._total].filter(value => value !== undefined);
    const more = [metadata._has_more, metadata.has_more, detail.data.has_more, detail.data._has_more].filter(value => value !== undefined);
    const fullPage = count >= PAGE_SIZE || count >= Number(metadata._size);
    if ((metadata._page !== undefined && ![1, '1'].includes(metadata._page)) ||
        totals.some(total => ![count, String(count)].includes(total)) || more.some(value => ![0, '0', false].includes(value)) ||
        (!totals.length && !more.length && fullPage)) {
      throw new QuarkError('Quark share listing is incomplete; no share files were saved.', { code: 'QUARK_PAGINATION_ERROR' });
    }
    const items = Array.from(detail.data.list, raw => {
      const id = object(raw) ? identifier(raw.fid) : null;
      if (!id || id === '0' || !validShareToken(raw.share_fid_token)) {
        throw new QuarkError('Quark share detail omitted a real fid or share_fid_token.', { code: 'QUARK_INVALID_RESPONSE' });
      }
      return { id, token: raw.share_fid_token };
    });
    if (new Set(items.map(item => item.id)).size !== items.length) throw new QuarkError('Quark share detail returned duplicate fids.', { code: 'QUARK_INVALID_RESPONSE' });
    const before = await list(directory);
    if (!before.complete) throw new QuarkError('Quark target listing is incomplete; no share files were saved.', { code: 'QUARK_PAGINATION_ERROR' });
    const beforeIds = new Set(before.entries.map(entry => entry.id));
    if (onSubmitting) await onSubmitting();
    const saved = await request('/share/sharepage/save', {
      method: 'POST', operation: 'save share', body: {
        fid_list: items.map(item => item.id), fid_token_list: items.map(item => item.token), to_pdir_fid: directory.id,
        pwd_id: pwdId, stoken, pdir_fid: '0', scene: 'link',
      },
    });
    const data = object(saved.data) ? saved.data : {};
    const taskId = identifier(data.task_id);
    try {
      const result = data.task_id === undefined ? data : await pollTask(data.task_id, { operation: 'save share' });
      const topFids = [result.save_as_top_fids, result.save_as?.save_as_top_fids, data.save_as_top_fids, data.save_as?.save_as_top_fids]
        .find(value => value !== undefined && !(Array.isArray(value) && !value.length));
      if (topFids !== undefined && (!Array.isArray(topFids) || topFids.some(id => !identifier(id) || identifier(id) === '0'))) {
        throw new QuarkError('Quark save task returned invalid saved fids. Refresh the target directory before retrying.', { code: 'QUARK_INVALID_RESPONSE', uncertain: true });
      }
      const savedIds = new Set((topFids || []).map(identifier));
      const after = await list(directory);
      const entries = savedIds.size
        ? after.entries.filter(entry => savedIds.has(entry.id))
        : matchNewShareEntries(detail.data.list, after.entries.filter(entry => !beforeIds.has(entry.id)), before.entries);
      if (!after.complete || entries.length !== items.length || (savedIds.size && topFids.length !== items.length)) {
        throw new QuarkError('Quark saved files could not be confirmed in the target directory. Refresh it before retrying.', { code: 'QUARK_INVALID_RESPONSE', uncertain: true });
      }
      return { entries };
    } catch (error) {
      if (taskId) error.taskId = taskId;
      error.uncertain = true;
      throw error;
    }
  }

  async function createShare(value, options, checkpoint) {
    const entry = validateEntry(value);
    if (entry.id === '0') throw new TypeError('Quark root is not a shareable file or folder.');
    if (!object(options) || !CAPABILITIES.passwordModes.includes(options.passwordMode) || !CAPABILITIES.expireDays.includes(options.expireDays)) {
      throw new TypeError('Quark share options require password mode none/random/custom and expiry 0/1/7/30 days.');
    }
    if (options.passwordMode === 'custom' && (typeof options.password !== 'string' || !/^[A-Za-z0-9]{4}$/.test(options.password))) {
      throw new TypeError('Quark custom passcode must contain exactly four ASCII letters or digits.');
    }
    const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const passcode = options.passwordMode === 'none' ? undefined : options.passwordMode === 'custom' ? options.password
      : /^[a-z0-9]{4}$/.test(options.password || '') ? options.password : Array.from({ length: 4 }, () => alphabet[randomInt(alphabet.length)]).join('');
    const expiredType = { 0: 1, 1: 2, 7: 3, 30: 4 }[options.expireDays];
    let taskId = checkpoint && identifier(checkpoint.taskId);
    let remoteShareId = checkpoint && identifier(checkpoint.remoteShareId);
    try {
      if (!taskId) {
      // Never retry this write: a timeout may still have created the remote share.
      const created = await request('/share', {
        method: 'POST', operation: 'create share', body: {
          fid_list: [entry.id], title: entry.name, url_type: options.passwordMode === 'none' ? 1 : 2,
          expired_type: expiredType, ...(passcode === undefined ? {} : { passcode }),
        },
      });
      taskId = object(created.data) ? identifier(created.data.task_id) : null;
      remoteShareId = object(created.data) ? identifier(created.data.share_id) : null;
      if (!taskId) throw new QuarkError('Quark accepted share creation but returned no task id. Check the original page before creating another share.', { code: 'QUARK_INVALID_RESPONSE', uncertain: true });
      }
      await pollTask(taskId, {
        operation: 'share',
        onData: data => {
          const shareId = identifier(data.share_id);
          if (shareId) {
            if (remoteShareId && remoteShareId !== shareId) throw new QuarkError('Quark task returned inconsistent share ids.', { code: 'QUARK_INVALID_RESPONSE' });
            remoteShareId = shareId;
          }
        },
        ready: (data, status) => Boolean(identifier(data.share_id)) && (status === undefined || status === 2),
        pendingMessage: 'Quark share task is not ready after bounded polling. Its task id has been retained; do not recreate the share automatically.',
      });
      const payload = await request('/share/password', { method: 'POST', readOnly: true, operation: 'read official share link', body: { share_id: remoteShareId } });
      if (!object(payload.data) || typeof payload.data.share_url !== 'string') throw new QuarkError('Quark share response omitted the official share_url.', { code: 'QUARK_INVALID_RESPONSE' });
      if (payload.data.share_id !== undefined && identifier(payload.data.share_id) !== remoteShareId) throw new QuarkError('Quark share response belongs to a different share id.', { code: 'QUARK_INVALID_RESPONSE' });
      let url;
      try { url = new URL(payload.data.share_url); } catch { throw new QuarkError('Quark returned an invalid share URL.', { code: 'QUARK_INVALID_RESPONSE' }); }
      if (url.origin !== 'https://pan.quark.cn' || url.username || url.password || !/^\/s\/[A-Za-z0-9]+\/?$/.test(url.pathname)) {
        throw new QuarkError('Quark did not return an official HTTPS share-page URL.', { code: 'QUARK_INVALID_RESPONSE' });
      }
      const queryCodes = url.searchParams.getAll('pwd');
      const code = payload.data.passcode ?? queryCodes[0] ?? '';
      if (queryCodes.some(value => value !== code)) throw new QuarkError('Quark official URL and passcode disagree.', { code: 'QUARK_INVALID_RESPONSE' });
      if (typeof code !== 'string' || (passcode === undefined ? code !== '' : code !== passcode)) {
        throw new QuarkError('Quark official passcode does not match the requested password mode or code.', { code: 'QUARK_SHARE_OPTIONS_MISMATCH' });
      }
      const expiresAt = options.expireDays === 0 ? undefined : timestamp(payload.data.expired_at ?? payload.data.expire_at ?? payload.data.expire_time);
      return { remoteShareId, taskId, url: url.href, code, ...(expiresAt ? { expiresAt } : {}) };
    } catch (error) {
      if (taskId) error.taskId = taskId;
      if (remoteShareId) error.remoteShareId = remoteShareId;
      throw error;
    }
  }

  async function locate(value) {
    const entry = validateEntry(value);
    const id = entry.isDirectory ? identifier(entry.id) : identifier(entry.parentId);
    if (!id) throw new TypeError('Quark locate requires the real parent directory id.');
    if (!webContents || typeof webContents.loadURL !== 'function') throw new QuarkError('Quark original web page is unavailable.', { code: 'QUARK_PAGE_UNAVAILABLE' });
    const directory = knownDirectory(id);
    await webContents.loadURL(directoryUrl(id, entry.isDirectory ? entry.name : directory?.name));
  }

  return {
    homeUrl: HOME_URL,
    capabilities: CAPABILITIES,
    inspect,
    inspectIdentity: () => inspectIdentity(),
    currentDirectory,
    list,
    quota,
    search,
    rename,
    move,
    remove,
    shareStats,
    checkShare,
    transferShare,
    resolveDownload: createDownloadResolver({ account, session, request, shareId: shareIdFromUrl,
      identifier, validatePasscode, validShareToken }),
    createFolder,
    selection,
    createShare,
    resumeShare: (entry, options, checkpoint) => {
      if (!checkpoint || !identifier(checkpoint.taskId)) throw new TypeError('A real pending task id is required.');
      return createShare(entry, options, checkpoint);
    },
    locate,
    uploadInputSelector: () => 'input[type="file"]:not([webkitdirectory])',
  };
}

module.exports = { createAdapter };
