'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { createAdapter, FEATURES } = require('../electron/providers/mobile.cjs');

const BUNDLE = 'https://yun.139.com/w/static/js/app.bb3a2ae2.js';
const HOME = 'https://yun.139.com/w/#/index';
const SERVICE = 'https://personal-kd-njs.yun.139.com/hcy';
const SHARED = 'https://share-kd-njs.yun.139.com/yun-share';
const LINK = 'https://yun.139.com/shareweb/#/w/i/Link_123';
const GENERAL = '/IOutLink/getOutLinkGeneral';
const SOURCES = '/IOutLink/getOutLinkInfoV6';
const SAVE = '/IBatchOprTask/createOuterLinkBatchOprTask';
const POLL = '/IBatchOprTask/queryBatchOprTaskDetail';
const HISTORY = '/orchestration/personalCloud-rebuild/outlink/v1.0/getOutLinkList';
const ACCOUNT = { id: 'web-mobile', provider: 'mobile', remoteUserId: 'real-domain-id' };
const ROOT = { id: '/', path: '/', name: '/' };
const TARGET = { id: 'folder-2', path: '/目标', name: '目标' };
const success = data => ({ success: true, code: '0000', status: '200', mcsCode: '200', data });
const rawFile = (fileId = 'file-1', name = '实际文件.txt', parentFileId = '/', type = 'file') => ({
  fileId, parentFileId, name, type, size: type === 'folder' ? null : 17,
  updatedAt: '2026-07-17T12:00:00.000+08:00',
});
const remoteEntry = (overrides = {}) => ({ id: 'file-1', provider: 'mobile', accountId: ACCOUNT.id,
  parentId: '/', name: '实际文件.txt', path: '/实际文件.txt', isDirectory: false, size: 17, ...overrides });
const batchResults = (ids, errCode = '0000') => ({ batchFileResults: ids.map(fileId => ({ srcFile: { fileId }, errCode })) });

// Execute the actual adapter page program. The fixture models the documented
// Webpack 4 JSONP return value and official exports, not an invented host RPC.
// These are synthetic business responses; no real page, session or network opens.
function fixture(handler = () => { throw new Error('Unexpected website request'); }, options = {}) {
  let url = options.url || HOME;
  let state = options.history;
  const calls = [], scripts = [], returned = [], loaded = [], navigations = [];
  let forbiddenReads = 0;
  const forbidden = () => { forbiddenReads++; throw new Error('A credential container was read'); };
  const auth = { userDomainId: options.userId === undefined ? ACCOUNT.remoteUserId : options.userId };
  for (const key of ['token', 'authToken', 'AESKey', 'secretKey', 'accountPhone', 'accessToken']) Object.defineProperty(auth, key, { get: forbidden });
  const store = { state: { auth }, getters: { isPDSUser: options.pds !== false } };
  const topButton = options.topButton || (options.personalPage && {
    $options: { name: 'topButton' }, moduleType: 4, isSafeCatalog: false,
    $parent: { $options: { name: 'mCloud' }, $store: store, accountPhone: 'PAGE_ONLY_ACCOUNT' },
  });
  const modules = {
    '4360': { a: store },
    '1690': { b: body => request('/user/getUser', body) },
    '3f52': { h: body => request('/user/disk/quota/detail', body),
      a: body => request('/IOutLink/getOutLink', body), b: body => request('/fileSearch', body) },
    '2bdd': { c: () => options.service || SERVICE },
    '1891': { e: () => options.shared || SHARED },
    '4279': { a: requestOptions => {
      assert.equal(requestOptions.method, 'POST');
      assert.equal(requestOptions.timeout, 15000);
      const path = new URL(requestOptions.url, HOME).pathname.replace(/^\/(?:hcy|yun-share\/richlifeApp\/devapp)/, '');
      assert.deepEqual({ ...requestOptions.headers }, [SAVE, POLL, HISTORY].includes(path) ? { caller: 'web' } : {});
      return request(path, requestOptions.data, requestOptions.url);
    } },
  };
  const queue = [];
  queue.push = chunk => {
    assert.deepEqual(Object.keys(chunk[1]), [], 'no factories are injected');
    assert.equal(chunk[0].length, 0);
    const key = chunk[2][0][0];
    loaded.push(key);
    return modules[key];
  };
  const location = {};
  for (const key of ['origin', 'pathname', 'href', 'hash']) Object.defineProperty(location, key, { get: () => new URL(url)[key] });
  const sandbox = { URL, location, document: {
    scripts: [{ src: options.bundle || BUNDLE }],
    querySelector(selector) {
      if (selector === '.top_button') return topButton ? { __vue__: topButton } : null;
      if (selector === 'input[type="file"]#UploadFileBtn') return options.topButton && options.inputPresent !== false ? {} : null;
      assert.equal(selector, '.userInfo .username-normal');
      return options.visibleName === undefined ? null : { textContent: options.visibleName, getClientRects: () => options.hiddenName ? [] : [{}] };
    },
  } };
  Object.defineProperty(sandbox.document, 'cookie', { get: forbidden });
  sandbox.window = { webpackJsonp: queue, history: {} };
  Object.defineProperty(sandbox.window.history, 'state', { get: () => state });
  for (const key of ['localStorage', 'sessionStorage']) {
    Object.defineProperty(sandbox, key, { get: forbidden });
    Object.defineProperty(sandbox.window, key, { get: forbidden });
  }
  sandbox.fetch = forbidden;
  sandbox.window.fetch = forbidden;
  async function request(path, body, href) {
    const call = { path, body: JSON.parse(JSON.stringify(body)), href };
    calls.push(call);
    return handler(call, calls.length);
  }
  const execute = async source => {
    scripts.push(source);
    const result = await vm.runInNewContext(source, sandbox);
    const cloned = JSON.parse(JSON.stringify(result));
    returned.push(cloned);
    return cloned;
  };
  const webContents = {
    executeJavaScript(source, gesture) { assert.equal(gesture, false); return execute(source); },
    loadURL: async value => { navigations.push(value); url = value; },
  };
  const context = { account: options.account || { ...ACCOUNT }, webContents,
    session: { fetch: forbidden }, getObserved: forbidden };
  if (options.transport) context.transport = { execute };
  const adapter = createAdapter(context);
  return { adapter, calls, scripts, returned, loaded, navigations, auth, modules,
    setUrl: value => { url = value; }, setHistory: value => { state = value; },
    assertNoSecrets() { assert.equal(forbiddenReads, 0); } };
}

function throwsCode(code, extra = {}) {
  return error => {
    assert.equal(error.code, code);
    for (const [key, value] of Object.entries(extra)) assert.equal(error[key], value);
    return true;
  };
}

async function fastTimers(t, run) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let settled;
  const pending = run();
  pending.then(value => { settled = { value }; }, error => { settled = { error }; });
  for (let step = 0; !settled && step < 200; step++) {
    await new Promise(setImmediate);
    t.mock.timers.tick(250);
  }
  assert.ok(settled, 'bounded operation settled');
  return pending;
}

