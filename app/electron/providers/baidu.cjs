'use strict';

const { randomInt } = require('node:crypto');
const { posix } = require('node:path');
const { createDownloadResolver } = require('./baidu-download.cjs');

const ORIGIN = 'https://pan.baidu.com';
const HOME_URL = `${ORIGIN}/disk/main#/index?category=all&path=%2F`;
const PAGE_SIZE = 1000;
const MAX_PAGES = 2000;
const TIMEOUT_MS = 15000;
const PASSWORD_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const RATE_LIMIT_ERRNOS = new Set(['-62', '110', '133', '31066', '31024', '9013']);
const CAPABILITIES = Object.freeze({
  passwordModes: Object.freeze(['random', 'custom']),
  expireDays: Object.freeze([1, 7, 30, 0]),
  source: 'Baidu web share/set; four lowercase letters/digits. Reference: https://github.com/PeterDing/BaiduPCS-Py/blob/e81e9b65c4b35fc8f7f2993a81e25e0bc24608db/baidupcs_py/baidupcs/pcs.py',
});

function failure(message, code = 'BAIDU_ERROR') {
  const error = new Error(message);
  error.code = code;
  return error;
}

function rateLimitFailure() {
  const error = failure('Baidu requires verification or is limiting requests. Complete verification in its page and try again later.', 'BAIDU_RATE_LIMITED');
  error.rateLimited = true;
  return error;
}

function shareHostUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && ['pan.baidu.com', 'yun.baidu.com'].includes(url.hostname) &&
      !url.port && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

function shareUrl(value, transfer = false) {
  if (typeof value !== 'string') return null;
  const url = shareHostUrl(value);
  if (!url) return null;
  if (/^\/s\/[a-zA-Z0-9_-]+\/?$/.test(url.pathname)) return url;
  const surl = url.searchParams.get('surl');
  if (/^\/share\/init\/?$/.test(url.pathname) && /^[a-zA-Z0-9_-]+$/.test(surl || '') &&
      (!transfer || url.hostname === 'pan.baidu.com')) return url;
  if (!transfer && /^\/share\/link\/?$/.test(url.pathname) && /^[1-9]\d*$/.test(url.searchParams.get('shareid') || '')) return url;
  return null;
}

function officialUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'pan.baidu.com' &&
      !url.port && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

function remotePath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || /[\x00-\x1f]/.test(value) ||
      value.split('/').some((part) => part === '.' || part === '..')) {
    throw failure('Baidu directory/file path is missing or invalid.');
  }
  return value.replace(/\/{2,}/g, '/').replace(/\/$/, '') || '/';
}

function remoteId(value) {
  if (typeof value === 'number' && (!Number.isSafeInteger(value) || value <= 0)) {
    throw failure('Baidu returned a missing or unsafe numeric ID.');
  }
  const id = typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  if (!/^[1-9]\d*$/.test(id)) throw failure('Baidu did not return a valid remote ID.');
  return id;
}

function tokenValue(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{16,256}$/.test(value) ? value : null;
}

function responseToken(url, data) {
  return tokenValue(url.searchParams.get('bdstoken')) || tokenValue(data.result?.bdstoken) || tokenValue(data.bdstoken);
}

function objectBody(value) {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return null; }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function checkResult(data, operation) {
  const errno = data && (data.errno ?? data.error_code);
  if (RATE_LIMIT_ERRNOS.has(String(errno))) throw rateLimitFailure();
  if (errno !== 0 && errno !== '0') {
    const login = errno === -6 || errno === '-6';
    const detail = errno === undefined ? 'missing errno' : `errno ${String(errno).slice(0, 32)}`;
    throw failure(
      login ? 'Baidu login is required in the embedded page.' : `Baidu ${operation} failed (${detail}).`,
      login ? 'BAIDU_LOGIN_REQUIRED' : 'BAIDU_API_ERROR',
    );
  }
  return data;
}

function timeValue(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const numeric = Number(value);
  const millis = Number.isFinite(numeric) ? (numeric < 1e12 ? numeric * 1000 : numeric) : Date.parse(value);
  return millis > 0 && Number.isFinite(new Date(millis).getTime()) ? millis : undefined;
}

