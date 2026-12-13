'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { ref, proxyRefs } = require('vue');
const { createAdapter } = require('../electron/providers/baidu.cjs');

// All account/session/page/API data in this file are offline test doubles.
const HOME = 'https://pan.baidu.com/disk/main#/index?category=all&path=%2F';
const TOKEN = '0123456789abcdef0123456789abcdef';
const ROOT = { id: 'root', path: '/', name: '/' };
const ACCOUNT = { id: 'offline-test-account', provider: 'baidu', name: 'Offline Test' };
const OPTIONS = { passwordMode: 'custom', password: 'a1b2', expireDays: 7, autoShare: false };
const SHARE = { provider: 'baidu', accountId: ACCOUNT.id, remoteShareId: '7001', url: 'https://pan.baidu.com/s/1offline-test' };
const TARGET = { id: '8001', path: '/Destination', name: 'Destination' };

function row(id, path, isdir = 0) {
  return { fs_id: id, path, server_filename: path.split('/').pop(), isdir, size: isdir ? 0 : 12, server_mtime: 1700000000 };
}

function entry(id = '1001', path = '/selected.txt') {
  return { id, path, name: path.split('/').pop(), provider: 'baidu', accountId: ACCOUNT.id, parentId: 'root', size: 12, isDirectory: false };
}

function response(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

function shareResponse(text, { status = 200, url = SHARE.url, redirected = false } = {}) {
  const result = new Response(text, { status, headers: { 'Content-Type': 'text/html' } });
  Object.defineProperties(result, { url: { value: url }, redirected: { value: redirected } });
  return result;
}

function listObservation(list, path = '/') {
  return { url: `https://pan.baidu.com/api/list?dir=${encodeURIComponent(path)}`, body: { errno: 0, list }, at: 1 };
}

function harness(options = {}) {
  let currentUrl = options.url || HOME;
  const requests = [];
  const navigations = [];
  const pageWindow = {
    locals: options.pageLocals || { get: (key) => (options.locals || { bdstoken: TOKEN, uk: 42, username: 'Actual Test Name' })[key] },
    ...(options.yunData ? { yunData: options.yunData } : {}),
  };
  if (options.selected !== undefined) {
    pageWindow.require = (id) => {
      assert.equal(id, 'system-core:context/context.js');
      return { instanceForSystem: { list: { getSelected: () => options.selected } } };
    };
  }
  const document = {
    scripts: options.scripts || [],
    readyState: 'complete',
    querySelector: (selector) => selector === '#app' ? options.appRoot || null : null,
    querySelectorAll: (selector) => selector.startsWith('input[type="checkbox"]') ? options.checkboxes || [] : options.rows || [],
    ...(options.document || {}),
  };
  Object.defineProperty(document, 'cookie', { get() { throw Error('Cookies must not be read'); } });
  const context = {
    account: ACCOUNT,
    session: {
      fetch: async (url, init) => {
        const request = { url: new URL(url), init, form: new URLSearchParams(init.body), index: requests.length };
        requests.push(request);
        if (options.handle) return options.handle(request);
        return response({ errno: 0, list: [] });
      },
    },
    webContents: {
      getURL: () => currentUrl,
      isDestroyed: () => false,
      executeJavaScript: async (source, userGesture) => {
        assert.equal(userGesture, false);
        const location = new URL(currentUrl);
        return vm.runInNewContext(source, { window: pageWindow, document, location }, { timeout: 1000 });
      },
      loadURL: async (url) => { navigations.push(url); currentUrl = url; },
    },
    getObserved: () => ({ url: currentUrl, responses: options.observations || [] }),
    log: () => { throw Error('The adapter must not log credentials.'); },
  };
  return { adapter: createAdapter(context), requests, navigations, context, pageWindow };
}

test('adapter exposes only supported modes, periods, and original page file input', () => {
  const { adapter } = harness();
  assert.equal(adapter.homeUrl, HOME);
  assert.deepEqual(adapter.capabilities.passwordModes, ['random', 'custom']);
  assert.deepEqual(adapter.capabilities.expireDays, [1, 7, 30, 0]);
  assert.match(adapter.capabilities.source, /^https:|https:\/\//);
  assert.equal(adapter.uploadInputSelector(), 'input[type="file"]');
});

test('directory URL decoding preserves real paths and does not invent fs_id', async (t) => {
  const cases = [
    [HOME, '/'],
    ['https://pan.baidu.com/disk/main#/all?path=%2F', '/'],
    ['https://pan.baidu.com/disk/main#/all?path=%2FReports%2F2026', '/Reports/2026'],
    ['https://pan.baidu.com/disk/main#/index?category=all&path=%2FReports%2F2026', '/Reports/2026'],
    ['https://pan.baidu.com/disk/main#/index?category=all', '/'],
    ['https://pan.baidu.com/disk/main#/list/path=%2FReports%2F2026', '/Reports/2026'],
    ['https://pan.baidu.com/disk/main#/all?path=%252FReports', '/Reports'],
    ['https://pan.baidu.com/disk/home#list/path=%2FReports', '/Reports'],
    ['https://pan.baidu.com/disk/home#%2FReports', '/Reports'],
    ['https://pan.baidu.com/disk/main#/all?path=%2F100%2525', '/100%25'],
    ['https://pan.baidu.com/disk/main#/all?path=%2FA%2BB', '/A+B'],
    ['https://pan.baidu.com/disk/main?path=%2Fold#/all?path=%2Factive', '/active'],
  ];
  for (const [url, path] of cases) {
    await t.test(url, async () => {
      const actual = await harness({ url }).adapter.currentDirectory();
      assert.equal(actual.path, path);
      assert.equal(actual.id, path === '/' ? 'root' : path);
    });
  }
  const { adapter } = harness({
    url: 'https://pan.baidu.com/disk/main#/all?path=%2FReports',
    observations: [listObservation([row('999', '/Reports', 1)])],
  });
  assert.deepEqual(await adapter.currentDirectory(), { id: '999', path: '/Reports', name: 'Reports' });
});

test('modern and encoded directory routes preserve Chinese, spaces, and literal path characters', async (t) => {
  const paths = ['/示例/示例目录', '/示例/示例目录/ 空 格 + & # = %2F 末尾 ', '/100%25/A+B'];
  for (const path of paths) {
    const route = `/index?category=all&path=${encodeURIComponent(path)}`;
    for (const hash of [route, encodeURIComponent(route), encodeURIComponent(encodeURIComponent(route)),
      `/index?category=all&path=${encodeURIComponent(encodeURIComponent(path))}`,
      encodeURIComponent(path), encodeURIComponent(encodeURIComponent(path))]) {
      await t.test(hash, async () => {
        const { adapter } = harness({ url: `https://pan.baidu.com/disk/main#${hash}` });
        assert.deepEqual(await adapter.currentDirectory(), { id: path, path, name: path.split('/').pop() });
      });
    }
  }
});

test('all-files root URL aliases resolve to the canonical root', async () => {
  for (const hash of ['', '/', '/all', '/all/', 'list/', '/index/', '/index/?category=all',
    '/index?category=all&path=', '/all?dir=', 'path=', 'dir=%2F%2F', '%2F', '%252F']) {
    const { adapter } = harness({ url: `https://pan.baidu.com/disk/main#${hash}` });
    assert.deepEqual(await adapter.currentDirectory(), ROOT, hash);
  }
});

test('non-directory pages are not silently converted into the root directory', async () => {
  for (const url of [
    'https://pan.baidu.com/disk/main#/search',
    'https://pan.baidu.com/disk/main#/search?path=%2FReports',
    'https://pan.baidu.com/disk/main#/recent',
    'https://pan.baidu.com/disk/main#/recent?path=%2FReports',
    'https://pan.baidu.com/disk/main#/category?path=%2FReports',
    'https://pan.baidu.com/disk/main#%2Frecent',
    'https://pan.baidu.com/disk/main#%2Fsearch%3Fpath%3D%252FReports',
    'https://pan.baidu.com/disk/main#%252Findex%253Fcategory%253D3%2526path%253D%25252FReports',
    'https://pan.baidu.com/disk/main#/index?category=all&category=3&path=%2FReports',
    'https://pan.baidu.com/disk/main?category=3#/index?category=all&path=%2FReports',
    'https://pan.baidu.com/disk/main#/index?category=all&path=%2FReports&dir=%2FOther',
    'https://pan.baidu.com/disk/main#/all?path=%2FReports&path=%2FOther',
    'https://pan.baidu.com/disk/main#/index?category=3&path=%2FReports',
    'https://pan.baidu.com/disk/main#/index?category=3',
    'https://pan.baidu.com/disk/main#/all?category=3&path=%2FReports',
    'https://pan.baidu.com/disk/main#/list/path=%2FReports&category=3',
    'https://example.com/disk/main#/all?path=%2F', 'about:blank',
  ]) {
    await assert.rejects(harness({ url }).adapter.currentDirectory(), { code: 'BAIDU_PAGE_REQUIRED' });
  }
});

test('navigation snapshots require a fresh matching page list, a settled page, and the actual page URL', async () => {
  const target = { id: '/示例/示例目录', path: '/示例/示例目录' };
  const url = `https://pan.baidu.com/disk/main#/index?category=all&path=${encodeURIComponent(target.path)}`;
  const options = { url, observations: [] };
  const { adapter, context, requests } = harness(options);
  let state = { url, readyState: 'complete' };
  context.webContents.executeJavaScript = async () => state;
  const snapshot = () => adapter.navigationSnapshot(target, { since: 10 });
  const observation = (at, path = target.path, body = { errno: 0, list: [] }) => ({ ...listObservation([], path), body, at });
  const ready = async expected => assert.equal((await snapshot()).ready, expected);
  await ready(false);
  options.observations = [observation(9)];
  await ready(false);
  options.observations.push(observation(11));
  state = { url: HOME, readyState: 'complete' };
  await ready(false);
  state = { url, readyState: 'loading' };
  await ready(false);
  state = { url, readyState: 'complete' };
  context.webContents.isLoadingMainFrame = () => true;
  await ready(false);
  context.webContents.isLoadingMainFrame = () => false;
  assert.deepEqual(await snapshot(), { directory: { ...target, name: '示例目录' }, ready: true });
  options.observations.push(observation(12, '/Other'));
  await ready(false);
  options.observations.push(observation(13, target.path, { errno: -6, list: [] }));
  await ready(false);
  options.observations.push(observation(14, target.path, { errno: 0 }));
  await ready(false);
  options.observations.push(observation(15, target.path, { errno: 0, list: [row('1', '/Other/file')] }));
  await ready(false);
  options.observations.push(observation(16));
  state = { url: 'https://pan.baidu.com/disk/main#/recent', readyState: 'complete' };
  await ready(false);
  state = { url, readyState: 'complete' };
  await ready(true);
  for (const since of [undefined, -1, NaN, Infinity, '10']) {
    await assert.rejects(adapter.navigationSnapshot(target, { since }), /since/);
  }
  assert.equal(requests.length, 0);
});

test('navigation snapshots tolerate a canonical route rewrite but reject a different directory mid-read', async () => {
  const path = '/示例/示例目录';
  const legacy = `https://pan.baidu.com/disk/main#/all?path=${encodeURIComponent(path)}`;
  const modern = `https://pan.baidu.com/disk/main#/index?category=all&path=${encodeURIComponent(path)}`;
  const { adapter, context, requests } = harness({ url: legacy, observations: [{ ...listObservation([], path), at: 20 }] });
  context.webContents.executeJavaScript = async () => {
    context.webContents.getURL = () => modern;
    return { url: modern, readyState: 'complete' };
  };
  assert.equal((await adapter.navigationSnapshot({ path }, { since: 10 })).ready, true);
  context.webContents.executeJavaScript = async () => {
    context.webContents.getURL = () => HOME;
    return { url: modern, readyState: 'complete' };
  };
  assert.equal((await adapter.navigationSnapshot({ path }, { since: 10 })).ready, false);
  assert.equal(requests.length, 0);
});

test('navigation snapshots inspect the isolated document and do not fetch a substitute listing', async () => {
  const { adapter, requests } = harness({ observations: [{ ...listObservation([]), at: 20 }] });
  assert.deepEqual(await adapter.navigationSnapshot(ROOT, { since: 10 }), { directory: ROOT, ready: true });
  assert.equal(requests.length, 0);
});

test('account metadata reads the verified platform nickname without waiting for a website document',async()=>{
  const h=harness({url:'https://pan.baidu.com/login',handle:({url})=>{
    assert.equal(url.pathname,'/api/gettemplatevariable');
    assert.deepEqual(JSON.parse(url.searchParams.get('fields')),['uk','username']);
    return response({errno:0,result:{uk:'9876543210123456789',username:'实际昵称'}});
  }});
  h.context.webContents.executeJavaScript=()=>{throw new Error('Document not ready');};
  const info=await h.adapter.inspectIdentity();
  assert.equal(info.name,'实际昵称');
  assert.equal(info.remoteUserId,'9876543210123456789');
  assert.equal(h.requests.length,1);
  assert.equal((await harness({handle:()=>response({errno:-6})}).adapter.inspectIdentity()).connection,'login_required');
  await assert.rejects(harness({handle:()=>response({},429)}).adapter.inspectIdentity(),{rateLimited:true});
});

test('inspect verifies a live personal list and reads actual current-page identity', async () => {
  const { adapter, requests } = harness();
  assert.deepEqual(await adapter.inspect(), { connection: 'connected', remoteUserId: '42', name: 'Actual Test Name', directory: ROOT });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url.pathname, '/api/list');
  assert.equal(requests[0].url.searchParams.get('num'), '1');
  assert.equal(requests[0].init.credentials, 'include');
});

test('inspect reports login_required, but does not misclassify missing files or malformed success', async () => {
  for (const result of [response({ errno: -6 }), response({}, 401)]) {
    const { adapter } = harness({ handle: () => result });
    assert.deepEqual(await adapter.inspect(), { connection: 'login_required', directory: ROOT });
  }
  for (const data of [{ errno: -9 }, { list: [] }, { errno: 0 }]) {
    const { adapter, requests } = harness({ handle: () => response(data) });
    await assert.rejects(adapter.inspect());
    assert.equal(requests.length, 1);
  }
});

test('login-page inspection is backed by the current session API, not URL inference', async () => {
  for (const url of ['https://passport.baidu.com/v2/?login', 'https://pan.baidu.com/', 'https://pan.baidu.com/login']) {
    const { adapter, requests } = harness({ url, handle: () => response({ errno: -6 }) });
    assert.deepEqual(await adapter.inspect(), { connection: 'login_required', directory: ROOT });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url.hostname, 'pan.baidu.com');
  }
});