test('exports feature flags before page creation and keeps share capabilities honest', () => {
  assert.deepEqual(FEATURES, { list: true, search: true, createFolder: true, rename: true, move: true,
    remove: true, upload: true, share: true, transfer: true, shareStats: true });
  assert.ok(Object.isFrozen(FEATURES));
  const { adapter, scripts } = fixture();
  assert.equal(adapter.features, FEATURES);
  assert.deepEqual(adapter.rootDirectory, ROOT);
  assert.equal(adapter.homeUrl, HOME);
  assert.equal(adapter.directoryUrl(ROOT), HOME);
  assert.equal(adapter.directoryUrl(TARGET), 'https://yun.139.com/w/#/main/folder-2');
  assert.deepEqual(adapter.capabilities.passwordModes, ['random']);
  assert.deepEqual(adapter.capabilities.expireDays, [0, 1, 7]);
  assert.equal(adapter.evidence.website, BUNDLE);
  assert.match(adapter.evidence.protocol, /b3061d87.*drivers\/139\/util.go$/);
  assert.equal(scripts.length, 0);
});

test('requires an owned account and an executable account page transport', () => {
  assert.throws(() => createAdapter({}), TypeError);
  assert.throws(() => createAdapter({ account: { ...ACCOUNT, provider: 'quark' }, transport: { execute() {} } }), TypeError);
  assert.throws(() => createAdapter({ account: ACCOUNT }), TypeError);
  const { adapter } = fixture();
  for (const target of [{ id: '/', path: '/fake', name: 'fake' }, { id: 'x', path: '/', name: '/' },
    { id: 'x', path: '/a/../x', name: 'x' }, { id: 'x', path: '/x', name: 'y' }, { id: 'x', path: '/x/', name: 'x' }]) {
    assert.throws(() => adapter.directoryUrl(target), TypeError);
  }
});

test('profile calls official getUser, retains the real domain ID, and projects only business identity', async () => {
  const privateValue = 'SYNTHETIC_PRIVATE_VALUE';
  const f = fixture(({ path, body }) => {
    assert.equal(path, '/user/getUser');
    assert.deepEqual(body, { userDomainId: ACCOUNT.remoteUserId });
    return { ...success({ userProfileInfo: { userName: '协议昵称', token: privateValue }, authToken: privateValue }),
      config: { headers: { Authorization: privateValue } }, token: privateValue };
  }, { visibleName: '130****0000', transport: true });
  assert.deepEqual(await f.adapter.inspectIdentity(), { connection: 'connected', remoteUserId: ACCOUNT.remoteUserId,
    name: '130****0000', directory: ROOT });
  assert.equal(f.calls.length, 1);
  assert.doesNotMatch(JSON.stringify(f.returned), new RegExp(privateValue));
  f.assertNoSecrets();
});

test('hidden profile text falls back to the official user name; empty names do not become IDs', async () => {
  const f = fixture(() => success({ userProfileInfo: { userName: '真实昵称' } }), { visibleName: 'hidden', hiddenName: true });
  assert.equal((await f.adapter.inspectIdentity()).name, '真实昵称');
  const empty = fixture(() => success({ userProfileInfo: { userName: '' } }));
  assert.equal((await empty.adapter.inspectIdentity()).name, undefined);
  assert.equal((await empty.adapter.inspectIdentity()).remoteUserId, ACCOUNT.remoteUserId);
  const malformed = fixture(() => success({}));
  await assert.rejects(malformed.adapter.inspectIdentity(), throwsCode('MOBILE_INVALID_RESPONSE'));
});

test('missing initialized identity stays unknown and account mismatches block every write', async () => {
  const loading = fixture(undefined, { userId: '' });
  assert.equal((await loading.adapter.inspectIdentity()).connection, 'unknown');
  assert.equal(loading.calls.length, 0);
  const mismatch = fixture(undefined, { userId: 'another-user' });
  await assert.rejects(mismatch.adapter.remove([remoteEntry()]), throwsCode('MOBILE_ACCOUNT_MISMATCH'));
  assert.equal(mismatch.calls.length, 0);
  mismatch.assertNoSecrets();
});

test('unsupported bundle, foreign page, legacy files and unexpected service routes fail before requests', async () => {
  for (const options of [{ bundle: 'https://yun.139.com/w/static/js/app.changed.js' },
    { service: 'https://attacker.example/hcy' }, { service: 'https://personal-kd-njs.yun.139.com/hcy?token=x' },
    { service: 'http://personal-kd-njs.yun.139.com/hcy' }, { pds: false }]) {
    const f = fixture(undefined, options);
    await assert.rejects(f.adapter.list(ROOT), throwsCode(options.pds === false ? 'MOBILE_UNSUPPORTED_ACCOUNT' : 'MOBILE_WEBSITE_UNSUPPORTED'));
    assert.equal(f.calls.length, 0);
  }
  const foreign = fixture(undefined, { url: 'https://attacker.example/w/#/index' });
  await assert.rejects(foreign.adapter.list(ROOT), throwsCode('MOBILE_PAGE_REQUIRED'));
  assert.equal(foreign.calls.length, 0);
});

test('quota converts official MiB units to exact byte counts and rejects malformed or overflowing data', async () => {
  const f = fixture(({ path, body }) => {
    assert.equal(path, '/user/disk/quota/detail');
    assert.deepEqual(body, { userDomainId: ACCOUNT.remoteUserId });
    return success({ diskSize: 51200, freeDiskSize: 51197, quotaList: [{ token: 'not-returned' }] });
  });
  const result = await f.adapter.quota();
  assert.equal(result.used, 3 * 1048576);
  assert.equal(result.total, 51200 * 1048576);
  assert.ok(Number.isFinite(Date.parse(result.updatedAt)));
  assert.deepEqual(Object.keys(f.returned[0].data).sort(), ['diskSize', 'freeDiskSize']);
  for (const data of [{ diskSize: 5, freeDiskSize: 6 }, { diskSize: null, freeDiskSize: 0 },
    { diskSize: '', freeDiskSize: 0 }, { diskSize: true, freeDiskSize: 0 }, { diskSize: 1.5, freeDiskSize: 0 },
    { diskSize: Number.MAX_SAFE_INTEGER, freeDiskSize: 0 }]) {
    await assert.rejects(fixture(() => success(data)).adapter.quota(), throwsCode('MOBILE_INVALID_RESPONSE'));
  }
  const zero = await fixture(() => success({ diskSize: '0', freeDiskSize: '0' })).adapter.quota();
  assert.equal(zero.used, 0);
  assert.equal(zero.total, 0);
  f.assertNoSecrets();
});

test('list follows cursors even after a short page and normalizes real IDs, paths and timestamps', async () => {
  const f = fixture(({ path, body }, number) => {
    assert.equal(path, '/file/list');
    assert.equal(body.parentFileId, '/');
    assert.equal(body.pageInfo.pageSize, 100);
    assert.equal(body.pageInfo.pageCursor, number === 1 ? '' : 'official-next-cursor');
    assert.equal(body.orderBy, 'name');
    assert.equal(body.orderDirection, 'ASC');
    assert.deepEqual(body.imageThumbnailStyleList, ['Small', 'Large']);
    return success({ items: number === 1 ? [rawFile('folder-1', '100% 文件夹', '/', 'folder')]
      : [{ ...rawFile(), tokens: 'not-returned', thumbnailUrls: [{ url: 'not-returned' }] }], nextPageCursor: number === 1 ? 'official-next-cursor' : null });
  });
  const result = await f.adapter.list(ROOT);
  assert.equal(result.complete, true);
  assert.deepEqual(result.entries, [
    { id: 'folder-1', provider: 'mobile', accountId: ACCOUNT.id, parentId: '/', name: '100% 文件夹', path: '/100% 文件夹', isDirectory: true, size: 0, modifiedAt: '2026-07-17T04:00:00.000Z' },
    { ...remoteEntry(), modifiedAt: '2026-07-17T04:00:00.000Z' },
  ]);
  assert.equal(f.calls.length, 2);
  assert.doesNotMatch(JSON.stringify(f.returned), /not-returned/);
  f.assertNoSecrets();
});

