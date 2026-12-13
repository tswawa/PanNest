'use strict';

const { randomUUID } = require('node:crypto');
const { fetchDriveFile } = require('../relay-fetch.cjs');

// Public protocol evidence (source review, not a live-account verification):
// https://static-pan.xunlei.com/prod/7b66fe42-1660924/utils-initial.758a6725c0df35095149.js
//   module 2.f: api-pan.xunlei.com/drive/v1; 2.g: api-gateway-pan.xunlei.com;
//   module 11.e: files, about, PATCH files/:id, files:batchMove, files/:id/trash,
//   tasks/:id; module 75.b: existing SSO auth.getUserProfile().
// https://static-pan.xunlei.com/prod/7b66fe42-1660924/service-sso.f03b84f6cd821a0c5764.js
//   getUserProfile: xluser-ssl.xunlei.com/v1/user/me.
// https://static-pan.xunlei.com/prod/7b66fe42-1660924/107.fee351ce50bb6a18f70f.js
//   official directory navigation: /?filter=done&search=JSON.stringify({id,name}).
//   File info uses usage=CONSUME; web_content_link is the original, not a preview.
// https://static-pan.xunlei.com/prod/7b66fe42-1660924/app.36dbf2a40a64b1ff55d3.js
//   share/getShareFileInfo uses share/file_info -> file_info; drive/getFileInfo
//   returns the file directly. Use module 2.f without committing to the page store.
//   share/getSharedList uses GET share/list -> data[].share_id, next_page_token.
// https://static-pan.xunlei.com/prod/7b66fe42-1660924/pages/share/pc/index.9fd5ecfcd670ea5fba2b.js
//   My Shares: personal space, limit 100; view_count = 浏览次数. The UI displays
//   negative values as 100+, not an exact count. restore_limit is a quota.
// https://static-pan.xunlei.com/prod/7b66fe42-1660924/mobile-my-share-detail.fa09ec802646a225f07d.js
//   Detail labels: view_count = 浏览, restore_count = 转存. Only accept explicit counters.
// https://static-pan.xunlei.com/prod/7b66fe42-1660924/111.4adf361f9a1b0af5cb2e.js
//   PC readRoot pages through share (share/detail is for children); RESTORE_START
//   uses restore_task_id, RESTORE_COMPLETE is synchronous.
// https://static-pan.xunlei.com/prod/7b66fe42-1660924/utils-async.952c66de53b7d56c5065.js
//   module 1169: explicit restore target, including an empty parent_id for root.
// https://github.com/OpenListTeam/OpenList/blob/main/drivers/thunder/driver.go
//   independently corroborates list, mkdir, rename, move, trash and about/quota.
// Authentication stays inside the website's client. No credential extraction,
// direct session.fetch fallback, custom signing, or captcha implementation.
const HOME_URL = 'https://pan.xunlei.com/';
const BUILD = '7b66fe42-1660924';
const ROOT = Object.freeze({ id: 'root', path: '/', name: '/' });
// The unified transfer planner needs a nonempty root id. All other ids are exact.
const apiParent = id => id === 'root' ? '' : id;
const FEATURES = Object.freeze({
  list: true, search: true, createFolder: true, rename: true, move: true, remove: true,
  upload: true, share: true, transfer: true, shareStats: true,
});
const TIMEOUT_MS = 15000;
const PAGE_SIZE = 100;
const MAX_PAGES = 200;
const MAX_ENTRIES = 20000;
const MAX_TASK_POLLS = 10;
// These official virtual/protected spaces require separate authorization.
const specialSpace = raw => ['SAFE', 'KOC_RES'].includes(raw?.folder_type) ||
  ['SPACE_SAFE', 'SPACE_KOC_RES'].includes(raw?.space);

function failure(message, code = 'XUNLEI_INVALID_RESPONSE', details = {}) {
  return Object.assign(new Error(message), { code, ...details });
}
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function identifier(value, allowRoot = false) {
  if (allowRoot && (value === '' || value === 'root')) return 'root';
  if (typeof value === 'number') value = Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value) && !['0', 'root'].includes(value) ? value : null;
}
function validName(value) {
  return typeof value === 'string' && value.trim() !== '' && value.length <= 255 &&
    value !== '.' && value !== '..' && !/[\\/\x00-\x1f\x7f]/.test(value);
}
function validPath(value) {
  return typeof value === 'string' && value.startsWith('/') && !/[\x00-\x1f\x7f]/.test(value) &&
    (value === '/' || (!value.endsWith('/') && !value.includes('//'))) &&
    !value.split('/').some(part => part === '.' || part === '..');
}
const join = (parent, name) => `${parent === '/' ? '' : parent}/${name}`;
function safeCount(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}
function officialPage(value) {
  try {
    const url = new URL(value);
    return url.origin === 'https://pan.xunlei.com' && !url.username && !url.password && url.pathname === '/' ? url : null;
  } catch { return null; }
}