test('inspect omits unknown account identity and can obtain observed template identity', async () => {
  const plain = await harness({ locals: {} }).adapter.inspect();
  assert.equal(plain.connection, 'connected');
  assert.equal(plain.remoteUserId, undefined);
  assert.equal(plain.name, undefined);
  const { adapter } = harness({ locals: {}, observations: [
    { url: 'https://pan.baidu.com/api/gettemplatevariable', body: { errno: 0, result: { uk: '123', username: 'Old Test Name' } }, at: 1 },
    { url: 'https://pan.baidu.com/api/gettemplatevariable', body: { errno: 0, result: { uk: '456', username: 'Latest Test Name' } }, at: 2 },
  ] });
  const actual = await adapter.inspect();
  assert.equal(actual.remoteUserId, '456');
  assert.equal(actual.name, 'Latest Test Name');
});

test('list pages with num/page until the final page and deduplicates by fs_id', async () => {
  const first = Array.from({ length: 1000 }, (_, index) => row(String(index + 1000), `/file-${index}.txt`));
  const { adapter, requests } = harness({ handle: ({ url }) => response({ errno: 0, list:
    url.searchParams.get('page') === '1' ? first : [first[999], row('2000', '/last.txt')],
  }) });
  const result = await adapter.list(ROOT);
  assert.equal(result.complete, true);
  assert.equal(result.entries.length, 1001);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests.map(({ url }) => url.searchParams.get('page')), ['1', '2']);
  assert.ok(requests.every(({ url }) => url.searchParams.get('num') === '1000' && url.searchParams.get('dir') === '/'));
  assert.equal(result.entries[0].parentId, 'root');
  assert.equal(result.entries[0].modifiedAt, '2023-11-14T22:13:20.000Z');
});

test('repeated pages and contradictory has_more fail within bounded requests', async () => {
  const repeated = Array.from({ length: 1000 }, (_, index) => row(String(index + 1), `/file-${index}.txt`));
  const first = harness({ handle: () => response({ errno: 0, list: repeated }) });
  await assert.rejects(first.adapter.list(ROOT), /pagination stopped advancing/);
  assert.equal(first.requests.length, 2);
  const empty = harness({ handle: () => response({ errno: 0, list: [], has_more: 1 }) });
  await assert.rejects(empty.adapter.list(ROOT), /pagination stopped advancing/);
  assert.equal(empty.requests.length, 1);
});

test('explicit has_more continues short pages and missing/unsafe IDs never become entries', async () => {
  const { adapter, requests } = harness({ handle: ({ index }) => response({ errno: 0, list: [row(String(index + 1), `/file-${index}.txt`)], has_more: index === 0 ? 1 : 0 }) });
  assert.equal((await adapter.list(ROOT)).entries.length, 2);
  assert.equal(requests.length, 2);
  for (const id of [undefined, Number.MAX_SAFE_INTEGER + 1, 'root']) {
    await assert.rejects(harness({ handle: () => response({ errno: 0, list: [row(id, '/bad.txt')] }) }).adapter.list(ROOT), /ID/);
  }
});

test('createFolder submits isdir=1, reads page token, and requires a returned fs_id', async () => {
  const { adapter, requests } = harness({ handle: ({ url, form }) => {
    assert.equal(url.pathname, '/api/create');
    assert.equal(url.searchParams.get('bdstoken'), TOKEN);
    assert.equal(form.get('isdir'), '1');
    assert.equal(form.get('path'), '/Real Folder');
    assert.equal(form.get('rtype'), '0');
    return response({ errno: 0, ...row('301', '/Real Folder', 1) });
  } });
  const created = await adapter.createFolder(ROOT, 'Real Folder');
  assert.equal(created.id, '301');
  assert.equal(created.isDirectory, true);
  assert.equal(requests.length, 1);
  const missing = harness({ handle: () => response({ errno: 0, path: '/Folder', isdir: 1 }) });
  await assert.rejects(missing.adapter.createFolder(ROOT, 'Folder'), /ID/);
});

test('supplied directory identities reject conflicts and unsafe IDs before API calls', async () => {
  const { adapter, requests } = harness({ observations: [listObservation([row('900719925474099312345', '/示例', 1), row('42', '/file.txt')])] });
  await adapter.currentDirectory();
  for (const directory of [
    { id: 'root', path: '/示例' }, { id: '/', path: '/示例' }, { id: '0', path: '/示例' },
    { id: '5', path: '/' }, { id: '/Other', path: '/示例' }, { id: '43', path: '/示例' },
    { id: '42', path: '/Other' }, { id: Number.MAX_SAFE_INTEGER + 1, path: '/Other' },
    { id: {}, path: '/Other' }, { id: 'invented', path: '/Other' },
  ]) {
    await assert.rejects(adapter.list(directory), /ID|match/);
    await assert.rejects(adapter.createFolder(directory, 'Child'), /ID|match/);
  }
  assert.equal(requests.length, 0);
});

test('root directory ID aliases allow arbitrary siblings while a different website folder is open', async () => {
  const { adapter, requests } = harness({ url: 'https://pan.baidu.com/disk/main#/index?category=all&path=%2F示例%2F示例目录', handle: ({ url, form, index }) => {
    if (url.pathname === '/api/list') {
      assert.equal(url.searchParams.get('dir'), '/');
      return response({ errno: 0, list: [] });
    }
    assert.equal(url.pathname, '/api/create');
    return response({ errno: 0, info: row(String(300 + index), form.get('path'), 1) });
  } });
  for (const [index, id] of ['root', '/', '0', 0, undefined].entries()) {
    const root = { id, path: '//' };
    assert.deepEqual(await adapter.list(root), { entries: [], complete: true });
    const created = await adapter.createFolder(root, `任意兄弟目录 ${index}`);
    assert.equal(created.path, `/任意兄弟目录 ${index}`);
    assert.equal(created.parentId, 'root');
  }
  assert.equal(requests.length, 10);
});

test('createFolder rejects an API result for a different sibling instead of claiming creation succeeded', async () => {
  for (const info of [row('301', '/Other', 1), row('301', '/Folder', 0)]) {
    const { adapter, requests } = harness({ handle: () => response({ errno: 0, info }) });
    await assert.rejects(adapter.createFolder(ROOT, 'Folder'), /requested|directory/);
    assert.equal(requests.length, 1);
  }
});