test('nested listings preserve their parent and only the official safebox is excluded from personal root', async () => {
  const f = fixture(({ body }) => success({ items: body.parentFileId === '/' ? [rawFile('/sbox', '保险箱', '/', 'folder')]
    : [rawFile('child', '子文件.txt', TARGET.id)], nextPageCursor: null }));
  assert.deepEqual(await f.adapter.list(ROOT), { entries: [], complete: true });
  assert.equal((await f.adapter.list(TARGET)).entries[0].path, '/目标/子文件.txt');
  const invalid = fixture(() => success({ items: [rawFile('child', 'x', 'wrong-parent')], nextPageCursor: null }));
  await assert.rejects(invalid.adapter.list(ROOT), throwsCode('MOBILE_INVALID_RESPONSE'));
});

test('PDS system folder IDs remain opaque slash-prefixed IDs rather than local paths', async () => {
  // The parent live probe reports a root folder with an 11-character fileId,
  // size:null, type:folder. Slash-prefixed IDs are used by official PDS system
  // folders; the ordinary-ID-only validator rejected them before normalization.
  const system = { ...rawFile('/appcollect', '我的应用收藏', '/', 'folder'), systemDir: true };
  const f = fixture(({ path, body }) => {
    assert.equal(path, '/file/list');
    return success({ items: body.parentFileId === '/' ? [system] : [rawFile('child', '收藏.txt', '/appcollect')], nextPageCursor: null });
  });
  const root = await f.adapter.list(ROOT);
  assert.equal(root.complete, true);
  assert.equal(root.entries[0].id, '/appcollect');
  assert.equal(root.entries[0].size, 0);
  assert.equal(root.entries[0].path, '/我的应用收藏');
  const target = { id: '/appcollect', name: '我的应用收藏', path: '/我的应用收藏' };
  assert.equal(f.adapter.directoryUrl(target), 'https://yun.139.com/w/#/main/%2Fappcollect');
  assert.equal((await f.adapter.list(target)).entries[0].path, '/我的应用收藏/收藏.txt');
  f.setUrl(f.adapter.directoryUrl(target));
  assert.deepEqual(await f.adapter.currentDirectory(), target);
  f.setUrl(HOME);
  f.setHistory([{ id: '/' }, { id: '/appcollect' }]);
  assert.deepEqual(await f.adapter.currentDirectory(), target);
  for (const invalidId of ['/../escape', '/a/b', '//appcollect', '/appcollect?token=x']) {
    assert.throws(() => f.adapter.directoryUrl({ ...target, id: invalidId }), TypeError);
  }
  f.assertNoSecrets();
});

test('list refuses missing termination, duplicate IDs, cursor cycles, empty advancing pages and malformed entries', async () => {
  const cases = [
    () => success({ items: [] }),
    () => success({ items: [rawFile('x'), rawFile('x')], nextPageCursor: null }),
    () => success({ items: [], nextPageCursor: 'more' }),
    () => success({ items: [rawFile('x', '../x')], nextPageCursor: null }),
    () => success({ items: [{ ...rawFile(), size: null }], nextPageCursor: null }),
    () => success({ items: [{ ...rawFile(), fileId: Number.MAX_SAFE_INTEGER + 1 }], nextPageCursor: null }),
    (_, n) => success({ items: [rawFile('x' + n)], nextPageCursor: 'same' }),
    (_, n) => success({ items: [rawFile('x')], nextPageCursor: n === 1 ? 'next' : null }),
  ];
  for (const handler of cases) {
    const f = fixture(handler);
    await assert.rejects(f.adapter.list(ROOT), error => ['MOBILE_INVALID_RESPONSE', 'MOBILE_PAGINATION_ERROR'].includes(error.code));
    assert.ok(f.calls.length <= 2);
  }
});

test('list reaches its safety bound honestly instead of claiming a complete directory', async () => {
  const f = fixture((_, n) => success({ items: [rawFile('id-' + n)], nextPageCursor: 'cursor-' + n }));
  const result = await f.adapter.list(ROOT);
  assert.equal(result.complete, false);
  assert.equal(result.entries.length, 100);
  assert.equal(f.calls.length, 100);
});

test('currentDirectory resolves the real folder ancestry from the official /main/:shareId route', async () => {
  const f = fixture(({ path, body }) => {
    assert.equal(path, '/file/get');
    return success(body.fileId === 'child' ? rawFile('child', '下层', 'parent', 'folder') : rawFile('parent', '上层', '/', 'folder'));
  }, { url: 'https://yun.139.com/w/#/main/child' });
  assert.deepEqual(await f.adapter.currentDirectory(), { id: 'child', path: '/上层/下层', name: '下层' });
  assert.deepEqual(f.calls.map(call => call.body), [{ fileId: 'child' }, { fileId: 'parent' }]);
  const history = fixture(({ body }) => success(rawFile(body.fileId, '真实目录', '/', 'folder')), { history: [{ id: '/', title: '全部' }, { id: 'folder-1', title: 'UI breadcrumb' }] });
  assert.deepEqual(await history.adapter.currentDirectory(), { id: 'folder-1', path: '/真实目录', name: '真实目录' });
  f.assertNoSecrets();
});

test('directory resolution rejects cycles, files, traversal IDs and unrelated routes', async () => {
  const cycle = fixture(({ body }) => success(rawFile(body.fileId, 'loop', body.fileId, 'folder')), { url: 'https://yun.139.com/w/#/main/cycle' });
  await assert.rejects(cycle.adapter.currentDirectory(), throwsCode('MOBILE_DIRECTORY_UNAVAILABLE'));
  const file = fixture(() => success(rawFile('f')), { url: 'https://yun.139.com/w/#/main/f' });
  await assert.rejects(file.adapter.currentDirectory(), throwsCode('MOBILE_DIRECTORY_UNAVAILABLE'));
  const route = fixture(undefined, { url: 'https://yun.139.com/w/#/pictures' });
  await assert.rejects(route.adapter.currentDirectory(), throwsCode('MOBILE_DIRECTORY_UNAVAILABLE'));
  const invalid = fixture(undefined, { url: 'https://yun.139.com/w/#/main/%2F..%2F' });
  await assert.rejects(invalid.adapter.currentDirectory(), throwsCode('MOBILE_DIRECTORY_UNAVAILABLE'));
  assert.equal(invalid.calls.length, 0);
});