// Runs in the isolated remote page without Node, preload, or local IPC access.
function readPage() {
  const result = { url: location.href, readyState: document.readyState, token: null, uk: null, name: null, selected: [] };
  if (location.protocol !== 'https:' || location.hostname !== 'pan.baidu.com') return result;
  const own = (value, key) => {
    if (!value || !['object', 'function'].includes(typeof value)) return undefined;
    try {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return descriptor && 'value' in descriptor ? descriptor.value : undefined;
    } catch { return undefined; }
  };
  const unref = value => own(value, 'value') ?? (own(value, '__v_isRef') === true ? own(value, '_value') : undefined) ?? value;
  const readIdentity = source => {
    source = unref(source);
    const info = unref(own(source, 'USER_INFO') || own(source, 'user_info') || source);
    const token = unref(own(source, 'bdstoken') || own(source, 'BDSTOKEN'));
    if (!result.token && typeof token === 'string' && /^[a-zA-Z0-9_-]{16,256}$/.test(token)) result.token = token;
    const uk = unref(own(source, 'MYUK') || own(source, 'uk') || own(info, 'uk'));
    if (!result.uk && ((typeof uk === 'string' && /^[1-9]\d*$/.test(uk)) || (Number.isSafeInteger(uk) && uk > 0))) result.uk = uk;
    const name = unref(own(source, 'MYNAME') || own(source, 'bdsname') || own(source, 'username') || own(info, 'bdsname') || own(info, 'username'));
    if (!result.name && typeof name === 'string' && name.trim()) result.name = name;
  };
  const sources = [];
  if (window.yunData && typeof window.yunData === 'object') sources.push(window.yunData);
  if (window.locals && typeof window.locals === 'object') {
    sources.push(window.locals);
    if (window.locals.userInfo && typeof window.locals.userInfo === 'object') sources.push(window.locals.userInfo);
  }
  if (window.locals && typeof window.locals.get === 'function') {
    const local = {};
    for (const key of ['bdstoken', 'uk', 'username', 'bdsname']) {
      try { local[key] = window.locals.get(key); } catch { /* Page initialization may be pending. */ }
    }
    sources.push(local);
  }
  for (const source of sources) readIdentity(source);
  if (!result.token || !result.uk || !result.name) {
    // mset may be a setter: read only its data properties and known Vue identity containers.
    const roots = [own(window.locals, 'mset')];
    try {
      const app = own(document.querySelector('#app'), '__vue_app__');
      roots.push(app, own(app, '_instance'), own(own(own(app, '_container'), '_vnode'), 'component'),
        own(own(app, 'config'), 'globalProperties'), own(own(own(app, '_context'), 'config'), 'globalProperties'));
    } catch { /* The SPA root may not have mounted yet. */ }
    const queue = roots.map(value => ({ value, depth: 0 }));
    const seen = new Set();
    const keys = ['yunData', 'locals', 'mset', 'USER_INFO', 'user_info', 'userInfo', 'props', 'setupState', 'ctx', 'data', 'state', 'value'];
    for (let index = 0; index < queue.length && index < 64; index++) {
      const { value, depth } = queue[index];
      if (!value || !['object', 'function'].includes(typeof value) || seen.has(value)) continue;
      seen.add(value);
      readIdentity(value);
      if (depth >= 3 || (result.token && result.uk && result.name)) continue;
      const child = unref(value);
      for (const key of keys) {
        const nested = own(child, key);
        if (nested && ['object', 'function'].includes(typeof nested) && queue.length < 64) queue.push({ value: nested, depth: depth + 1 });
      }
    }
  }
  if (!result.token) {
    for (const script of document.scripts) {
      if (script.src || script.textContent.length > 2 * 1024 * 1024) continue;
      if (script.type === 'application/json') {
        try {
          const data = JSON.parse(script.textContent);
          result.token = data.bdstoken || data.BDSTOKEN || data.yunData?.bdstoken || null;
        } catch { /* Not all inline scripts contain JSON. */ }
      } else {
        const match = script.textContent.match(/["']?bdstoken["']?\s*[:=]\s*["']([a-zA-Z0-9_-]{16,256})["']/i);
        if (match) result.token = match[1];
      }
      if (result.token) break;
    }
  }
  if (typeof window.require === 'function') {
    try {
      const list = window.require('system-core:context/context.js')?.instanceForSystem?.list;
      const selected = list && typeof list.getSelected === 'function' ? list.getSelected() : null;
      if (Array.isArray(selected) && selected.length) {
        result.selected = selected.map((item) => ({ ids: [item?.fs_id] }));
        return result;
      }
    } catch { /* Newer page versions may not expose the legacy list module. */ }
  }
  const rowSelector = '.wp-s-pan-table__row, .wp-s-pan-table__body-row, .wp-s-table-skin-hoc__tr, .wp-s-file-grid-list__item, .wp-s-file-list-item, .list-view-item, dd[data-id], [role="row"], tr';
  const selectedSelector = [
    '.list-view .item-active', '.grid-view .item-active',
    '.wp-s-pan-table__row.is-selected', '.wp-s-pan-table__row.selected',
    '.wp-s-pan-table__body-row.selected', '.wp-s-pan-table__body-row.is-selected',
    '.wp-s-table-skin-hoc__tr.selected', '.wp-s-file-grid-list__item.is-selected',
    '.wp-s-pan-table__row[aria-selected="true"]', '.wp-s-file-list-item.is-selected',
    '.list-view-item.selected', '[role="row"][aria-selected="true"]', 'tr[aria-selected="true"]',
  ].join(',');
  const rows = new Set();
  for (const element of document.querySelectorAll(selectedSelector)) rows.add(element.closest(rowSelector) || element);
  for (const checkbox of document.querySelectorAll('input[type="checkbox"]:checked, [role="checkbox"][aria-checked="true"], .icon-checkbox-checked, .u-checkbox.is-checked, .u-checkbox__input:checked')) {
    const row = checkbox.closest(rowSelector);
    if (row) rows.add(row);
  }
  for (const row of rows) {
    if (!row.getClientRects().length) continue;
    const ids = [];
    for (const key of ['data-fsid', 'data-fs-id', 'data-file-id', 'data-id', 'data-key']) {
      const value = row.getAttribute(key);
      if (value) ids.push(value);
    }
    const read = (value, key) => { try { return value?.[key]; } catch { return undefined; } };
    const collect = state => {
      for (const key of ['file', 'row', 'item', 'data', 'fileInfo', 'meta']) {
        const id = read(read(state, key), 'fs_id');
        if (id !== undefined) ids.push(id);
      }
    };
    let component = read(row, '__vueParentComponent');
    for (let depth = 0; component && depth <= 6; depth++, component = read(component, 'parent')) {
      for (const key of ['props', 'setupState', 'ctx']) collect(read(component, key));
    }
    component = read(row, '__vue__');
    for (let depth = 0; component && depth <= 4; depth++, component = read(component, '$parent')) {
      for (const key of ['$props', '$data', 'props', 'setupState', '_setupState', 'ctx']) collect(read(component, key));
      collect(component);
    }
    result.selected.push({ ids });
  }
  return result;
}

function createAdapter(context) {
  const { account, session, webContents } = context;
  if (!account || account.provider !== 'baidu' || !account.id || !session?.fetch || !webContents) {
    throw failure('Baidu adapter requires its account, Electron session, and webContents.');
  }
  const entriesById = new Map();
  const directoriesByPath = new Map([['/', { id: 'root', path: '/', name: '/' }]]);
  let cachedToken = null;

  function directoryFor(value, id) {
    const path = remotePath(value);
    if (path === '/') return { id: 'root', path: '/', name: '/' };
    const known = directoriesByPath.get(path);
    return { id: known?.id || id || path, path, name: posix.basename(path) };
  }

  function normalizeDirectory(directory) {
    if (!directory || typeof directory !== 'object') throw failure('Choose a real Baidu directory first.');
    const path = remotePath(directory.path);
    let id;
    if (directory.id !== undefined) {
      const value = directory.id;
      if (['root', '/', '0', 0].includes(value)) {
        if (path !== '/') throw failure('Baidu directory ID does not match its path.');
      } else if (typeof value === 'string' && value.startsWith('/')) {
        if (remotePath(value) !== path) throw failure('Baidu directory ID does not match its path.');
      } else {
        id = remoteId(value);
        const known = directoriesByPath.get(path);
        const entry = entriesById.get(id);
        if (path === '/' || (known && known.id !== id) || (entry && (!entry.isDirectory || entry.path !== path))) {
          throw failure('Baidu directory ID does not match its path.');
        }
      }
    }
    return directoryFor(path, id);
  }

  function entryFrom(row, directory) {
    const id = remoteId(row?.fs_id);
    const path = remotePath(row.path);
    if (path === '/' || posix.dirname(path) !== directory.path) {
      throw failure('Baidu returned a file outside the requested directory.');
    }
    if (![0, 1, '0', '1', false, true].includes(row.isdir)) {
      throw failure('Baidu returned an unknown file type.');
    }
    const isDirectory = row.isdir === 1 || row.isdir === '1' || row.isdir === true;
    const name = row.server_filename || row.filename || posix.basename(path);
    if (typeof name !== 'string' || !name || name !== posix.basename(path)) {
      throw failure('Baidu returned inconsistent file metadata.');
    }
    const size = row.size === undefined && isDirectory ? 0 : Number(row.size);
    if (!Number.isFinite(size) || size < 0) throw failure('Baidu returned an invalid file size.');
    const modifiedAt = timeValue(row.server_mtime ?? row.mtime);
    const entry = {
      id, provider: 'baidu', accountId: account.id, parentId: directory.id,
      name, path, isDirectory, size,
      ...(modifiedAt === undefined ? {} : { modifiedAt: new Date(modifiedAt).toISOString() }),
    };
    entriesById.set(id, entry);
    if (isDirectory) directoriesByPath.set(path, { id, path, name });
    return entry;
  }

  function observed() {
    const observations = typeof context.getObserved === 'function' ? context.getObserved() : null;
    const responses = Array.isArray(observations?.responses) ? observations.responses : [];
    return { url: observations?.url || '', responses };
  }

  function hydrateObserved() {
    for (const response of observed().responses) {
      const url = officialUrl(response.url);
      if (!url || url.pathname !== '/api/list') continue;
      const data = objectBody(response.body);
      if (!data || (data.errno !== 0 && data.errno !== '0') || !Array.isArray(data.list)) continue;
      let directory;
      try { directory = directoryFor(url.searchParams.get('dir')); } catch { continue; }
      for (const row of data.list) {
        try { entryFrom(row, directory); } catch { /* Unusable observations cannot authorize selection. */ }
      }
    }
  }

  async function snapshot() {
    if (typeof webContents.isDestroyed === 'function' && webContents.isDestroyed()) {
      throw failure('The Baidu page has been closed.');
    }
    if (typeof webContents.executeJavaScript !== 'function') throw failure('The Baidu page cannot be inspected.');
    let timer;
    try {
      const state = await Promise.race([
        webContents.executeJavaScript(`(${readPage.toString()})()`, false),
        new Promise((_, reject) => { timer = setTimeout(() => reject(failure('Reading the Baidu page timed out.')), TIMEOUT_MS); }),
      ]);
      if (!state || typeof state !== 'object') throw failure('The Baidu page is not ready.');
      return state;
    } finally {
      clearTimeout(timer);
    }
  }

  function pageUrl() {
    return typeof webContents.getURL === 'function' ? webContents.getURL() || observed().url : observed().url;
  }

  function parseDirectory(value) {
    const url = officialUrl(value);
    if (!url || !/^\/disk\/(main|home)\/?$/.test(url.pathname)) {
      throw failure('Open the personal file list in the embedded Baidu page.', 'BAIDU_PAGE_REQUIRED');
    }
    let hash = url.hash.slice(1);
    const encodedPathHash = /^(?:%2f|%252f)/i.test(hash);
    // Unwrap an encoded hash before interpreting its route and query. Stop at a literal slash
    // so percent sequences in the actual path are not decoded a second time.
    for (let attempt = 0; attempt < 2 && /^(?:%2f|%252f)/i.test(hash); attempt += 1) {
      try { hash = decodeURIComponent(hash); } catch { throw failure('Baidu directory URL has invalid encoding.'); }
    }
    let query = '';
    let barePath;
    const legacy = hash.match(/^\/?(?:all|list|index)\/((?:path|dir)=.*)$/);
    if (legacy) query = legacy[1];
    else if (/^(?:path|dir)=/.test(hash)) query = hash;
    else {
      const separator = hash.indexOf('?');
      const route = separator < 0 ? hash : hash.slice(0, separator);
      if (!route || route === '/' || /^\/?(?:all|list|index)\/?$/.test(route)) {
        if (separator >= 0) query = hash.slice(separator + 1);
      } else if (encodedPathHash && !hash.includes('?') && !/^\/(?:recent|category|search)(?:\/|$)/i.test(hash)) {
        barePath = hash;
      } else {
        throw failure('The Baidu page is not showing a personal directory.', 'BAIDU_PAGE_REQUIRED');
      }
    }
    const parameterSets = [new URLSearchParams(query), url.searchParams];
    for (const parameters of parameterSets) {
      if (parameters.getAll('category').some(category => category !== 'all')) {
        throw failure('Open the all-files directory, not a category view.', 'BAIDU_PAGE_REQUIRED');
      }
    }
    if (barePath !== undefined) return directoryFor(barePath);
    for (const parameters of parameterSets) {
      const paths = [...parameters.getAll('path'), ...parameters.getAll('dir')].map(value => {
        // Query parsing decodes one layer. Only an encoded slash prefix authorizes more;
        // '/100%25' and '/A%2FB' are literal remote paths and must stay intact.
        for (let attempt = 0; attempt < 2 && /^(?:%2f|%252f)/i.test(value); attempt += 1) {
          try { value = decodeURIComponent(value); } catch { throw failure('Baidu directory URL has invalid encoding.'); }
        }
        return remotePath(value === '' ? '/' : value);
      });
      if (new Set(paths).size > 1) throw failure('Baidu directory URL contains conflicting directory paths.', 'BAIDU_PAGE_REQUIRED');
      if (paths.length) return directoryFor(paths[0]);
    }
    return directoryFor('/');
  }

  async function currentDirectory() {
    hydrateObserved();
    return parseDirectory(pageUrl());
  }

  // Upload-only readiness. Capture since before host navigation and poll this method;
  // adapter API lists must not stand in for the website's own fresh list response.
  async function navigationSnapshot(value, { since } = {}) {
    if (!Number.isFinite(since) || since < 0) throw failure('Baidu navigation readiness requires a numeric since timestamp.');
    hydrateObserved();
    const target = normalizeDirectory(value);
    const directory = parseDirectory(pageUrl());
    const state = await snapshot();
    let ready = state.readyState === 'complete' && directory.path === target.path &&
      !(typeof webContents.isLoadingMainFrame === 'function' && webContents.isLoadingMainFrame());
    try {
      ready = ready && parseDirectory(state.url).path === target.path && parseDirectory(pageUrl()).path === target.path;
    } catch { ready = false; }
    if (!ready) return { directory, ready: false };
    let latest;
    for (const response of observed().responses) {
      const url = officialUrl(response.url);
      if (!url || url.pathname !== '/api/list' || !Number.isFinite(response.at) || response.at < since) continue;
      if (!latest || response.at >= latest.response.at) latest = { response, url };
    }
    const data = objectBody(latest?.response.body);
    if (!data || (data.errno !== 0 && data.errno !== '0') || !Array.isArray(data.list)) return { directory, ready: false };
    try {
      if (remotePath(latest.url.searchParams.get('dir')) !== target.path) return { directory, ready: false };
      for (const row of data.list) entryFrom(row, target);
    } catch { return { directory, ready: false }; }
    return { directory, ready: true };
  }

  async function requireToken() {
    const state = await snapshot();
    if (!officialUrl(state.url)) throw failure('Baidu login is required in the embedded page.', 'BAIDU_LOGIN_REQUIRED');
    const fromPage = tokenValue(state.token);
    if (fromPage) {
      cachedToken = fromPage;
      return fromPage;
    }
    const responses = observed().responses;
    for (let index = responses.length - 1; index >= 0; index -= 1) {
      const response = responses[index];
      const url = officialUrl(response.url);
      if (!url || !(url.pathname.startsWith('/api/') || url.pathname === '/share/set')) continue;
      const data = objectBody(response.body);
      if (!data || (data.errno !== 0 && data.errno !== '0')) continue;
      const token = responseToken(url, data);
      if (token) {
        cachedToken = token;
        return token;
      }
    }
    if (cachedToken) return cachedToken;
    throw failure('No live Baidu bdstoken was found. Reload the signed-in personal file page.', 'BAIDU_TOKEN_REQUIRED');
  }

  async function request(endpoint, query = {}, form, referer, { signal, download } = {}) {
    signal?.throwIfAborted();
    const url = new URL(endpoint, ORIGIN);
    for (const [key, value] of Object.entries({ web: '1', clienttype: '0', ...query })) url.searchParams.set(key, String(value));
    const headers = { Accept: 'application/json', Referer: officialUrl(referer)?.href || officialUrl(pageUrl())?.href || HOME_URL };
    if (form) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
      headers.Origin = ORIGIN;
    }
    let response;
    try {
      response = await session.fetch(url.href, {
        method: form ? 'POST' : 'GET', credentials: 'include', redirect: 'error', headers,
        ...(form ? { body: new URLSearchParams(form).toString() } : {}),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      signal?.throwIfAborted();
      throw failure(error?.name === 'TimeoutError' || error?.name === 'AbortError'
        ? 'Baidu request timed out.' : 'Baidu request failed. Check the embedded page and network.');
    }
    if (response.status === 401) cachedToken = null;
    if (response.status === 429) throw rateLimitFailure();
    let data;
    try { data = objectBody(await response.json()); } catch { /* Login and verification pages are not JSON. */ }
    signal?.throwIfAborted();
    if (download && (String(data?.errno ?? data?.error_code) === '-20' || data?.vcode_str || data?.vcode_img)) throw rateLimitFailure();
    if (RATE_LIMIT_ERRNOS.has(String(data?.errno ?? data?.error_code))) throw rateLimitFailure();
    if (response.status === 401) throw failure('Baidu login is required in the embedded page.', 'BAIDU_LOGIN_REQUIRED');
    if (!response.ok) throw failure(`Baidu request failed (HTTP ${response.status}).`, 'BAIDU_HTTP_ERROR');
    if (!data) throw failure('Baidu returned a non-JSON response. Complete login or verification in its page.');
    try { checkResult(data, endpoint); } catch (error) {
      if (error.code === 'BAIDU_LOGIN_REQUIRED') cachedToken = null;
      if (download && error.code === 'BAIDU_API_ERROR' && !/^-?\d+$/.test(data.errno ?? data.error_code)) {
        throw failure('Baidu did not authorize the download.', 'BAIDU_API_ERROR');
      }
      throw error;
    }
    if (url.pathname === '/api/gettemplatevariable') cachedToken = responseToken(url, data) || cachedToken;
    return { data, serverTime: timeValue(response.headers?.get?.('date')) };
  }

  async function listPage(directory, page, num = PAGE_SIZE) {
    const { data } = await request('/api/list', { dir: directory.path, order: 'name', desc: '0', num, page });
    if (!Array.isArray(data.list)) throw failure('Baidu returned no valid directory listing.');
    return { data, entries: data.list.map((row) => entryFrom(row, directory)) };
  }

  async function list(value) {
    hydrateObserved();
    const directory = normalizeDirectory(value);
    const entries = new Map();
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const result = await listPage(directory, page);
      let added = 0;
      for (const entry of result.entries) {
        if (!entries.has(entry.id)) added += 1;
        entries.set(entry.id, entry);
      }
      const hasMore = result.data.has_more;
      const more = hasMore === true || hasMore === 1 || hasMore === '1';
      const last = hasMore === false || hasMore === 0 || hasMore === '0';
      if ((result.entries.length && !added) || (!result.entries.length && more)) {
        throw failure('Baidu pagination stopped advancing; a complete listing cannot be confirmed.');
      }
      if (last || (!more && result.entries.length < PAGE_SIZE)) return { entries: [...entries.values()], complete: true };
    }
    throw failure('Baidu directory exceeded the pagination safety limit; the listing is incomplete.');
  }

  async function quota() {
    const { data } = await request('/api/quota', { checkfree: '1', checkexpire: '1' });
    if (![data.used, data.total].every(value =>
      (typeof value === 'number' || (typeof value === 'string' && value.trim())) && Number.isFinite(Number(value)) && Number(value) >= 0)) {
      throw failure('Baidu returned invalid storage quota values.');
    }
    return { used: Number(data.used), total: Number(data.total), updatedAt: new Date().toISOString() };
  }

  async function search(query, { limit = 100 } = {}) {
    if (typeof query !== 'string' || !query.trim() || query.trim().length > 200) {
      throw failure('Baidu search query must contain 1 to 200 characters.');
    }
    const numericLimit = typeof limit === 'number' || typeof limit === 'string' ? Number(limit) : NaN;
    const count = Number.isNaN(numericLimit) ? 100 : Math.max(1, Math.min(200, Math.trunc(numericLimit)));
    const { data } = await request('/api/search', { key: query.trim(), recursion: '1', page: '1', num: String(count) });
    if (!Array.isArray(data.list)) throw failure('Baidu returned no valid search results.');
    const entries = new Map();
    for (const row of data.list) {
      const parent = posix.dirname(remotePath(row?.path));
      const entry = entryFrom(row, { id: parent, path: parent });
      entries.set(entry.id, entry);
    }
    return { entries: [...entries.values()], complete: !(data.has_more === 1 || data.has_more === true || data.has_more === '1') };
  }

  // Account metadata does not depend on the official file manager finishing its render.
  async function inspectIdentity() {
    const directory=await currentDirectory().catch(()=>directoryFor('/'));
    try {
      const {data}=await request('/api/gettemplatevariable',{fields:JSON.stringify(['uk','username'])});
      const info=data.result;
      if(!info?.uk || String(info.uk)==='0')return {connection:'login_required',directory};
      const remoteUserId=remoteId(info.uk);
      const name=typeof info.username==='string'?info.username.trim():'';
      return {connection:'connected',remoteUserId,...(name?{name}:{}),directory};
    }catch(error){
      if(error.code==='BAIDU_LOGIN_REQUIRED')return {connection:'login_required',directory};
      throw error;
    }
  }

  async function inspect() {
    let directory;
    try { directory = await currentDirectory(); } catch (error) {
      let url;
      try { url = new URL(pageUrl()); } catch { /* A newly created view may still be blank. */ }
      const loginPage = url?.protocol === 'https:' && (
        ['passport.baidu.com', 'wappass.baidu.com'].includes(url.hostname) ||
        (url.hostname === 'pan.baidu.com' && (url.pathname === '/' || /^\/login(?:\/|$)/.test(url.pathname)))
      );
      if (!loginPage) throw error;
      directory = directoryFor('/');
    }
    try {
      await listPage(directory, 1, 1);
    } catch (error) {
      if (error.code === 'BAIDU_LOGIN_REQUIRED') return { connection: 'login_required', directory };
      throw error;
    }
    const state = await snapshot();
    let token = tokenValue(state.token);
    let uk;
    try { uk = remoteId(state.uk); } catch { /* A successful personal list still verifies the session. */ }
    let name = typeof state.name === 'string' && state.name.trim() ? state.name.trim() : undefined;
    const responses = observed().responses;
    for (let index = responses.length - 1; index >= 0; index -= 1) {
      const response = responses[index];
      const url = officialUrl(response.url);
      if (!url || url.pathname !== '/api/gettemplatevariable') continue;
      const data = objectBody(response.body);
      if (!data || (data.errno !== 0 && data.errno !== '0')) continue;
      token ||= responseToken(url, data);
      const info = data.result;
      if (!info || typeof info !== 'object') continue;
      if (!uk) { try { uk = remoteId(info.uk); } catch { /* Do not invent an account identifier. */ } }
      if (!name) name = typeof info.username === 'string' && info.username.trim() ? info.username.trim() : undefined;
    }
    if (token) cachedToken = token;
    if (!uk) {
      const { data: identity } = await request('/api/gettemplatevariable', { fields: JSON.stringify(['uk', 'username']) });
      const info = identity.result;
      if (info && typeof info === 'object') {
        try { uk = remoteId(info.uk); } catch { /* Missing identity remains unconfirmed. */ }
        if (!name && typeof info.username === 'string') name = info.username.trim() || undefined;
      }
    }
    return { connection: 'connected', ...(uk ? { remoteUserId: uk } : {}), ...(name ? { name } : {}), directory };
  }

  async function createFolder(value, name) {
    const directory = normalizeDirectory(value);
    if (typeof name !== 'string' || !name.trim() || name === '.' || name === '..' || /[\\/:*?"<>|\x00-\x1f]/.test(name)) {
      throw failure('Baidu folder name is empty or contains unsupported characters.');
    }
    const token = await requireToken();
    const path = directory.path === '/' ? `/${name}` : `${directory.path}/${name}`;
    const { data } = await request('/api/create', { a: 'commit', bdstoken: token }, {
      path, isdir: '1', size: '0', block_list: '[]', rtype: '0',
    });
    const info = objectBody(data.info) || data;
    if (remotePath(info.path) !== path) throw failure('Baidu did not confirm the requested folder path.');
    const entry = entryFrom(info, directory);
    if (!entry.isDirectory) throw failure('Baidu create returned a file instead of a directory.');
    return entry;
  }

  function assertOwned(entry) {
    if (!entry || entry.provider !== 'baidu' || entry.accountId !== account.id) {
      throw failure('This entry does not belong to the selected Baidu account.');
    }
    const id = remoteId(entry.id);
    const path = remotePath(entry.path);
    if (path === '/') throw failure('The Baidu root directory cannot be shared.');
    return { id, path };
  }

  function ownedEntries(values) {
    if (!Array.isArray(values) || !values.length || values.length > 200) {
      throw failure('Choose between 1 and 200 Baidu entries.');
    }
    const items = Array.from(values, value => {
      const owned = assertOwned(value);
      return { ...owned, name: posix.basename(owned.path) };
    });
    if (new Set(items.map(item => item.id)).size !== items.length || new Set(items.map(item => item.path)).size !== items.length) {
      throw failure('Baidu entries contain duplicate IDs or paths.');
    }
    return items;
  }

  function forgetEntries(items) {
    const affected = path => items.some(item => path === item.path || path.startsWith(`${item.path}/`));
    for (const [id, entry] of entriesById) if (affected(entry.path)) entriesById.delete(id);
    for (const path of directoriesByPath.keys()) if (path !== '/' && affected(path)) directoriesByPath.delete(path);
  }

  async function fileManager(operation, filelist, token) {
    const { data } = await request('/api/filemanager', { opera: operation, async: '0', onnest: 'fail', bdstoken: token }, {
      filelist: JSON.stringify(filelist),
    });
    const info = data.info === undefined ? [] : Array.isArray(data.info) ? data.info : [data.info];
    for (const item of info) {
      const detail = objectBody(item);
      if (!detail) throw failure('Baidu returned invalid file operation details.');
      if (detail.errno !== undefined || detail.error_code !== undefined) {
        try { checkResult(detail, operation); } catch (error) {
          if (error.code === 'BAIDU_LOGIN_REQUIRED') cachedToken = null;
          throw error;
        }
      }
    }
    return data;
  }

  async function confirmListing(directory, select, message) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const { entries } = await list(directory);
      const confirmed = select(entries);
      if (confirmed.length) return confirmed;
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 200));
    }
    throw failure(message);
  }

  async function rename(entry, newName) {
    const owned = assertOwned(entry);
    const name = typeof newName === 'string' ? newName.trim() : '';
    if (!name || name === '.' || name === '..' || name.length > 255 || /[\\/:*?"<>|\x00-\x1f]/.test(newName)) {
      throw failure('Baidu file name is empty, too long, or contains unsupported characters.');
    }
    const directory = directoryFor(posix.dirname(owned.path));
    const path = posix.join(directory.path, name);
    const token = await requireToken();
    const data = await fileManager('rename', [{ path: owned.path, newname: name }], token);
    forgetEntries([owned]);
    const info = Array.isArray(data.info) ? data.info : [data.info];
    if (!data.taskid && info.length === 1 && info[0]?.fs_id !== undefined) {
      if (remoteId(info[0].fs_id) !== owned.id || remotePath(info[0].path) !== path) {
        throw failure('Baidu did not confirm the requested rename.');
      }
      return entryFrom(info[0], directory);
    }
    const confirmed = await confirmListing(directory, entries => entries.filter(item => item.id === owned.id && item.path === path),
      'Baidu rename could not be confirmed in the parent directory. Refresh the file list before trying again.');
    return confirmed[0];
  }

  async function move(entries, targetDirectory) {
    const items = ownedEntries(entries);
    const target = normalizeDirectory(targetDirectory);
    if (items.some(item => target.path === item.path || target.path.startsWith(`${item.path}/`))) {
      throw failure('A Baidu entry cannot be moved into itself or its own descendant directory.');
    }
    const token = await requireToken();
    const data = await fileManager('move', items.map(item => ({ path: item.path, dest: target.path, newname: item.name })), token);
    if (data.taskid) throw failure('Baidu returned an asynchronous move task; completion could not be confirmed.');
    forgetEntries(items);
    return { moved: items.length };
  }

  async function remove(entries) {
    const items = ownedEntries(entries);
    const token = await requireToken();
    const data = await fileManager('delete', items.map(item => item.path), token);
    if (data.taskid) throw failure('Baidu returned an asynchronous delete task; completion could not be confirmed.');
    forgetEntries(items);
    return { removed: items.length };
  }

  async function selection() {
    hydrateObserved();
    const before = pageUrl();
    const directory = parseDirectory(before);
    const state = await snapshot();
    if (state.url !== before || pageUrl() !== before) throw failure('Baidu navigation changed while reading selection. Try again.');
    if (!Array.isArray(state.selected) || !state.selected.length) throw failure('Select files in the Baidu page first.');
    const candidates = state.selected.map((row) => {
      if (!Array.isArray(row?.ids)) throw failure('Baidu selected row has no readable fs_id.');
      const ids = new Set();
      for (const value of row.ids) { try { ids.add(remoteId(value)); } catch { /* Index attributes are not file IDs. */ } }
      if (!ids.size) throw failure('Baidu selected row has no readable fs_id.');
      return ids;
    });
    const resolve = () => candidates.map((ids) => {
      const matches = [...ids].map((id) => entriesById.get(id)).filter((entry) => entry && posix.dirname(entry.path) === directory.path);
      return matches.length === 1 ? matches[0] : null;
    });
    let selected = resolve();
    if (selected.some((entry) => !entry)) {
      await list(directory);
      if (pageUrl() !== before) throw failure('Baidu navigation changed while resolving selection. Try again.');
      selected = resolve();
    }
    if (selected.some((entry) => !entry)) throw failure('Selected Baidu rows could not be mapped to real fs_id values. No directory fallback is allowed.');
    const unique = new Map(selected.map((entry) => [entry.id, entry]));
    if (unique.size !== selected.length) throw failure('Baidu selected rows are ambiguous. Refresh the file list and select again.');
    return [...unique.values()];
  }

  async function createShare(entry, options) {
    const { id } = assertOwned(entry);
    if (!options || !CAPABILITIES.passwordModes.includes(options.passwordMode)) {
      throw failure('Baidu supports random/custom extraction codes, not password-free shares.');
    }
    if (!Number.isInteger(options.expireDays) || !CAPABILITIES.expireDays.includes(options.expireDays)) {
      throw failure('Baidu share period must be 1, 7, 30, or 0 days.');
    }
    const code = options.passwordMode === 'random'
      ? /^[a-z0-9]{4}$/.test(options.password || '') ? options.password : Array.from({ length: 4 }, () => PASSWORD_ALPHABET[randomInt(PASSWORD_ALPHABET.length)]).join('')
      : options.password;
    if (typeof code !== 'string' || !/^[a-z0-9]{4}$/.test(code)) throw failure('Baidu extraction code must be four lowercase letters or digits.');
    const token = await requireToken();
    // Validated digit strings preserve fs_id precision in Baidu's numeric JSON array.
    const { data, serverTime } = await request('/share/set', { bdstoken: token, channel: 'chunlei' }, {
      fid_list: `[${id}]`, pwd: code, schannel: '4', channel_list: '[]', period: String(options.expireDays),
    });
    const remoteShareId = remoteId(data.shareid);
    let url;
    try { url = new URL(data.link || data.shorturl); } catch { throw failure('Baidu did not return a share URL.'); }
    if (url.protocol !== 'https:' || !['pan.baidu.com', 'yun.baidu.com'].includes(url.hostname) || url.port || url.username || url.password ||
        !(/^\/s\/[^/]+\/?$/.test(url.pathname) || (/^\/share\/(?:init|link)\/?$/.test(url.pathname) && (url.searchParams.has('surl') || url.searchParams.has('shareid'))))) {
      throw failure('Baidu returned an invalid or non-official share URL.');
    }
    if ((data.pwd !== undefined && data.pwd !== code) || (url.searchParams.has('pwd') && url.searchParams.get('pwd') !== code) ||
        (data.schannel !== undefined && String(data.schannel) !== '4')) {
      throw failure('Baidu did not confirm the requested extraction code.');
    }
    if (data.period !== undefined && Number(data.period) !== options.expireDays) throw failure('Baidu changed the requested share period.');
    const expiryValue = data.expire_time ?? data.expiretime ?? data.expires_at;
    const actualExpiry = timeValue(expiryValue);
    if ((options.expireDays === 0 && actualExpiry !== undefined) ||
        (options.expireDays !== 0 && expiryValue !== undefined && actualExpiry === undefined)) {
      throw failure('Baidu returned an expiry inconsistent with the requested period.');
    }
    const createdAt = timeValue(data.ctime) ?? serverTime ?? Date.now();
    const expiresAt = options.expireDays === 0 ? undefined : new Date(actualExpiry ?? createdAt + options.expireDays * 86400000).toISOString();
    return { remoteShareId, url: url.href, code, ...(expiresAt ? { expiresAt } : {}) };
  }

  async function sharePage(url) {
    let response;
    try {
      response = await session.fetch(url.href, {
        method: 'GET', redirect: 'follow', credentials: 'include', signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      throw failure(error?.name === 'TimeoutError' || error?.name === 'AbortError'
        ? 'Baidu share check timed out.' : 'Baidu share check failed. Check the embedded page and network.');
    }
    if ((response.url && !shareHostUrl(response.url)) || (response.redirected && !response.url)) {
      throw failure('Baidu share redirected outside the official share hosts.');
    }
    if (response.status === 429) throw rateLimitFailure();
    if (!response.ok && ![404, 410].includes(response.status)) {
      throw failure(`Baidu share check failed (HTTP ${response.status}).`, 'BAIDU_HTTP_ERROR');
    }
    let text;
    try { text = await response.text(); } catch { throw failure('Baidu share response could not be read.'); }
    const data = objectBody(text);
    if (RATE_LIMIT_ERRNOS.has(String(data?.errno ?? data?.error_code))) throw rateLimitFailure();
    return { text, ok: response.ok };
  }

  function recordStatus(item) {
    const status = typeof item.status === 'number' || typeof item.status === 'string' ? String(item.status) : '';
    if (!['0', '1', '9', '-1'].includes(status)) return null;
    if (item.passwd !== undefined && (typeof item.passwd !== 'string' || (item.passwd && !/^[a-z0-9]{4}$/i.test(item.passwd)))) return null;
    if (item.typical !== undefined && ![0, 1, '0', '1', false, true].includes(item.typical)) return null;
    for (const value of [item.expiredType, item.expiredTime]) {
      if (value !== undefined && !((typeof value === 'number' || (typeof value === 'string' && value.trim())) && Number.isFinite(Number(value)) && Number(value) >= 0)) return null;
    }
    const expired = Number(item.expiredType) !== 0 && Number(item.expiredTime) > 0 && Number(item.expiredTime) * 1000 <= Date.now();
    if (status === '9' || expired) return 'expired';
    return status === '0' ? 'active' : 'revoked';
  }

  async function shareStats(remoteShareIds) {
    const wanted = new Set(remoteShareIds);
    const rows = [];
    for (let page = 1; page <= 5 && wanted.size; page++) {
      if (page > 1) await new Promise(resolve => setTimeout(resolve, 500));
      const { data } = await request('/share/record', { page, num: 100, order: 'ctime', desc: '1', channel: 'chunlei' });
      if (!Array.isArray(data.list)) throw failure('百度分享列表暂不可用');
      for (const record of data.list) {
        const value = record?.shareId ?? record?.shareid;
        if (typeof value === 'number' && !Number.isSafeInteger(value)) continue;
        const remoteShareId = String(value);
        if (!wanted.delete(remoteShareId)) continue;
        const stats = {};
        for (const [metric, field] of [['downloads','dCnt'],['saves','tCnt'],['views','vCnt']]) {
          const raw = record[field];
          const count = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
          if (Number.isSafeInteger(count) && count >= 0) stats[metric] = count;
        }
        if (Object.keys(stats).length) rows.push({ remoteShareId, ...stats });
      }
      if (!data.list.length || [false,0,'0'].includes(data.nextpage) || (data.nextpage == null && data.list.length < 100)) break;
    }
    return rows;
  }

  async function checkShare(share) {
    const url = shareUrl(share?.url);
    if (!share || share.provider !== 'baidu' || (share.accountId !== undefined && share.accountId !== account.id) || !url) {
      throw failure('Choose a share from this Baidu account with an official HTTPS share URL.');
    }
    const checked = (status, reason) => ({ status, checkedAt: new Date().toISOString(), ...(reason ? { reason } : {}) });
    if (share.remoteShareId !== undefined && share.remoteShareId !== null && share.remoteShareId !== '') {
      const id = remoteId(share.remoteShareId);
      let data;
      try {
        ({ data } = await request('/share/record', { page: '1', num: '100', order: 'ctime', desc: '1', channel: 'chunlei' }));
      } catch (error) {
        if (error.rateLimited || error.code === 'BAIDU_LOGIN_REQUIRED') throw error;
      }
      const matchesUrl = value => {
        if (typeof value !== 'string') return false;
        let candidate;
        try { candidate = shareUrl(new URL(value, ORIGIN).href); } catch { return false; }
        return candidate && candidate.pathname === url.pathname && candidate.searchParams.get('surl') === url.searchParams.get('surl') &&
          candidate.searchParams.get('shareid') === url.searchParams.get('shareid');
      };
      const item = Array.isArray(data?.list) ? data.list.find(item => item && (String(item.shareId ?? item.shareid) === id || matchesUrl(item.shortlink) || matchesUrl(item.link))) : null;
      if (item) {
        const status = recordStatus(item);
        if (status) return checked(status);
      }
    }
    const page = await sharePage(url);
    if (/\u5df2\u8fc7\u671f|\u5206\u4eab\u7684\u6587\u4ef6\u5df2\u8fc7\u671f|["']errno["']\s*:\s*(?:-12|115)(?!\d)/.test(page.text)) return checked('expired');
    if (/\u5df2\u88ab\u53d6\u6d88|\u5df2\u88ab\u5220\u9664|\u9875\u9762\u4e0d\u5b58\u5728|\u5206\u4eab\u7684\u6587\u4ef6\u5df2\u7ecf\u88ab\u53d6\u6d88|["']errno["']\s*:\s*(?:-7|-9|145)(?!\d)/.test(page.text)) return checked('revoked');
    if (page.ok && /\u8bf7\u8f93\u5165\u63d0\u53d6\u7801|share\/init|yunData|\u63d0\u53d6\u6587\u4ef6|\u4fdd\u5b58\u5230\u7f51\u76d8/.test(page.text)) return checked('active');
    return checked('unknown', 'Baidu did not provide a recognized share status.');
  }

  async function transferShare(options) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw failure('Baidu transfer requires a share URL and target directory.');
    }
    const { url: value, code = '', target: valueTarget, onSubmitting } = options;
    const url = shareUrl(value, true);
    if (!url) throw failure('Baidu transfer requires an official HTTPS share URL.');
    const target = normalizeDirectory(valueTarget);
    if (typeof code !== 'string' || (code !== '' && !/^[a-z0-9]{4}$/i.test(code))) {
      throw failure('Baidu extraction code must be empty or four letters or digits.');
    }
    const surl = url.pathname.startsWith('/s/') ? url.pathname.split('/')[2].replace(/^1/, '') : url.searchParams.get('surl');
    if (!surl) throw failure('Baidu share URL is missing its short URL identifier.');
    const token = await requireToken();
    let randsk;
    if (code) {
      const { data } = await request('/share/verify', { surl, bdstoken: token }, {
        pwd: code.toLowerCase(), vcode: '', vcode_str: '',
      }, `${ORIGIN}/share/init?surl=${encodeURIComponent(surl)}`);
      if (data.randsk !== undefined && (typeof data.randsk !== 'string' || !data.randsk || data.randsk.length > 4096 || /[\x00-\x1f]/.test(data.randsk))) {
        throw failure('Baidu returned an invalid share verification key.');
      }
      randsk = data.randsk;
    }
    const num = 100;
    const { data: metadata } = await request('/share/list', { shorturl: surl, root: '1', page: 1, num, ...(randsk ? { sekey: randsk } : {}) });
    const last = [0, '0', false].includes(metadata.has_more);
    if (!Array.isArray(metadata.list) || !metadata.list.length || (metadata.has_more !== undefined && !last) ||
        (metadata.page !== undefined && ![1, '1'].includes(metadata.page)) ||
        (!last && metadata.total === undefined && (metadata.list.length >= num || metadata.list.length >= Number(metadata.num)))) {
      throw failure('Baidu did not return a complete, non-empty share file list.');
    }
    let shareid;
    let uk;
    let sources;
    try {
      shareid = remoteId(metadata.shareid ?? metadata.share_id);
      uk = remoteId(metadata.uk ?? metadata.share_uk);
      sources = new Map(metadata.list.map(item => [remoteId(item?.fs_id), item]));
    } catch {
      throw failure('Baidu share metadata is missing valid shareid, owner uk, or file IDs. Open the share in the embedded page first.');
    }
    const fsids = [...sources.keys()];
    if (metadata.total !== undefined && ![fsids.length, String(fsids.length)].includes(metadata.total)) {
      throw failure('Baidu share file list is incomplete; no files were transferred.');
    }
    const before = await list(target);
    const beforeIds = new Set(before.entries.map(entry => entry.id));
    if (onSubmitting) await onSubmitting();
    const { data } = await request('/share/transfer', {
      shareid, from: uk, ondup: 'newcopy', async: '1', bdstoken: token, channel: 'chunlei', ...(randsk ? { sekey: randsk } : {}),
    }, { fsidlist: JSON.stringify(fsids), path: target.path });
    const message = 'Baidu transfer could not be confirmed in the target directory. Refresh the file list before trying again.';
    const saved = Array.isArray(data.extra?.list) ? data.extra.list : [];
    if (saved.some(item => item?.fs_id !== undefined)) {
      const ids = new Set(saved.map(item => remoteId(item?.fs_id)));
      if (ids.size !== saved.length || ids.size !== sources.size || [...ids].some(id => beforeIds.has(id))) throw failure(message);
      if (saved.every(item => item.path !== undefined && item.isdir !== undefined && (item.size !== undefined || Number(item.isdir) === 1))) {
        return { entries: saved.map(item => entryFrom(item, target)) };
      }
      const entries = await confirmListing(target, listing => {
        const matches = listing.filter(entry => ids.has(entry.id));
        return matches.length === ids.size ? matches : [];
      }, message);
      return { entries };
    }

    // Without saved IDs, require a unique new entry for each source, even across async listings.
    const namesBefore = new Set(before.entries.map(entry => entry.name));
    const destinations = new Set(saved.map(item => item?.to).filter(path => typeof path === 'string'));
    if (destinations.size && destinations.size !== sources.size) throw failure(message);
    const expected = [...sources.values()].map(item => {
      const name = item.server_filename || item.filename || (typeof item.path === 'string' && posix.basename(item.path));
      if (typeof name !== 'string' || !name || ![0, 1, '0', '1', false, true].includes(item.isdir)) throw failure(message);
      return { name, isDirectory: Number(item.isdir) === 1, size: item.size };
    });
    const entries = await confirmListing(target, listing => {
      const added = listing.filter(entry => !beforeIds.has(entry.id) && (!destinations.size || destinations.has(entry.path)));
      const matched = new Set();
      for (const { name, isDirectory, size } of expected) {
        const suffix = isDirectory ? / ?\([1-9]\d*\)$/ : / ?\([1-9]\d*\)(?=(?:\.[^.]*)?$)/;
        const matches = added.filter(entry => entry.isDirectory === isDirectory &&
          (isDirectory || size === undefined || entry.size === Number(size)) &&
          (entry.name === name || ((destinations.size || namesBefore.has(name)) && entry.name.replace(suffix, '') === name)));
        if (matches.length !== 1 || matched.has(matches[0])) return [];
        matched.add(matches[0]);
      }
      return [...matched];
    }, message);
    return { entries };
  }

  async function locate(entry) {
    const { path } = assertOwned(entry);
    if (typeof webContents.loadURL !== 'function') throw failure('The Baidu page cannot navigate.');
    await webContents.loadURL(`${ORIGIN}/disk/main#/index?category=all&path=${encodeURIComponent(posix.dirname(path))}`);
  }

  return {
    homeUrl: HOME_URL,
    resolveDownload: createDownloadResolver({ account, session, request, requireToken, assertOwned, shareUrl, remoteId, failure }),
    capabilities: { passwordModes: [...CAPABILITIES.passwordModes], expireDays: [...CAPABILITIES.expireDays], source: CAPABILITIES.source },
    inspect, inspectIdentity, currentDirectory, navigationSnapshot, list, quota, search, createFolder, rename, move, remove, selection, createShare, checkShare, shareStats, transferShare, locate,
    uploadInputSelector: () => 'input[type="file"]',
  };
}

module.exports = { createAdapter };