test('folder validation and missing current token fail before mutation', async () => {
  const { adapter, requests } = harness({ locals: {} });
  await assert.rejects(adapter.createFolder(ROOT, '../bad'), /name/);
  await assert.rejects(adapter.createFolder(ROOT, 'Folder'), { code: 'BAIDU_TOKEN_REQUIRED' });
  assert.equal(requests.length, 0);
});

test('token can come from successful current-session observations or inline page scripts only', async () => {
  const observations = [{ url: 'https://pan.baidu.com/api/gettemplatevariable', body: { errno: 0, result: { bdstoken: TOKEN } }, at: 1 }];
  for (const setup of [
    { observations, locals: {} },
    { locals: {}, scripts: [{ src: '', type: 'application/json', textContent: JSON.stringify({ bdstoken: TOKEN }) }] },
    { locals: {}, scripts: [{ src: '', type: '', textContent: `window.yunData = { bdstoken: '${TOKEN}' };` }] },
  ]) {
    const { adapter } = harness({ ...setup, handle: ({ url }) => {
      assert.equal(url.searchParams.get('bdstoken'), TOKEN);
      return response({ errno: 0, ...row('302', '/Folder', 1) });
    } });
    assert.equal((await adapter.createFolder(ROOT, 'Folder')).id, '302');
  }
  const blocked = harness({ locals: {}, observations: [{ url: `https://example.com/api/list?bdstoken=${TOKEN}`, body: { errno: 0 }, at: 1 }] });
  await assert.rejects(blocked.adapter.createFolder(ROOT, 'Folder'), { code: 'BAIDU_TOKEN_REQUIRED' });
  assert.equal(blocked.requests.length, 0);
});

test('read-only locals.mset and Vue root identity containers support modern pages', async (t) => {
  const identity = { bdstoken: TOKEN, uk: '123456', username: 'Modern owner' };
  const setter = () => { throw Error('locals.mset must never be called'); };
  Object.assign(setter, identity);
  const cases = [
    { pageLocals: { mset: identity } },
    { pageLocals: { mset: setter } },
    { locals: {}, appRoot: { __vue_app__: { _instance: { setupState: { userInfo: identity } } } } },
    { locals: {}, appRoot: { __vue_app__: { _instance: { ctx: { ...identity, bdstoken: { value: TOKEN } } } } } },
    { locals: {}, appRoot: { __vue_app__: { _container: { _vnode: { component: { props: identity } } } } } },
    { locals: {}, appRoot: { __vue_app__: { config: { globalProperties: { yunData: identity } } } } },
    { locals: {}, appRoot: { __vue_app__: { _context: { config: { globalProperties: { userInfo: identity } } } } } },
    { locals: {}, appRoot: { __vue_app__: { _instance: { setupState: proxyRefs({ bdstoken: ref(TOKEN), uk: ref(identity.uk), username: ref(identity.username) }) } } } },
    { locals: {}, appRoot: { __vue_app__: { _instance: { setupState: proxyRefs({ userInfo: ref(identity) }) } } } },
  ];
  for (const [index, setup] of cases.entries()) {
    await t.test(`identity source ${index + 1}`, async () => {
      const h = harness({ ...setup, handle: ({ url }) => {
        if (url.pathname === '/api/list') return response({ errno: 0, list: [] });
        assert.equal(url.pathname, '/api/create');
        assert.equal(url.searchParams.get('bdstoken'), TOKEN);
        return response({ errno: 0, ...row('302', '/Folder', 1) });
      } });
      Object.defineProperty(h.pageWindow, 'localStorage', { get() { throw Error('Storage must not be read'); } });
      Object.defineProperty(h.pageWindow, 'sessionStorage', { get() { throw Error('Storage must not be read'); } });
      assert.deepEqual(await h.adapter.inspect(), { connection: 'connected', remoteUserId: '123456', name: 'Modern owner', directory: ROOT });
      assert.equal((await h.adapter.createFolder(ROOT, 'Folder')).id, '302');
      assert.equal(h.requests.length, 2);
    });
  }
});

test('identity fallbacks are bounded and do not invoke getters or replace known identity', async () => {
  let getterReads = 0;
  const mset = {};
  Object.defineProperty(mset, 'bdstoken', { get() { getterReads++; throw Error('Identity getters must not be invoked'); } });
  const app = { _instance: { setupState: {} } };
  app._instance.setupState.state = app._instance.setupState;
  const blocked = harness({ pageLocals: { mset }, appRoot: { __vue_app__: app } });
  await assert.rejects(blocked.adapter.createFolder(ROOT, 'Folder'), { code: 'BAIDU_TOKEN_REQUIRED' });
  assert.equal(blocked.requests.length, 0);
  assert.equal(getterReads, 0);
  const tooDeep = harness({ locals: {}, appRoot: { __vue_app__: { _instance: { setupState: { state: { state: { state: { bdstoken: TOKEN } } } } } } } });
  await assert.rejects(tooDeep.adapter.createFolder(ROOT, 'Folder'), { code: 'BAIDU_TOKEN_REQUIRED' });
  assert.equal(tooDeep.requests.length, 0);
  const known = harness({ appRoot: { __vue_app__: { _instance: { setupState: { uk: '99', username: 'Other', bdstoken: 'x'.repeat(32) } } } } });
  assert.equal((await known.adapter.inspect()).remoteUserId, '42');
  assert.equal((await known.adapter.inspect()).name, 'Actual Test Name');
});

test('inspect caches the newest valid observed template token after observations roll over', async () => {
  const options = { locals: {}, observations: [
    { url: 'https://pan.baidu.com/api/gettemplatevariable', body: { errno: 0, result: { uk: '123', bdstoken: 'x'.repeat(32) } } },
    { url: 'https://pan.baidu.com/api/gettemplatevariable', body: JSON.stringify({ errno: 0, result: { uk: '456', bdstoken: TOKEN } }) },
  ], handle: ({ url, form }) => {
    if (url.pathname === '/api/list') return response({ errno: 0, list: [] });
    assert.equal(url.searchParams.get('bdstoken'), TOKEN);
    if (url.pathname === '/api/create') return response({ errno: 0, ...row('302', '/Folder', 1) });
    assert.equal(url.pathname, '/share/set');
    return response({ errno: 0, shareid: '7002', shorturl: 'https://pan.baidu.com/s/observedToken', pwd: form.get('pwd') });
  } };
  const { adapter, requests, context } = harness(options);
  assert.equal((await adapter.inspect()).remoteUserId, '456');
  options.observations = [];
  assert.equal((await adapter.createFolder(ROOT, 'Folder')).id, '302');
  assert.equal((await adapter.createShare(entry(), OPTIONS)).remoteShareId, '7002');
  assert.equal(requests.length, 3);
  context.webContents.executeJavaScript = async () => ({ url: 'https://attacker.example/', selected: [] });
  await assert.rejects(adapter.createFolder(ROOT, 'Blocked'), { code: 'BAIDU_LOGIN_REQUIRED' });
  assert.equal(requests.length, 3);
});

test('cached template tokens are isolated per adapter and cleared by live authentication failures', async () => {
  for (const status of [200, 401]) {
    const options = { locals: {}, observations: [
      { url: 'https://pan.baidu.com/api/gettemplatevariable', body: { errno: 0, result: { uk: '123', bdstoken: TOKEN } } },
    ], handle: ({ url }) => url.pathname === '/api/list' ? response({ errno: 0, list: [] }) : response({ errno: -6 }, status) };
    const { adapter, requests } = harness(options);
    await adapter.inspect();
    options.observations = [];
    const isolated = harness({ locals: {} });
    await assert.rejects(isolated.adapter.createFolder(ROOT, 'Folder'), { code: 'BAIDU_TOKEN_REQUIRED' });
    assert.equal(isolated.requests.length, 0);
    await assert.rejects(adapter.createFolder(ROOT, 'Folder'), { code: 'BAIDU_LOGIN_REQUIRED' });
    assert.equal(requests.length, 2);
    await assert.rejects(adapter.createFolder(ROOT, 'Folder'), { code: 'BAIDU_TOKEN_REQUIRED' });
    assert.equal(requests.length, 2);
  }
});

test('inspect never caches failed, foreign, or malformed observed template tokens', async () => {
  for (const observation of [
    { url: 'https://attacker.example/api/gettemplatevariable', body: { errno: 0, result: { bdstoken: TOKEN } } },
    { url: 'https://pan.baidu.com/api/gettemplatevariable', body: { errno: -6, result: { bdstoken: TOKEN } } },
    { url: 'https://pan.baidu.com/api/gettemplatevariable', body: { errno: 0, result: { bdstoken: 'bad token' } } },
  ]) {
    const options = { locals: {}, observations: [observation] };
    const { adapter, requests } = harness(options);
    await adapter.inspect();
    options.observations = [];
    const before = requests.length;
    await assert.rejects(adapter.createFolder(ROOT, 'Folder'), { code: 'BAIDU_TOKEN_REQUIRED' });
    assert.equal(requests.length, before);
  }
});

test('legacy selection maps only the selected fs_id, never the directory or all entries', async () => {
  const { adapter, requests } = harness({
    selected: [{ fs_id: '1001' }],
    observations: [listObservation([row('1001', '/selected.txt'), row('1002', '/other.txt'), row('1003', '/Folder', 1)])],
  });
  const selected = await adapter.selection();
  assert.deepEqual(selected.map(({ id }) => id), ['1001']);
  assert.equal(requests.length, 0);
});

test('DOM selected rows use observed fs_id rather than row index', async () => {
  const selectedRow = {
    closest() { return this; },
    getClientRects: () => [{}],
    getAttribute: (key) => ({ 'data-fsid': '1001', 'data-id': '0' })[key] || null,
  };
  const { adapter } = harness({ rows: [selectedRow], observations: [listObservation([row('1001', '/selected.txt'), row('1002', '/other.txt')])] });
  assert.equal((await adapter.selection())[0].id, '1001');
});