test('createFolder submits the evidenced body once and confirms its real ID in a complete parent list', async () => {
  const f = fixture(({ path, body }) => {
    if (path === '/file/create') {
      assert.deepEqual(body, { parentFileId: '/', name: '新建', description: '', type: 'folder', fileRenameMode: 'force_rename' });
      return success({ fileId: 'created-id', fileName: '新建', parentFileId: '/' });
    }
    assert.equal(path, '/file/list');
    return success({ items: [rawFile('created-id', '新建', '/', 'folder')], nextPageCursor: null });
  });
  const created = await f.adapter.createFolder(ROOT, '新建');
  assert.equal(created.id, 'created-id');
  assert.equal(created.path, '/新建');
  assert.equal(created.isDirectory, true);
  assert.equal(f.calls.filter(call => call.path === '/file/create').length, 1);
  f.assertNoSecrets();
});

test('create/rename do not report success for missing IDs, unconfirmed listings or ambiguous network errors', async () => {
  const missing = fixture(() => success({ fileName: 'new' }));
  await assert.rejects(missing.adapter.createFolder(ROOT, 'new'), throwsCode('MOBILE_WRITE_UNCONFIRMED', { uncertain: true }));
  const stale = fixture(({ path }) => path === '/file/update' ? success({ fileId: 'file-1', name: 'renamed' })
    : success({ items: [rawFile()], nextPageCursor: null }));
  await assert.rejects(stale.adapter.rename(remoteEntry(), 'renamed'), throwsCode('MOBILE_WRITE_UNCONFIRMED', { uncertain: true }));
  const privateFailure = fixture(() => { throw new Error('cookie=SYNTHETIC_PRIVATE'); });
  await assert.rejects(privateFailure.adapter.createFolder(ROOT, 'new'), error => {
    assert.equal(error.code, 'MOBILE_TRANSPORT_ERROR');
    assert.equal(error.uncertain, true);
    assert.doesNotMatch(JSON.stringify(error) + error.message, /SYNTHETIC_PRIVATE|cookie=/);
    return true;
  });
  assert.equal(privateFailure.calls.length, 1);
});

test('rename returns the confirmed entry and refreshes cached directory paths', async () => {
  let renamed = false;
  const f = fixture(({ path, body }) => {
    if (path === '/file/update') {
      assert.deepEqual(body, { fileId: 'folder-1', name: 'renamed', description: '' });
      renamed = true;
      return success({ fileId: 'folder-1', name: 'renamed' });
    }
    return success({ items: [rawFile('folder-1', renamed ? 'renamed' : 'original', '/', 'folder')], nextPageCursor: null });
  });
  const before = (await f.adapter.list(ROOT)).entries[0];
  const after = await f.adapter.rename(before, 'renamed');
  assert.equal(after.path, '/renamed');
  f.setUrl('https://yun.139.com/w/#/main/folder-1');
  assert.deepEqual(await f.adapter.currentDirectory(), { id: 'folder-1', path: '/renamed', name: 'renamed' });
});

test('move verifies every synchronous batch result, using the official file/batchMove endpoint', async () => {
  const f = fixture(({ path, body }) => {
    assert.equal(path, '/file/batchMove');
    assert.deepEqual(body, { fileIds: ['file-1'], toParentFileId: TARGET.id });
    return success(batchResults(['file-1']));
  });
  assert.deepEqual(await f.adapter.move([remoteEntry()], TARGET), { moved: 1 });
  f.assertNoSecrets();
});

test('remove means logical deletion and never uses permanent recyclebin deletion', async () => {
  const f = fixture(({ path, body }) => {
    assert.equal(path, '/file/batchDelete');
    assert.deepEqual(body, { fileIds: ['file-1'] });
    return success(batchResults(['file-1']));
  });
  assert.deepEqual(await f.adapter.remove([remoteEntry()]), { removed: 1 });
  assert.equal(f.calls.length, 1);
});

test('batch rejects partial, duplicate, missing or unconfirmed per-file results', async () => {
  for (const data of [{}, batchResults([]), batchResults(['another-file']), batchResults(['file-1'], '04010313')]) {
    const f = fixture(() => success(data));
    await assert.rejects(f.adapter.remove([remoteEntry()]), error => {
      assert.equal(error.uncertain, true);
      assert.ok(['MOBILE_TASK_FAILED', 'MOBILE_WRITE_UNCONFIRMED'].includes(error.code));
      return true;
    });
    assert.equal(f.calls.length, 1);
  }
  const partial = fixture(() => ({ success: false, code: '04010313', data: batchResults(['file-1']) }));
  await assert.rejects(partial.adapter.remove([remoteEntry()]), throwsCode('MOBILE_API_ERROR'));
});

test('asynchronous writes poll the returned real task and require Succeed plus exact per-file results', async t => {
  let polls = 0;
  const f = fixture(({ path, body }) => {
    if (path === '/file/batchMove') return success({ taskId: 'real-task' });
    assert.equal(path, '/task/get');
    assert.deepEqual(body, { taskId: 'real-task' });
    return success({ taskInfo: { taskId: 'real-task', status: ++polls === 1 ? 'Running' : 'Succeed' },
      ...(polls > 1 ? batchResults(['file-1']) : {}) });
  });
  assert.deepEqual(await fastTimers(t, () => f.adapter.move([remoteEntry()], TARGET)), { moved: 1 });
  assert.equal(f.calls.filter(call => call.path === '/file/batchMove').length, 1);
  assert.equal(polls, 2);
});

test('pending tasks are bounded and retain taskId without repeating the write', async t => {
  const f = fixture(({ path }) => success(path === '/file/batchDelete' ? { taskId: 'pending-task' }
    : { taskInfo: { taskId: 'pending-task', status: 'Running' } }));
  await assert.rejects(fastTimers(t, () => f.adapter.remove([remoteEntry()])), throwsCode('MOBILE_TASK_PENDING', { taskId: 'pending-task', uncertain: true }));
  assert.equal(f.calls.filter(call => call.path === '/file/batchDelete').length, 1);
  assert.equal(f.calls.filter(call => call.path === '/task/get').length, 8);
});

test('failed, partial and mismatched tasks cannot produce completed counts', async () => {
  for (const taskInfo of [{ taskId: 'task', status: 'PartialSucceed' }, { taskId: 'task', status: 'Failed' },
    { taskId: 'different', status: 'Succeed' }, { taskId: 'task', status: 'InventedSuccess' }]) {
    const f = fixture(({ path }) => success(path === '/file/batchDelete' ? { taskId: 'task' } : { taskInfo, ...batchResults(['file-1']) }));
    await assert.rejects(f.adapter.remove([remoteEntry()]), error => {
      assert.equal(error.uncertain, true);
      assert.equal(error.taskId, 'task');
      assert.ok(['MOBILE_TASK_FAILED', 'MOBILE_INVALID_RESPONSE'].includes(error.code));
      return true;
    });
  }
});

