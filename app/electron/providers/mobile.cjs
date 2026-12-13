'use strict';

const { fetchDriveFile } = require('../relay-fetch.cjs');

// Public protocol evidence from the exact assets below; no account credentials are used here.
// Official bundle: modules 4279.a (request client), 1690.b (/user/getUser),
// 3f52.h (quota), 2bdd.c (personal service route), 4360.a (Vuex store).
// 4279's I/O/F/G/Y/z/q/H/V/Z show list/create/update/batch/task schemas.
// In particular q maps logical deletion to /file/batchDelete; /recyclebin/batchTrash
// is permanent deletion and is deliberately never called by this adapter.
const WEBSITE_BUNDLE = 'https://yun.139.com/w/static/js/app.bb3a2ae2.js';
const FILES_BUNDLE = 'https://yun.139.com/w/static/js/chunk-3a87c1e8.6c09f812.js';
const UPLOAD_BUNDLE = 'https://yun.139.com/w/static/js/chunk-a6ca4f70.ef78ae88.js';
// UPLOAD_BUNDLE module 4fc9/topButton binds #UploadFileBtn's change event to
// unloadFile and #UploadFileBtn02[webkitdirectory] to unloadFileFolder.
const UPLOAD_SELECTOR = 'input[type="file"]#UploadFileBtn';
// FILES_BUNDLE, module 9479: /main/:shareId opens an actual folder ID.
const OPENLIST = 'https://github.com/OpenListTeam/OpenList/blob/b3061d87af4a3d1c0cf35f93f1634cd5e5c55f12/drivers/139/';
// OpenList util.go personalGetFiles / driver.go MakeDir, Move, Rename corroborate
// personal PDS requests; GetDetails establishes quota units as MiB, not bytes.
const HOME_URL = 'https://yun.139.com/w/#/index';
const ROOT = Object.freeze({ id: '/', path: '/', name: '/' });
const PAGE_SIZE = 100;
const SHARE_PAGE_SIZE = 200;
// shareweb module 3 caps a download selection at 700. Bound the whole tree.
const MAX_DOWNLOAD_NODES = 700;
const MAX_PAGES = 100;
const MAX_ANCESTORS = 64;
const MAX_TASK_POLLS = 8;
const TIMEOUT = 15000;
const FEATURES = Object.freeze({
  list: true, search: true, createFolder: true, rename: true, move: true, remove: true,
  upload: true, share: true, transfer: true, shareStats: true,
});
const CAPABILITIES = Object.freeze({
  passwordModes: Object.freeze(['random']), expireDays: Object.freeze([0, 1, 7]),
  source: `中国移动云盘个人盘加密分享：${FILES_BUNDLE}`,
});
// shareweb 2c3c.d/e and a06d: getOutLinkGeneral, getOutLinkInfoV6 and
// confirmMoveFile (module 3 selects paths, not coID/caID). In /w/, 1891.e
// resolves the shared service, 2c3c.b lists and 2934.a/n create/poll the
// outer-link task via 4279.a. qe.checkStatus and qe.status define its states.
// shareCodes: openDir and downloadSingleFile use the V6 path, not caID/coID.
// /w/ 2934.f (moduleType 3) uses dlFromOutLinkV3 with da71.d (caller: web).
const EVIDENCE = Object.freeze({ website: WEBSITE_BUNDLE, files: FILES_BUNDLE, upload: UPLOAD_BUNDLE, protocol: `${OPENLIST}util.go`,
  ownerShares: 'https://yun.139.com/w/static/js/chunk-1c1dafd0.14b33500.js',
  shares: 'https://yun.139.com/shareweb/static/js/app.5a6773a5.js',
  shareCodes: 'https://yun.139.com/shareweb/static/js/chunk-8341b42a.d7832abf.js' });
const LOGIN_CODES = new Set(['401', '1809111401', '200000401', '200000413', '1909011501', '200050432',
  '1010010002', '200000415', '04000005', '01000003', '01000002', '04510001', '429999006']);

function failure(code, details = {}) {
  const messages = {
    MOBILE_WEBSITE_UNSUPPORTED: 'The Mobile website request client is unavailable or its bundle has changed.',
    MOBILE_PAGE_REQUIRED: 'Open the official China Mobile drive page for this account.',
    MOBILE_PAGE_NOT_READY: 'The Mobile account page has not finished initializing.',
    MOBILE_LOGIN_REQUIRED: 'Sign in to China Mobile cloud drive in its official page.',
    MOBILE_ACCOUNT_MISMATCH: 'The Mobile page is signed in to a different account.',
    MOBILE_UNSUPPORTED_ACCOUNT: 'Native Mobile file operations require the newer personal drive (PDS).',
    MOBILE_TRANSPORT_ERROR: 'The Mobile website request failed or timed out.',
    MOBILE_INVALID_RESPONSE: 'The Mobile website returned incomplete or invalid business data.',
    MOBILE_API_ERROR: 'The Mobile website rejected the operation.',
    MOBILE_RATE_LIMITED: 'The Mobile website requires verification or is limiting requests.',
    MOBILE_PAGINATION_ERROR: 'The Mobile listing did not advance consistently; refresh before retrying.',
    MOBILE_DIRECTORY_UNAVAILABLE: 'The Mobile directory could not be resolved to a real folder and path.',
    MOBILE_SHARE_CODE: '移动云盘提取码缺失或不正确，请核对后再试',
    MOBILE_SHARE_UNCONFIRMED: '移动云盘未返回完整的分享链接和提取码，请在网页版「发出的分享」核对',
    MOBILE_SHARE_MISMATCH: '移动云盘分享与文件不匹配，请刷新文件列表后重新选择',
    MOBILE_SEARCH_INVALID: '移动云盘搜索词限 1 至 20 个字符，不能包含双引号',
    MOBILE_SEARCH_FAILED: '移动云盘未返回有效的搜索结果，请在个人盘刷新后重试',
    MOBILE_SHARE_HISTORY: '移动云盘分享记录读取失败，请检查个人盘登录状态',
    MOBILE_SHARE_INCOMPLETE: '请确认移动云盘分享清单完整，且包含 1 至 200 项',
    MOBILE_DOWNLOAD_LIMIT: '移动云盘分享超过读取上限（700 项、100 页或 64 层目录），请缩小分享范围',
    MOBILE_DOWNLOAD_DENIED: '移动云盘未提供可用的下载地址，请在官网确认分享有效且允许下载',
    MOBILE_NAME_CONFLICT: '移动云盘目标目录有同名文件，请改选目录',
    MOBILE_TASK_PENDING: '移动云盘任务仍在运行，请先核对目标目录',
    MOBILE_TASK_FAILED: '移动云盘任务失败或只完成了部分操作，请在官网核对',
    MOBILE_WRITE_UNCONFIRMED: '移动云盘未确认操作结果，请先检查目标目录，避免重复提交',
    MOBILE_UNSUPPORTED: 'This operation is not implemented for China Mobile cloud drive.',
  };
  const error = new Error(messages[code] || messages.MOBILE_API_ERROR);
  error.code = code;
  Object.assign(error, details);
  return error;
}