test('modern Vue rows resolve file IDs through bounded Vue 3 and Vue 2 parents', async (t) => {
  for (const version of [3, 2]) {
    const limit = version === 3 ? 6 : 4;
    for (const state of version === 3 ? ['props', 'setupState', 'ctx'] : ['$props', '$data', '_setupState', 'ctx']) {
      for (const key of ['file', 'row', 'item', 'data', 'fileInfo', 'meta']) {
        await t.test(`Vue ${version} ${state}.${key} at parent ${limit}`, async () => {
          let component = { [state]: { [key]: { fs_id: '1001' } } };
          for (let depth = 0; depth < limit; depth++) component = { [version === 3 ? 'parent' : '$parent']: component };
          const selectedRow = {
            getClientRects: () => [{}], getAttribute: () => null, closest() { return this; },
            [version === 3 ? '__vueParentComponent' : '__vue__']: component,
          };
          const h = harness({ rows: [selectedRow], observations: [listObservation([row('1001', '/selected.txt')])] });
          assert.deepEqual((await h.adapter.selection()).map(({ id }) => id), ['1001']);
          assert.equal(h.requests.length, 0);
        });
      }
    }
    let component = { [version === 3 ? 'props' : '$props']: { file: { fs_id: '1001' } } };
    for (let depth = 0; depth <= limit; depth++) component = { [version === 3 ? 'parent' : '$parent']: component };
    const tooDeep = { getClientRects: () => [{}], getAttribute: () => null, closest() { return this; }, [version === 3 ? '__vueParentComponent' : '__vue__']: component };
    await assert.rejects(harness({ rows: [tooDeep] }).adapter.selection(), /no readable fs_id/);
  }
});

test('modern selected row and checkbox selectors map only real Baidu file IDs', async (t) => {
  const cases = [
    ['.wp-s-pan-table__body-row.selected', '.wp-s-pan-table__body-row'],
    ['.wp-s-pan-table__body-row.is-selected', '.wp-s-pan-table__body-row'],
    ['.wp-s-table-skin-hoc__tr.selected', '.wp-s-table-skin-hoc__tr'],
    ['.wp-s-file-grid-list__item.is-selected', '.wp-s-file-grid-list__item'],
    ['.u-checkbox.is-checked', '.wp-s-pan-table__body-row', true],
    ['.u-checkbox__input:checked', '.wp-s-file-grid-list__item', true],
  ];
  for (const [activeSelector, rowSelector, checkbox] of cases) {
    await t.test(activeSelector, async () => {
      const selectedRow = {
        closest(selector) { assert.ok(selector.split(',').map(value => value.trim()).includes(rowSelector)); return this; },
        getClientRects: () => [{}], getAttribute: key => key === 'data-fsid' ? '1001' : null,
      };
      const element = checkbox ? { closest: selectedRow.closest.bind(selectedRow) } : selectedRow;
      const h = harness({
        document: { querySelectorAll: selector => selector.split(',').map(value => value.trim()).includes(activeSelector) ? [element] : [] },
        observations: [listObservation([row('1001', '/selected.txt'), row('1002', '/unselected.txt')])],
      });
      assert.deepEqual((await h.adapter.selection()).map(({ id }) => id), ['1001']);
      assert.equal(h.requests.length, 0);
    });
  }
});

test('nested Vue metadata never authorizes ambiguous or incomplete selected rows', async () => {
  const selectedRow = {
    getClientRects: () => [{}], getAttribute: key => key === 'data-fsid' ? '1002' : null, closest() { return this; },
    __vueParentComponent: { parent: { setupState: { fileInfo: { fs_id: '1001' } } } },
  };
  const h = harness({ rows: [selectedRow], observations: [listObservation([row('1001', '/selected.txt'), row('1002', '/other.txt')])] });
  await assert.rejects(h.adapter.selection(), /could not be mapped/);
  const unreadable = { ...selectedRow, getAttribute: () => null, __vueParentComponent: {} };
  const partial = harness({ rows: [{ ...selectedRow, getAttribute: () => null }, unreadable], observations: [listObservation([row('1001', '/selected.txt')])] });
  await assert.rejects(partial.adapter.selection(), /no readable fs_id/);
  assert.equal(partial.requests.length, 0);
});

test('selection can resolve current rows through live list, and missing/partial rows fail', async () => {
  const live = harness({ selected: [{ fs_id: '1001' }], handle: () => response({ errno: 0, list: [row('1001', '/selected.txt'), row('1002', '/other.txt')] }) });
  assert.deepEqual((await live.adapter.selection()).map(({ id }) => id), ['1001']);
  assert.equal(live.requests.length, 1);
  for (const selected of [[], [{}], [{ fs_id: '9999' }], [{ fs_id: '1001' }, { fs_id: '9999' }], [{ fs_id: '1001' }, { fs_id: '1001' }]]) {
    const missing = harness({ selected, observations: [listObservation([row('1001', '/selected.txt')])] });
    await assert.rejects(missing.adapter.selection());
    assert.ok(missing.requests.length <= 1);
  }
});

test('share sends only the selected ID and exact requested custom code and period', async () => {
  const { adapter, requests } = harness({ handle: ({ url, form }) => {
    assert.equal(url.pathname, '/share/set');
    assert.equal(url.searchParams.get('bdstoken'), TOKEN);
    assert.equal(form.get('fid_list'), '[1001]');
    assert.equal(form.get('pwd'), 'a1b2');
    assert.equal(form.get('schannel'), '4');
    assert.equal(form.get('period'), '7');
    return response({ errno: 0, shareid: '7001', link: 'https://pan.baidu.com/s/1offline-test?pwd=a1b2', ctime: 1700000000 });
  } });
  assert.deepEqual(await adapter.createShare(entry(), OPTIONS), {
    remoteShareId: '7001', url: 'https://pan.baidu.com/s/1offline-test?pwd=a1b2', code: 'a1b2', expiresAt: '2023-11-21T22:13:20.000Z',
  });
  assert.equal(requests.length, 1);
});

test('share accepts shorturl only with official HTTPS share paths and unchanged options', async () => {
  for (const shorturl of ['https://pan.baidu.com/s/shortToken?pwd=a1b2', 'https://yun.baidu.com/share/init?surl=shortToken']) {
    const h = harness({ handle: () => response({ errno: 0, shareid: '7005', shorturl, pwd: 'a1b2', period: 7 }) });
    assert.equal((await h.adapter.createShare(entry(), OPTIONS)).url, shorturl);
    assert.equal(h.requests.length, 1);
  }
  for (const shorturl of [
    'http://pan.baidu.com/s/token', 'https://attacker.example/s/token',
    'https://pan.baidu.com.attacker.example/s/token', 'https://pan.baidu.com:8443/s/token',
    'https://user:secret@pan.baidu.com/s/token', 'https://yun.baidu.com/file/download',
    'https://pan.baidu.com/share/init', 'https://pan.baidu.com/s/token?pwd=zzzz',
  ]) {
    const h = harness({ handle: () => response({ errno: 0, shareid: '7005', shorturl }) });
    await assert.rejects(h.adapter.createShare(entry(), OPTIONS));
    assert.equal(h.requests.length, 1);
  }
  const primary = 'https://pan.baidu.com/s/primary';
  const h = harness({ handle: () => response({ errno: 0, shareid: '7005', link: primary, shorturl: 'https://attacker.example/s/token' }) });
  assert.equal((await h.adapter.createShare(entry(), OPTIONS)).url, primary);
});

test('random share uses exactly four lowercase letters/digits and permanent has no expiry', async () => {
  let submitted;
  const { adapter } = harness({ handle: ({ form }) => {
    submitted = form.get('pwd');
    assert.match(submitted, /^[a-z0-9]{4}$/);
    return response({ errno: 0, shareid: '7002', link: 'https://pan.baidu.com/s/1offline-test', pwd: submitted, period: 0 });
  } });
  const result = await adapter.createShare(entry(), { ...OPTIONS, passwordMode: 'random', expireDays: 0 });
  assert.equal(result.code, submitted);
  assert.equal(result.expiresAt, undefined);
});

test('invalid share options and cross-account entries are refused without an API call', async () => {
  const { adapter, requests } = harness();
  for (const options of [
    { ...OPTIONS, passwordMode: 'none' }, { ...OPTIONS, password: 'AB12' },
    { ...OPTIONS, password: 'a1234' }, { ...OPTIONS, expireDays: 2 },
    { ...OPTIONS, expireDays: '7' },
  ]) await assert.rejects(adapter.createShare(entry(), options));
  await assert.rejects(adapter.createShare({ ...entry(), accountId: 'another-account' }, OPTIONS));
  await assert.rejects(adapter.createShare({ ...entry(), id: 'root', path: '/' }, OPTIONS));
  assert.equal(requests.length, 0);
});

test('share rejects API errors, missing IDs, external URLs, code changes, and period changes without retries', async () => {
  const valid = { errno: 0, shareid: '7003', link: 'https://pan.baidu.com/s/1offline-test' };
  for (const data of [
    { errno: -12 }, { ...valid, shareid: undefined }, { ...valid, link: 'https://example.com/s/1offline-test' },
    { ...valid, link: 'https://pan.baidu.com/file/download' }, { ...valid, pwd: 'zzzz' },
    { ...valid, link: `${valid.link}?pwd=zzzz` }, { ...valid, schannel: 0 },
    { ...valid, period: 1 }, { ...valid, expire_time: 0 },
  ]) {
    const { adapter, requests } = harness({ handle: () => response(data) });
    await assert.rejects(adapter.createShare(entry(), OPTIONS));
    assert.equal(requests.length, 1);
  }
});

test('server expiry is retained, and long string fs_id values stay precise on the wire', async () => {
  const { adapter } = harness({ handle: ({ form }) => {
    assert.equal(form.get('fid_list'), '[9007199254740993123]');
    return response({ errno: 0, shareid: '7004', link: 'https://pan.baidu.com/s/1offline-test', expire_time: 1800000000 });
  } });
  const result = await adapter.createShare(entry('9007199254740993123'), OPTIONS);
  assert.equal(result.expiresAt, '2027-01-15T08:00:00.000Z');
});

test('HTML, HTTP errors, and network failures do not report success or leak request tokens', async () => {
  for (const handle of [
    () => new Response('<html>verification</html>', { status: 200 }),
    () => response({}, 403),
    () => { throw Error(`private URL https://pan.baidu.com/api/list?bdstoken=${TOKEN}`); },
  ]) {
    const { adapter, requests } = harness({ handle });
    await assert.rejects(adapter.list(ROOT), (error) => !error.message.includes(TOKEN));
    assert.equal(requests.length, 1);
  }
});

test('locate navigates the embedded official page to the real parent directory', async () => {
  const { adapter, navigations } = harness();
  await adapter.locate(entry('1001', '/A+B/selected.txt'));
  assert.deepEqual(navigations, ['https://pan.baidu.com/disk/main#/index?category=all&path=%2FA%2BB']);
  await assert.rejects(adapter.locate({ ...entry(), accountId: 'another-account' }));
  assert.equal(navigations.length, 1);
});