test('ownership, root, traversal and self/descendant validation reject before website requests', async () => {
  const f = fixture();
  for (const entry of [remoteEntry({ accountId: 'other' }), remoteEntry({ provider: 'baidu' }), remoteEntry({ id: '/' }),
    remoteEntry({ path: '/a/../实际文件.txt' }), remoteEntry({ parentId: 'nested-parent' }), remoteEntry({ name: 'mismatched' })]) {
    await assert.rejects(f.adapter.remove([entry]), TypeError);
  }
  const folder = remoteEntry({ id: 'folder-1', name: 'parent', path: '/parent', isDirectory: true, size: 0 });
  for (const target of [ROOT, { id: 'folder-1', name: 'parent', path: '/parent' }, { id: 'child', name: 'child', path: '/parent/child' }]) {
    await assert.rejects(f.adapter.move([folder], target), TypeError);
  }
  for (const name of ['', '.', '..', 'a/b', 'a\\b', 'x\u0000y']) await assert.rejects(f.adapter.createFolder(ROOT, name), TypeError);
  await assert.rejects(f.adapter.remove([remoteEntry(), remoteEntry()]), TypeError);
  assert.equal(f.calls.length, 0);
});

test('login, rate limit, contradictory and missing success envelopes are never successful', async () => {
  for (const code of ['200000401', '1010010002', '04000005']) {
    const f = fixture(() => ({ success: false, code, message: 'token=SYNTHETIC_PRIVATE' }));
    assert.equal((await f.adapter.inspectIdentity()).connection, 'login_required');
    assert.equal(f.calls.length, 1);
  }
  const limited = fixture(() => ({ success: false, code: '429999001' }));
  await assert.rejects(limited.adapter.list(ROOT), throwsCode('MOBILE_RATE_LIMITED', { rateLimited: true }));
  const http = fixture(() => { throw { status: 401, config: { headers: { Authorization: 'private' } } }; });
  assert.equal((await http.adapter.inspectIdentity()).connection, 'login_required');
  for (const payload of [null, {}, { code: '0000', data: {} }, { success: false, code: '0000', data: {} },
    { success: true, code: '04010313', data: {} }, { ...success({}), result: 'ignored', status: '500' }]) {
    await assert.rejects(fixture(() => payload).adapter.list(ROOT));
  }
});