function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function id(value, root = true) {
  if (root && value === '/') return '/';
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value) ? value : null;
}
function fileId(value, root = true) {
  // PDS system folders also have slash-prefixed opaque IDs (the official
  // adapter explicitly handles /sbox). These IDs are not filesystem paths.
  return id(value, root) || (typeof value === 'string' && /^\/[A-Za-z0-9_-]{1,256}$/.test(value) ? value : null);
}
function validName(value) {
  return typeof value === 'string' && value.trim() !== '' && value !== '.' && value !== '..'
    && value.length <= 255 && !/[\\/:*?"<>|\u0000-\u001f\u007f]/.test(value);
}
function pathValid(value) {
  return typeof value === 'string' && value.startsWith('/') && value.length <= 16384
    && !/[\u0000-\u001f\u007f]/.test(value) && !value.includes('//')
    && (value === '/' || (!value.endsWith('/') && value.split('/').slice(1).every(validName)));
}
function join(parent, name) { return `${parent === '/' ? '' : parent}/${name}`; }
function parentPath(path) { return path.slice(0, path.lastIndexOf('/')) || '/'; }
function uint(value) {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function codeValue(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) ? String(value)
    : typeof value === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(value) ? value : undefined;
}
function directory(value) {
  if (!object(value) || !fileId(value.id) || !pathValid(value.path)
    || (value.path === '/' ? value.name !== '/' : !validName(value.name) || value.name !== value.path.split('/').at(-1))
    || ((value.id === '/') !== (value.path === '/'))) {
    throw new TypeError('Mobile requires a real directory ID, absolute path, and matching name.');
  }
  return { id: fileId(value.id), path: value.path, name: value.name };
}
function directoryUrl(value) {
  const target = directory(value);
  return target.id === '/' ? HOME_URL : `https://yun.139.com/w/#/main/${encodeURIComponent(target.id)}`;
}

function shareLink(url, code) {
  // Only the ID and case-preserved extraction code go to the page, never a
  // URL supplied by the caller. The shareweb router also accepts &<code>.
  const route = typeof url === 'string' && url.length <= 4096 &&
    /^https:\/\/(?:yun\.139\.com\/(?:shareweb\/#\/w\/i\/|w\/#\/share\/)|(?:caiyun|yun)\.139\.com\/(?:m\/i\?|w\/r\?linkID=|w\/#\/i\?linkID=))([A-Za-z0-9_-]{1,256})\/?(?:[?&](?:(?:code|pwd|passwd)=)?([A-Za-z0-9]{4}))?$/.exec(url);
  if (!route) throw new TypeError('请使用中国移动云盘的个人分享链接');
  if (typeof code !== 'string' || (code && !/^[A-Za-z0-9]{4}$/.test(code)) || (route[2] && code && route[2] !== code)) {
    throw failure('MOBILE_SHARE_CODE');
  }
  return { linkID: route[1], passwd: code || route[2] || '' };
}

// Executed ONLY in the account's official page main world. No Node, IPC, fetch,
// cookie/storage access, credential fields, crypto, or request interception.
// Webpack 4's already-installed JSONP handler returns the exports of an existing
// entry module. Empty chunks below reuse those exports without injecting factories
// or installing a persistent global hook. Module IDs are pinned to WEBSITE_BUNDLE.
async function websiteCall(input) {
  const error = bridgeError => ({ bridgeError });
  const scalar = value => typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null;
  const fields = (value, names) => {
    if (!value || typeof value !== 'object') return undefined;
    const result = {};
    for (const name of names) if (scalar(value[name])) result[name] = value[name];
    return result;
  };
  const row = value => fields(value, ['fileId', 'parentFileId', 'name', 'fileName', 'type', 'size', 'updatedAt', 'systemDir']);
  const boundedRows = (items, project, limit) => Array.isArray(items) && items.length <= limit ? items.map(project) : undefined;
  try {
    if (location.origin !== 'https://yun.139.com' || !location.pathname.startsWith('/w/')) return error('MOBILE_PAGE_REQUIRED');
    if (!Array.from(document.scripts).some(script => script.src === input.bundle)) return error('MOBILE_WEBSITE_UNSUPPORTED');
    const queue = window.webpackJsonp;
    if (!Array.isArray(queue) || queue.push === Array.prototype.push) return error('MOBILE_WEBSITE_UNSUPPORTED');
    const load = key => queue.push([[], {}, [[key]]]);
    const store = load('4360')?.a;
    const remoteUserId = store?.state?.auth?.userDomainId;
    if (typeof remoteUserId !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(remoteUserId)) return error('MOBILE_PAGE_NOT_READY');
    if (input.expectedUserId && remoteUserId !== input.expectedUserId) return error('MOBILE_ACCOUNT_MISMATCH');
    if (input.operation === 'page') {
      const state = window.history.state;
      const currentId = Array.isArray(state) && state.length <= 64 ? state.at(-1)?.id : undefined;
      // The uploader uses these public topButton props as its real destination.
      // Reading this bounded projection also prevents a new URL from declaring
      // upload readiness while the old directory component is still mounted.
      const button = document.querySelector('.top_button')?.__vue__;
      const top = button?.$options?.name === 'topButton' ? button : null;
      const activeDirectoryId = top?.catalogID;
      const validId = value => typeof value === 'string' && (value === '/' || /^\/?[A-Za-z0-9_-]{1,256}$/.test(value));
      return { url: location.origin + location.pathname + location.hash.split('?')[0],
        currentId: validId(currentId) ? currentId : undefined,
        activeDirectoryId: validId(activeDirectoryId) ? activeDirectoryId : undefined,
        uploadReady: !!(top && top.moduleType === 4 && top.isSafeCatalog === false && top.catalogPath && top.catalogPathName
          && top.$parent?.isGettingData === false && document.querySelector('input[type="file"]#UploadFileBtn')) };
    }
    if (input.operation === 'navigate') {
      const top=document.querySelector('.top_button')?.__vue__;
      const main=top?.$parent;
      if(top?.$options?.name!=='topButton'||top.moduleType!==4||top.isSafeCatalog!==false||typeof main?.onOpenFolder!=='function'||main.isGettingData!==false)return error('MOBILE_PAGE_NOT_READY');
      if(store.getters?.isPDSUser!==true)return error('MOBILE_UNSUPPORTED_ACCOUNT');
      if(main.catalogID!=='/')await main.onOpenFolder({catalogID:'/',catalogName:'全部',path:'/'});
      let remotePath='';
      for(const part of input.body.directories){
        remotePath+='/'+part.id.replace(/^\//,'');
        const row=Array.isArray(main.dataList)?main.dataList.find(row=>row.catalogID===part.id):null;
        await main.onOpenFolder({catalogID:part.id,catalogName:row?.catalogName||part.name,path:row?.path||remotePath});
      }
      return {success:true,code:'0000',data:{navigated:true}};
    }
    if (!['identity', 'quota'].includes(input.operation) && store.getters?.isPDSUser !== true) return error('MOBILE_UNSUPPORTED_ACCOUNT');
    let payload;
    if (input.operation === 'identity') {
      const getUser = load('1690')?.b;
      if (typeof getUser !== 'function') return error('MOBILE_WEBSITE_UNSUPPORTED');
      payload = await getUser({ userDomainId: remoteUserId });
    } else if (input.operation === 'quota') {
      const quota = load('3f52')?.h;
      if (typeof quota !== 'function') return error('MOBILE_WEBSITE_UNSUPPORTED');
      payload = await quota({ userDomainId: remoteUserId });
    } else if (input.operation === 'search') {
      // The official fileSearch wrapper translates a root query into PDS /SearchFile.
      const search = load('3f52')?.b;
      if (typeof search !== 'function') return error('MOBILE_WEBSITE_UNSUPPORTED');
      payload = await search(input.body);
    } else if (input.operation === 'shareCreate') {
      const share = load('3f52')?.a;
      if (typeof share !== 'function') return error('MOBILE_WEBSITE_UNSUPPORTED');
      input.body.getOutLinkReq.userDomainId = remoteUserId;
      payload = await share(input.body);
    } else if (input.operation === 'shareHistory') {
      // /w/#/share, module cbc8: qryType 1 is the current user's outgoing list.
      const client = load('4279')?.a;
      if (typeof client !== 'function') return error('MOBILE_WEBSITE_UNSUPPORTED');
      payload = await client({ url: '/orchestration/personalCloud-rebuild/outlink/v1.0/getOutLinkList',
        method: 'POST', timeout: input.timeout, headers: { caller: 'web' }, data: input.body });
    } else if (input.operation.startsWith('share')) {
      const paths = { shareGeneral: 'IOutLink/getOutLinkGeneral', shareList: 'IOutLink/getOutLinkInfoV6',
        shareDownload: 'IOutLink/dlFromOutLinkV3',
        shareSave: 'IBatchOprTask/createOuterLinkBatchOprTask', shareTask: 'IBatchOprTask/queryBatchOprTaskDetail' };
      if (!Object.hasOwn(paths, input.operation)) return error('MOBILE_UNSUPPORTED');
      const client = load('4279')?.a;
      const service = load('1891')?.e;
      if (typeof client !== 'function' || typeof service !== 'function') return error('MOBILE_WEBSITE_UNSUPPORTED');
      const base = new URL(service());
      if (!['https://share-kd-njs.yun.139.com/yun-share', 'https://share-njs.yun.139.com/yun-share'].includes(base.href)) {
        return error('MOBILE_WEBSITE_UNSUPPORTED');
      }
      // FILES_BUNDLE 9479 exposes the signed-in account as an mCloud computed
      // property. Like shareweb, use it only in the in-page business request.
      const top = document.querySelector('.top_button')?.__vue__;
      const main = top?.$parent;
      if (top?.$options?.name !== 'topButton' || main?.$options?.name !== 'mCloud' || main.$store !== store
        || top.moduleType !== 4 || top.isSafeCatalog !== false || !main.accountPhone) return error('MOBILE_PAGE_NOT_READY');
      const body = input.body;
      if (input.operation === 'shareList') body.getOutLinkInfoReq.account = main.accountPhone;
      if (input.operation === 'shareDownload') body.dlFromOutLinkReqV3.account = main.accountPhone;
      if (input.operation === 'shareSave') body.createOuterLinkBatchOprTaskReq.msisdn = main.accountPhone;
      if (input.operation === 'shareTask') body.queryBatchOprTaskDetailReq.msisdn = main.accountPhone;
      const headers = ['shareDownload', 'shareSave', 'shareTask'].includes(input.operation) ? { caller: 'web' } : {};
      payload = await client({ url: `${base.href}/richlifeApp/devapp/${paths[input.operation]}`,
        method: 'POST', timeout: input.timeout, headers, data: body });
      if (input.operation === 'shareDownload' && store.state.auth.userDomainId !== remoteUserId) return error('MOBILE_ACCOUNT_MISMATCH');
    } else {
      const paths = { list: '/file/list', get: '/file/get', create: '/file/create', rename: '/file/update',
        move: '/file/batchMove', remove: '/file/batchDelete', task: '/task/get' };
      if (!Object.prototype.hasOwnProperty.call(paths, input.operation)) return error('MOBILE_UNSUPPORTED');
      const client = load('4279')?.a;
      const service = load('2bdd')?.c;
      if (typeof client !== 'function' || typeof service !== 'function') return error('MOBILE_WEBSITE_UNSUPPORTED');
      // The official route resolver and request interceptors own region routing,
      // authentication, signing and decryption. Nothing from them is returned.
      const base = new URL(service());
      if (base.protocol !== 'https:' || base.username || base.password || base.port || base.search || base.hash
        || !['personal-kd-njs.yun.139.com', 'personal-njs.yun.139.com', 'api.hcy.aliyunccp.com'].includes(base.hostname)
        || base.pathname !== '/hcy') return error('MOBILE_WEBSITE_UNSUPPORTED');
      payload = await client({ url: base.href + paths[input.operation], method: 'POST', timeout: input.timeout,
        headers: {}, data: input.body });
    }
    if (store.state.auth.userDomainId !== remoteUserId) return error('MOBILE_ACCOUNT_MISMATCH');
    // Copy only business fields. Never return an Axios response/config, headers,
    // arbitrary service objects, user profile containers, or exception text.
    const result = fields(payload, ['success', 'code', 'status', 'statusCode', 'mcsCode']);
    if (!result) return error('MOBILE_INVALID_RESPONSE');
    if (payload?.data?.result) result.resultCode = fields(payload.data.result, ['resultCode'])?.resultCode;
    if (input.operation.startsWith('share')) result.shareCode = fields(payload, ['resultCode'])?.resultCode;
    const data = payload?.data;
    if (input.operation === 'identity') {
      const node = document.querySelector('.userInfo .username-normal');
      const visible = node && node.getClientRects().length > 0 ? (node.innerText || node.textContent || '').trim() : '';
      const name = visible || data?.userProfileInfo?.userName;
      result.data = { remoteUserId, ...(typeof name === 'string' ? { name: name.slice(0, 256) } : {}) };
      result.hasProfile = !!data?.userProfileInfo && typeof data.userProfileInfo === 'object';
    } else if (input.operation === 'quota') {
      result.data = fields(data, ['diskSize', 'freeDiskSize']);
    } else if (input.operation === 'search') {
      result.data = data && { ...fields(data, ['count', 'total']), rows: boundedRows(data.rows, item => fields(item,
        ['contID', 'contName', 'contSize', 'catalogID', 'catalogName', 'parentCatalogID', 'updTm', 'path', 'pathName']), 100) };
    } else if (input.operation === 'shareCreate') {
      const rows = data?.getOutLinkResSet;
      if (Array.isArray(rows) && rows.length === 1) result.data = fields(rows[0], ['linkID', 'linkUrl', 'passwd', 'expireTime']);
    } else if (input.operation === 'shareHistory') {
      const history = data?.getOutLinkLstRes;
      const wanted = new Set(input.wanted);
      const records = history?.outLinks;
      if (Array.isArray(records) && records.length <= 100) {
        result.data = { ...fields(history, ['count']), length: records.length,
          items: records.filter(item => wanted.has(String(item?.linkID))).map(item => fields(item,
            ['linkID', 'isOutLinkInvalid', 'expireTime', 'dlTimes', 'svTimes', 'brwTimes'])) };
      }
    } else if (input.operation === 'shareGeneral') {
      result.data = fields(data, ['isPasswd']);
      result.remoteUserId = remoteUserId;
    } else if (input.operation === 'shareList') {
      result.data = data && { nodNum: fields(data, ['nodNum'])?.nodNum,
        hasMore: data.nextPageCursor != null && data.nextPageCursor !== '',
        caLst: boundedRows(data.caLst ?? [], item => fields(item, ['caID', 'caName', 'path']), 200),
        coLst: boundedRows(data.coLst ?? [], item => fields(item, ['coID', 'coName', 'coSize', 'path', 'illegalResult']), 200) };
    } else if (input.operation === 'shareDownload') {
      // Return one transient address to the main process only, never the
      // response, other URLs, request config or headers.
      const url = data?.redrUrl || data?.downloadURL;
      result.data = payload.success === true && typeof url === 'string' && url.length <= 16384 ? { url } : {};
    } else if (input.operation === 'shareSave') {
      result.data = fields(data, ['taskID', 'taskId']);
      if (result.data) result.data.batchId = fields(data?.createBatchOprTaskRes, ['taskID'])?.taskID;
    } else if (input.operation === 'shareTask') {
      const detail = data?.queryBatchOprTaskDetailRes ?? data;
      result.data = fields(detail?.batchOprTask, ['taskID', 'taskStatus', 'taskResultCode', 'resultCode']);
      if (result.data) result.data.failed = [detail.catalogList, detail.contentList].some(items => items != null
        && (!Array.isArray(items) || items.some(item => !item || (item.reason != null && !['0', 0, '0000'].includes(item.reason)))));
    } else if (input.operation === 'list') {
      result.data = data && { items: boundedRows(data.items, row, 100),
        nextPageCursor: data.nextPageCursor === null || typeof data.nextPageCursor === 'string' ? data.nextPageCursor : undefined };
    } else if (['create', 'rename', 'get'].includes(input.operation)) {
      result.data = row(data);
    } else {
      result.data = fields(data, ['taskId']);
      if (result.data && data?.taskInfo) result.data.taskInfo = fields(data.taskInfo, ['taskId', 'status']);
      if (result.data && data?.batchFileResults !== undefined) {
        result.data.batchFileResults = boundedRows(data.batchFileResults, item => ({
          ...fields(item, ['errCode']), srcFile: fields(item?.srcFile, ['fileId']),
        }), 200);
      }
    }
    return result;
  } catch (exception) {
    const status = exception?.status ?? exception?.response?.status;
    return { bridgeError: 'MOBILE_TRANSPORT_ERROR', ...(Number.isSafeInteger(status) ? { status } : {}) };
  }
}

/* Integration contract:
 * createAdapter({account, webContents, session?, getObserved?, transport?}).
 * Optional transport.execute(source) -> Promise<structured clone> must execute
 * source in this account's https://yun.139.com/w/ main world. Otherwise the
 * adapter uses webContents.executeJavaScript(source, false) directly.
 * No session.fetch transport or observation of encrypted wire bodies is needed.
 * Only PDS personal files are enabled. Uploads use the host's existing CDP input
 * injection, with navigationSnapshot checking the website uploader's destination.
 */
function createAdapter(context) {
  const { account, webContents, transport, session } = context || {};
  if (!account || account.provider !== 'mobile' || typeof account.id !== 'string' || !account.id
    || (account.remoteUserId !== undefined && !id(account.remoteUserId, false))) {
    throw new TypeError('Mobile adapter requires a Mobile account with a valid local and optional remote ID.');
  }
  const execute = typeof transport?.execute === 'function' ? source => transport.execute(source)
    : typeof webContents?.executeJavaScript === 'function' ? source => webContents.executeJavaScript(source, false) : null;
  if (!execute) throw new TypeError('Mobile adapter requires transport.execute or webContents.executeJavaScript.');
  const knownDirectories = new Map([['/', ROOT]]);

  async function call(operation, body, expectedUserId = account.remoteUserId, signal, wanted) {
    signal?.throwIfAborted();
    const write = ['create', 'rename', 'move', 'remove', 'shareSave', 'shareCreate'].includes(operation);
    let timer, abort;
    let payload;
    try {
      const input = { bundle: WEBSITE_BUNDLE, operation, body, timeout: TIMEOUT, wanted,
        ...(expectedUserId ? { expectedUserId } : {}) };
      payload = await Promise.race([
        execute(`(${websiteCall.toString()})(${JSON.stringify(input)})`),
        new Promise((_, reject) => {
          abort = () => reject(failure('MOBILE_TRANSPORT_ERROR'));
          timer = setTimeout(abort, TIMEOUT);
          if (signal?.aborted) abort();
          else signal?.addEventListener('abort', abort, { once: true });
        }),
      ]);
    } catch {
      signal?.throwIfAborted();
      throw failure('MOBILE_TRANSPORT_ERROR', { ...(write ? { uncertain: true } : {}) });
    } finally {
      clearTimeout(timer);
      if (abort) signal?.removeEventListener('abort', abort);
    }
    signal?.throwIfAborted();
    const codes = [payload?.code, payload?.status, payload?.statusCode, payload?.mcsCode, payload?.resultCode, payload?.shareCode].map(codeValue).filter(Boolean);
    if (codes.some(code => LOGIN_CODES.has(code))) throw failure('MOBILE_LOGIN_REQUIRED', { loginRequired: true });
    if (codes.some(code => ['429', '429999001', '1010020701', '1010020702', '1010020703', '1010020704'].includes(code))
      || (operation.startsWith('share') && codes.includes('9173'))) {
      throw failure('MOBILE_RATE_LIMITED', { rateLimited: true });
    }
    if (payload?.bridgeError) {
      const allowed = ['MOBILE_PAGE_REQUIRED', 'MOBILE_WEBSITE_UNSUPPORTED', 'MOBILE_PAGE_NOT_READY',
        'MOBILE_ACCOUNT_MISMATCH', 'MOBILE_UNSUPPORTED_ACCOUNT', 'MOBILE_INVALID_RESPONSE', 'MOBILE_UNSUPPORTED'];
      const code = allowed.includes(payload.bridgeError) ? payload.bridgeError : 'MOBILE_TRANSPORT_ERROR';
      throw failure(code, { ...(write && code === 'MOBILE_TRANSPORT_ERROR' ? { uncertain: true } : {}) });
    }
    if (operation === 'page') return payload;
    if (operation.startsWith('share') && codes.includes('9188')) throw failure('MOBILE_SHARE_CODE');
    // IOutLink uses a top-level resultCode. Batch creation uses code; the
    // detail endpoint also accepts a successful top-level resultCode.
    const resultCode = ['shareDownload','shareCreate','shareHistory'].includes(operation) ? payload?.shareCode ?? payload?.code ?? payload?.resultCode
      : ['shareGeneral', 'shareList'].includes(operation) ? payload?.shareCode
      : operation === 'shareTask' ? payload?.code ?? payload?.shareCode : payload?.code;
    if (!object(payload) || payload.success !== true || !['0000', '0', 0].includes(resultCode)
      || codes.some(code => !['0000', '0', '200'].includes(code))) {
      throw failure('MOBILE_API_ERROR', { ...(codes.length ? { remoteCode: codes[0] } : {}) });
    }
    if (!object(payload.data)) throw failure('MOBILE_INVALID_RESPONSE', { ...(write ? { uncertain: true } : {}) });
    return payload;
  }

  function remember(value) {
    const target = directory(value);
    const previous = knownDirectories.get(target.id);
    if (previous && previous.path !== target.path) throw failure('MOBILE_DIRECTORY_UNAVAILABLE');
    knownDirectories.set(target.id, target);
    if (knownDirectories.size > 10000) knownDirectories.delete([...knownDirectories.keys()].find(key => key !== '/'));
    return target;
  }

  function entryFrom(raw, parent) {
    if (!object(raw) || !fileId(raw.fileId, false) || !validName(raw.name)
      || !['file', 'folder'].includes(raw.type) || (raw.parentFileId !== undefined && raw.parentFileId !== parent.id)) {
      throw failure('MOBILE_INVALID_RESPONSE');
    }
    const isDirectory = raw.type === 'folder';
    const size = isDirectory ? 0 : uint(raw.size);
    if (size === null) throw failure('MOBILE_INVALID_RESPONSE');
    const entry = { id: fileId(raw.fileId, false), provider: 'mobile', accountId: account.id, parentId: parent.id,
      name: raw.name, path: join(parent.path, raw.name), isDirectory, size };
    if (typeof raw.updatedAt === 'string' && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(raw.updatedAt)) {
      const time = new Date(raw.updatedAt);
      if (Number.isFinite(time.getTime())) entry.modifiedAt = time.toISOString();
    }
    if (isDirectory) remember({ id: entry.id, name: entry.name, path: entry.path });
    return entry;
  }

  async function listForUser(value, expectedUserId) {
    const target = remember(value);
    const entries = new Map();
    const cursors = new Set();
    let cursor = '';
    for (let page = 0; page < MAX_PAGES; page++) {
      const { data } = await call('list', { parentFileId: target.id, pageInfo: { pageSize: PAGE_SIZE, pageCursor: cursor },
        orderBy: 'name', orderDirection: 'ASC', imageThumbnailStyleList: ['Small', 'Large'] }, expectedUserId);
      if (!Array.isArray(data.items) || data.items.length > PAGE_SIZE || !Object.hasOwn(data, 'nextPageCursor')) {
        throw failure('MOBILE_INVALID_RESPONSE');
      }
      for (const raw of data.items) {
        // The official list transformation excludes the separately authenticated safebox.
        if (raw?.fileId === '/sbox' && raw.type === 'folder' && target.id === '/') continue;
        const entry = entryFrom(raw, target);
        if (entries.has(entry.id)) throw failure('MOBILE_PAGINATION_ERROR');
        entries.set(entry.id, entry);
      }
      const next = data.nextPageCursor;
      if (next === null || next === '') return { entries: [...entries.values()], complete: true };
      if (typeof next !== 'string' || next.length > 8192 || /[\u0000-\u001f\u007f]/.test(next)) throw failure('MOBILE_INVALID_RESPONSE');
      if (!data.items.length || next === cursor || cursors.has(next)) throw failure('MOBILE_PAGINATION_ERROR');
      cursors.add(next);
      cursor = next;
    }
    return { entries: [...entries.values()], complete: false };
  }

  function list(value) { return listForUser(value, account.remoteUserId); }

  async function resolveDirectory(value, ancestors = new Set(), transferUser) {
    const key = fileId(value);
    if (!key || ancestors.has(key) || ancestors.size >= MAX_ANCESTORS || key === '/sbox') {
      throw failure('MOBILE_DIRECTORY_UNAVAILABLE');
    }
    // Transfers recheck the selected ID's real ancestry, even for cached folders.
    if ((!transferUser || key === '/') && knownDirectories.has(key)) return { ...knownDirectories.get(key) };
    ancestors.add(key);
    const { data } = await call('get', { fileId: key }, transferUser);
    if (data.fileId !== key || data.type !== 'folder' || !fileId(data.parentFileId) || !validName(data.name)) throw failure('MOBILE_DIRECTORY_UNAVAILABLE');
    const parent = await resolveDirectory(data.parentFileId, ancestors, transferUser);
    return remember({ id: key, name: data.name, path: join(parent.path, data.name) });
  }

  async function search(query, { limit = PAGE_SIZE } = {}) {
    const keyword = typeof query === 'string' ? query.trim() : '';
    if (!keyword || keyword.length > 20 || /["\u0000-\u001f]/.test(keyword) || !Number.isSafeInteger(limit) || limit < 1) {
      throw failure('MOBILE_SEARCH_INVALID');
    }
    const entries = new Map();
    for (let offset = 0; offset < MAX_PAGES * PAGE_SIZE; offset += PAGE_SIZE) {
      const { data } = await call('search', {
        conditions: `search_name:"${keyword}" and path:"/"`,
        showInfo: { startNum: offset + 1, stopNum: offset + PAGE_SIZE, sortInfos: [] },
      });
      if (!Array.isArray(data.rows)) throw failure('MOBILE_SEARCH_FAILED');
      const total = uint(data.total);
      const end = offset + data.rows.length;
      for (const row of data.rows) {
        if (!row || Boolean(row.contID) === Boolean(row.catalogID)) throw failure('MOBILE_SEARCH_FAILED');
        const key = fileId(row.contID || row.catalogID, false);
        if (!key || entries.has(key)) throw failure('MOBILE_PAGINATION_ERROR');
        if (key === '/sbox' || row.parentCatalogID === '/sbox' || /^\/sbox(?:\/|$)/.test(row.path)) continue;
        if (entries.size === limit) return { entries: [...entries.values()], complete: false };
        // Search uses the root alias, whereas /file/get expects a PDS folder ID.
        const parent = /^root:?\/?$/i.test(row.parentCatalogID) ? ROOT : await resolveDirectory(row.parentCatalogID);
        entries.set(key, entryFrom({ fileId: key, parentFileId: parent.id, type: row.contID ? 'file' : 'folder',
          name: row.contID ? row.contName : row.catalogName, size: row.contSize, updatedAt: row.updTm }, parent));
      }
      if (data.rows.length < PAGE_SIZE || (total !== null && end >= total)) {
        return { entries: [...entries.values()], complete: total === null || end >= total };
      }
      if (entries.size === limit) break;
    }
    return { entries: [...entries.values()], complete: false };
  }

  async function pageDirectory(state) {
    let url;
    try { url = new URL(state?.url); } catch { throw failure('MOBILE_DIRECTORY_UNAVAILABLE'); }
    if (url.origin !== 'https://yun.139.com' || url.pathname !== '/w/') throw failure('MOBILE_PAGE_REQUIRED');
    const route = /^#\/(?:index|main)(?:\/([^/?#]+))?\/?$/.exec(url.hash);
    if (!route) throw failure('MOBILE_DIRECTORY_UNAVAILABLE');
    let routeId;
    try { routeId = route[1] && decodeURIComponent(route[1]); } catch { throw failure('MOBILE_DIRECTORY_UNAVAILABLE'); }
    return resolveDirectory(fileId(state.activeDirectoryId) || routeId || fileId(state.currentId) || '/');
  }

  async function currentDirectory() { return pageDirectory(await call('page')); }

  async function navigateDirectory(value){
    const target=remember(value),parent=parentPath(target.path);
    if(target.id!=='/'&&parent!=='/'&&![...knownDirectories.values()].some(item=>item.path===parent)){
      const {data}=await call('get',{fileId:target.id});
      if(data.fileId!==target.id||data.type!=='folder')throw failure('MOBILE_DIRECTORY_UNAVAILABLE');
      await resolveDirectory(data.parentFileId);
    }
    const directories=[];
    let currentPath='';
    for(const part of target.path.split('/').filter(Boolean)){
      currentPath+='/'+part;
      const candidates=[...knownDirectories.values()].filter(item=>item.path===currentPath);
      if(candidates.length!==1)throw failure('MOBILE_DIRECTORY_UNAVAILABLE');
      directories.push(candidates[0]);
    }
    await call('navigate',{directories});
  }

  async function navigationSnapshot(value, { since } = {}) {
    if (!Number.isFinite(since) || since < 0) throw new TypeError('Mobile upload readiness requires a numeric navigation timestamp.');
    const target = remember(value);
    const state = await call('page');
    const actual = await pageDirectory(state);
    return { directory: actual, ready: state.uploadReady === true && state.activeDirectoryId === target.id
      && actual.id === target.id && actual.path === target.path };
  }

  async function inspectIdentity() {
    try {
      const result = await call('identity');
      const remoteUserId = id(result.data.remoteUserId, false);
      if (!remoteUserId || result.hasProfile !== true) throw failure('MOBILE_INVALID_RESPONSE');
      const name = typeof result.data.name === 'string' ? result.data.name.trim() : '';
      return { connection: 'connected', remoteUserId, directory: { ...ROOT },
        ...(name && !/[\u0000-\u001f\u007f]/.test(name) ? { name: name.slice(0, 256) } : {}) };
    } catch (error) {
      if (error.loginRequired) return { connection: 'login_required', directory: { ...ROOT } };
      if (['MOBILE_PAGE_NOT_READY', 'MOBILE_PAGE_REQUIRED'].includes(error.code)) return { connection: 'unknown', directory: { ...ROOT } };
      throw error;
    }
  }

  async function inspect() {
    const profile = await inspectIdentity();
    if (profile.connection === 'connected') profile.directory = await currentDirectory().catch(() => ({ ...ROOT }));
    return profile;
  }

  async function quota() {
    const { data } = await call('quota');
    const totalMiB = uint(data.diskSize), freeMiB = uint(data.freeDiskSize);
    if (totalMiB === null || freeMiB === null || freeMiB > totalMiB || !Number.isSafeInteger(totalMiB * 1048576)) {
      throw failure('MOBILE_INVALID_RESPONSE');
    }
    return { used: (totalMiB - freeMiB) * 1048576, total: totalMiB * 1048576, updatedAt: new Date().toISOString() };
  }

  function owned(values) {
    if (!Array.isArray(values) || !values.length || values.length > 200) throw new TypeError('Choose 1 to 200 Mobile entries.');
    const entries = Array.from(values, entry => {
      if (!object(entry) || entry.provider !== 'mobile' || entry.accountId !== account.id || !fileId(entry.id, false)
        || !fileId(entry.parentId) || !validName(entry.name) || !pathValid(entry.path) || entry.path === '/'
        || entry.path.split('/').at(-1) !== entry.name || typeof entry.isDirectory !== 'boolean' || uint(entry.size) === null
        || ((entry.parentId === '/') !== (parentPath(entry.path) === '/'))) throw new TypeError('Mobile entries must belong to this account and have real IDs and paths.');
      return { ...entry, id: fileId(entry.id, false) };
    });
    if (new Set(entries.map(entry => entry.id)).size !== entries.length || new Set(entries.map(entry => entry.path)).size !== entries.length) {
      throw new TypeError('Mobile entries must have distinct IDs and paths.');
    }
    return entries;
  }

  function invalidate(entries) {
    for (const [key, value] of knownDirectories) if (key !== '/' && entries.some(entry => value.path === entry.path || value.path.startsWith(`${entry.path}/`))) knownDirectories.delete(key);
  }

  async function confirmWrite(operation) {
    try { return await operation(); }
    catch (error) { error.uncertain = true; throw error; }
  }

  async function createFolder(value, name) {
    const target = remember(value);
    if (!validName(name)) throw new TypeError('Mobile folder name contains unsupported characters or is empty.');
    const { data } = await call('create', { parentFileId: target.id, name, description: '', type: 'folder', fileRenameMode: 'force_rename' });
    return confirmWrite(async () => {
      const createdId = fileId(data.fileId, false);
      if (!createdId) throw failure('MOBILE_WRITE_UNCONFIRMED');
      const result = await list(target);
      const entry = result.entries.find(item => item.id === createdId && item.name === name && item.isDirectory);
      if (!result.complete || !entry) throw failure('MOBILE_WRITE_UNCONFIRMED');
      return entry;
    });
  }

  async function rename(value, name) {
    const [entry] = owned([value]);
    if (!validName(name)) throw new TypeError('Mobile file name contains unsupported characters or is empty.');
    await call('rename', { fileId: entry.id, name, description: '' });
    invalidate([entry]);
    return confirmWrite(async () => {
      const path = parentPath(entry.path);
      const parent = remember({ id: entry.parentId, path, name: path === '/' ? '/' : path.split('/').at(-1) });
      const result = await list(parent);
      const updated = result.entries.find(item => item.id === entry.id && item.name === name && item.isDirectory === entry.isDirectory);
      if (!result.complete || !updated) throw failure('MOBILE_WRITE_UNCONFIRMED');
      return updated;
    });
  }

  function checkBatch(data, entries) {
    const results = data.batchFileResults;
    if (!Array.isArray(results) || results.length !== entries.length) throw failure('MOBILE_WRITE_UNCONFIRMED');
    const expected = new Set(entries.map(entry => entry.id));
    for (const result of results) {
      if (!expected.delete(result?.srcFile?.fileId) || !['0000', '0', 0].includes(result.errCode)) throw failure('MOBILE_TASK_FAILED');
    }
  }

  async function batch(operation, entries, body) {
    const { data } = await call(operation, body);
    return confirmWrite(async () => {
      const taskId = data.taskId === undefined || data.taskId === null || data.taskId === '' ? null : id(data.taskId, false);
      if (!taskId) {
        if (data.taskId !== undefined && data.taskId !== null && data.taskId !== '') throw failure('MOBILE_INVALID_RESPONSE');
        checkBatch(data, entries);
        return;
      }
      try {
        for (let poll = 0; poll < MAX_TASK_POLLS; poll++) {
          if (poll) await new Promise(resolve => setTimeout(resolve, 250));
          const { data: task } = await call('task', { taskId });
          if (task.taskInfo?.taskId !== taskId || typeof task.taskInfo.status !== 'string') throw failure('MOBILE_INVALID_RESPONSE');
          if (task.taskInfo.status === 'Succeed') { checkBatch(task, entries); return; }
          if (['Failed', 'PartialSucceed'].includes(task.taskInfo.status)) throw failure('MOBILE_TASK_FAILED');
          if (!['Running', 'Pending', 'Waiting'].includes(task.taskInfo.status)) throw failure('MOBILE_INVALID_RESPONSE');
        }
        throw failure('MOBILE_TASK_PENDING');
      } catch (error) { error.taskId = taskId; throw error; }
    });
  }

  async function move(values, value) {
    const entries = owned(values), target = remember(value);
    if (entries.some(entry => entry.parentId === target.id || entry.id === target.id || target.path === entry.path || target.path.startsWith(`${entry.path}/`))) {
      throw new TypeError('Mobile cannot move entries to their existing parent, themselves, or descendants.');
    }
    try { await batch('move', entries, { fileIds: entries.map(entry => entry.id), toParentFileId: target.id }); }
    finally { invalidate(entries); }
    return { moved: entries.length };
  }

  async function remove(values) {
    const entries = owned(values);
    try { await batch('remove', entries, { fileIds: entries.map(entry => entry.id) }); }
    finally { invalidate(entries); }
    return { removed: entries.length };
  }

  function expiry(value) {
    if (typeof value !== 'string' || !value) return;
    const date = value.replace(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/, '$1-$2-$3T$4:$5:$6+08:00');
    const time = Date.parse(date);
    if (Number.isFinite(time)) return new Date(time).toISOString();
  }

  async function createShare(value, options = {}) {
    const [entry] = owned([value]);
    if (options.passwordMode !== 'random' || !CAPABILITIES.expireDays.includes(options.expireDays)) {
      throw new TypeError('移动云盘由官网生成随机提取码，有效期为永久、1 天或 7 天');
    }
    if (entry.id === '/sbox' || entry.parentId === '/sbox') throw failure('MOBILE_SHARE_MISMATCH');
    const { data: current } = await call('get', { fileId: entry.id });
    if (current.fileId !== entry.id || current.parentFileId !== entry.parentId || current.name !== entry.name ||
        current.type !== (entry.isDirectory ? 'folder' : 'file') || (!entry.isDirectory && uint(current.size) !== entry.size)) {
      throw failure('MOBILE_SHARE_MISMATCH');
    }
    // mCloud handleConfigShare / handleShare: personal, encrypted, no code in URL.
    const request = { linkType: 0, subLinkType: 0, encrypt: 1, pubType: 1, dedicatedName: entry.name,
      coIDLst: { item: entry.isDirectory ? [] : [entry.id] }, caIDLst: { item: entry.isDirectory ? [entry.id] : [] },
      periodUnit: 1, ...(options.expireDays ? { period: options.expireDays } : {}), viewerLst: {},
      passwdAutoFill: 0, extInfo: { isWatermark: 0, shareChannel: '3001' } };
    const { data } = await call('shareCreate', { getOutLinkReq: request });
    return confirmWrite(async () => {
      const remoteShareId = id(data.linkID, false), code = data.passwd;
      if (!remoteShareId || typeof code !== 'string' || !/^[A-Za-z0-9]{4}$/.test(code)) throw failure('MOBILE_SHARE_UNCONFIRMED');
      let link;
      try { link = shareLink(data.linkUrl, code); } catch { throw failure('MOBILE_SHARE_UNCONFIRMED'); }
      if (link.linkID !== remoteShareId) throw failure('MOBILE_SHARE_UNCONFIRMED');
      let expiresAt = expiry(data.expireTime);
      if (options.expireDays && !expiresAt) {
        const [saved] = await ownShares([remoteShareId]).catch(() => []);
        expiresAt = expiry(saved?.expireTime);
      }
      return { remoteShareId, url: data.linkUrl, code, ...(expiresAt ? { expiresAt } : {}) };
    });
  }

  async function ownShares(remoteShareIds) {
    if (!Array.isArray(remoteShareIds) || remoteShareIds.some(key => typeof key !== 'string' || !id(key, false))) {
      throw failure('MOBILE_SHARE_HISTORY');
    }
    const wanted = new Set(remoteShareIds), found = [];
    for (let offset = 0; offset < 5 * PAGE_SIZE && wanted.size; offset += PAGE_SIZE) {
      const { data } = await call('shareHistory', { getOutLinkLstReq: {
        needSetAccount: true, srt: 1, srtDr: 0, bNum: offset + 1, eNum: offset + PAGE_SIZE, qryType: 1,
      } }, account.remoteUserId, undefined, [...wanted]);
      if (!Array.isArray(data.items)) throw failure('MOBILE_SHARE_HISTORY');
      for (const record of data.items) {
        const remoteShareId = id(record.linkID, false);
        if (wanted.delete(remoteShareId)) found.push({ ...record, remoteShareId });
      }
      if (data.length < PAGE_SIZE || (uint(data.count) !== null && offset + data.length >= uint(data.count))) break;
    }
    return found;
  }

  async function shareStats(remoteShareIds) {
    const rows = [];
    for (const item of await ownShares(remoteShareIds)) {
      const stats = {};
      for (const [key, raw] of [['downloads', item.dlTimes], ['saves', item.svTimes], ['views', item.brwTimes]]) {
        const count = uint(raw);
        if (count !== null) stats[key] = count;
      }
      if (Object.keys(stats).length) rows.push({ remoteShareId: item.remoteShareId, ...stats });
    }
    return rows;
  }

  async function checkShare(share) {
    if (share?.provider !== 'mobile' || share.accountId !== account.id) throw failure('MOBILE_ACCOUNT_MISMATCH');
    const [row] = await ownShares([share.remoteShareId]);
    const expiresAt = expiry(row?.expireTime) || share.expiresAt;
    const status = Date.parse(expiresAt) <= Date.now() ? 'expired' : uint(row?.isOutLinkInvalid) === 1 ? 'revoked'
      : uint(row?.isOutLinkInvalid) === 0 ? 'active' : 'unknown';
    return { status, checkedAt: new Date().toISOString() };
  }

  async function shareAccess(linkID, passwd, signal) {
    const general = await call('shareGeneral', { getOutLinkGeneralReq: { linkID, isPasswd: 1 } }, account.remoteUserId, signal);
    const user = id(general.remoteUserId, false);
    const protection = uint(general.data.isPasswd);
    if (!user || ![0, 1].includes(protection)) throw failure('MOBILE_INVALID_RESPONSE');
    const needPassword = protection === 1;
    if (needPassword !== Boolean(passwd)) throw failure('MOBILE_SHARE_CODE');
    return { user, needPassword };
  }

  function sharePage(linkID, passwd, user, pCaID, bNum, signal) {
    return call('shareList', { getOutLinkInfoReq: {
      linkID, passwd, caSrt: 0, coSrt: 0, srtDr: 1, bNum, pCaID, eNum: bNum + SHARE_PAGE_SIZE - 1,
    } }, user, signal);
  }

  function shareSources(data) {
    // One official 1..200 root page covers the entire supported batch. Never
    // save a prefix, even when the first page includes some usable rows.
    const total = uint(data.nodNum);
    if (!total || total > 200 || data.hasMore !== false || !Array.isArray(data.caLst) || !Array.isArray(data.coLst)
      || total !== data.caLst.length + data.coLst.length) throw failure('MOBILE_SHARE_INCOMPLETE');
    const sources = new Map();
    appendShareRows(data, sources, new Set(), new Set());
    return sources;
  }

  function appendShareRows(data, sources, ids, paths) {
    for (const isDirectory of [true, false]) {
      for (const item of isDirectory ? data.caLst : data.coLst) {
        const key = fileId(isDirectory ? item?.caID : item?.coID, false);
        const name = isDirectory ? item?.caName : item?.coName;
        const size = isDirectory ? 0 : uint(item?.coSize);
        const path = item?.path;
        if (!key || !validName(name) || size === null || typeof path !== 'string' || !path.trim() || path.length > 16384
          || path === '/' || path === 'root' || /[\u0000-\u001f\u007f]|(?:^|\/)\.{1,2}(?:\/|$)/.test(path)
          || ids.has(key) || paths.has(path) || sources.has(name)) throw failure('MOBILE_SHARE_INCOMPLETE');
        ids.add(key);
        paths.add(path);
        sources.set(name, { id: key, path, isDirectory, size });
      }
    }
  }

  function downloadError(error, signal) {
    signal?.throwIfAborted();
    if (['MOBILE_SHARE_CODE', 'MOBILE_SHARE_MISMATCH', 'MOBILE_DOWNLOAD_LIMIT', 'MOBILE_DOWNLOAD_DENIED'].includes(error.code)) return error;
    const messages = {
      MOBILE_LOGIN_REQUIRED: '请先在官网登录移动云盘',
      MOBILE_PAGE_REQUIRED: '请先打开移动云盘官网的个人云盘页面',
      MOBILE_PAGE_NOT_READY: '请等待移动云盘官网的个人云盘页面加载完成',
      MOBILE_WEBSITE_UNSUPPORTED: '移动云盘官网接口已变化，暂时无法下载',
      MOBILE_ACCOUNT_MISMATCH: '移动云盘登录账号已切换，请重新选择来源账号',
      MOBILE_UNSUPPORTED_ACCOUNT: '移动云盘下载仅支持新版个人云盘账号',
      MOBILE_RATE_LIMITED: '移动云盘限制访问，请在官网完成验证或稍后重试',
      MOBILE_TRANSPORT_ERROR: '移动云盘请求失败，请检查网络后重试',
      MOBILE_INVALID_RESPONSE: '移动云盘未返回有效的分享信息，请在官网核对链接',
      MOBILE_SHARE_INCOMPLETE: '移动云盘分享清单为空、不完整或包含重复或无效项目，请在官网核对',
    };
    if (!Object.hasOwn(messages, error.code)) return failure('MOBILE_DOWNLOAD_DENIED');
    return failure(error.code, { message: messages[error.code], ...(error.loginRequired ? { loginRequired: true } : {}),
      ...(error.rateLimited ? { rateLimited: true } : {}) });
  }

  async function openDownload(linkID, path, user, signal) {
    let data;
    try {
      ({ data } = await call('shareDownload', { dlFromOutLinkReqV3: { linkID, coIDLst: { item: [path] } } }, user, signal));
    } catch (error) { throw downloadError(error, signal); }
    if (!data.url) throw failure('MOBILE_DOWNLOAD_DENIED');
    return fetchDriveFile({ session, provider: 'mobile', url: data.url, referer: 'https://yun.139.com/', signal });
  }

  async function resolveDownload({ url, code = '', ownedEntry, ownedShare, signal } = {}) {
    signal?.throwIfAborted();
    const { linkID, passwd } = shareLink(url, code);
    if (ownedEntry || ownedShare) {
      if (!ownedEntry || !ownedShare) throw failure('MOBILE_SHARE_MISMATCH');
      const [entry] = owned([ownedEntry]);
      if (ownedShare?.provider !== 'mobile' || ownedShare.accountId !== account.id || ownedShare.remoteId !== entry.id ||
          ownedShare.status !== 'active' || Date.parse(ownedShare.expiresAt) <= Date.now() ||
          shareLink(ownedShare.url, ownedShare.code).linkID !== linkID || ownedShare.code !== passwd) throw failure('MOBILE_SHARE_MISMATCH');
    }
    if (typeof session?.fetch !== 'function') throw downloadError(failure('MOBILE_PAGE_REQUIRED'), signal);
    const ids = new Set(), paths = new Set();
    let pages = 0;

    async function listFolder(user, parent, depth) {
      if (depth > MAX_ANCESTORS) throw failure('MOBILE_DOWNLOAD_LIMIT');
      const sources = new Map();
      let total;
      // shareweb advances inclusive bNum/eNum by 200, not by a cursor.
      do {
        if (++pages > MAX_PAGES) throw failure('MOBILE_DOWNLOAD_LIMIT');
        const { data } = await sharePage(linkID, passwd, user, parent, sources.size + 1, signal);
        const count = uint(data.nodNum);
        if (count === null || (!count && !depth) || (total !== undefined && total !== count)
          || !Array.isArray(data.caLst) || !Array.isArray(data.coLst)) throw failure('MOBILE_SHARE_INCOMPLETE');
        total = count;
        const remaining = total - sources.size;
        if (ids.size + remaining > MAX_DOWNLOAD_NODES) throw failure('MOBILE_DOWNLOAD_LIMIT');
        if (data.caLst.length + data.coLst.length !== Math.min(SHARE_PAGE_SIZE, remaining)
          || (remaining <= SHARE_PAGE_SIZE && data.hasMore !== false)) throw failure('MOBILE_SHARE_INCOMPLETE');
        if (data.coLst.some(item => uint(item?.illegalResult) === 3)) throw failure('MOBILE_DOWNLOAD_DENIED');
        appendShareRows(data, sources, ids, paths);
      } while (sources.size < total);

      const nodes = [];
      for (const [name, { id, isDirectory, size, path }] of sources) {
        if (isDirectory) nodes.push({ id, name, isDirectory, children: await listFolder(user, path, depth + 1) });
        else nodes.push({ id, name, size, isDirectory, open: (openSignal = signal) => openDownload(linkID, path, user, openSignal) });
      }
      return nodes;
    }

    try {
      const { user } = await shareAccess(linkID, passwd, signal);
      const nodes = await listFolder(user, 'root', 0);
      if (ownedEntry && (nodes.length !== 1 || nodes[0].id !== ownedEntry.id || nodes[0].name !== ownedEntry.name ||
          nodes[0].isDirectory !== ownedEntry.isDirectory || (!ownedEntry.isDirectory && nodes[0].size !== ownedEntry.size))) {
        throw failure('MOBILE_SHARE_MISMATCH');
      }
      return nodes;
    } catch (error) { throw downloadError(error, signal); }
  }

  async function waitForTransfer(taskId, user) {
    for (let poll = 0; poll < MAX_TASK_POLLS; poll++) {
      await new Promise(resolve => setTimeout(resolve, poll ? 1500 : 500));
      const { data } = await call('shareTask', { queryBatchOprTaskDetailReq: { taskID: taskId } }, user);
      if (id(data.taskID, false) !== taskId) throw failure('MOBILE_INVALID_RESPONSE');
      const status = uint(data.taskStatus);
      if ([0, 1, 5].includes(status)) continue;
      if (status !== 2 || uint(data.taskResultCode) !== 1 || data.failed !== false
        || (data.resultCode != null && uint(data.resultCode) !== 0)) throw failure('MOBILE_TASK_FAILED');
      return;
    }
    throw failure('MOBILE_TASK_PENDING');
  }

  function confirmedTransfer(sources, before, after) {
    const previous = new Map(before.entries.map(entry => [entry.id, entry]));
    const added = new Map();
    if (!after.complete || after.entries.length !== previous.size + sources.size) throw failure('MOBILE_WRITE_UNCONFIRMED');
    for (const entry of after.entries) {
      const existing = previous.get(entry.id);
      const expected = existing || sources.get(entry.name);
      if (!expected || (existing && existing.name !== entry.name) || expected.isDirectory !== entry.isDirectory
        || expected.size !== entry.size || added.has(entry.name)) throw failure('MOBILE_WRITE_UNCONFIRMED');
      if (!existing) added.set(entry.name, entry);
    }
    if (added.size !== sources.size) throw failure('MOBILE_WRITE_UNCONFIRMED');
    return { entries: [...sources.keys()].map(name => added.get(name)) };
  }

  async function transferShare({ url, code = '', target, onSubmitting } = {}) {
    const { linkID, passwd } = shareLink(url, code);
    const selected = directory(target);
    if (selected.id === '/sbox' || (target.provider !== undefined && target.provider !== 'mobile')
      || (target.accountId !== undefined && target.accountId !== account.id)) throw failure('MOBILE_DIRECTORY_UNAVAILABLE');
    const { user, needPassword } = await shareAccess(linkID, passwd);
    const { data } = await sharePage(linkID, passwd, user, 'root', 1);
    const sources = shareSources(data);
    const destination = await resolveDirectory(selected.id, new Set(), user);
    if (destination.path !== selected.path) throw failure('MOBILE_DIRECTORY_UNAVAILABLE');
    const before = await listForUser(destination, user);
    if (!before.complete) throw failure('MOBILE_PAGINATION_ERROR');
    if (before.entries.some(entry => sources.has(entry.name))) throw failure('MOBILE_NAME_CONFLICT');
    const taskInfo = { linkID, needPassword, contentInfoList: [], catalogInfoList: [], newCatalogID: destination.id,
      newCatalogName: destination.id === '/' ? '全部' : destination.name };
    for (const source of sources.values()) (source.isDirectory ? taskInfo.catalogInfoList : taskInfo.contentInfoList).push(source.path);
    const body = { createOuterLinkBatchOprTaskReq: { ownerAccount: '', taskType: 1, taskInfo, linkID, needPassword } };
    if (onSubmitting) await onSubmitting();
    return confirmWrite(async () => {
      const { data: saved } = await call('shareSave', body, user);
      const ids = [saved.taskID, saved.taskId, saved.batchId].filter(value => value != null && value !== '');
      const taskId = id(ids[0], false);
      if (!taskId || taskId === '0' || ids.some(value => id(value, false) !== taskId)) throw failure('MOBILE_WRITE_UNCONFIRMED');
      try {
        await waitForTransfer(taskId, user);
        return confirmedTransfer(sources, before, await listForUser(destination, user));
      } catch (error) { error.taskId = taskId; throw error; }
    });
  }

  async function unsupported() { throw failure('MOBILE_UNSUPPORTED'); }
  async function locate(value) {
    const [entry] = owned([value]);
    if (typeof webContents?.loadURL !== 'function') throw failure('MOBILE_UNSUPPORTED');
    const path = parentPath(entry.path);
    await webContents.loadURL(directoryUrl({ id: entry.parentId, path, name: path === '/' ? '/' : path.split('/').at(-1) }));
  }
  return {
    homeUrl: HOME_URL, rootDirectory: ROOT, directoryUrl, features: FEATURES, capabilities: CAPABILITIES, evidence: EVIDENCE,
    inspect, inspectIdentity, quota, currentDirectory, navigateDirectory, navigationSnapshot, list, createFolder, rename, move, remove, locate,
    search, selection: unsupported, createShare, checkShare, transferShare, resolveDownload, shareStats,
    uploadInputSelector() { return UPLOAD_SELECTOR; },
  };
}

module.exports = { createAdapter, FEATURES };