test('HTTP 429 and every verification/frequency errno are flagged without leaking credentials', async (t) => {
  const limited = error => {
    assert.equal(error.code, 'BAIDU_RATE_LIMITED');
    assert.equal(error.rateLimited, true);
    assert.match(error.message, /verification|limiting/);
    assert.ok(!error.message.includes(TOKEN));
    assert.ok(!error.message.includes('private-secret'));
    return true;
  };
  const http = harness({ handle: () => new Response(`private-secret ${TOKEN}`, { status: 429 }) });
  await assert.rejects(http.adapter.quota(), limited);
  assert.equal(http.requests.length, 1);
  for (const errno of [-62, 110, 133, 31066, 31024, 9013]) {
    for (const value of [errno, String(errno)]) {
      await t.test(`errno ${JSON.stringify(value)}`, async () => {
        const h = harness({ handle: () => response({ errno: value, errmsg: `private-secret ${TOKEN}` }) });
        await assert.rejects(h.adapter.list(ROOT), limited);
        assert.equal(h.requests.length, 1);
      });
    }
    const httpError = harness({ handle: () => response({ error_code: errno }, 403) });
    await assert.rejects(httpError.adapter.quota(), limited);
    const nested = harness({ handle: () => response({ errno: 0, info: [{ errno }] }) });
    await assert.rejects(nested.adapter.remove([entry()]), limited);
  }
  const ordinary = harness({ handle: () => response({ errno: -9 }) });
  await assert.rejects(ordinary.adapter.quota(), error => error.code === 'BAIDU_API_ERROR' && error.rateLimited === undefined);
});

test('quota requests both checks and returns numeric usage with a current timestamp', async () => {
  for (const values of [{ used: '123', total: '4096' }, { used: 0, total: 0 }]) {
    const { adapter, requests } = harness({ handle: () => response({ errno: 0, ...values }) });
    const actual = await adapter.quota();
    assert.equal(actual.used, Number(values.used));
    assert.equal(actual.total, Number(values.total));
    assert.equal(new Date(actual.updatedAt).toISOString(), actual.updatedAt);
    assert.ok(Math.abs(Date.parse(actual.updatedAt) - Date.now()) < 5000);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url.pathname, '/api/quota');
    assert.equal(requests[0].url.searchParams.get('checkfree'), '1');
    assert.equal(requests[0].url.searchParams.get('checkexpire'), '1');
    assert.equal(requests[0].init.method, 'GET');
    assert.equal(requests[0].init.credentials, 'include');
  }
});

test('quota rejects missing, negative, non-finite, and coercible non-number values', async () => {
  for (const key of ['used', 'total']) {
    for (const value of [undefined, null, -1, '-1', 'Infinity', Infinity, NaN, '', ' ', true, [], {}]) {
      const { adapter, requests } = harness({ handle: () => response({ errno: 0, used: 1, total: 2, [key]: value }) });
      await assert.rejects(adapter.quota(), /quota/);
      assert.equal(requests.length, 1);
    }
  }
});

test('search parses mixed parents with path parentIds and deduplicates real IDs', async () => {
  const rows = [row('10', '/Reports', 1), row('1001', '/Reports/a.txt'), row('1002', '/Other//b.txt'), row('1001', '/Reports/a.txt'), row('1003', '/root.txt')];
  const { adapter, requests } = harness({ handle: () => response({ errno: 0, list: rows, has_more: '1' }) });
  const result = await adapter.search('  quarterly report  ');
  assert.equal(result.complete, false);
  assert.deepEqual(result.entries.map(({ id, parentId, name, path, isDirectory }) => ({ id, parentId, name, path, isDirectory })), [
    { id: '10', parentId: '/', name: 'Reports', path: '/Reports', isDirectory: true },
    { id: '1001', parentId: '/Reports', name: 'a.txt', path: '/Reports/a.txt', isDirectory: false },
    { id: '1002', parentId: '/Other', name: 'b.txt', path: '/Other/b.txt', isDirectory: false },
    { id: '1003', parentId: '/', name: 'root.txt', path: '/root.txt', isDirectory: false },
  ]);
  assert.ok(result.entries.every(item => item.provider === 'baidu' && item.accountId === ACCOUNT.id && item.modifiedAt === '2023-11-14T22:13:20.000Z'));
  assert.equal(result.entries[1].size, 12);
  assert.equal(requests[0].url.pathname, '/api/search');
  assert.equal(requests[0].url.searchParams.get('key'), 'quarterly report');
  assert.equal(requests[0].url.searchParams.get('recursion'), '1');
  assert.equal(requests[0].url.searchParams.get('page'), '1');
  assert.equal(requests[0].url.searchParams.get('num'), '100');
});

test('search clamps integer limits and recognizes all has_more encodings', async () => {
  for (const [limit, expected] of [[undefined, 100], [0, 1], [-10, 1], [0.9, 1], [12.9, 12], ['20.8', 20], [200, 200], [999, 200], [Infinity, 200], [-Infinity, 1], [NaN, 100], ['invalid', 100]]) {
    const { adapter, requests } = harness();
    assert.deepEqual(await adapter.search('x', { limit }), { entries: [], complete: true });
    assert.equal(requests[0].url.searchParams.get('num'), String(expected));
  }
  for (const has_more of [true, 1, '1', false, 0, '0', undefined]) {
    const { adapter } = harness({ handle: () => response({ errno: 0, list: [], has_more }) });
    assert.equal((await adapter.search('x')).complete, ![true, 1, '1'].includes(has_more));
  }
  assert.equal((await harness().adapter.search(` ${'x'.repeat(200)} `)).complete, true);
});

test('search validates queries before fetching and rejects malformed result metadata', async () => {
  const { adapter, requests } = harness();
  for (const query of [undefined, null, 123, '', '  ', 'x'.repeat(201)]) await assert.rejects(adapter.search(query), /query/);
  assert.equal(requests.length, 0);
  for (const data of [
    { errno: 0 }, { errno: 0, list: {} },
    ...[row(undefined, '/bad.txt'), row(Number.MAX_SAFE_INTEGER + 1, '/bad.txt'), row('1', '/A/../bad.txt'), row('1', '/'),
      { ...row('1', '/bad.txt'), isdir: 3 }, { ...row('1', '/bad.txt'), server_filename: 'other.txt' }, { ...row('1', '/bad.txt'), size: -1 }]
      .map(item => ({ errno: 0, list: [item] })),
  ]) await assert.rejects(harness({ handle: () => response(data) }).adapter.search('x'));
});

test('rename uses synchronous filemanager and returns verified remote metadata', async () => {
  for (const path of ['/old.txt', '/Reports/old.txt']) {
    const renamedPath = path.replace('old.txt', 'new.txt');
    const { adapter, requests } = harness({ handle: ({ url, init, form }) => {
      assert.equal(url.pathname, '/api/filemanager');
      assert.equal(url.searchParams.get('opera'), 'rename');
      assert.equal(url.searchParams.get('async'), '0');
      assert.equal(url.searchParams.get('onnest'), 'fail');
      assert.equal(url.searchParams.get('bdstoken'), TOKEN);
      assert.equal(init.method, 'POST');
      assert.equal(init.redirect, 'error');
      assert.equal(init.headers.Origin, 'https://pan.baidu.com');
      assert.deepEqual(JSON.parse(form.get('filelist')), [{ path, newname: 'new.txt' }]);
      return response({ errno: 0, info: [row('1001', renamedPath)] });
    } });
    const renamed = await adapter.rename(entry('1001', path), '  new.txt  ');
    assert.equal(renamed.id, '1001');
    assert.equal(renamed.name, 'new.txt');
    assert.equal(renamed.path, renamedPath);
    assert.equal(renamed.parentId, path === '/old.txt' ? 'root' : '/Reports');
    assert.equal(renamed.accountId, ACCOUNT.id);
    assert.equal(renamed.modifiedAt, '2023-11-14T22:13:20.000Z');
    assert.equal(requests.length, 1);
  }
});

test('rename confirms minimal info and unexpected async tasks through parent listings', async () => {
  for (const taskid of [undefined, '9901']) {
    let lists = 0;
    const { adapter, requests } = harness({ handle: ({ url }) => {
      if (url.pathname === '/api/filemanager') return response({ errno: 0, taskid, info: [{ path: '/Parent/old.txt', errno: 0 }] });
      assert.equal(url.pathname, '/api/list');
      assert.equal(url.searchParams.get('dir'), '/Parent');
      lists += 1;
      return response({ errno: 0, list: [row('1001', lists === 1 ? '/Parent/old.txt' : '/Parent/new.txt')], has_more: 0 });
    } });
    const renamed = await adapter.rename(entry('1001', '/Parent/old.txt'), 'new.txt');
    assert.equal(renamed.path, '/Parent/new.txt');
    assert.equal(lists, 2);
    assert.equal(requests.length, 3);
  }
});

test('rename validation rejects invalid names, foreign entries, root, and missing token before mutation', async () => {
  const { adapter, requests } = harness({ locals: {} });
  for (const name of [undefined, null, '', ' ', '.', '..', ' . ', '../x', 'x/y', 'x\\y', 'x:y', 'x*y', 'x?y', 'x"y', 'x<y', 'x>y', 'x|y', 'x\x00y', 'x\x1fy', 'x'.repeat(256)]) {
    await assert.rejects(adapter.rename(entry(), name), /name/);
  }
  for (const item of [{ ...entry(), provider: 'other' }, { ...entry(), accountId: 'other' }, entry('1001', '/'), entry('root', '/')]) {
    await assert.rejects(adapter.rename(item, 'new.txt'));
  }
  await assert.rejects(adapter.rename(entry(), 'new.txt'), { code: 'BAIDU_TOKEN_REQUIRED' });
  assert.equal(requests.length, 0);
  const valid = harness({ handle: () => response({ errno: 0, info: row('1001', `/${'x'.repeat(255)}`) }) });
  assert.equal((await valid.adapter.rename(entry(), 'x'.repeat(255))).name.length, 255);
});