test('transport failures redact exception details and time out without replaying writes', async t => {
  const f = createAdapter({ account: ACCOUNT, transport: { execute: async () => { throw new Error('Authorization=SYNTHETIC_PRIVATE'); } } });
  await assert.rejects(f.list(ROOT), error => {
    assert.equal(error.code, 'MOBILE_TRANSPORT_ERROR');
    assert.doesNotMatch(error.message + JSON.stringify(error), /SYNTHETIC_PRIVATE/);
    return true;
  });
  let calls = 0;
  const stalled = createAdapter({ account: ACCOUNT, transport: { execute: () => { calls++; return new Promise(() => {}); } } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = stalled.createFolder(ROOT, 'new');
  t.mock.timers.tick(15000);
  await assert.rejects(pending, throwsCode('MOBILE_TRANSPORT_ERROR', { uncertain: true }));
  assert.equal(calls, 1);
});

test('native upload uses the real official file input and waits for the uploader destination to initialize', async () => {
  const topButton = { $options: { name: 'topButton' }, catalogID: '/', catalogPath: '/', catalogPathName: '全部',
    moduleType: 4, isSafeCatalog: false, $parent: { isGettingData: false } };
  const f = fixture(undefined, { topButton });
  assert.equal(f.adapter.features.upload, true);
  assert.equal(f.adapter.uploadInputSelector(), 'input[type="file"]#UploadFileBtn');
  assert.match(f.adapter.evidence.upload, /chunk-a6ca4f70\.ef78ae88\.js$/);
  assert.deepEqual(await f.adapter.navigationSnapshot(ROOT, { since: Date.now() }), { directory: ROOT, ready: true });
  topButton.$parent.isGettingData = true;
  assert.equal((await f.adapter.navigationSnapshot(ROOT, { since: Date.now() })).ready, false);
  topButton.$parent.isGettingData = false;
  topButton.catalogPath = '';
  assert.equal((await f.adapter.navigationSnapshot(ROOT, { since: Date.now() })).ready, false);
  topButton.catalogPath = '/';
  topButton.isSafeCatalog = true;
  assert.equal((await f.adapter.navigationSnapshot(ROOT, { since: Date.now() })).ready, false);
  await assert.rejects(f.adapter.navigationSnapshot(ROOT, {}), TypeError);
  assert.equal(f.calls.length, 0, 'readiness reads only bounded UI props, not the upload protocol');
  f.assertNoSecrets();
});

test('a changed URL cannot authorize upload while the old directory component is still active', async () => {
  const topButton = { $options: { name: 'topButton' }, catalogID: '/', catalogPath: '/', catalogPathName: '全部',
    moduleType: 4, isSafeCatalog: false, $parent: { isGettingData: false } };
  const f = fixture(undefined, { topButton, url: 'https://yun.139.com/w/#/main/folder-2' });
  assert.equal((await f.adapter.navigationSnapshot(TARGET, { since: Date.now() })).ready, false);
  assert.deepEqual(await f.adapter.currentDirectory(), ROOT);
  topButton.catalogID = TARGET.id;
  topButton.catalogPath = TARGET.id;
  topButton.catalogPathName = TARGET.name;
  assert.deepEqual(await f.adapter.navigationSnapshot(TARGET, { since: Date.now() }), { directory: TARGET, ready: true });
  const missing = fixture(undefined, { topButton, inputPresent: false });
  assert.equal((await missing.adapter.navigationSnapshot(TARGET, { since: Date.now() })).ready, false);
  assert.equal(f.calls.length, 0);
});

test('native target navigation calls the official file component and waits for its uploader state',async()=>{
  const opened=[];
  const main={catalogID:'/',isGettingData:false,dataList:[{catalogID:TARGET.id,catalogName:TARGET.name,path:'/real-directory-id-path'}],async onOpenFolder(item){opened.push({...item});this.catalogID=item.catalogID;topButton.catalogID=item.catalogID;topButton.catalogPath=item.path;topButton.catalogPathName=item.catalogName;}};
  const topButton={$options:{name:'topButton'},catalogID:'/',catalogPath:'/',catalogPathName:'全部',moduleType:4,isSafeCatalog:false,$parent:main};
  const f=fixture(undefined,{topButton});
  await f.adapter.navigateDirectory(TARGET);
  assert.deepEqual(opened,[{catalogID:TARGET.id,catalogName:TARGET.name,path:'/real-directory-id-path'}]);
  assert.deepEqual(await f.adapter.navigationSnapshot(TARGET,{since:Date.now()}),{directory:TARGET,ready:true});
  assert.equal(f.navigations.length,0,'Do not use the legacy deep-link resolver for PDS upload targets');
  assert.equal(f.calls.length,0,'Entering a component directory does not issue any cloud mutation');
  f.assertNoSecrets();
});

// Synthetic V6 and outer-link task envelopes served through the same page
// client as /file/list. No separate share transport or live login is used.
const linkSuccess = data => ({ success: true, resultCode: '0', status: '200', data });
const shareFile = { coID: 'src-file', coName: '实际文件.txt', coSize: '17', path: 'root/opaque-file' };
const shareFolder = { caID: 'src-folder', caName: '目录', path: 'root/opaque-folder' };
const task = (values = {}) => linkSuccess({ queryBatchOprTaskDetailRes: { batchOprTask: {
  taskID: 'outer-task', taskStatus: 2, taskResultCode: 1, resultCode: '0', ...values,
} } });
const page = (items, nextPageCursor = null) => success({ items, nextPageCursor });
function transferFixture(responses = {}, options = {}) {
  let submitted = false;
  return fixture(call => {
    const { path } = call;
    if (path === SAVE) submitted = true;
    if (Object.hasOwn(responses, path)) return responses[path](call, submitted);
    switch (path) {
      case GENERAL: return linkSuccess({ isPasswd: 0 });
      case SOURCES: return linkSuccess({ nodNum: 1, coLst: [shareFile] });
      case '/file/get': return success(rawFile(TARGET.id, TARGET.name, '/', 'folder'));
      case '/file/list': return page(submitted ? [rawFile('new-file', shareFile.coName, call.body.parentFileId)] : []);
      case SAVE: return success({ taskID: 'outer-task' });
      case POLL: return task();
      default: throw new Error('Unexpected client request');
    }
  }, { personalPage: true, ...options });
}

test('protected transfer awaits the checkpoint once, sends selected paths to PDS and returns only new remote entries', async t => {
  let polls = 0, checkpoints = 0, checkpointReady = false;
  const old = rawFile('old', 'old.txt', TARGET.id);
  const f = transferFixture({
    [GENERAL]: () => linkSuccess({ isPasswd: 1, creatorInfo: { token: 'PRIVATE' } }),
    [SOURCES]: () => linkSuccess({ nodNum: '2', caLst: [shareFolder], coLst: [{ ...shareFile, thumbnail: 'PRIVATE' }] }),
    '/file/list': ({ body }, submitted) => body.pageInfo.pageCursor ? page([old])
      : page(submitted ? [rawFile('dest-file', shareFile.coName, TARGET.id), rawFile('dest-folder', shareFolder.caName, TARGET.id, 'folder')]
        : [old], submitted ? 'next' : null),
    [SAVE]: () => {
      assert.equal(checkpointReady, true);
      return success({ createBatchOprTaskRes: { taskID: 'outer-task' }, token: 'PRIVATE' });
    },
    [POLL]: () => ++polls === 1 ? task({ taskStatus: 1 }) : task(),
  });
  const result = await fastTimers(t, () => f.adapter.transferShare({ url: LINK, code: 'Ab2Z', target: TARGET,
    async onSubmitting() {
      checkpoints++;
      assert.equal(f.calls.at(-1).path, '/file/list');
      await new Promise(setImmediate);
      assert.equal(f.calls.length, 4);
      checkpointReady = true;
    },
  }));
  assert.equal(checkpoints, 1);
  assert.deepEqual(f.calls.map(call => call.path), [GENERAL, SOURCES, '/file/get', '/file/list', SAVE, POLL, POLL, '/file/list', '/file/list']);
  for (const { path, href } of f.calls) assert.equal(href, path.startsWith('/file/') ? SERVICE + path : SHARED + '/richlifeApp/devapp' + path);
  assert.deepEqual(f.calls[0].body, { getOutLinkGeneralReq: { linkID: 'Link_123', isPasswd: 1 } });
  assert.deepEqual(f.calls[1].body, { getOutLinkInfoReq: { account: 'PAGE_ONLY_ACCOUNT', linkID: 'Link_123', passwd: 'Ab2Z',
    caSrt: 0, coSrt: 0, srtDr: 1, bNum: 1, pCaID: 'root', eNum: 200 } });
  assert.deepEqual(f.calls[2].body, { fileId: TARGET.id });
  assert.equal(f.calls[3].body.parentFileId, TARGET.id);
  assert.deepEqual(f.calls[4].body, { createOuterLinkBatchOprTaskReq: { msisdn: 'PAGE_ONLY_ACCOUNT', ownerAccount: '',
    linkID: 'Link_123', taskType: 1, needPassword: true, taskInfo: { linkID: 'Link_123', needPassword: true,
      catalogInfoList: [shareFolder.path], contentInfoList: [shareFile.path], newCatalogID: TARGET.id, newCatalogName: TARGET.name } } });
  assert.deepEqual(f.calls[5].body, { queryBatchOprTaskDetailReq: { taskID: 'outer-task', msisdn: 'PAGE_ONLY_ACCOUNT' } });
  assert.deepEqual(result.entries, [
    remoteEntry({ id: 'dest-folder', parentId: TARGET.id, name: '目录', path: '/目标/目录', isDirectory: true, size: 0, modifiedAt: '2026-07-17T04:00:00.000Z' }),
    remoteEntry({ id: 'dest-file', parentId: TARGET.id, path: '/目标/实际文件.txt', modifiedAt: '2026-07-17T04:00:00.000Z' }),
  ]);
  assert.doesNotMatch(JSON.stringify(f.returned), /PRIVATE|PAGE_ONLY_ACCOUNT|Ab2Z/);
  assert.doesNotMatch(JSON.stringify(f.scripts), /PAGE_ONLY_ACCOUNT/);
  assert.deepEqual(f.navigations, []);
  f.assertNoSecrets();
});

test('open and embedded-code links use root PDS, preserving the link ID and code case', async t => {
  await fastTimers(t, async () => {
    for (const [url, passwd] of [['https://caiyun.139.com/m/i?Link_123', ''], ['https://yun.139.com/w/#/share/Link_123?code=Ax91', 'Ax91'],
      [LINK + '&pQ4d', 'pQ4d']]) {
      const f = transferFixture({ [GENERAL]: () => linkSuccess({ isPasswd: passwd ? 1 : 0 }),
        [SAVE]: () => success({ taskId: 'outer-task' }), [POLL]: () => task({ resultCode: null }) });
      const { entries } = await f.adapter.transferShare({ url, target: ROOT });
      assert.equal(entries[0].id, 'new-file');
      assert.equal(entries[0].path, '/实际文件.txt');
      assert.equal(f.calls[1].body.getOutLinkInfoReq.passwd, passwd);
      const info = f.calls.find(call => call.path === SAVE).body.createOuterLinkBatchOprTaskReq.taskInfo;
      assert.equal(info.linkID, 'Link_123');
      assert.equal(info.needPassword, Boolean(passwd));
      assert.equal(info.newCatalogID, '/');
      assert.equal(info.newCatalogName, '全部');
      f.assertNoSecrets();
    }
  });
});

test('transfer rejects invalid input, foreign accounts, non-PDS pages and untrusted share services before requests', async () => {
  const f = transferFixture();
  for (const input of [{ url: LINK.replace('yun.', 'x@yun.') }, { url: LINK.replace('139.com', '139.com.example') },
    { url: LINK.replace('https:', 'http:') }, { url: LINK.replace('/w/i/', '/g/i/') }, { url: LINK + '/extra' },
    { url: 'https://caiyun.139.com/m/i?token=private' }, { url: LINK + '&pwd=aB34', code: 'ab34' }, { code: 'x' },
    { target: { ...TARGET, accountId: 'elsewhere' } }, { target: { ...TARGET, id: '/sbox' } }]) {
    await assert.rejects(f.adapter.transferShare({ url: LINK, target: TARGET, ...input }));
  }
  assert.equal(f.scripts.length, 0);
  for (const options of [{ userId: 'other' }, { pds: false }, { personalPage: false }, { shared: SHARED + '?unsafe=1' },
    { shared: 'https://example.org/yun-share' }]) {
    const unavailable = transferFixture({}, options);
    await assert.rejects(unavailable.adapter.transferShare({ url: LINK, target: ROOT }));
    assert.equal(unavailable.calls.length, 0);
    unavailable.assertNoSecrets();
  }
});

test('missing, incorrect or blocked codes and incomplete sources never start a transfer', async () => {
  let checkpoints = 0;
  const input = { url: LINK, target: ROOT, onSubmitting: () => { checkpoints++; } };
  const protectedLink = () => linkSuccess({ isPasswd: 1 });
  const missing = transferFixture({ [GENERAL]: protectedLink });
  await assert.rejects(missing.adapter.transferShare(input), throwsCode('MOBILE_SHARE_CODE'));
  assert.deepEqual(missing.calls.map(c => c.path), [GENERAL]);
  for (const [resultCode, expected] of [['9188', 'MOBILE_SHARE_CODE'], ['9173', 'MOBILE_RATE_LIMITED'], ['200000401', 'MOBILE_LOGIN_REQUIRED']]) {
    const f = transferFixture({ [GENERAL]: protectedLink, [SOURCES]: () => ({ ...linkSuccess({ nodNum: 1, coLst: [shareFile] }), resultCode }) });
    await assert.rejects(f.adapter.transferShare({ ...input, code: 'aB12' }), throwsCode(expected));
    assert.deepEqual(f.calls.map(c => c.path), [GENERAL, SOURCES]);
  }
  for (const data of [{}, { nodNum: 0 }, { nodNum: 2, coLst: [shareFile] }, { nodNum: 201, coLst: [shareFile] },
    { nodNum: 1, coLst: [shareFile], nextPageCursor: 'more' }, { nodNum: 1, coLst: [{ ...shareFile, coSize: null }] },
    { nodNum: 1, caLst: [{ ...shareFolder, path: '' }] }, { nodNum: 2, coLst: [shareFile, shareFile] },
    { nodNum: 2, coLst: [shareFile], caLst: [{ ...shareFolder, caName: shareFile.coName }] }]) {
    const f = transferFixture({ [SOURCES]: () => linkSuccess(data) });
    await assert.rejects(f.adapter.transferShare(input), throwsCode('MOBILE_SHARE_INCOMPLETE'));
    assert.deepEqual(f.calls.map(c => c.path), [GENERAL, SOURCES]);
  }
  assert.equal(checkpoints, 0);
});

test('transfer refuses stale or ambiguous targets, cancellation and a login switch at submission', async () => {
  let count = 0;
  const input = { url: LINK, target: TARGET, onSubmitting: () => { count++; } };
  for (const overrides of [{ '/file/get': () => success(rawFile(TARGET.id, 'moved', '/', 'folder')) },
    { '/file/get': () => success(rawFile(TARGET.id, TARGET.name, '/sbox', 'folder')) },
    { '/file/list': () => page([rawFile('existing', shareFile.coName, TARGET.id)]) },
    { '/file/list': () => success({ items: [] }) }]) {
    const f = transferFixture(overrides);
    await assert.rejects(f.adapter.transferShare(input));
    assert.ok(!f.calls.some(c => c.path === SAVE));
  }
  assert.equal(count, 0);
  const stopped = transferFixture();
  await assert.rejects(stopped.adapter.transferShare({ ...input, async onSubmitting() { throw new Error('cancelled'); } }), /cancelled/);
  assert.ok(!stopped.calls.some(c => c.path === SAVE));
  const switched = transferFixture({}, { account: { id: ACCOUNT.id, provider: 'mobile' } });
  await assert.rejects(switched.adapter.transferShare({ ...input, async onSubmitting() { switched.auth.userDomainId = 'other'; } }),
    throwsCode('MOBILE_ACCOUNT_MISMATCH'));
  assert.ok(!switched.calls.some(c => c.path === SAVE));
});

test('outer-link saves are never replayed on transport errors, rejection, missing IDs or conflicting IDs', async () => {
  for (const save of [() => { throw Error('PRIVATE'); }, () => ({ success: false, code: '9188' }),
    () => success({}), () => success({ taskID: 'task1', taskId: 'task2' })]) {
    const f = transferFixture({ [SAVE]: save });
    await assert.rejects(f.adapter.transferShare({ url: LINK, target: ROOT }), error => {
      assert.equal(error.uncertain, true);
      assert.doesNotMatch(error.message + JSON.stringify(error), /PRIVATE/);
      return true;
    });
    assert.deepEqual(f.calls.map(c => c.path), [GENERAL, SOURCES, '/file/list', SAVE]);
  }
});

test('partial, failed, mismatched and pending share tasks retain the submitted ID and never trigger another save', async t => {
  await fastTimers(t, async () => {
    for (const [status, expected] of [[{ taskResultCode: 2 }, 'MOBILE_TASK_FAILED'], [{ taskResultCode: 3 }, 'MOBILE_TASK_FAILED'],
      [{ resultCode: '4' }, 'MOBILE_TASK_FAILED'], [{ taskID: 'different' }, 'MOBILE_INVALID_RESPONSE'],
      [{ taskStatus: 5 }, 'MOBILE_TASK_PENDING']]) {
      const f = transferFixture({ [POLL]: () => task(status) });
      await assert.rejects(f.adapter.transferShare({ url: LINK, target: ROOT }), throwsCode(expected, { uncertain: true, taskId: 'outer-task' }));
      assert.equal(f.calls.filter(c => c.path === SAVE).length, 1);
      assert.equal(f.calls.filter(c => c.path === POLL).length, status.taskStatus === 5 ? 8 : 1);
      assert.equal(f.calls.at(-1).path, POLL);
    }
  });
});

test('task success alone cannot confirm missing, unrelated, wrong-size, duplicate or incomplete destination results', async t => {
  await fastTimers(t, async () => {
    for (const after of [page([]), page([rawFile('a', 'other.txt')]), page([{ ...rawFile(), size: 1 }]),
      page([rawFile('a'), rawFile('b')]), page([rawFile('a'), rawFile('b', 'other.txt')]), success({ items: [rawFile()] })]) {
      const f = transferFixture({ '/file/list': (_, submitted) => submitted ? after : page([]) });
      await assert.rejects(f.adapter.transferShare({ url: LINK, target: ROOT }), error => {
        assert.equal(error.uncertain, true);
        assert.equal(error.taskId, 'outer-task');
        assert.ok(['MOBILE_WRITE_UNCONFIRMED', 'MOBILE_INVALID_RESPONSE'].includes(error.code));
        return true;
      });
      assert.equal(f.calls.filter(c => c.path === SAVE).length, 1);
    }
  });
});

test('personal full search uses root conditions, real parents, and keeps file and folder IDs distinct',async()=>{
  const f=fixture(({path,body})=>{
    if(path==='/fileSearch'){
      assert.deepEqual(body,{conditions:'search_name:"测试" and path:"/"',showInfo:{startNum:1,stopNum:100,sortInfos:[]}});
      return success({total:3,rows:[{contID:'file',contSize:'3',contName:'测试.txt',parentCatalogID:'child',ownerAccount:'not-public'},
        {catalogID:'test-folder',catalogName:'测试',parentCatalogID:'child'}, {catalogID:'/sbox',parentCatalogID:'/'}]});
    }
    assert.equal(path,'/file/get');assert.equal(body.fileId,'child');return success(rawFile('child','子目录','/','folder'));
  });
  const result=await f.adapter.search(' 测试 ');
  assert.equal(result.complete,true);assert.deepEqual(result.entries.map(e=>[e.id,e.path,e.size,e.parentId]),
    [['file','/子目录/测试.txt',3,'child'],['test-folder','/子目录/测试',0,'child']]);
  assert.equal(f.calls.length,2);assert.doesNotMatch(JSON.stringify(f.returned),/not-public/);f.assertNoSecrets();
});

test('the Mobile search root alias is not sent to file/get as a folder id',async()=>{
  const f=fixture(()=>success({total:1,rows:[{catalogID:'folder',catalogName:'demo',parentCatalogID:'root'}]}));
  const result=await f.adapter.search('demo');
  assert.equal(result.entries[0].path,'/demo');assert.equal(result.entries[0].parentId,'/');
  assert.equal(f.calls.length,1);
});

test('search pages are 1-based and never use text outside filename conditions',async()=>{
  const f=fixture(({body})=>success({total:101,rows:Array.from({length:body.showInfo.startNum===1?100:1},(_,i)=>({contID:'t'+(i+body.showInfo.startNum),contName:'x.txt',contSize:10,parentCatalogID:'/'}))}));
  for(const q of ['','a"b','a'.repeat(21)])await assert.rejects(f.adapter.search(q),throwsCode('MOBILE_SEARCH_INVALID'));
  assert.equal(f.calls.length,0);
  const result=await f.adapter.search('x',{limit:200});assert.equal(result.entries.length,101);assert.ok(result.complete);
  assert.deepEqual(f.calls.map(c=>c.body.showInfo.startNum),[1,101]);
});

test('one encrypted website share, exact file or folder, real server code, permanent and limited periods', async()=>{
  for(const days of [0,1,7]){
    const isDirectory=days===7;
    const f=fixture(({path,body})=>{
      if(path===HISTORY)return success({getOutLinkLstRes:{count:1,outLinks:[{linkID:'Link_123',expireTime:'20300102083000'}]}});
      if(path==='/file/get')return success(rawFile('file-1','实际文件.txt','/',isDirectory?'folder':'file'));
      assert.equal(path,'/IOutLink/getOutLink');const req=body.getOutLinkReq;
      assert.equal(req.userDomainId,ACCOUNT.remoteUserId);assert.equal(req.period,days||undefined);assert.equal(req.periodUnit,1);
      assert.equal(req.encrypt,1);assert.equal(req.passwdAutoFill,0);
      assert.deepEqual(req.caIDLst.item,isDirectory?['file-1']:[]);assert.deepEqual(req.coIDLst.item,isDirectory?[]:['file-1']);
      return {success:true,resultCode:'0',data:{getOutLinkResSet:[{linkID:'Link_123',linkUrl:LINK,passwd:'Qk13',other:'not-public'}]}};
    });
    const result=await f.adapter.createShare(remoteEntry({isDirectory}),{passwordMode:'random',expireDays:days});
    assert.deepEqual(result,{url:LINK,remoteShareId:'Link_123',code:'Qk13',...(days?{expiresAt:'2030-01-02T00:30:00.000Z'}:{})});
    assert.equal(f.calls.length,days?3:2);assert.doesNotMatch(JSON.stringify(f.returned),/not-public/);f.assertNoSecrets();
  }
});

test('share checks account, options, and current file before writing; uncertain replies are not sent twice',async()=>{
  const options={passwordMode:'random',expireDays:1};
  const f=fixture(({path})=>path==='/file/get'?success(rawFile()):success({getOutLinkResSet:[{linkID:'Link_123',linkUrl:LINK,passwd:''}]}));
  for(const patch of [{expireDays:3},{passwordMode:'custom'},{passwordMode:'none'}])await assert.rejects(f.adapter.createShare(remoteEntry(),{...options,...patch}));
  await assert.rejects(f.adapter.createShare(remoteEntry({accountId:'wrong'}),options));assert.equal(f.calls.length,0);
  await assert.rejects(f.adapter.createShare(remoteEntry({size:9}),options),throwsCode('MOBILE_SHARE_MISMATCH'));
  await assert.rejects(f.adapter.createShare(remoteEntry(),options),throwsCode('MOBILE_SHARE_UNCONFIRMED',{uncertain:true}));
  assert.equal(f.calls.filter(c=>c.path==='/IOutLink/getOutLink').length,1);
});

test('outgoing history matches exact IDs, projects only counters and validates expiry and status', async()=>{
  const f=fixture(({path,body})=>{
    assert.equal(path,HISTORY);const q=body.getOutLinkLstReq;
    assert.deepEqual(q,{needSetAccount:true,srt:1,srtDr:0,bNum:q.bNum,eNum:q.bNum+99,qryType:1});
    const rows=q.bNum===1?Array.from({length:100},(_,i)=>({linkID:'other'+i,owner:'not-public'})):[
      {linkID:'a',dlTimes:0,svTimes:'12',brwTimes:53,isOutLinkInvalid:0,passwd:'not-public'},
      {linkID:'b',dlTimes:-1,svTimes:'1e7',brwTimes:'2',isOutLinkInvalid:1},
      {linkID:'c',expireTime:'20200101000000',isOutLinkInvalid:1}];
    return success({getOutLinkLstRes:{count:103,outLinks:rows}});
  });
  const stats=await f.adapter.shareStats(['a','b','c','d','a']);
  assert.deepEqual(stats,[{remoteShareId:'a',downloads:0,saves:12,views:53},{remoteShareId:'b',views:2}]);
  assert.deepEqual(f.calls.map(row=>row.body.getOutLinkLstReq.bNum),[1,101]);
  for(const [remoteShareId,status] of [['a','active'],['b','revoked'],['c','expired'],['d','unknown']]){
    assert.equal((await f.adapter.checkShare({provider:'mobile',accountId:ACCOUNT.id,remoteShareId})).status,status);
  }
  assert.doesNotMatch(JSON.stringify(f.returned),/not-public|other1/);f.assertNoSecrets();
});

test('account changes during a history response cannot leak or assign counters',async()=>{
  const f=fixture(()=>{f.auth.userDomainId='changed';return success({getOutLinkLstRes:{count:1,outLinks:[{linkID:'a',dlTimes:2}]}});});
  await assert.rejects(f.adapter.shareStats(['a']),throwsCode('MOBILE_ACCOUNT_MISMATCH'));
});

test('the unsupported web selection operation is explicit and locate uses the verified official folder route', async () => {
  const f = fixture();
  await assert.rejects(f.adapter.selection({}), throwsCode('MOBILE_UNSUPPORTED'));
  assert.equal(f.adapter.uploadInputSelector(), 'input[type="file"]#UploadFileBtn');
  await f.adapter.locate(remoteEntry({ parentId: TARGET.id, path: '/目标/实际文件.txt' }));
  assert.deepEqual(f.navigations, ['https://yun.139.com/w/#/main/folder-2']);
  assert.equal(f.scripts.length, 0);
});