function incomingShare(value, code) {
  if (typeof value !== 'string' || value.length > 4096 || /[\s\x5c\x00-\x1f\x7f]/.test(value) ||
      !/^https:\/\/pan\.xunlei\.com\/s\/[A-Za-z0-9_-]{1,256}\/?(?:[?#]|$)/.test(value)) {
    throw new TypeError('请使用迅雷云盘的官方 HTTPS 分享链接');
  }
  const url = new URL(value);
  const query = url.searchParams;
  if (url.hash || query.has('group_id') || query.has('parentId') || query.getAll('path').some(path => path !== '/')) {
    throw new TypeError('请使用原始迅雷分享链接，不支持群组和子目录链接');
  }
  const embedded = [...query.getAll('pwd'), ...query.getAll('pass_code')];
  const passCode = code || embedded[0];
  if (typeof code !== 'string' || typeof passCode !== 'string' || !/^[A-Za-z0-9]{4}$/.test(passCode) ||
      embedded.length > 1 || (embedded.length && embedded[0] !== passCode)) {
    throw new TypeError('请核对迅雷分享的 4 位提取码，注意区分大小写');
  }
  return { shareId: url.pathname.split('/')[2], passCode };
}

// Serialized into the remote main world. Only the named public operations and
// explicitly projected business fields can cross back into the host process.
async function executeInPage(operation, params, build, timeoutMs) {
  const fail = code => ({ ok: false, code });
  if (location.origin !== 'https://pan.xunlei.com' || location.pathname !== '/') return fail('XUNLEI_PAGE_REQUIRED');
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const scalar = value => typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
  const pick = (value, keys) => {
    const result = {};
    if (object(value)) for (const key of keys) if (scalar(value[key])) result[key] = value[key];
    return result;
  };
  const file = value => pick(value, ['id', 'parent_id', 'name', 'kind', 'size', 'modified_time', 'created_time', 'trashed', 'space', 'phase', 'folder_type']);
  const task = value => pick(value, ['id', 'task_id', 'type', 'phase', 'progress', 'name', 'file_id', 'created_time', 'updated_time']);
  const hasError = raw => raw.error || (raw.error_code !== undefined && raw.error_code !== 0 && raw.error_code !== '0') ||
    (raw.code !== undefined && raw.code !== 0 && raw.code !== '0');
  const classify = error => {
    const code = error?.error_code ?? error?.code;
    const status = error?.status ?? error?.response?.status;
    const type = typeof error?.error === 'string' ? error.error.toLowerCase() : '';
    if (Number(status) === 429 || [8, 9].includes(Number(code)) || /captcha|resource_exhausted|too_many_requests/.test(type)) return fail('XUNLEI_VERIFICATION_REQUIRED');
    if (Number(status) === 401 || [16, 4121, 4122, 10].includes(Number(code)) || /unauthenticated|unauthorized/.test(type)) return fail('XUNLEI_LOGIN_REQUIRED');
    return fail('XUNLEI_API_ERROR');
  };
  if (operation === 'state') {
    // Read precisely the file-list state, never users/credentials or app-wide stores.
    const drive = window.$nuxt?.$store?.state?.drive;
    if (!object(drive)) return fail('XUNLEI_DIRECTORY_UNAVAILABLE');
    return { ok: true, data: {
      url: location.href, parentId: drive.parentId, filter: drive.curFilter,
      selectedIds: Array.isArray(drive.selFileIds) ? drive.selFileIds.slice(0, 201) : [],
      selectionIncomplete: !Array.isArray(drive.selFileIds) || drive.selFileIds.length > 200,
    } };
  }
  let requireClient;
  let key;
  let timer;
  const controller = new AbortController();
  try {
    if (!window.webpackJsonp || typeof window.webpackJsonp.push !== 'function') return fail('XUNLEI_CLIENT_UNAVAILABLE');
    key = `workbench_xunlei_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    // Webpack 4's public JSONP registration executes this tiny local module.
    // Remove only our own registration/cache entry immediately afterwards.
    window.webpackJsonp.push([[], { [key]: (_module, _exports, require) => { requireClient = require; } }, [[key]]]);
    if (!requireClient || !String(requireClient.p).includes(`static-pan.xunlei.com/prod/${build}/`)) return fail('XUNLEI_CLIENT_UNAVAILABLE');
    if (requireClient.m) delete requireClient.m[key];
    if (requireClient.c) delete requireClient.c[key];
    const client = requireClient(2);
    if (typeof client.f !== 'function') return fail('XUNLEI_CLIENT_UNAVAILABLE');
    const options = { signal: controller.signal, retry: 0 };
    const restricted = value => (value?.audit && value.audit.status !== 'STATUS_OK') ||
      [value, value?.params].some(flags => flags && (
        [false, 'false', 0, '0'].includes(flags.can_download) || [false, 'false', 0, '0'].includes(flags.allow_download) ||
        [true, 'true', 1, '1'].includes(flags.download_disabled) || [true, 'true', 1, '1'].includes(flags.client_only) ||
        flags.restore_ext_info || flags.koc_share_text));
    // A share exchange lives only for this request. No token or download link
    // is retained between resolving a directory and opening an individual file.
    async function readDownload(token) {
      const { shareId, passCode, folderId, id, open } = params;
      const limit = shareId ? 30 : 100;
      const files = [], cursors = new Set();
      let cursor = '', total;
      do {
        if (controller.signal.aborted || cursors.has(cursor) || cursors.size + (shareId ? 1 : 0) >= params.maxPages) return fail('XUNLEI_DOWNLOAD_INCOMPLETE');
        cursors.add(cursor);
        let page;
        if (id) {
          page = shareId ? await client.f('share/file_info', {
            share_id: shareId, file_id: id, folder_id: folderId, pass_code: passCode, pass_code_token: token, space: '', usage: 'CONSUME',
          }, { ...options, withCredentials: true }) : await client.f(`files/${id}`, { space: '', usage: open ? 'CONSUME' : 'DISPLAY' }, options);
        } else {
          const query = { parent_id: folderId, limit, page_token: cursor };
          page = shareId ? await client.f('share/detail', {
            ...query, share_id: shareId, pass_code_token: token, scene: 'NORMAL', order: 'DEFAULT_ORDER', thumbnail_size: 'SIZE_MEDIUM',
          }, { ...options, withCredentials: true }) : await client.f('files', {
            ...query, space: '', filters: { phase: { eq: 'PHASE_TYPE_COMPLETE' }, trashed: { eq: false } },
            with_audit: true, thumbnail_size: 'SIZE_SMALL',
          }, options);
        }
        if (!object(page)) return fail('XUNLEI_INVALID_RESPONSE');
        if (page.share_status === 'USER_VIEW_RISK' || [true, 'true'].includes(page.params?.risk_timeout_reject)) return fail('XUNLEI_VERIFICATION_REQUIRED');
        if (['PASS_CODE_EMPTY', 'PASS_CODE_ERROR'].includes(page.share_status)) return fail('XUNLEI_SHARE_CODE');
        if (hasError(page)) return classify(page);
        if (restricted(page) || (page.share_status !== undefined && page.share_status !== 'OK') ||
            (page.share_id !== undefined && page.share_id !== shareId) || [0, '0'].includes(page.restore_count_left)) return fail('XUNLEI_DOWNLOAD_DENIED');
        if (id) {
          const info = shareId ? page.file_info : page;
          if (!object(info) || restricted(info) || hasError(info)) return fail('XUNLEI_DOWNLOAD_DENIED');
          const data = file(info);
          if (open) {
            const url = info.web_content_link;
            if (typeof url !== 'string' || !url.startsWith('https://') || url.length > 16384 || /[\s\x00-\x1f\x5c]/.test(url)) return fail('XUNLEI_DOWNLOAD_DENIED');
            data.url = url;
          }
          return { ok: true, data };
        }
        if (page.parent_id !== undefined && String(page.parent_id) !== folderId) return fail('XUNLEI_DOWNLOAD_INCOMPLETE');
        for (const value of [page.file_num, page.total_count, page.total]) {
          if (value === undefined) continue;
          const count = Number(value);
          if (!scalar(value) || !/^\d+$/.test(String(value)) || count > params.remaining ||
              (total !== undefined && count !== total)) return fail('XUNLEI_DOWNLOAD_INCOMPLETE');
          total = count;
        }
        if (!Array.isArray(page.files) || page.files.length > limit || files.length + page.files.length > (total ?? params.remaining)) return fail('XUNLEI_DOWNLOAD_INCOMPLETE');
        if (page.files.some(restricted)) return fail('XUNLEI_DOWNLOAD_DENIED');
        files.push(...page.files.map(file));
        cursor = page.next_page_token === undefined ? '' : page.next_page_token;
        if (typeof cursor !== 'string' || cursor.length > 8192 || /[\x00-\x1f]/.test(cursor) || (cursor && page.has_more === false) ||
            (!cursor && (page.has_more || (total === undefined && page.files.length === limit && page.next_page_token === undefined)))) return fail('XUNLEI_DOWNLOAD_INCOMPLETE');
      } while (cursor);
      if (total !== undefined && files.length !== total) return fail('XUNLEI_DOWNLOAD_INCOMPLETE');
      return { ok: true, data: { files, pages: cursors.size + (shareId ? 1 : 0) } };
    }
    async function readShare() {
      const { shareId, passCode, parentId, slot } = params;
      const files = [];
      const cursors = new Set();
      let cursor = '', token = '', total;
      do {
        if (cursors.has(cursor) || cursors.size >= params.maxPages || controller.signal.aborted) return fail('XUNLEI_SHARE_INCOMPLETE');
        cursors.add(cursor);
        const page = await client.f('share', {
          share_id: shareId, pass_code: passCode, pass_code_token: token, page_token: cursor,
          limit: 30, scene: 'NORMAL', order: 'DEFAULT_ORDER', thumbnail_size: 'SIZE_MEDIUM',
        }, { ...options, withCaptcha: true, withCredentials: true });
        if (!object(page)) return fail('XUNLEI_INVALID_RESPONSE');
        if (page.share_status === 'USER_VIEW_RISK' || [true, 'true'].includes(page.params?.risk_timeout_reject)) return fail('XUNLEI_VERIFICATION_REQUIRED');
        if (['PASS_CODE_EMPTY', 'PASS_CODE_ERROR'].includes(page.share_status)) return fail('XUNLEI_SHARE_CODE');
        if (hasError(page)) return classify(page);
        if (page.share_status !== 'OK' || (page.share_id !== undefined && page.share_id !== shareId) ||
            page.params?.restore_ext_info || [0, '0'].includes(page.restore_count_left)) return fail('XUNLEI_SHARE_UNAVAILABLE');
        token = page.pass_code_token || token;
        if (typeof token !== 'string' || !token.trim() || token.length > 8192 || /[\x00-\x1f]/.test(token)) return fail('XUNLEI_SHARE_CODE');
        if (page.file_num !== undefined) {
          const count = Number(page.file_num);
          if (!scalar(page.file_num) || !/^\d+$/.test(String(page.file_num)) || count < 1 || count > 200 ||
              (total !== undefined && total !== count)) return fail('XUNLEI_SHARE_INCOMPLETE');
          total = count;
        }
        if (!Array.isArray(page.files) || page.files.length > 30 || files.length + page.files.length > (total ?? 200)) return fail('XUNLEI_SHARE_INCOMPLETE');
        if (operation === 'download') {
          if (restricted(page) || page.files.some(restricted)) return fail('XUNLEI_DOWNLOAD_DENIED');
          if (params.id || params.folderId) return readDownload(token);
        }
        files.push(...page.files.map(file));
        cursor = page.next_page_token === undefined ? '' : page.next_page_token;
        if (typeof cursor !== 'string' || cursor.length > 8192 || /[\x00-\x1f]/.test(cursor) ||
            (!cursor && (page.has_more || (total === undefined && page.files.length === 30 && page.next_page_token === undefined)))) return fail('XUNLEI_SHARE_INCOMPLETE');
      } while (cursor);
      if (!files.length || (total !== undefined && files.length !== total) || controller.signal.aborted) return fail('XUNLEI_SHARE_INCOMPLETE');
      if (operation === 'download') return { ok: true, data: { files, pages: cursors.size } };

      // The expiring closure keeps the share exchange in this page. The host
      // can only discard it or submit this exact selection to this parent.
      const dispose = () => { clearTimeout(expiry); delete window[slot]; };
      const expiry = setTimeout(dispose, 60000);
      Object.defineProperty(window, slot, { configurable: true, value: {
        dispose,
        submit(signal) {
          dispose();
          return client.f('share/restore', {
            parent_id: parentId, specify_parent_id: true, share_id: shareId, pass_code_token: token,
            ancestor_ids: [], file_ids: files.map(item => item.id),
          }, { signal, retry: 0, method: 'POST', withCaptcha: true });
        },
      } });
      return { ok: true, data: { files } };
    }
    let pending;
    switch (operation) {
      case 'identity': {
        const profile = requireClient(75);
        if (typeof profile.b !== 'function') return fail('XUNLEI_CLIENT_UNAVAILABLE');
        pending = profile.b();
        break;
      }
      case 'quota': pending = client.f('about', { space: '' }, options); break;
      case 'list': pending = client.f('files', params, options); break;
      case 'getFile': pending = client.f(`files/${params.id}`, { space: '' }, options); break;
      case 'search':
        if (typeof client.g !== 'function') return fail('XUNLEI_CLIENT_UNAVAILABLE');
        pending = client.g('/xlppc.searcher.api/drive_file_search', params, options);
        break;
      case 'createFolder': pending = client.f('files', params, { ...options, method: 'POST', withCaptcha: true }); break;
      case 'rename': pending = client.f(`files/${params.id}`, { name: params.name, space: '' }, { ...options, method: 'PATCH', withCaptcha: true }); break;
      case 'move': pending = client.f('files:batchMove', params, { ...options, method: 'POST', withCaptcha: true }); break;
      case 'trash': pending = client.f(`files/${params.id}/trash`, {}, { ...options, method: 'PATCH', withCaptcha: true }); break;
      case 'getTask': pending = client.f(`tasks/${params.id}`, {}, options); break;
      case 'listTasks': pending = client.f('tasks', params, options); break;
      case 'createShare': pending = client.f('share',params,{...options,method:'POST',withCaptcha:true}); break;
      case 'listShares':
        // Keep the caller's IDs out of the request. Never use the public list mode.
        pending = client.f('share/list', { space: '', limit: params.limit, page_token: params.cursor }, options);
        break;
      case 'download':
        if (params.abortSlot) Object.defineProperty(window, params.abortSlot, { configurable: true, value: () => controller.abort() });
        pending = params.shareId ? readShare() : readDownload();
        break;
      case 'readShare': pending = readShare(); break;
      case 'discardShare':
        window[params.slot]?.dispose();
        return { ok: true, data: {} };
      case 'restoreShare':
        if (!window[params.slot]) return fail('XUNLEI_SHARE_UNAVAILABLE');
        pending = window[params.slot].submit(controller.signal);
        break;
      default: return fail('XUNLEI_UNSUPPORTED');
    }
    const raw = await Promise.race([
      pending,
      new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject({ code: 'WORKBENCH_TIMEOUT' }); }, timeoutMs); }),
    ]);
    if (operation === 'readShare' || operation === 'download') return raw;
    if (!object(raw)) return fail('XUNLEI_INVALID_RESPONSE');
    if (hasError(raw)) return classify(raw);
    let data;
    switch (operation) {
      case 'identity': data = pick(raw, ['sub', 'user_id', 'id', 'name']); break;
      case 'quota': data = { quota: pick(raw.quota, ['usage', 'limit']) }; break;
      case 'list':
      case 'search': {
        const body = operation === 'search' ? raw.data : raw;
        if (operation === 'search' && raw.code !== 0 && raw.code !== '0') return fail('XUNLEI_INVALID_RESPONSE');
        if (!object(body) || !Array.isArray(body.files) || body.files.length > 100 ||
            (body.next_page_token !== undefined && typeof body.next_page_token !== 'string') ||
            (body.has_more && !body.next_page_token)) return fail('XUNLEI_INVALID_RESPONSE');
        data = { files: body.files.map(file), ...pick(body, ['next_page_token']) };
        break;
      }
      case 'listTasks':
        if (!Array.isArray(raw.tasks) || raw.tasks.length > 100) return fail('XUNLEI_INVALID_RESPONSE');
        data = { tasks: raw.tasks.map(task), ...pick(raw, ['next_page_token']) };
        break;
      case 'createShare':data=pick(raw,['share_id','share_url','pass_code','expiration_time','expire_time']);break;
      case 'listShares': {
        if (raw.share_status === 'USER_VIEW_RISK' || [true, 'true'].includes(raw.params?.risk_timeout_reject)) return fail('XUNLEI_VERIFICATION_REQUIRED');
        if (!Array.isArray(raw.data) || raw.data.length > params.limit ||
            (raw.next_page_token !== undefined && typeof raw.next_page_token !== 'string') ||
            (raw.has_more && !raw.next_page_token)) return fail('XUNLEI_INVALID_RESPONSE');
        const wanted = new Set(params.ids);
        const fields = params.stats ? ['view_count', 'restore_count', 'download_count'] : ['share_status'];
        const shares = [];
        for (const item of raw.data) {
          const id = Number.isSafeInteger(item?.share_id) && item.share_id > 0 ? String(item.share_id) : item?.share_id;
          if (wanted.delete(id)) shares.push({ share_id: id, ...pick(item, fields) });
        }
        data = { shares, ...pick(raw, ['next_page_token']) };
        break;
      }
      case 'restoreShare':
        if ((raw.share_status !== undefined && raw.share_status !== 'OK') || (raw.share_id !== undefined && raw.share_id !== params.shareId) ||
            (raw.file_id !== undefined && !scalar(raw.file_id))) return fail('XUNLEI_INVALID_RESPONSE');
        data = pick(raw, ['restore_status', 'restore_task_id', 'file_id']);
        break;
      case 'getTask':
        if (params.shareId && ((raw.params?.share_id !== undefined && raw.params.share_id !== params.shareId) ||
            (raw.file_id !== undefined && !scalar(raw.file_id)))) return fail('XUNLEI_INVALID_RESPONSE');
        data = task(raw);
        break;
      default: data = { ...file(raw), ...pick(raw, ['task_id']) };
    }
    return { ok: true, data };
  } catch (error) {
    if (error?.code === 'WORKBENCH_TIMEOUT') return fail('XUNLEI_TIMEOUT');
    return classify(error);
  } finally {
    clearTimeout(timer);
    if (operation === 'download' && params.abortSlot) delete window[params.abortSlot];
    if (requireClient?.m && key) delete requireClient.m[key];
    if (requireClient?.c && key) delete requireClient.c[key];
  }
}

function createAdapter(context) {
  if (!context?.account || context.account.provider !== 'xunlei' || !context.account.id ||
      typeof context.webContents?.executeJavaScript !== 'function' || typeof context.webContents?.getURL !== 'function') {
    throw new TypeError('Xunlei adapter requires its account and original page webContents.');
  }
  const { account, webContents, session } = context;
  const known = new Map();
  const directories = new Map([['root', ROOT]]);
  const messages = {
    XUNLEI_PAGE_REQUIRED: 'Open the original Xunlei personal-drive page.',
    XUNLEI_CLIENT_UNAVAILABLE: 'The supported Xunlei website client is unavailable. Reload the original page; a website update may require an adapter update.',
    XUNLEI_LOGIN_REQUIRED: 'Sign in to Xunlei in the original page.',
    XUNLEI_VERIFICATION_REQUIRED: 'Xunlei requires verification or is limiting requests. Complete verification in the original page.',
    XUNLEI_DIRECTORY_UNAVAILABLE: 'Open a personal directory in the original Xunlei page.',
    XUNLEI_SHARE_CODE: '迅雷提取码缺失或不正确，请核对后再试',
    XUNLEI_SHARE_UNAVAILABLE: '迅雷分享已失效或无法转存到个人云盘',
    XUNLEI_SHARE_INCOMPLETE: '请确认迅雷分享清单完整，且包含 1 至 200 项',
    XUNLEI_DOWNLOAD_INCOMPLETE: '迅雷文件清单不完整、超出限制或已发生变化，请核对原分享',
    XUNLEI_DOWNLOAD_DENIED: '迅雷网页未授权下载原文件，请在官网核对权限；仅限客户端下载的文件不支持跨盘转存',
    XUNLEI_INVALID_RESPONSE: 'Xunlei returned incomplete or invalid business data.',
    XUNLEI_API_ERROR: 'The Xunlei website request failed. Check the original page.',
    XUNLEI_TIMEOUT: 'The Xunlei website request timed out.',
    XUNLEI_UNSUPPORTED: 'This Xunlei operation is not supported by the adapter.',
  };
  function pageUrl() {
    try { return webContents.getURL(); } catch { return ''; }
  }
  async function call(operation, params = {}, write = false) {
    if (!officialPage(pageUrl()) || webContents.isDestroyed?.()) throw failure(messages.XUNLEI_PAGE_REQUIRED, 'XUNLEI_PAGE_REQUIRED');
    let timer;
    try {
      const script = `(${executeInPage.toString()})(${JSON.stringify(operation)},${JSON.stringify(params)},${JSON.stringify(BUILD)},${TIMEOUT_MS})`;
      const result = await Promise.race([
        webContents.executeJavaScript(script, false),
        new Promise((_, reject) => { timer = setTimeout(() => reject(failure(messages.XUNLEI_TIMEOUT, 'XUNLEI_TIMEOUT')), TIMEOUT_MS + 1000); }),
      ]);
      if (!object(result) || result.ok !== true || !object(result.data)) {
        const code = Object.hasOwn(messages, result?.code) ? result.code : 'XUNLEI_INVALID_RESPONSE';
        throw failure(messages[code], code, {
          ...(code === 'XUNLEI_LOGIN_REQUIRED' ? { loginRequired: true } : {}),
          ...(code === 'XUNLEI_VERIFICATION_REQUIRED' ? { rateLimited: true } : {}),
        });
      }
      if (!officialPage(pageUrl())) throw failure(messages.XUNLEI_PAGE_REQUIRED, 'XUNLEI_PAGE_REQUIRED');
      return result.data;
    } catch (error) {
      // Never propagate website errors, response objects, headers, or arbitrary strings.
      const safe = Object.hasOwn(messages, error?.code) ? failure(messages[error.code], error.code, {
        ...(error.loginRequired ? { loginRequired: true } : {}), ...(error.rateLimited ? { rateLimited: true } : {}),
      }) : failure('The Xunlei page request failed or the page was closed.', 'XUNLEI_NETWORK_ERROR');
      if (write) safe.uncertain = true;
      throw safe;
    } finally { clearTimeout(timer); }
  }
  function targetDirectory(value) {
    if (!object(value) || !value.id || identifier(value.id, true) === null || !validPath(value.path) ||
        typeof value.name !== 'string' || ((value.id === 'root') !== (value.path === '/')) ||
        (value.id !== 'root' && (!validName(value.name) || value.path.split('/').at(-1) !== value.name))) {
      throw new TypeError('Xunlei directory requires its exact remote id, absolute path and name; unified root id is root.');
    }
    const directory = { id: identifier(value.id, true), path: value.path, name: value.id === 'root' ? '/' : value.name };
    const prior = directories.get(directory.id);
    if (prior && prior.path !== directory.path) throw failure('The Xunlei directory path changed. Refresh its parent directory.', 'XUNLEI_DIRECTORY_CHANGED');
    return directory;
  }
  function remember(raw) {
    if (!object(raw) || identifier(raw.id) === null || identifier(raw.parent_id, true) === null ||
        !validName(raw.name) || !['drive#folder', 'drive#file'].includes(raw.kind) ||
        (raw.space !== undefined && raw.space !== '')) throw failure('Xunlei returned invalid file metadata or a file outside the personal drive.');
    const isDirectory = raw.kind === 'drive#folder';
    const size = raw.size === undefined && isDirectory ? 0 : safeCount(raw.size);
    if (size === null) throw failure('Xunlei returned a missing or unsafe file size.');
    const item = { id: identifier(raw.id), parentId: identifier(raw.parent_id, true), name: raw.name, isDirectory, size, trashed: raw.trashed === true };
    if (raw.modified_time !== undefined) {
      const date = new Date(raw.modified_time);
      if (typeof raw.modified_time !== 'string' || !Number.isFinite(date.getTime())) throw failure('Xunlei returned an invalid modification time.');
      item.modifiedAt = date.toISOString();
    }
    known.set(item.id, item);
    if (known.size > MAX_ENTRIES) known.delete(known.keys().next().value);
    return item;
  }
  function entryFrom(raw, directory) {
    const item = remember(raw);
    if (item.parentId !== directory.id || item.trashed) throw failure('Xunlei returned a file outside the requested directory.');
    const entry = {
      id: item.id, provider: 'xunlei', accountId: account.id, parentId: directory.id,
      name: item.name, path: join(directory.path, item.name), isDirectory: item.isDirectory, size: item.size,
      ...(item.modifiedAt ? { modifiedAt: item.modifiedAt } : {}),
    };
    if (entry.isDirectory) directories.set(entry.id, { id: entry.id, name: entry.name, path: entry.path });
    return entry;
  }
  async function resolveDirectory(id, seen = new Set()) {
    if (directories.has(id)) return { ...directories.get(id) };
    if (identifier(id) === null || seen.has(id) || seen.size >= 64) throw failure('Xunlei directory ancestry cannot be confirmed.', 'XUNLEI_DIRECTORY_UNAVAILABLE');
    seen.add(id);
    const raw = await call('getFile', { id });
    const item = remember(raw);
    if (item.id !== id || !item.isDirectory || item.trashed) throw failure('Xunlei directory metadata does not match the requested id.');
    const parent = await resolveDirectory(item.parentId, seen);
    const directory = { id, name: item.name, path: join(parent.path, item.name) };
    directories.set(id, directory);
    return directory;
  }
  async function currentDirectory() {
    const state = await call('state');
    const url = officialPage(state.url);
    let routeFolder;
    try{routeFolder=url?.searchParams.has('search')?JSON.parse(url.searchParams.get('search')):null;}catch{throw failure(messages.XUNLEI_DIRECTORY_UNAVAILABLE,'XUNLEI_DIRECTORY_UNAVAILABLE');}
    if (!url || url.href !== pageUrl() || (routeFolder&&routeFolder.id!==apiParent(identifier(state.parentId,true))) ||
        !['done', 'all'].includes(state.filter) ||
        (url.searchParams.has('filter') && !['done', 'all'].includes(url.searchParams.get('filter'))) ||
        identifier(state.parentId, true) === null) {
      throw failure(messages.XUNLEI_DIRECTORY_UNAVAILABLE, 'XUNLEI_DIRECTORY_UNAVAILABLE');
    }
    return resolveDirectory(identifier(state.parentId, true));
  }
  function directoryUrl(value) {
    const directory = targetDirectory(value);
    const url = new URL(HOME_URL);
    url.searchParams.set('filter', 'done');
    if (directory.id === 'root') url.searchParams.set('path', '/');
    else url.searchParams.set('search', JSON.stringify({ id: directory.id, name: directory.name }));
    return url.href;
  }
  async function navigationSnapshot(value,{since}={}){
    const directory=targetDirectory(value),current=await currentDirectory();
    const observations=typeof context.getObserved==='function'?context.getObserved().responses:[];
    const listed=observations.some(response=>{
      let url;try{url=new URL(response.url);}catch{return false;}
      return response.at>=since&&url.origin==='https://api-pan.xunlei.com'&&url.pathname==='/drive/v1/files'&&(url.searchParams.get('parent_id')||'')===apiParent(directory.id)&&Array.isArray(response.body.files);
    });
    return {directory:current,ready:listed&&current.id===directory.id&&current.path===directory.path};
  }
  async function inspectIdentity() {
    try {
      const profile = await call('identity');
      const ids = [profile.sub, profile.user_id, profile.id].filter(value => value !== undefined).map(value => identifier(value));
      if (ids.some(id => id === null) || new Set(ids).size > 1) throw failure('Xunlei returned an invalid or conflicting account identity.');
      const remoteUserId = ids[0];
      const name = typeof profile.name === 'string' && profile.name.trim() ? profile.name.trim().slice(0, 120) : undefined;
      // A fresh drive probe must succeed even when the SSO profile is cached.
      const probe = await call('list', { parent_id: '', space: '', limit: 1, page_token: '', filters: { trashed: { eq: false } } });
      if (!Array.isArray(probe.files)) throw failure('Xunlei login check omitted directory data.');
      for (const raw of probe.files) if (!specialSpace(raw)) entryFrom(raw, ROOT);
      return { connection: remoteUserId ? 'connected' : 'unknown', ...(remoteUserId ? { remoteUserId } : {}), ...(name ? { name } : {}) };
    } catch (error) {
      if (error.loginRequired) return { connection: 'login_required' };
      throw error;
    }
  }
  async function inspect() {
    const identity = await inspectIdentity();
    return { ...identity, directory: identity.connection === 'connected' ? await currentDirectory().catch(error => {
      if (error.code === 'XUNLEI_DIRECTORY_UNAVAILABLE') return { ...ROOT };
      throw error;
    }) : { ...ROOT } };
  }
  async function quota() {
    const data = await call('quota');
    const used = safeCount(data.quota?.usage);
    const total = safeCount(data.quota?.limit);
    if (used === null || total === null) throw failure('Xunlei quota response omitted valid quota.usage or quota.limit.');
    return { used, total, updatedAt: new Date().toISOString() };
  }
  function nextToken(data) {
    if (data.next_page_token === undefined || data.next_page_token === '') return '';
    if (typeof data.next_page_token !== 'string' || data.next_page_token.length > 8192 || /[\x00-\x1f]/.test(data.next_page_token)) throw failure('Xunlei returned an invalid pagination cursor.');
    return data.next_page_token;
  }
  async function list(value) {
    const directory = targetDirectory(value);
    directories.set(directory.id, directory);
    const entries = new Map();
    const seen = new Set(['']);
    let cursor = '';
    let consistent = true;
    for (let page = 0; page < MAX_PAGES; page++) {
      const data = await call('list', {
        parent_id: apiParent(directory.id), space: '', limit: PAGE_SIZE, page_token: cursor,
        filters: { phase: { eq: 'PHASE_TYPE_COMPLETE' }, trashed: { eq: false } },
        with_audit: true, thumbnail_size: 'SIZE_SMALL',
      });
      if (!Array.isArray(data.files) || data.files.length > PAGE_SIZE) throw failure('Xunlei directory response omitted files.');
      for (const raw of data.files) {
        // These are separate, explicitly protected namespaces, not missing pages
        // of the ordinary personal directory used by uploads and file operations.
        if (specialSpace(raw)) continue;
        const entry = entryFrom(raw, directory);
        if (entries.has(entry.id)) consistent = false;
        entries.set(entry.id, entry);
      }
      const next = nextToken(data);
      if (!next) return { entries: [...entries.values()], complete: consistent };
      if (seen.has(next) || entries.size >= MAX_ENTRIES) return { entries: [...entries.values()], complete: false };
      seen.add(next);
      cursor = next;
    }
    return { entries: [...entries.values()], complete: false };
  }
  async function search(query, { limit = PAGE_SIZE } = {}) {
    if (typeof query !== 'string' || !query.trim() || query.trim().length > 200 || !Number.isInteger(limit) || limit < 1 || limit > PAGE_SIZE) throw new TypeError('Xunlei search requires a query of 1–200 characters and limit 1–100.');
    const identity = await inspectIdentity();
    if (!identity.remoteUserId) throw failure(messages.XUNLEI_LOGIN_REQUIRED, 'XUNLEI_LOGIN_REQUIRED', { loginRequired: true });
    const data = await call('search', { keyword: query.trim(), limit, space: '*', user_id: identity.remoteUserId, parent_id: '', page_token: '' });
    if (!Array.isArray(data.files) || data.files.length > limit) throw failure('Xunlei search response omitted files.');
    const entries = [];
    const ids = new Set();
    let complete = !nextToken(data);
    for (const raw of data.files) {
      if (specialSpace(raw) || (raw.space !== undefined && raw.space !== '')) { complete = false; continue; }
      const item = remember(raw);
      const directory = await resolveDirectory(item.parentId);
      if (ids.has(item.id)) complete = false;
      else entries.push(entryFrom(raw, directory));
      ids.add(item.id);
    }
    return { entries, complete };
  }
  function validateEntries(values) {
    if (!Array.isArray(values) || !values.length || values.length > 200) throw new TypeError('Xunlei requires 1–200 remote entries.');
    const entries = values.map(value => {
      if (!object(value) || value.provider !== 'xunlei' || value.accountId !== account.id ||
          identifier(value.id) === null || identifier(value.parentId, true) === null ||
          !validName(value.name) || !validPath(value.path) || value.path === '/' ||
          value.path.split('/').at(-1) !== value.name || typeof value.isDirectory !== 'boolean') throw new TypeError('Xunlei entries must have exact remote ids and belong to this account.');
      return { ...value, id: identifier(value.id), parentId: identifier(value.parentId, true) };
    });
    if (new Set(entries.map(entry => entry.id)).size !== entries.length) throw new TypeError('Xunlei entries must have distinct remote ids.');
    return entries;
  }
  function invalidate() {
    known.clear();
    directories.clear();
    directories.set('root', ROOT);
  }
  async function createFolder(value, name) {
    const directory = targetDirectory(value);
    if (!validName(name)) throw new TypeError('Xunlei folder name is invalid.');
    const raw = await call('createFolder', { kind: 'drive#folder', name, parent_id: apiParent(directory.id), space: '' }, true);
    try {
      const entry = entryFrom(raw, directory);
      if (!entry.isDirectory || entry.name !== name) throw failure('Xunlei folder creation returned different metadata.');
      return entry;
    } catch (error) { error.uncertain = true; throw error; }
  }
  async function rename(value, name) {
    const [entry] = validateEntries([value]);
    if (!validName(name)) throw new TypeError('Xunlei file name is invalid.');
    await call('rename', { id: entry.id, name }, true);
    invalidate();
    try {
      const raw = await call('getFile', { id: entry.id });
      if (identifier(raw.id) !== entry.id || identifier(raw.parent_id, true) !== entry.parentId || raw.name !== name) throw failure('Xunlei rename could not be confirmed.');
      const parent = await resolveDirectory(entry.parentId);
      return entryFrom(raw, parent);
    } catch (error) { error.uncertain = true; throw error; }
  }
  async function pollTask(taskId, shareId) {
    for (let attempt = 0; attempt < MAX_TASK_POLLS; attempt++) {
      const task = await call('getTask', { id: taskId, shareId });
      if (identifier(task.id ?? task.task_id) !== taskId) throw failure('Xunlei returned a different remote task.');
      if (task.phase === 'PHASE_TYPE_COMPLETE') return task;
      if (task.phase === 'PHASE_TYPE_ERROR') throw failure('The Xunlei remote task failed.', 'XUNLEI_TASK_FAILED', { taskId });
      if (!['PHASE_TYPE_PENDING', 'PHASE_TYPE_RUNNING'].includes(task.phase)) throw failure('Xunlei returned an unknown task phase.');
      if (attempt + 1 < MAX_TASK_POLLS) await new Promise(resolve => setTimeout(resolve, 500));
    }
    throw failure('The Xunlei task is still pending. Refresh before retrying.', 'XUNLEI_TASK_PENDING', { taskId, uncertain: true });
  }
  async function move(values, value) {
    const entries = validateEntries(values);
    const directory = targetDirectory(value);
    if (entries.some(entry => entry.parentId === directory.id || entry.id === directory.id ||
        (entry.isDirectory && directory.path.startsWith(`${entry.path}/`)))) throw new TypeError('Choose a different Xunlei destination outside the selected folders.');
    const data = await call('move', { ids: entries.map(entry => entry.id), to: { parent_id: apiParent(directory.id), space: '' }, space: '' }, true);
    const taskId = identifier(data.task_id);
    invalidate();
    try {
      if (!taskId) throw failure('Xunlei accepted the move without a remote task id. Refresh before retrying.');
      await pollTask(taskId);
      for (const entry of entries) {
        const raw = await call('getFile', { id: entry.id });
        if (identifier(raw.id) !== entry.id || identifier(raw.parent_id, true) !== directory.id) throw failure('Xunlei move could not be confirmed in the destination.');
        entryFrom(raw, directory);
      }
      return { moved: entries.length, taskId };
    } catch (error) { error.uncertain = true; if (taskId) error.taskId = taskId; throw error; }
  }
  async function remove(values) {
    const entries = validateEntries(values);
    const removedIds = [];
    try {
      for (const entry of entries) {
        await call('trash', { id: entry.id }, true);
        const raw = await call('getFile', { id: entry.id });
        if (identifier(raw.id) !== entry.id || raw.trashed !== true) throw failure('Xunlei did not confirm that the file entered the recycle bin.');
        removedIds.push(entry.id);
      }
      return { removed: removedIds.length };
    } catch (error) { error.uncertain = true; error.removedIds = removedIds; throw error; }
    finally { invalidate(); }
  }
  async function selection() {
    const before = await call('state');
    const ids = Array.isArray(before.selectedIds) ? before.selectedIds.map(value => identifier(value)) : [];
    if (before.selectionIncomplete || !ids.length || ids.length > 200 || ids.some(id => id === null) || new Set(ids).size !== ids.length) throw failure('Select files in the original Xunlei page and refresh the selection.', 'XUNLEI_SELECTION_REQUIRED');
    const directory = await currentDirectory();
    const entries = [];
    for (const id of ids) {
      const raw = await call('getFile', { id });
      if (identifier(raw.id) !== id) throw failure('Xunlei selected-file metadata belongs to a different id.');
      entries.push(entryFrom(raw, directory));
    }
    const after = await call('state');
    if (after.selectionIncomplete || before.url !== after.url || before.parentId !== after.parentId ||
        after.filter !== before.filter || !Array.isArray(after.selectedIds) ||
        after.selectedIds.length !== ids.length || after.selectedIds.some(id => !ids.includes(identifier(id)))) throw failure('The Xunlei directory or selection changed. Refresh the selection.', 'XUNLEI_SELECTION_REQUIRED');
    return entries;
  }
  async function listTasks({ pageToken = '', limit = PAGE_SIZE } = {}) {
    if (typeof pageToken !== 'string' || pageToken.length > 8192 || /[\x00-\x1f]/.test(pageToken) || !Number.isInteger(limit) || limit < 1 || limit > PAGE_SIZE) throw new TypeError('Xunlei task cursor or limit is invalid.');
    const data = await call('listTasks', { type: 'offline', space: '', limit, page_token: pageToken });
    if (!Array.isArray(data.tasks) || data.tasks.length > limit || data.tasks.some(task => identifier(task.id ?? task.task_id) === null || typeof task.phase !== 'string')) throw failure('Xunlei returned invalid remote tasks.');
    const nextPageToken = nextToken(data);
    return { tasks: data.tasks, nextPageToken, complete: !nextPageToken };
  }
  async function createShare(value,options={}){
    const [entry]=validateEntries([value]);
    if(options.passwordMode!=='random'||![0,1,2,3,4,5,6,7].includes(options.expireDays))throw new TypeError('迅雷分享由官网生成随机提取码，有效期为永久或1至7天');
    const result=await call('createShare',{file_ids:[entry.id],title:entry.name,share_to:'copy',restore_limit:'-1',expiration_days:String(options.expireDays===0?-1:options.expireDays),params:{subscribe_push:'false',WithPassCodeInLink:'false'}},true);
    let url;try{url=new URL(result.share_url);}catch{}
    if(!identifier(result.share_id)||!url||url.origin!=='https://pan.xunlei.com'||!/^\/s\/[A-Za-z0-9_-]+\/?$/.test(url.pathname)||url.username||url.password||typeof result.pass_code!=='string'||!/^[A-Za-z0-9]{4}$/.test(result.pass_code))throw failure('迅雷已提交分享，但返回结果未能确认，请先在官网核对','XUNLEI_SHARE_UNCONFIRMED',{uncertain:true});
    const expiry=result.expiration_time||result.expire_time;
    return {remoteShareId:result.share_id,url:url.href,code:result.pass_code,...(expiry&&Number.isFinite(Date.parse(expiry))?{expiresAt:new Date(expiry).toISOString()}:{})};
  }
  async function ownShares(remoteShareIds, stats = false) {
    if (!Array.isArray(remoteShareIds)) throw new TypeError('Xunlei requires an array of share ids.');
    const remaining = new Set(remoteShareIds);
    for (const id of remaining) {
      if (typeof id !== 'string' || !identifier(id)) throw new TypeError('Xunlei requires exact remote share ids.');
    }
    const shares = [], seen = new Set();
    let cursor = '';
    while (remaining.size && seen.size < 5 && !seen.has(cursor)) {
      seen.add(cursor);
      const data = await call('listShares', { ids: [...remaining], stats, cursor, limit: PAGE_SIZE });
      for (const item of data.shares) {
        if (remaining.delete(item.share_id)) shares.push(item);
      }
      cursor = nextToken(data);
      if (!cursor) break;
    }
    return shares;
  }
  async function checkShare(share) {
    if (share.provider !== 'xunlei' || share.accountId !== account.id) throw new TypeError('分享与迅雷账号不对应');
    const [item] = await ownShares([share.remoteShareId]);
    const code = item?.share_status;
    const status = code === 'OK' ? 'active' : code === 'EXPIRED' ? 'expired' :
      ['DELETED', 'CANCELED', 'CANCELLED'].includes(code) ? 'revoked' : 'unknown';
    return { status, checkedAt: new Date().toISOString() };
  }
  async function shareStats(remoteShareIds) {
    const rows = [];
    for (const item of await ownShares(remoteShareIds, true)) {
      const stats = {};
      for (const [key, value] of [['views', item.view_count], ['saves', item.restore_count], ['downloads', item.download_count]]) {
        const count = safeCount(value);
        if (count !== null) stats[key] = count;
      }
      if (Object.keys(stats).length) rows.push({ remoteShareId: item.share_id, ...stats });
    }
    return rows;
  }
  async function downloadRequest(params, signal) {
    signal?.throwIfAborted();
    const abortSlot = signal && `workbench_download_${randomUUID()}`;
    let cancel;
    try {
      const pending = call('download', { maxPages: MAX_PAGES, ...params, abortSlot });
      if (!signal) return await pending;
      const aborted = new Promise((_, reject) => {
        cancel = () => {
          reject(signal.reason);
          if (officialPage(pageUrl()) && !webContents.isDestroyed?.()) {
            void webContents.executeJavaScript(`window[${JSON.stringify(abortSlot)}]?.()`, false).catch(() => {});
          }
        };
        signal.addEventListener('abort', cancel, { once: true });
        if (signal.aborted) cancel();
      });
      const result = await Promise.race([pending, aborted]);
      signal.throwIfAborted();
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      const text = {
        XUNLEI_PAGE_REQUIRED: '请打开迅雷云盘个人主页后重试',
        XUNLEI_CLIENT_UNAVAILABLE: '迅雷官网版本不受支持，请刷新官网后重试',
        XUNLEI_LOGIN_REQUIRED: '请先在迅雷官网登录来源账号',
        XUNLEI_VERIFICATION_REQUIRED: '迅雷要求验证或限制了请求频率，请在官网完成验证后重试',
        XUNLEI_TIMEOUT: '迅雷官网读取超时，请稍后重试',
        XUNLEI_SHARE_UNAVAILABLE: '迅雷分享已失效或限制访问，请在官网核对',
        XUNLEI_API_ERROR: '迅雷官网未允许读取文件，请核对分享和网页下载权限',
      }[error.code];
      if (text) error.message = text;
      else if (!error.code?.startsWith('XUNLEI_SHARE_') && !error.code?.startsWith('XUNLEI_DOWNLOAD_')) error.message = '无法从迅雷官网读取完整的文件信息，请刷新后重试';
      throw error;
    } finally {
      if (cancel) signal.removeEventListener('abort', cancel);
    }
  }
  async function resolveDownload({ url, code = '', ownedEntry, ownedShare, signal } = {}) {
    signal?.throwIfAborted();
    const link = incomingShare(url, code);
    const incomplete = () => failure(messages.XUNLEI_DOWNLOAD_INCOMPLETE, 'XUNLEI_DOWNLOAD_INCOMPLETE');
    let personalId;
    if (ownedEntry != null || ownedShare != null) {
      const mismatch = () => failure('迅雷分享与来源账号或原文件不对应，请重新核对分享记录', 'XUNLEI_DOWNLOAD_OWNER');
      if (ownedShare?.provider !== 'xunlei' || ownedShare.accountId !== account.id || ownedShare.status !== 'active' ||
          (ownedShare.expiresAt && !(Date.parse(ownedShare.expiresAt) > Date.now())) ||
          ownedEntry?.provider !== 'xunlei' || ownedEntry.accountId !== account.id || !identifier(ownedEntry.id) ||
          ownedEntry.id !== ownedShare.remoteId) throw mismatch();
      const saved = incomingShare(ownedShare.url, ownedShare.code || '');
      if (saved.shareId !== link.shareId || saved.passCode !== link.passCode) throw mismatch();
      personalId = identifier(ownedEntry.id);
    }
    const metadata = (raw, folderId) => {
      const id = identifier(raw?.id), isDirectory = raw?.kind === 'drive#folder';
      const size = isDirectory ? 0 : safeCount(raw?.size);
      if (!id || !validName(raw.name) || (!isDirectory && raw.kind !== 'drive#file') || size === null || raw.trashed || specialSpace(raw) ||
          (raw.space !== undefined && raw.space !== '') || (raw.phase !== undefined && raw.phase !== 'PHASE_TYPE_COMPLETE') ||
          (folderId && identifier(raw.parent_id) !== folderId)) throw incomplete();
      return { id, name: raw.name, size, isDirectory };
    };
    const sameFile = (a, b) => a.name === b.name && a.isDirectory === b.isDirectory && a.size === b.size;
    const root = await downloadRequest(link, signal);
    let files = root.files;
    if (!Array.isArray(files) || !files.length) throw incomplete();
    if (personalId) {
      // A share file ID is not a personal ID. Only the account's authoritative
      // record may select a personal file, after the live link has been checked.
      if (files.length !== 1) throw incomplete();
      const shared = metadata(files[0]);
      const personal = await downloadRequest({ id: personalId }, signal);
      const item = metadata(personal);
      if (item.id !== personalId || !sameFile(shared, item) || item.name !== ownedEntry.name || item.isDirectory !== ownedEntry.isDirectory ||
          (!item.isDirectory && item.size !== safeCount(ownedEntry.size))) throw incomplete();
      files = [personal];
    }
    const source = personalId ? {} : link;
    const seen = new Set();
    let remainingPages = MAX_PAGES - root.pages;
    async function build(rows, folderId, depth) {
      if (!Array.isArray(rows) || depth > 64 || seen.size + rows.length > MAX_ENTRIES) throw incomplete();
      const nodes = [];
      for (const raw of rows) {
        signal?.throwIfAborted();
        const item = metadata(raw, folderId);
        const { id, name, isDirectory } = item;
        if (seen.has(id) || seen.size >= MAX_ENTRIES) throw incomplete();
        seen.add(id);
        if (isDirectory) {
          if (!remainingPages || depth >= 64) throw incomplete();
          const page = await downloadRequest({ ...source, folderId: id, remaining: MAX_ENTRIES - seen.size, maxPages: remainingPages }, signal);
          remainingPages -= page.pages;
          nodes.push({ id, name, isDirectory, children: await build(page.files, id, depth + 1) });
        } else {
          nodes.push({ ...item, async open(openSignal = signal) {
            const info = await downloadRequest({ ...source, id, folderId, open: true }, openSignal);
            const current = metadata(info, folderId);
            if (current.id !== id || !sameFile(current, item)) throw incomplete();
            return fetchDriveFile({ session, provider: 'xunlei', url: info.url, referer: HOME_URL, signal: openSignal });
          } });
        }
      }
      return nodes;
    }
    return build(files, '', 0);
  }
  async function transferShare({ url, code = '', target, onSubmitting } = {}) {
    const { shareId, passCode } = incomingShare(url, code);
    const directory = targetDirectory(target);
    if ((target.provider !== undefined && target.provider !== 'xunlei') || (target.accountId !== undefined && target.accountId !== account.id) ||
        target.isDirectory === false || (onSubmitting !== undefined && typeof onSubmitting !== 'function')) {
      throw new TypeError('Xunlei transfer requires a directory in this account and a valid submission callback.');
    }
    const slot = `workbench_restore_${randomUUID()}`;
    const { files } = await call('readShare', { shareId, passCode, parentId: apiParent(directory.id), slot, maxPages: MAX_PAGES });
    let sources, beforeIds;
    try {
      // Share ids are not personal-drive entries. Never put them into the drive cache.
      const ids = new Set();
      sources = Array.from(files, raw => {
        const id = identifier(raw.id);
        const isDirectory = raw.kind === 'drive#folder';
        const size = isDirectory ? 0 : safeCount(raw.size);
        if (!id || ids.has(id) || !validName(raw.name) || (!isDirectory && raw.kind !== 'drive#file') || size === null ||
            raw.trashed || specialSpace(raw) || (raw.space !== undefined && raw.space !== '') ||
            (raw.phase !== undefined && raw.phase !== 'PHASE_TYPE_COMPLETE')) throw failure(messages.XUNLEI_SHARE_INCOMPLETE, 'XUNLEI_SHARE_INCOMPLETE');
        ids.add(id);
        return { name: raw.name, isDirectory, size };
      });
      const before = await list(directory);
      if (!before.complete) throw failure('迅雷目标目录未能读取完整，尚未转存','XUNLEI_TARGET_INCOMPLETE');
      beforeIds = new Set(before.entries.map(entry => entry.id));
      if (onSubmitting) await onSubmitting();
    } catch (error) {
      await call('discardShare', { slot }).catch(() => {});
      throw error;
    }

    let taskId;
    try {
      const saved = await call('restoreShare', { slot, shareId }, true);
      taskId = identifier(saved.restore_task_id);
      const unconfirmed = () => failure('尚未确认迅雷转存结果，请先核对目标目录，避免重复提交', 'XUNLEI_TRANSFER_UNCONFIRMED');
      let task;
      if (saved.restore_status === 'RESTORE_START' && taskId) task = await pollTask(taskId, shareId);
      else if (saved.restore_status !== 'RESTORE_COMPLETE') throw unconfirmed();

      const savedIds = [saved.file_id, task?.file_id].filter(id => id !== undefined && id !== '').map(id => identifier(id));
      if (savedIds.includes(null) || new Set(savedIds).size > 1) throw unconfirmed();
      const after = await list(directory);
      if (!after.complete) throw unconfirmed();
      const added = after.entries.filter(entry => !beforeIds.has(entry.id));
      const matched = new Set();
      for (const source of sources) {
        const matches = added.filter(entry => entry.isDirectory === source.isDirectory && (entry.isDirectory || entry.size === source.size) &&
          (sources.length === 1 && savedIds.length ? entry.id === savedIds[0] : entry.name === source.name));
        if (matches.length !== 1 || matched.has(matches[0])) throw unconfirmed();
        matched.add(matches[0]);
      }
      const entries = [...matched];
      if (savedIds.length && !entries.some(entry => entry.id === savedIds[0])) throw unconfirmed();
      return { entries };
    } catch (error) {
      error.uncertain = true;
      if (taskId) error.taskId = taskId;
      throw error;
    }
  }
  const unsupported = async () => { throw failure(messages.XUNLEI_UNSUPPORTED, 'XUNLEI_UNSUPPORTED'); };
  return {
    homeUrl: HOME_URL, rootDirectory: ROOT, directoryUrl, features: FEATURES,
    capabilities: Object.freeze({ passwordModes: Object.freeze(['random']), expireDays: Object.freeze([0,1,2,3,4,5,6,7]), source: `Official public Xunlei bundle ${BUILD}; sharing follows the website's server-generated code and does not publish to subscribers.` }),
    inspectIdentity, inspect, quota, currentDirectory, navigationSnapshot, list, search, createFolder, rename, move, remove,
    selection, listTasks,
    locate: async value => {
      const [entry] = validateEntries([value]);
      const target = entry.isDirectory ? await resolveDirectory(entry.id) : await resolveDirectory(entry.parentId);
      if (typeof webContents.loadURL !== 'function') throw failure(messages.XUNLEI_PAGE_REQUIRED, 'XUNLEI_PAGE_REQUIRED');
      await webContents.loadURL(directoryUrl(target));
    },
    createShare, checkShare, transferShare, resolveDownload, shareStats, resumeShare: unsupported,
    uploadInputSelector: () => 'input[type="file"]:not([webkitdirectory])',
  };
}

module.exports = { createAdapter, FEATURES };