test('rename never returns invented metadata or a different file with the requested name', async () => {
  for (const info of [row('1001', '/Other/new.txt'), row('1002', '/new.txt'), row('1001', '/wrong.txt')]) {
    const { adapter, requests } = harness({ handle: () => response({ errno: 0, info: [info] }) });
    await assert.rejects(adapter.rename(entry(), 'new.txt'));
    assert.equal(requests.length, 1);
  }
  const pending = harness({ handle: ({ url }) => response(url.pathname === '/api/filemanager'
    ? { errno: 0, taskid: '9901' } : { errno: 0, list: [row('1002', '/new.txt')] }) });
  await assert.rejects(pending.adapter.rename(entry(), 'new.txt'), /could not be confirmed/);
  assert.equal(pending.requests.length, 4);
});

test('move and remove send exact synchronous payloads for owned entries', async () => {
  const items = [entry('1001', '/Source/first.txt'), { ...entry('1002', '/Source/Folder'), isDirectory: true }];
  for (const operation of ['move', 'delete']) {
    const { adapter, requests } = harness({ handle: ({ url, init, form }) => {
      assert.equal(url.pathname, '/api/filemanager');
      assert.equal(url.searchParams.get('opera'), operation);
      assert.equal(url.searchParams.get('async'), '0');
      assert.equal(url.searchParams.get('onnest'), 'fail');
      assert.equal(url.searchParams.get('bdstoken'), TOKEN);
      assert.equal(init.method, 'POST');
      assert.deepEqual(JSON.parse(form.get('filelist')), operation === 'move'
        ? [{ path: '/Source/first.txt', dest: '/Destination', newname: 'first.txt' }, { path: '/Source/Folder', dest: '/Destination', newname: 'Folder' }]
        : ['/Source/first.txt', '/Source/Folder']);
      return response({ errno: 0, info: [{ errno: 0 }, { error_code: '0' }] });
    } });
    assert.deepEqual(operation === 'move' ? await adapter.move(items, TARGET) : await adapter.remove(items), operation === 'move' ? { moved: 2 } : { removed: 2 });
    assert.equal(requests.length, 1);
  }
});

test('move and remove enforce batch size, ownership, valid paths, and root rejection', async () => {
  for (const operation of ['move', 'remove']) {
    const { adapter, requests } = harness();
    const invoke = items => operation === 'move' ? adapter.move(items, TARGET) : adapter.remove(items);
    for (const items of [
      undefined, null, {}, [], new Array(1), [entry(), , entry('1002', '/other.txt')],
      Array.from({ length: 201 }, (_, index) => entry(String(index + 1), `/file-${index}`)),
      [entry(), { ...entry('1002'), accountId: 'other' }], [{ ...entry(), provider: 'other' }],
      [entry('1', '/')], [entry('root', '/')], [entry('1', '//')], [entry('1', '/A/../file')], [entry('bad', '/file')],
      [entry(), entry()], [entry('1', '/same'), entry('2', '/same')],
    ]) await assert.rejects(invoke(items));
    assert.equal(requests.length, 0);
    const largest = Array.from({ length: 200 }, (_, index) => entry(String(index + 1), `/file-${index}`));
    assert.deepEqual(await invoke(largest), operation === 'move' ? { moved: 200 } : { removed: 200 });
    assert.equal(requests.length, 1);
    const missing = harness({ locals: {} });
    await assert.rejects(operation === 'move' ? missing.adapter.move([entry()], TARGET) : missing.adapter.remove([entry()]), { code: 'BAIDU_TOKEN_REQUIRED' });
    assert.equal(missing.requests.length, 0);
  }
});

test('move rejects itself and all descendants but allows similarly prefixed siblings and root targets', async () => {
  const folder = { ...entry('1001', '/Folder'), isDirectory: true };
  const { adapter, requests } = harness();
  for (const path of ['/Folder', '/Folder/', '/Folder/child', '/Folder//child/deeper']) {
    await assert.rejects(adapter.move([folder], { path }), /itself|descendant/);
  }
  for (const target of [null, {}, { path: '/A/../B' }, { id: 'root', path: '/Destination' }]) await assert.rejects(adapter.move([folder], target));
  assert.equal(requests.length, 0);
  assert.deepEqual(await adapter.move([folder], { path: '/Folder2' }), { moved: 1 });
  assert.deepEqual(await adapter.move([entry('1002', '/Source/file.txt')], ROOT), { moved: 1 });
  assert.equal(requests.length, 2);
});

test('filemanager nested errors, malformed details, and async-only move/delete do not claim success', async () => {
  for (const operation of ['rename', 'move', 'remove']) {
    for (const data of [{ errno: -9 }, { errno: 0, info: [{ errno: -9 }] }, { errno: 0, info: ['{"errno":-9}'] }, { errno: 0, info: [null] }]) {
      const { adapter, requests } = harness({ handle: () => response(data) });
      await assert.rejects(operation === 'rename' ? adapter.rename(entry(), 'new.txt') : operation === 'move' ? adapter.move([entry()], TARGET) : adapter.remove([entry()]));
      assert.equal(requests.length, 1);
    }
  }
  for (const operation of ['move', 'remove']) {
    const { adapter, requests } = harness({ handle: () => response({ errno: 0, taskid: '9901' }) });
    await assert.rejects(operation === 'move' ? adapter.move([entry()], TARGET) : adapter.remove([entry()]), /completion could not be confirmed/);
    assert.equal(requests.length, 1);
  }
});

test('filemanager login errors and HTTP 401 rate limits clear cached tokens', async () => {
  for (const [result, expectedCode] of [
    [{ errno: 0, info: [{ errno: -6 }] }, 'BAIDU_LOGIN_REQUIRED'],
    [{ errno: 0, info: ['{"errno":-6}'] }, 'BAIDU_LOGIN_REQUIRED'],
    [{ errno: 110 }, 'BAIDU_RATE_LIMITED'],
  ]) {
    const options = { locals: {}, observations: [
      { url: 'https://pan.baidu.com/api/gettemplatevariable', body: { errno: 0, result: { uk: '42', bdstoken: TOKEN } } },
    ], handle: ({ url }) => url.pathname === '/api/list' ? response({ errno: 0, list: [] }) : response(result, expectedCode === 'BAIDU_RATE_LIMITED' ? 401 : 200) };
    const { adapter, requests } = harness(options);
    await adapter.inspect();
    options.observations = [];
    await assert.rejects(adapter.remove([entry()]), { code: expectedCode });
    await assert.rejects(adapter.remove([entry()]), { code: 'BAIDU_TOKEN_REQUIRED' });
    assert.equal(requests.length, 2);
  }
});

test('owner stats use only /share/record, batch ids, true zero, no guessed counts and no share-page traffic', async () => {
  const {adapter,requests}=harness({handle:({url})=>{
    assert.equal(url.pathname,'/share/record');
    const list=url.searchParams.get('page')==='1' ? [
      {shareId:102,dCnt:'0',tCnt:5,vCnt:24}, {shareId:101, dCnt:8},
      {shareId:103,dCnt:false,tCnt:'',vCnt:-1},
    ] : [{shareid:'9876543210123456789',dCnt:1,tCnt:null}];
    return response({errno:0,nextpage:1,list});
  }});
  assert.deepEqual(await adapter.shareStats(['102','103','9876543210123456789']),[
    {remoteShareId:'102',downloads:0,saves:5,views:24},{remoteShareId:'9876543210123456789',downloads:1},
  ]);
  assert.equal(requests.length,2);
  await assert.rejects(harness({handle:()=>response({errno:0},429)}).adapter.shareStats(['1']),{rateLimited:true});
});

test('checkShare uses matched own-share records for live, expired, and revoked status', async (t) => {
  const past = Math.floor(Date.now() / 1000) - 60;
  const future = past + 86400;
  for (const [fields, expected] of [
    [{ status: 0, expiredType: 0, expiredTime: past, passwd: 'a1b2', typical: 1 }, 'active'],
    [{ status: '0', expiredType: '1', expiredTime: String(future), passwd: '', typical: 0 }, 'active'],
    [{ status: 0, expiredType: 1, expiredTime: past }, 'expired'],
    [{ status: 1, expiredType: 1, expiredTime: past }, 'expired'],
    [{ status: 1, expiredType: 0, expiredTime: 0 }, 'revoked'],
    [{ status: 9 }, 'expired'], [{ status: -1 }, 'revoked'],
  ]) {
    await t.test(`${JSON.stringify(fields)} -> ${expected}`, async () => {
      const { adapter, requests } = harness({ handle: ({ url }) => {
        assert.equal(url.pathname, '/share/record');
        assert.equal(url.searchParams.get('page'), '1');
        assert.equal(url.searchParams.get('num'), '100');
        assert.equal(url.searchParams.get('order'), 'ctime');
        assert.equal(url.searchParams.get('desc'), '1');
        assert.equal(url.searchParams.get('channel'), 'chunlei');
        return response({ errno: 0, list: [{ shareid: 7001, ...fields }] });
      } });
      const actual = await adapter.checkShare(SHARE);
      assert.equal(actual.status, expected);
      assert.ok(Math.abs(Date.parse(actual.checkedAt) - Date.now()) < 5000);
      assert.equal(actual.reason, undefined);
      assert.equal(requests.length, 1);
    });
  }
});

test('checkShare matches shareId, shortlink, and link records without requiring code equality', async () => {
  for (const record of [{ shareId: '7001' }, { shareid: 'other', shortlink: '/s/1offline-test' }, { shareid: 'other', link: 'https://yun.baidu.com/s/1offline-test?pwd=a1b2' }]) {
    const { adapter, requests } = harness({ handle: () => response({ errno: 0, list: [{ ...record, status: 0, passwd: 'a1b2', typical: 1 }] }) });
    assert.equal((await adapter.checkShare({ ...SHARE, code: 'zzzz' })).status, 'active');
    assert.equal(requests.length, 1);
  }
});

test('checkShare falls back to a real share page when the record is absent or unavailable', async () => {
  for (const recordData of [{ errno: 0, list: [] }, { errno: 0, list: [{ shareid: '9999', status: 1 }] }, { errno: 0 }, { errno: -9 }]) {
    const { adapter, requests } = harness({ handle: ({ url, init }) => {
      if (url.pathname === '/share/record') return response(recordData);
      assert.equal(url.href, SHARE.url);
      assert.equal(init.method, 'GET');
      assert.equal(init.redirect, 'follow');
      assert.equal(init.credentials, 'include');
      assert.ok(init.signal instanceof AbortSignal);
      return shareResponse('<html>\u8bf7\u8f93\u5165\u63d0\u53d6\u7801</html>');
    } });
    assert.equal((await adapter.checkShare(SHARE)).status, 'active');
    assert.equal(requests.length, 2);
  }
  const direct = harness({ handle: () => shareResponse('<script>var yunData = {};</script>') });
  assert.equal((await direct.adapter.checkShare({ ...SHARE, remoteShareId: undefined })).status, 'active');
  assert.equal(direct.requests.length, 1);
  assert.equal(direct.requests[0].url.pathname, '/s/1offline-test');
});

test('checkShare recognizes all official HTML and JSON status markers with invalidation taking priority', async (t) => {
  const cases = [
    ['\u5df2\u8fc7\u671f', 'expired'], ['\u5206\u4eab\u7684\u6587\u4ef6\u5df2\u8fc7\u671f', 'expired'], ['{"errno":-12}', 'expired'], ['{"errno": 115}', 'expired'],
    ['\u5df2\u88ab\u53d6\u6d88', 'revoked'], ['\u5df2\u88ab\u5220\u9664', 'revoked'], ['\u9875\u9762\u4e0d\u5b58\u5728', 'revoked'],
    ['\u5206\u4eab\u7684\u6587\u4ef6\u5df2\u7ecf\u88ab\u53d6\u6d88', 'revoked'], ['\u60a8\u8bbf\u95ee\u7684\u9875\u9762\u4e0d\u5b58\u5728', 'revoked'],
    ['{"errno":-7}', 'revoked'], ['{"errno":-9}', 'revoked'], ['{"errno":145}', 'revoked'],
    ['\u8bf7\u8f93\u5165\u63d0\u53d6\u7801', 'active'], ['share/init', 'active'], ['yunData', 'active'], ['\u63d0\u53d6\u6587\u4ef6', 'active'], ['\u4fdd\u5b58\u5230\u7f51\u76d8', 'active'],
    ['yunData \u5df2\u8fc7\u671f', 'expired'], ['share/init \u5df2\u88ab\u53d6\u6d88', 'revoked'],
    ['unrecognized verification page', 'unknown'], ['{"errno":-120}', 'unknown'], ['{"errno":1450}', 'unknown'],
  ];
  for (const [text, expected] of cases) {
    await t.test(`${expected}: ${JSON.stringify(text)}`, async () => {
      const { adapter } = harness({ handle: () => shareResponse(text) });
      const result = await adapter.checkShare({ ...SHARE, remoteShareId: undefined });
      assert.equal(result.status, expected);
      assert.ok(Number.isFinite(Date.parse(result.checkedAt)));
      if (expected === 'unknown') assert.match(result.reason, /recognized/);
    });
  }
  for (const status of [404, 410]) {
    const revoked = harness({ handle: () => shareResponse('\u9875\u9762\u4e0d\u5b58\u5728', { status }) });
    assert.equal((await revoked.adapter.checkShare({ ...SHARE, remoteShareId: undefined })).status, 'revoked');
    const unconfirmed = harness({ handle: () => shareResponse('yunData', { status }) });
    assert.equal((await unconfirmed.adapter.checkShare({ ...SHARE, remoteShareId: undefined })).status, 'unknown');
  }
});

test('checkShare does not trust malformed record status, password, typical, or expiry fields', async () => {
  for (const fields of [{ status: 2 }, { status: true }, { passwd: 'not-a-code' }, { typical: 99 }, { expiredType: 'bad' }, { expiredTime: -1 }]) {
    const { adapter, requests } = harness({ handle: ({ url }) => url.pathname === '/share/record'
      ? response({ errno: 0, list: [{ shareid: '7001', status: 0, ...fields }] }) : shareResponse('unrecognized response') });
    assert.equal((await adapter.checkShare(SHARE)).status, 'unknown');
    assert.equal(requests.length, 2);
  }
});

test('checkShare rejects foreign shares and non-official or non-share URLs without fetching', async () => {
  const { adapter, requests } = harness();
  for (const share of [
    null, { ...SHARE, provider: 'other' }, { ...SHARE, accountId: 'other' }, { ...SHARE, remoteShareId: 'bad' },
    ...['http://pan.baidu.com/s/token', 'https://attacker.example/s/token', 'https://pan.baidu.com.attacker.example/s/token',
      'https://pan.baidu.com:8443/s/token', 'https://user:secret@pan.baidu.com/s/token', 'https://pan.baidu.com/disk/main',
      'https://pan.baidu.com/share/init', 'https://pan.baidu.com/s/token/extra'].map(url => ({ ...SHARE, url })),
  ]) await assert.rejects(adapter.checkShare(share));
  assert.equal(requests.length, 0);
});

test('checkShare validates final redirect hosts and never leaks page or network secrets', async () => {
  for (const url of ['https://attacker.example/s/token', 'https://pan.baidu.com.attacker.example/s/token', 'http://pan.baidu.com/s/token', 'https://user:secret@pan.baidu.com/s/token', 'https://yun.baidu.com:8443/s/token', '']) {
    const { adapter } = harness({ handle: () => shareResponse('yunData', { url, redirected: true }) });
    await assert.rejects(adapter.checkShare({ ...SHARE, remoteShareId: undefined }), /official share hosts/);
  }
  const official = harness({ handle: () => shareResponse('share/init', { url: 'https://yun.baidu.com/share/init?surl=offline-test', redirected: true }) });
  assert.equal((await official.adapter.checkShare({ ...SHARE, remoteShareId: undefined })).status, 'active');
  for (const handle of [
    () => { throw Error(`private ${TOKEN}`); },
    () => { throw new DOMException(`private ${TOKEN}`, 'TimeoutError'); },
    () => shareResponse(`private ${TOKEN}`, { status: 503 }),
    () => ({ ok: true, status: 200, text: async () => { throw Error(`private ${TOKEN}`); } }),
  ]) await assert.rejects(harness({ handle }).adapter.checkShare({ ...SHARE, remoteShareId: undefined }), error => !error.message.includes(TOKEN));
});

test('checkShare propagates login and rate limits instead of claiming status or bypassing them', async () => {
  for (const [data, code] of [[{ errno: -6 }, 'BAIDU_LOGIN_REQUIRED'], [{ errno: 110 }, 'BAIDU_RATE_LIMITED']]) {
    const { adapter, requests } = harness({ handle: () => response(data) });
    await assert.rejects(adapter.checkShare(SHARE), { code });
    assert.equal(requests.length, 1);
  }
  for (const handle of [() => shareResponse('private', { status: 429 }), () => shareResponse('{"errno":133}')]) {
    await assert.rejects(harness({ handle }).adapter.checkShare({ ...SHARE, remoteShareId: undefined }), { code: 'BAIDU_RATE_LIMITED', rateLimited: true });
  }
});

test('transferShare verifies codes, preserves real IDs and verification keys, and confirms extra.list', async () => {
  const randsk = 'offline%key+/=';
  const fsids = ['9007199254740993123', '2002'];
  let submissions = 0;
  const { adapter, requests } = harness({ handle: ({ url, init, form }) => {
    assert.equal(url.hostname, 'pan.baidu.com');
    assert.equal(init.credentials, 'include');
    assert.equal(init.redirect, 'error');
    if (url.pathname === '/share/verify') {
      assert.equal(url.searchParams.get('surl'), 'offline-test');
      assert.equal(url.searchParams.get('bdstoken'), TOKEN);
      assert.equal(url.searchParams.get('web'), '1');
      assert.equal(url.searchParams.get('clienttype'), '0');
      assert.equal(init.method, 'POST');
      assert.equal(init.headers.Referer, 'https://pan.baidu.com/share/init?surl=offline-test');
      assert.equal(form.get('pwd'), 'a1b2');
      assert.equal(form.get('vcode'), '');
      assert.equal(form.get('vcode_str'), '');
      return response({ errno: 0, randsk });
    }
    if (url.pathname === '/share/list') {
      assert.equal(init.method, 'GET');
      assert.equal(url.searchParams.get('shorturl'), 'offline-test');
      assert.equal(url.searchParams.get('root'), '1');
      assert.equal(url.searchParams.get('sekey'), randsk);
      return response({ errno: 0, shareid: '9007199254740993124', uk: '9007199254740993125', list: [{ fs_id: fsids[0] }, { fs_id: fsids[1] }, { fs_id: fsids[0] }] });
    }
    if (url.pathname === '/api/list') {
      assert.equal(url.searchParams.get('dir'), TARGET.path);
      return response({ errno: 0, list: [row('1000', '/Destination/old.txt')] });
    }
    assert.equal(url.pathname, '/share/transfer');
    assert.equal(submissions, 1);
    assert.equal(url.searchParams.get('shareid'), '9007199254740993124');
    assert.equal(url.searchParams.get('from'), '9007199254740993125');
    assert.equal(url.searchParams.get('ondup'), 'newcopy');
    assert.equal(url.searchParams.get('async'), '1');
    assert.equal(url.searchParams.get('bdstoken'), TOKEN);
    assert.equal(url.searchParams.get('channel'), 'chunlei');
    assert.equal(url.searchParams.get('sekey'), randsk);
    assert.equal(init.method, 'POST');
    assert.deepEqual(JSON.parse(form.get('fsidlist')), fsids);
    assert.equal(form.get('path'), TARGET.path);
    return response({ errno: 0, extra: { list: [row('3001', '/Destination/new.txt'), row('3002', '/Destination/Folder', 1)] } });
  } });
  const result = await adapter.transferShare({ url: SHARE.url, code: 'A1B2', target: TARGET, onSubmitting: async () => {
    await Promise.resolve();
    assert.deepEqual(requests.map(({ url }) => url.pathname), ['/share/verify', '/share/list', '/api/list']);
    submissions++;
  } });
  assert.deepEqual(result.entries.map(({ id, path, parentId, isDirectory }) => ({ id, path, parentId, isDirectory })), [
    { id: '3001', path: '/Destination/new.txt', parentId: '8001', isDirectory: false },
    { id: '3002', path: '/Destination/Folder', parentId: '8001', isDirectory: true },
  ]);
  assert.deepEqual(requests.map(({ url }) => url.pathname), ['/share/verify', '/share/list', '/api/list', '/share/transfer']);
});

test('transferShare without a code accepts supported URLs and ignores unrelated new siblings', async () => {
  for (const [url, surl] of [
    [SHARE.url, 'offline-test'], ['https://yun.baidu.com/s/1offline-test', 'offline-test'],
    ['https://pan.baidu.com/s/offline-test/', 'offline-test'], ['https://pan.baidu.com/share/init?surl=1offline-test', '1offline-test'],
  ]) {
    let lists = 0;
    const { adapter, requests } = harness({ handle: ({ url, form }) => {
      if (url.pathname === '/share/list') {
        assert.equal(url.searchParams.get('shorturl'), surl);
        assert.equal(url.searchParams.get('sekey'), null);
        return response({ errno: 0, shareid: 7001, uk: 42, list: [row(2001, '/new.txt')] });
      }
      if (url.pathname === '/api/list') {
        lists += 1;
        assert.equal(url.searchParams.get('dir'), '/');
        return response({ errno: 0, list: [row('1000', '/old.txt'), ...(lists > 1 ? [row('4000', '/private.txt'), row('3001', '/new.txt')] : [])] });
      }
      assert.equal(url.pathname, '/share/transfer');
      assert.deepEqual(JSON.parse(form.get('fsidlist')), ['2001']);
      assert.equal(form.get('path'), '/');
      return response({ errno: 0 });
    } });
    const result = await adapter.transferShare({ url, target: ROOT });
    assert.deepEqual(result.entries.map(item => item.id), ['3001']);
    assert.equal(result.entries[0].parentId, 'root');
    assert.deepEqual(requests.map(({ url }) => url.pathname), ['/share/list', '/api/list', '/share/transfer', '/api/list']);
  }
});

test('transferShare uses IDs even with incomplete returned rows and otherwise requires one new match per source', async () => {
  const source = row('2001', '/report.txt');
  const folder = row('2002', '/Folder', 1);
  const old = row('1000', '/report.txt');
  const copy = row('3001', '/report(1).txt');
  const savedFolder = row('3002', '/Folder', 1);
  const sibling = row('4000', '/private.txt');
  for (const { sources, saved, added, expected } of [
    { sources: [{ fs_id: '2001' }], saved: [{ fs_id: '3001' }], added: [sibling, copy], expected: ['3001'] },
    { sources: [source, folder], added: [savedFolder, sibling, copy], expected: ['3001', '3002'] },
    { sources: [source, folder], saved: [copy], added: [copy, savedFolder] },
    { sources: [source], saved: [{ fs_id: '9999' }], added: [copy] },
    { sources: [{ fs_id: '2001' }], added: [sibling] },
    { sources: [source, folder], added: [copy, sibling] },
    { sources: [folder], added: [row('3002', '/Folder')] },
    { sources: [source], added: [copy, row('3003', '/report(2).txt')] },
  ]) {
    let lists = 0;
    const { adapter, requests } = harness({ handle: ({ url }) => {
      if (url.pathname === '/share/list') return response({ errno: 0, shareid: 7001, uk: 42, list: sources });
      if (url.pathname === '/share/transfer') return response({ errno: 0, extra: { list: saved } });
      return response({ errno: 0, list: lists++ ? [old, ...added] : [old] });
    } });
    const result = adapter.transferShare({ url: SHARE.url, target: ROOT });
    if (expected) assert.deepEqual((await result).entries.map(item => item.id), expected);
    else await assert.rejects(result, /transfer could not be confirmed/);
    assert.equal(requests.filter(({ url }) => url.pathname === '/share/transfer').length, 1);
  }
});

test('transferShare waits boundedly for async results and never fabricates entries on accepted tasks', async () => {
  for (const completed of [true, false]) {
    let lists = 0;
    const { adapter, requests } = harness({ handle: ({ url }) => {
      if (url.pathname === '/share/list') return response({ errno: 0, shareid: '7001', uk: '42', list: [row('2001', '/new.txt')] });
      if (url.pathname === '/share/transfer') return response({ errno: 0, taskid: '9901', extra: { list: [{ from: '/new.txt', to: '/Destination/new.txt' }] } });
      assert.equal(url.pathname, '/api/list');
      lists += 1;
      return response({ errno: 0, list: completed && lists >= 3 ? [row('3001', '/Destination/new.txt')] : [] });
    } });
    if (completed) {
      assert.deepEqual((await adapter.transferShare({ url: SHARE.url, target: TARGET })).entries.map(item => item.id), ['3001']);
      assert.equal(lists, 3);
    } else {
      await assert.rejects(adapter.transferShare({ url: SHARE.url, target: TARGET }), /transfer could not be confirmed/);
      assert.equal(lists, 4);
    }
    assert.equal(requests.filter(({ url }) => url.pathname === '/share/transfer').length, 1);
  }
});

test('transferShare rejects invalid URLs, codes, targets, and missing live tokens before networking', async () => {
  const { adapter, requests } = harness({ locals: {} });
  for (const value of [undefined, null, 'not-options', []]) {
    await assert.rejects(adapter.transferShare(value), { code: 'BAIDU_ERROR' });
  }
  for (const url of [
    undefined, 'http://pan.baidu.com/s/token', 'https://attacker.example/s/token', 'https://pan.baidu.com.attacker.example/s/token',
    'https://user:secret@pan.baidu.com/s/token', 'https://pan.baidu.com:8443/s/token', 'https://pan.baidu.com/share/init',
    'https://pan.baidu.com/disk/main', 'https://yun.baidu.com/share/init?surl=token', 'https://pan.baidu.com/share/link?shareid=7001', 'https://pan.baidu.com/s/1',
  ]) await assert.rejects(adapter.transferShare({ url, target: TARGET }));
  for (const code of [null, 1234, 'abc', 'abcde', 'a b2', 'a!b2', ' a1b2 ']) {
    await assert.rejects(adapter.transferShare({ url: SHARE.url, code, target: TARGET }), /code/);
  }
  for (const target of [null, {}, { path: 'relative' }, { path: '/A/../B' }, { id: 'root', path: '/Destination' }]) {
    await assert.rejects(adapter.transferShare({ url: SHARE.url, target }));
  }
  await assert.rejects(adapter.transferShare({ url: SHARE.url, target: TARGET }), { code: 'BAIDU_TOKEN_REQUIRED' });
  assert.equal(requests.length, 0);
});

test('transferShare propagates an async checkpoint rejection after reads and before the write', async () => {
  const cancelled = new Error('cancelled');
  const { adapter, requests } = harness({ handle: ({ url }) => response(url.pathname === '/share/list'
    ? { errno: 0, shareid: 7001, uk: 42, list: [row('2001', '/new.txt')] } : { errno: 0, list: [] }) });
  await assert.rejects(adapter.transferShare({ url: SHARE.url, code: 'a1b2', target: TARGET, onSubmitting: async () => {
    await Promise.resolve();
    throw cancelled;
  } }), error => error === cancelled);
  assert.deepEqual(requests.map(({ url }) => url.pathname), ['/share/verify', '/share/list', '/api/list']);
});

test('transferShare fails verification before fetching metadata and never leaks verification secrets', async () => {
  let submitted = false;
  const onSubmitting = () => { submitted = true; };
  for (const data of [{ errno: -9 }, { errno: 110 }, { errno: 0, randsk: 123 }, { errno: 0, randsk: '\x00secret' }]) {
    const { adapter, requests } = harness({ handle: () => response({ ...data, errmsg: `private ${TOKEN} a1b2` }) });
    await assert.rejects(adapter.transferShare({ url: SHARE.url, code: 'a1b2', target: TARGET, onSubmitting }), error => !error.message.includes(TOKEN) && !error.message.includes('a1b2'));
    assert.equal(submitted, false);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url.pathname, '/share/verify');
  }
  const noKey = harness({ handle: ({ url }) => {
    if (url.pathname === '/share/verify') return response({ errno: 0 });
    if (url.pathname === '/share/list') return response({ errno: 0, shareid: '7001', uk: '42', list: [{ fs_id: '2001' }] });
    if (url.pathname === '/api/list') return response({ errno: 0, list: [] });
    return response({ errno: 0, extra: { list: [row('3001', '/Destination/new.txt')] } });
  } });
  assert.equal((await noKey.adapter.transferShare({ url: SHARE.url, code: 'a1b2', target: TARGET })).entries[0].id, '3001');
});

test('transferShare rejects missing, unsafe, empty, and incomplete metadata without inventing IDs', async () => {
  const valid = { errno: 0, shareid: '7001', uk: '42', list: [{ fs_id: '2001' }] };
  let submitted = false;
  const onSubmitting = () => { submitted = true; };
  for (const data of [
    { ...valid, shareid: undefined }, { ...valid, uk: undefined }, { ...valid, shareid: 'bad' }, { ...valid, uk: Number.MAX_SAFE_INTEGER + 1 },
    { ...valid, list: [{}] }, { ...valid, list: [{ fs_id: Number.MAX_SAFE_INTEGER + 1 }] }, { ...valid, list: [] },
    { ...valid, list: undefined }, { ...valid, list: {} }, { ...valid, has_more: '1' }, { errno: -9 },
    { ...valid, total: '2', has_more: 0 }, { ...valid, page: 2 },
    { ...valid, list: Array.from({ length: 100 }, (_, i) => ({ fs_id: i + 1 })) },
  ]) {
    const { adapter, requests } = harness({ handle: () => response(data) });
    await assert.rejects(adapter.transferShare({ url: SHARE.url, target: TARGET, onSubmitting }));
    assert.equal(submitted, false);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url.pathname, '/share/list');
  }
});

test('transferShare does not mutate after a failed before-list and rejects transfer errors or invalid result entries', async () => {
  for (const result of [
    { errno: -9 }, { errno: 31024 }, { errno: 0, extra: { list: [row('3001', '/Other/new.txt')] } },
    { errno: 0, extra: { list: [row('1000', '/Destination/old.txt')] } },
    { errno: 0, extra: { list: [{ ...row('3001', '/Destination/new.txt'), size: -1 }] } },
  ]) {
    const { adapter, requests } = harness({ handle: ({ url }) => {
      if (url.pathname === '/share/list') return response({ errno: 0, shareid: '7001', uk: '42', list: [{ fs_id: '2001' }] });
      if (url.pathname === '/api/list') return response({ errno: 0, list: [row('1000', '/Destination/old.txt')] });
      return response(result);
    } });
    await assert.rejects(adapter.transferShare({ url: SHARE.url, target: TARGET }));
    assert.equal(requests.length, 3);
  }
  const beforeFailure = harness({ handle: ({ url }) => response(url.pathname === '/share/list'
    ? { errno: 0, shareid: '7001', uk: '42', list: [{ fs_id: '2001' }] } : { errno: -9 }) });
  let submitted = false;
  await assert.rejects(beforeFailure.adapter.transferShare({ url: SHARE.url, target: TARGET, onSubmitting: () => { submitted = true; } }));
  assert.equal(submitted, false);
  assert.deepEqual(beforeFailure.requests.map(({ url }) => url.pathname), ['/share/list', '/api/list']);
});
