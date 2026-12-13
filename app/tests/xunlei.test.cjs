'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { createAdapter, FEATURES } = require('../electron/providers/xunlei.cjs');

const HOME = 'https://pan.xunlei.com/';
const ROOT = { id: 'root', path: '/', name: '/' };
const ACCOUNT = { id: 'xunlei-test', provider: 'xunlei' };
const BUILD = '7b66fe42-1660924';
const plain = value => JSON.parse(JSON.stringify(value));
function file(id = 'file-real-id', name = 'actual.txt', parent = '', folder = false, extra = {}) {
  return {
    id, name, parent_id: parent, kind: folder ? 'drive#folder' : 'drive#file',
    size: folder ? '0' : '123', trashed: false, space: '',
    modified_time: '2025-04-01T12:34:56.000+08:00', ...extra,
  };
}
function entry(id = 'file-real-id', extra = {}) {
  return { id, provider: 'xunlei', accountId: ACCOUNT.id, parentId: 'root', name: 'actual.txt', path: '/actual.txt', isDirectory: false, size: 123, ...extra };
}

// Runs the actual serialized page code against a Webpack 4 registration fixture.
// Assertions therefore cover transport selection, projections and failure handling,
// rather than returning a pre-normalized adapter result from executeJavaScript.
function fixture(handler, config = {}) {
  let url = config.url || HOME;
  let destroyed = false;
  const calls = [];
  const scripts = [];
  const projections = [];
  const navigations = [];
  let forbiddenReads = 0;
  const forbidden = () => { forbiddenReads++; throw Error('Credential access is forbidden in this fixture'); };
  const drive = { parentId: '', curFilter: 'done', selFileIds: [], ...config.drive };
  const state = { drive };
  Object.defineProperty(state, 'users', { get: forbidden });
  const location = {};
  for (const key of ['href', 'origin', 'pathname']) Object.defineProperty(location, key, { get: () => key === 'href' ? url : new URL(url)[key] });
  const route = async (kind, endpoint, params, options) => {
    const call = { kind, endpoint, params: params === undefined ? undefined : plain(params), options };
    calls.push(call);
    if (handler) return handler(call, calls.length);
    if (kind === 'identity') return { sub: 'demo-user-42', id: 'demo-user-42', name: 'Fixture nickname' };
    if (endpoint === 'files') return { files: [], next_page_token: '' };
    throw new Error('Unexpected website request');
  };
  const client = {
    f: (endpoint, params, options) => route('drive', endpoint, params, options),
    g: (endpoint, params, options) => route('gateway', endpoint, params, options),
  };
  const modules = {
    2: client,
    75: { b: () => route('identity', '/v1/user/me') },
  };
  const factories = {};
  const cache = {};
  const requireClient = id => {
    if (modules[id]) return modules[id];
    if (cache[id]) return cache[id].exports;
    const module = { exports: {} };
    cache[id] = module;
    factories[id](module, module.exports, requireClient);
    return module.exports;
  };
  requireClient.p = `//static-pan.xunlei.com/prod/${config.build || BUILD}/`;
  requireClient.m = factories;
  requireClient.c = cache;
  const window = {
    $nuxt: { $store: { state } },
    webpackJsonp: {
      push(chunk) {
        Object.assign(factories, chunk[1]);
        for (const [id] of chunk[2]) requireClient(id);
      },
    },
  };
  for (const key of ['localStorage', 'sessionStorage']) Object.defineProperty(window, key, { get: forbidden });
  const document = {};
  Object.defineProperty(document, 'cookie', { get: forbidden });
  const sandbox = vm.createContext({ window, document, location, AbortController, setTimeout, clearTimeout });
  const adapter = createAdapter({
    account: ACCOUNT,
    session: { fetch: forbidden, cookies: { get: forbidden } },
    webContents: {
      getURL: () => url,
      isDestroyed: () => destroyed,
      executeJavaScript: async (script, gesture) => {
        assert.equal(gesture, false);
        scripts.push(script);
        const result = await vm.runInContext(script, sandbox, { timeout: 1000 });
        projections.push(result);
        return result;
      },
      loadURL: async href => { navigations.push(href); url = href; },
    },
    getObserved: () => ({ url, responses: config.responses || [] }),
    log: forbidden,
  });
  return {
    adapter, calls, scripts, projections, drive, navigations, modules,
    setUrl: value => { url = value; },
    destroy: () => { destroyed = true; },
    forbiddenReads: () => forbiddenReads,
    registeredKeys: () => [...Object.keys(factories), ...Object.keys(cache), ...Object.getOwnPropertyNames(window).filter(key => key.startsWith('workbench_'))],
  };
}

async function fastTimers(t, operation) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let settled;
  operation().then(value => { settled = { value }; }, error => { settled = { error }; });
  for (let attempt = 0; !settled && attempt < 100; attempt++) {
    await new Promise(setImmediate);
    t.mock.timers.tick(501);
  }
  assert.ok(settled, 'Bounded task polling did not finish');
  if (settled.error) throw settled.error;
  return settled.value;
}

test('exports pre-page feature flags and root navigation contract', () => {
  const f = fixture();
  assert.deepEqual(Object.keys(require('../electron/providers/xunlei.cjs')), ['createAdapter', 'FEATURES']);
  assert.equal(f.adapter.features, FEATURES);
  assert.equal(Object.isFrozen(FEATURES), true);
  assert.deepEqual(FEATURES, {
    list: true, search: true, createFolder: true, rename: true, move: true, remove: true,
    upload: true, share: true, transfer: true, shareStats: true,
  });
  assert.deepEqual(f.adapter.rootDirectory, ROOT);
  assert.equal(f.adapter.homeUrl, HOME);
  const root = new URL(f.adapter.directoryUrl(ROOT));
  assert.equal(root.origin, 'https://pan.xunlei.com');
  assert.equal(root.searchParams.get('path'), '/');
  assert.equal(root.searchParams.get('filter'), 'done');
  const nested = new URL(f.adapter.directoryUrl({ id: 'folder-exact', path: '/Ancestor/A & 中文', name: 'A & 中文' }));
  assert.deepEqual(JSON.parse(nested.searchParams.get('search')), { id: 'folder-exact', name: 'A & 中文' });
  assert.equal(f.calls.length, 0);
});

test('identity uses the real SSO profile shape, nickname and a fresh drive access probe', async () => {
  const f = fixture();
  assert.deepEqual(await f.adapter.inspectIdentity(), { connection: 'connected', remoteUserId: 'demo-user-42', name: 'Fixture nickname' });
  assert.deepEqual(f.calls.map(call => call.endpoint), ['/v1/user/me', 'files']);
  assert.equal(f.calls[1].params.parent_id, '');
  assert.equal(f.calls[1].params.limit, 1);
  assert.equal(f.calls[1].options.retry, 0);
  assert.equal(f.calls[1].options.signal instanceof AbortSignal, true);
  assert.deepEqual(f.registeredKeys(), []);
  assert.equal(f.forbiddenReads(), 0);
});

test('inspect adds current directory while keeping unknown identities unknown', async () => {
  const f = fixture();
  assert.deepEqual(await f.adapter.inspect(), { connection: 'connected', remoteUserId: 'demo-user-42', name: 'Fixture nickname', directory: ROOT });
  const noId = fixture(({ kind }) => kind === 'identity' ? { name: 'Nickname only' } : { files: [] });
  assert.deepEqual(await noId.adapter.inspectIdentity(), { connection: 'unknown', name: 'Nickname only' });
  const conflict = fixture(() => ({ sub: 'one', id: 'two', name: 'Conflicting account' }));
  await assert.rejects(conflict.adapter.inspectIdentity(), /conflicting account identity/);
  assert.equal(conflict.calls.length, 1);
});

test('quota reads exact numeric bytes from official about.quota and validates missing or unsafe values', async () => {
  const f = fixture(({ endpoint, params }) => {
    assert.equal(endpoint, 'about');
    assert.deepEqual(params, { space: '' });
    return { quota: { usage: '460098314240', limit: '2199023255552' }, headers: 'must not escape' };
  });
  const quota = await f.adapter.quota();
  assert.equal(quota.used, 460098314240);
  assert.equal(quota.total, 2199023255552);
  assert.ok(Number.isFinite(Date.parse(quota.updatedAt)));
  for (const invalid of [null, false, '', '-1', '9007199254740993', undefined]) {
    const bad = fixture(() => ({ quota: { usage: invalid, limit: '100' } }));
    await assert.rejects(bad.adapter.quota(), /quota.usage or quota.limit/);
  }
});

test('real root parent_id is empty on the wire and root in normalized file entries', async () => {
  const f = fixture(({ endpoint, params }) => {
    assert.equal(endpoint, 'files');
    assert.deepEqual(params, {
      parent_id: '', space: '', limit: 100, page_token: '',
      filters: { phase: { eq: 'PHASE_TYPE_COMPLETE' }, trashed: { eq: false } },
      with_audit: true, thumbnail_size: 'SIZE_SMALL',
    });
    return { files: [file('exact-26-character-id-12345', '中文.txt')], next_page_token: '' };
  });
  assert.deepEqual(await f.adapter.list(ROOT), {
    complete: true,
    entries: [{ id: 'exact-26-character-id-12345', provider: 'xunlei', accountId: ACCOUNT.id, parentId: 'root', name: '中文.txt', path: '/中文.txt', size: 123, isDirectory: false, modifiedAt: '2025-04-01T04:34:56.000Z' }],
  });
});

test('cursor pagination follows all pages, even short or empty intermediate pages', async () => {
  const pages = new Map([
    ['', { files: [file('a')], next_page_token: 'cursor-2' }],
    ['cursor-2', { files: [], next_page_token: 'cursor-3' }],
    ['cursor-3', { files: [file('b')], next_page_token: '' }],
  ]);
  const f = fixture(({ params }) => pages.get(params.page_token));
  const result = await f.adapter.list(ROOT);
  assert.equal(result.complete, true);
  assert.deepEqual(result.entries.map(entry => entry.id), ['a', 'b']);
  assert.equal(f.calls.length, 3);
});

test('repeated cursors, duplicate ids and maximum page count cannot claim complete listings', async () => {
  const repeat = fixture(() => ({ files: [file('a')], next_page_token: 'same' }));
  assert.equal((await repeat.adapter.list(ROOT)).complete, false);
  assert.equal(repeat.calls.length, 2);
  const duplicate = fixture(({ params }) => ({ files: [file('a')], next_page_token: params.page_token ? '' : 'next' }));
  assert.equal((await duplicate.adapter.list(ROOT)).complete, false);
  const capped = fixture((_, count) => ({ files: [file(`id-${count}`)], next_page_token: `next-${count}` }));
  assert.equal((await capped.adapter.list(ROOT)).complete, false);
  assert.equal(capped.calls.length, 200);
});

test('live-probe SAFE entry does not break identity/list and cannot be used as an ordinary directory', async () => {
  const safe = file('safe-id', 'Protected', '', true, { space: 'SPACE_SAFE', folder_type: 'SAFE' });
  const f = fixture(({ kind }) => kind === 'identity' ? { sub: 'demo-user-42', name: 'Account' } : { files: [safe, file('normal')] });
  assert.equal((await f.adapter.inspectIdentity()).connection, 'connected');
  const result = await f.adapter.list(ROOT);
  assert.equal(result.complete, true,'A protected namespace is outside the complete ordinary personal-drive listing');
  assert.deepEqual(result.entries.map(entry => entry.id), ['normal']);
  const protectedDirectory = fixture(() => safe, { drive: { parentId: 'safe-id' } });
  await assert.rejects(protectedDirectory.adapter.currentDirectory(), /outside the personal drive/);
});

test('malformed, rounded, foreign-parent and trashed entries are real errors', async () => {
  for (const extra of [
    { id: 9007199254740992 }, { id: '' }, { parent_id: 'different' }, { name: '../escape' },
    { size: null }, { size: false }, { size: '9007199254740993' }, { kind: 'unknown' },
    { trashed: true }, { space: 'foreign-device-id' },
  ]) {
    const f = fixture(() => ({ files: [file('real', 'actual.txt', '', false, extra)] }));
    await assert.rejects(f.adapter.list(ROOT), { code: 'XUNLEI_INVALID_RESPONSE' });
  }
  for (const response of [{}, { files: null }, { files: [], next_page_token: false }]) {
    const f = fixture(() => response);
    await assert.rejects(f.adapter.list(ROOT), { code: 'XUNLEI_INVALID_RESPONSE' });
  }
});

test('current directory follows confirmed remote ancestry without flattening a nested path', async () => {
  const f = fixture(({ endpoint }) => {
    if (endpoint === 'files/child-id') return file('child-id', 'Leaf', 'parent-id', true);
    if (endpoint === 'files/parent-id') return file('parent-id', 'Parent', '', true);
    throw Error('Unexpected request');
  }, { drive: { parentId: 'child-id' } });
  assert.deepEqual(await f.adapter.currentDirectory(), { id: 'child-id', path: '/Parent/Leaf', name: 'Leaf' });
  assert.deepEqual(f.calls.map(call => call.endpoint), ['files/child-id', 'files/parent-id']);
  const cyclic = fixture(({ endpoint }) => file(endpoint.slice('files/'.length), 'Loop', 'loop', true), { drive: { parentId: 'loop' } });
  await assert.rejects(cyclic.adapter.currentDirectory(), { code: 'XUNLEI_DIRECTORY_UNAVAILABLE' });
});

test('page routes, filters and pending directory navigation cannot be mistaken for a personal directory', async () => {
  for (const config of [
    { url: `${HOME}?filter=trash` }, { drive: { curFilter: 'video' } },
    { url: `${HOME}?filter=done&search=%7B%22id%22%3A%22pending%22%7D` },
    { drive: { parentId: '0' } },
  ]) {
    const f = fixture(undefined, config);
    await assert.rejects(f.adapter.currentDirectory(), { code: 'XUNLEI_DIRECTORY_UNAVAILABLE' });
    assert.equal(f.calls.length, 0);
  }
});

test('a settled nested route may retain its official search query; upload waits for its fresh directory response',async()=>{
  const query=encodeURIComponent(JSON.stringify({id:'folder-exact',name:'Folder'}));
  const observations=[{url:'https://api-pan.xunlei.com/drive/v1/files?parent_id=folder-exact',at:99,body:{files:[]}}];
  const f=fixture(()=>file('folder-exact','Folder','',true),{url:HOME+'?filter=done&search='+query,drive:{parentId:'folder-exact'},responses:observations});
  const target={id:'folder-exact',name:'Folder',path:'/Folder'};
  assert.equal((await f.adapter.navigationSnapshot(target,{since:100})).ready,false);
  observations[0].at=101;
  assert.equal((await f.adapter.navigationSnapshot(target,{since:100})).ready,true);
  assert.deepEqual(await f.adapter.currentDirectory(),target);
  assert.ok(f.calls.every(call=>call.endpoint==='files/folder-exact'));
});

test('foreign origins, share routes, closed pages and unsupported bundle versions fail before authenticated calls', async () => {
  for (const url of ['https://attacker.example/', 'https://pan.xunlei.com.evil.example/', 'https://pan.xunlei.com/s/share', 'https://user:pass@pan.xunlei.com/']) {
    const f = fixture(undefined, { url });
    await assert.rejects(f.adapter.quota(), { code: 'XUNLEI_PAGE_REQUIRED' });
    assert.equal(f.scripts.length, 0);
  }
  const closed = fixture(); closed.destroy();
  await assert.rejects(closed.adapter.quota(), { code: 'XUNLEI_PAGE_REQUIRED' });
  const newer = fixture(undefined, { build: 'unsupported-build' });
  await assert.rejects(newer.adapter.quota(), { code: 'XUNLEI_CLIENT_UNAVAILABLE' });
  assert.equal(newer.calls.length, 0);
  assert.deepEqual(newer.registeredKeys(), []);
});

test('login and verification errors preserve actionable flags, while arbitrary remote errors remain private', async () => {
  const noLogin = fixture(() => { throw { error: 'unauthenticated', error_code: 16, access_token: 'private' }; });
  assert.deepEqual(await noLogin.adapter.inspectIdentity(), { connection: 'login_required' });
  const expiredProbe = fixture(({ kind }) => kind === 'identity' ? { sub: 'demo-user-42' } : { error_code: 4122, error: 'unauthenticated' });
  assert.deepEqual(await expiredProbe.adapter.inspectIdentity(), { connection: 'login_required' });
  const verification = fixture(() => { throw { error: 'captcha_required', error_code: 9, error_description: 'secret must not escape' }; });
  await assert.rejects(verification.adapter.list(ROOT), error => error.rateLimited && error.code === 'XUNLEI_VERIFICATION_REQUIRED' && !error.message.includes('secret'));
  const denied = fixture(() => { throw { error: 'permission_denied', error_code: 7, headers: { Authorization: 'secret' }, error_description: 'cookie=private' }; });
  await assert.rejects(denied.adapter.quota(), error => error.code === 'XUNLEI_API_ERROR' && !JSON.stringify(error).includes('private') && !error.message.includes('secret'));
});

test('only projected business fields cross from page code; no credential, cookie, storage or session access', async () => {
  const raw = file();
  for (const key of ['access_token', 'refresh_token', 'headers', 'links', 'params']) Object.defineProperty(raw, key, { get: () => { throw Error(`Do not read ${key}`); } });
  const f = fixture(({ endpoint }) => endpoint === 'files' ? { files: [raw] } : { sub: 'demo-user-42', name: 'Safe nickname', access_token: 'must not escape' });
  const result = await f.adapter.list(ROOT);
  assert.equal(JSON.stringify(result).includes('must not escape'), false);
  assert.equal((await f.adapter.inspectIdentity()).name, 'Safe nickname');
  assert.equal(f.forbiddenReads(), 0);
  for (const script of f.scripts) assert.doesNotMatch(script, /document\.cookie|localStorage|sessionStorage|access_token|refresh_token|\.fetch\(/);
});

test('creates folders with exact parent ids and accepts only confirmed returned folder metadata', async () => {
  const f = fixture(({ endpoint, params, options }) => {
    assert.equal(endpoint, 'files');
    assert.deepEqual(params, { kind: 'drive#folder', name: 'Child', parent_id: 'parent-id', space: '' });
    assert.equal(options.method, 'POST');
    assert.equal(options.withCaptcha, true);
    assert.equal(options.retry, 0);
    return file('created-id', 'Child', 'parent-id', true);
  });
  const result = await f.adapter.createFolder({ id: 'parent-id', path: '/Parent', name: 'Parent' }, 'Child');
  assert.equal(result.id, 'created-id');
  assert.equal(result.path, '/Parent/Child');
  assert.equal(result.parentId, 'parent-id');
  const missing = fixture(() => ({}));
  await assert.rejects(missing.adapter.createFolder(ROOT, 'New'), error => error.uncertain && error.code === 'XUNLEI_INVALID_RESPONSE');
  assert.equal(missing.calls[0].params.parent_id, '');
});

test('invalid directories, names and cross-account writes are rejected before any page request', async () => {
  const f = fixture();
  for (const directory of [
    { id: '', path: '/', name: '/' }, { id: '0', path: '/', name: '/' },
    { id: 'root', path: '/Other', name: 'Other' }, { id: 'dir', path: '/A//B', name: 'B' },
    { id: 'dir', path: '/A/../B', name: 'B' }, { id: 'dir', path: '/A/B', name: 'Different' },
  ]) await assert.rejects(f.adapter.list(directory), TypeError);
  for (const name of ['', '..', 'a/b', 'a\\b', 'control\u0000']) await assert.rejects(f.adapter.createFolder(ROOT, name), TypeError);
  await assert.rejects(f.adapter.rename(entry('a', { accountId: 'other' }), 'new'), TypeError);
  await assert.rejects(f.adapter.remove([entry('a'), entry('a')]), TypeError);
  assert.equal(f.scripts.length, 0);
});

test('rename PATCH is followed by reading the same remote id and confirming the returned name and parent', async () => {
  const f = fixture(({ endpoint, params, options }) => {
    assert.equal(endpoint, 'files/file-real-id');
    if (options.method === 'PATCH') {
      assert.deepEqual(params, { name: 'renamed.txt', space: '' });
      return {};
    }
    return file('file-real-id', 'renamed.txt');
  });
  const result = await f.adapter.rename(entry(), 'renamed.txt');
  assert.equal(result.id, 'file-real-id');
  assert.equal(result.path, '/renamed.txt');
  assert.equal(result.parentId, 'root');
  assert.equal(f.calls.length, 2);
  const unconfirmed = fixture(() => file());
  await assert.rejects(unconfirmed.adapter.rename(entry(), 'requested.txt'), error => error.uncertain && /could not be confirmed/.test(error.message));
});

test('moves wait for the actual task then verify each exact remote id in the destination', async () => {
  const f = fixture(({ endpoint, params, options }) => {
    if (endpoint === 'files:batchMove') {
      assert.deepEqual(params, { ids: ['a', 'b'], to: { parent_id: 'destination', space: '' }, space: '' });
      assert.equal(options.method, 'POST');
      return { task_id: 'remote-task' };
    }
    if (endpoint === 'tasks/remote-task') return { id: 'remote-task', phase: 'PHASE_TYPE_COMPLETE' };
    return file(endpoint.slice('files/'.length), 'actual.txt', 'destination');
  });
  assert.deepEqual(await f.adapter.move([entry('a'), entry('b')], { id: 'destination', path: '/Target', name: 'Target' }), { moved: 2, taskId: 'remote-task' });
  assert.deepEqual(f.calls.map(call => call.endpoint), ['files:batchMove', 'tasks/remote-task', 'files/a', 'files/b']);
});

test('moving into root maps the destination to empty parent_id without changing real selected ids', async () => {
  const f = fixture(({ endpoint, params }) => {
    if (endpoint === 'files:batchMove') { assert.equal(params.to.parent_id, ''); return { task_id: 'task-root' }; }
    if (endpoint === 'tasks/task-root') return { id: 'task-root', phase: 'PHASE_TYPE_COMPLETE' };
    return file('exact-id', 'actual.txt');
  });
  assert.equal((await f.adapter.move([entry('exact-id', { parentId: 'old-dir', path: '/Old/actual.txt' })], ROOT)).moved, 1);
});

test('missing, failed and unconfirmed move tasks never turn into success or repeated submissions', async () => {
  for (const mode of ['missing', 'failed', 'wrong-id', 'wrong-parent']) {
    const f = fixture(({ endpoint }) => {
      if (endpoint === 'files:batchMove') return mode === 'missing' ? {} : { task_id: 'real-task' };
      if (endpoint === 'tasks/real-task') return { id: mode === 'wrong-id' ? 'another-task' : 'real-task', phase: mode === 'failed' ? 'PHASE_TYPE_ERROR' : 'PHASE_TYPE_COMPLETE' };
      return file('a', 'actual.txt', 'unexpected-parent');
    });
    await assert.rejects(f.adapter.move([entry('a')], { id: 'target', path: '/Target', name: 'Target' }), error => error.uncertain && (mode === 'missing' || error.taskId === 'real-task'));
    assert.equal(f.calls.filter(call => call.endpoint === 'files:batchMove').length, 1);
  }
});

test('pending remote tasks stop after bounded polling and retain their task id', async t => {
  const f = fixture(({ endpoint }) => endpoint === 'files:batchMove' ? { task_id: 'pending-task' } : { id: 'pending-task', phase: 'PHASE_TYPE_RUNNING' });
  await assert.rejects(fastTimers(t, () => f.adapter.move([entry('a')], { id: 'target', path: '/Target', name: 'Target' })), error => error.code === 'XUNLEI_TASK_PENDING' && error.taskId === 'pending-task' && error.uncertain);
  assert.equal(f.calls.filter(call => call.endpoint === 'tasks/pending-task').length, 10);
  assert.equal(f.calls.filter(call => call.endpoint === 'files:batchMove').length, 1);
});

test('remove uses the recycle-bin PATCH and confirms trashed; partial failures retain confirmed ids', async () => {
  const f = fixture(({ endpoint, options }) => {
    if (endpoint.endsWith('/trash')) { assert.equal(options.method, 'PATCH'); return {}; }
    if (endpoint === 'files/b') throw { error: 'permission_denied', error_code: 7 };
    return file('a', 'actual.txt', '', false, { trashed: true });
  });
  await assert.rejects(f.adapter.remove([entry('a'), entry('b')]), error => error.uncertain && error.removedIds.join(',') === 'a');
  assert.deepEqual(f.calls.map(call => call.endpoint), ['files/a/trash', 'files/a', 'files/b/trash', 'files/b']);
  const unconfirmed = fixture(({ endpoint }) => endpoint.endsWith('/trash') ? {} : file('a'));
  await assert.rejects(unconfirmed.adapter.remove([entry('a')]), error => error.uncertain && error.removedIds.length === 0);
  const success = fixture(({ endpoint }) => endpoint.endsWith('/trash') ? {} : file('a', 'actual.txt', '', false, { trashed: true }));
  assert.deepEqual(await success.adapter.remove([entry('a')]), { removed: 1 });
});

test('write transport failures are uncertain, sanitized and never retried', async () => {
  const f = fixture(() => { throw Error('Authorization: hidden-value'); });
  await assert.rejects(f.adapter.createFolder(ROOT, 'New'), error => error.uncertain && !error.message.includes('hidden-value'));
  assert.equal(f.calls.length, 1);
});

test('search uses the official gateway and resolves actual parent directories for nested results', async () => {
  const f = fixture(({ kind, endpoint, params }) => {
    if (kind === 'identity') return { sub: 'demo-user-42', name: 'Account' };
    if (endpoint === 'files') return { files: [] };
    if (kind === 'gateway') {
      assert.equal(endpoint, '/xlppc.searcher.api/drive_file_search');
      assert.deepEqual(params, { keyword: 'actual', limit: 10, space: '*', user_id: 'demo-user-42', parent_id: '', page_token: '' });
      return { code: 0, data: { files: [file('result-id', 'actual.txt', 'parent-id')], next_page_token: 'more' } };
    }
    if (endpoint === 'files/parent-id') return file('parent-id', 'Parent', '', true);
    throw Error('Unexpected request');
  });
  const result = await f.adapter.search(' actual ', { limit: 10 });
  assert.equal(result.complete, false);
  assert.equal(result.entries[0].id, 'result-id');
  assert.equal(result.entries[0].path, '/Parent/actual.txt');
  assert.equal(result.entries[0].parentId, 'parent-id');
});

test('search rejects invalid inputs and business envelopes without code=0', async () => {
  const f = fixture(({ kind, endpoint }) => {
    if (kind === 'identity') return { sub: 'demo-user-42' };
    if (endpoint === 'files') return { files: [] };
    return { data: { files: [] } };
  });
  await assert.rejects(f.adapter.search(''), TypeError);
  await assert.rejects(f.adapter.search('text', { limit: 101 }), TypeError);
  assert.equal(f.calls.length, 0);
  await assert.rejects(f.adapter.search('text'), { code: 'XUNLEI_INVALID_RESPONSE' });
});

test('selection reads exact selected ids and confirms metadata and unchanged page selection', async () => {
  const f = fixture(({ endpoint }) => file(endpoint.slice('files/'.length)), { drive: { selFileIds: ['selected-id'] } });
  assert.deepEqual((await f.adapter.selection()).map(entry => entry.id), ['selected-id']);
  assert.equal(f.forbiddenReads(), 0);
  const changed = fixture(({ endpoint }) => { changed.drive.selFileIds = ['other']; return file(endpoint.slice('files/'.length)); }, { drive: { selFileIds: ['selected-id'] } });
  await assert.rejects(changed.adapter.selection(), { code: 'XUNLEI_SELECTION_REQUIRED' });
  const empty = fixture();
  await assert.rejects(empty.adapter.selection(), { code: 'XUNLEI_SELECTION_REQUIRED' });
  assert.equal(empty.calls.length, 0);
});

test('task listing projects only public task fields and retains the real continuation cursor', async () => {
  const f = fixture(({ endpoint, params }) => {
    assert.equal(endpoint, 'tasks');
    assert.deepEqual(params, { type: 'offline', space: '', limit: 10, page_token: 'page-2' });
    return { tasks: [{ id: 'task-actual', phase: 'PHASE_TYPE_RUNNING', progress: 20, access_token: 'private', params: { headers: 'private' } }], next_page_token: 'page-3' };
  });
  assert.deepEqual(plain(await f.adapter.listTasks({ pageToken: 'page-2', limit: 10 })), {
    tasks: [{ id: 'task-actual', phase: 'PHASE_TYPE_RUNNING', progress: 20 }], nextPageToken: 'page-3', complete: false,
  });
});

test('resuming a share remains unsupported without requests', async () => {
  const f = fixture();
  await assert.rejects(f.adapter.resumeShare(), { code: 'XUNLEI_UNSUPPORTED' });
  assert.equal(f.calls.length, 0);
  assert.equal(f.scripts.length, 0);
});

test('sharing follows the official private-copy request and retains the server-generated extraction code',async()=>{
  const f=fixture(({endpoint,params,options})=>{
    assert.equal(endpoint,'share');assert.equal(options.method,'POST');assert.equal(options.retry,0);
    assert.deepEqual(params,{file_ids:['file-real-id'],title:'actual.txt',share_to:'copy',restore_limit:'-1',expiration_days:'7',params:{subscribe_push:'false',WithPassCodeInLink:'false'}});
    return {share_id:'real-share',share_url:'https://pan.xunlei.com/s/realShare',pass_code:'A1b2',expiration_time:'2030-01-01T00:00:00Z'};
  });
  assert.deepEqual(await f.adapter.createShare(entry(),{passwordMode:'random',password:'frozen-unused',expireDays:7}),{remoteShareId:'real-share',url:'https://pan.xunlei.com/s/realShare',code:'A1b2',expiresAt:'2030-01-01T00:00:00.000Z'});
  assert.equal(f.calls.length,1);
  await assert.rejects(f.adapter.createShare(entry(),{passwordMode:'custom',password:'abcd',expireDays:7}),/随机提取码/);
  assert.equal(f.calls.length,1,'Unsupported custom code must fail before any write');
});

test('ambiguous share responses stay uncertain and owner share checks never visit the public URL',async()=>{
  const bad=fixture(()=>({share_id:'remote-real',share_url:'https://evil.example/s/foo',pass_code:'1234'}));
  await assert.rejects(bad.adapter.createShare(entry(),{passwordMode:'random',expireDays:0}),error=>error.uncertain&&error.code==='XUNLEI_SHARE_UNCONFIRMED');
  const own = fixture(({ endpoint, params }) => {
    assert.equal(endpoint, 'share/list');
    return params.page_token ? { data: [{ share_id: 'mine', share_status: 'OK', view_count: 1, pass_code: 'Ab12' }] } :
      { data: [], next_page_token: 'next' };
  });
  assert.equal((await own.adapter.checkShare({provider:'xunlei',accountId:ACCOUNT.id,remoteShareId:'mine',url:'https://pan.xunlei.com/s/mine'})).status,'active');
  assert.deepEqual(plain(own.projections[1].data.shares), [{ share_id: 'mine', share_status: 'OK' }]);
  assert.equal(own.calls.length,2);assert.equal(own.navigations.length,0);
});

test('shareStats reads only matching owner counters and keeps IDs out of the website request', async () => {
  const f = fixture(({ params }) => params.page_token ? {
    data: [
      { share_id: 'Mine_A', view_count: 99 },
      { share_id: 'Mine-B', view_count: '0', restore_count: 0, share_url: 'private', pass_code: 'Ab12' },
    ], next_page_token: 'unused',
  } : {
    data: [
      { share_id: 'mine_a', view_count: 10 },
      { share_id: 'unrelated', get restore_count() { throw Error('Unrequested counter'); } },
      { share_id: 'Mine_A', view_count: 123, restore_count: '7', share_status: 'OK', title: 'private',
        get pass_code() { throw Error('Private share metadata'); } },
    ], next_page_token: 'next',
  });
  assert.deepEqual(await f.adapter.shareStats(['Mine_A', 'Mine-B', 'Mine_A']), [
    { remoteShareId: 'Mine_A', views: 123, saves: 7 },
    { remoteShareId: 'Mine-B', views: 0, saves: 0 },
  ]);
  assert.deepEqual(f.calls.map(call => call.params), [
    { space: '', limit: 100, page_token: '' }, { space: '', limit: 100, page_token: 'next' },
  ]);
  assert.ok(f.calls.every(({ kind, endpoint, options }) => kind === 'drive' && endpoint === 'share/list' &&
    !options.method && options.retry === 0 && options.signal instanceof AbortSignal));
  assert.deepEqual(plain(f.projections.map(result => result.data.shares)), [
    [{ share_id: 'Mine_A', view_count: 123, restore_count: '7' }],
    [{ share_id: 'Mine-B', view_count: '0', restore_count: 0 }],
  ]);
  assert.equal(f.forbiddenReads(), 0);
  assert.deepEqual(f.navigations, []);
  assert.deepEqual(f.registeredKeys(), []);
});

test('shareStats accepts explicit downloads and saves as they appear, never guesses from limits or sentinels', async () => {
  const invalid = [null, false, '', ' ', -1, '-1', '100+', '1e2', 1.5, '9007199254740993', [], {}];
  const data = [
    { share_id: 'views', view_count: '42', restore_limit: 100, restore_count_left: 90, download_count: 12 },
    { share_id: 'saves', view_count: -1, restore_count: '0' },
    { share_id: 'unknown', file_num: 5, restore_count_left: 0, restore_limit: 1, restore_count: '-2' },
    { share_id: 'zero', download_count: 0, restore_count: '-2', view_count: '0' },
    ...invalid.map((value, i) => ({ share_id: `bad-${i}`, view_count: value, restore_count: value })),
  ];
  const f = fixture(() => ({ data }));
  assert.deepEqual(await f.adapter.shareStats([...data.map(item => item.share_id), 'absent']), [
    { remoteShareId: 'views', views: 42, downloads: 12 }, { remoteShareId: 'saves', saves: 0 },
    { remoteShareId: 'zero', views: 0, downloads: 0 },
  ]);
});

test('shareStats follows empty pages, stops at five pages or a cursor cycle, and omits unseen IDs', async () => {
  const f = fixture((_, page) => ({
    data: page < 5 ? [] : [{ share_id: `id-${page}`, view_count: page }], next_page_token: `next-${page}`,
  }));
  assert.deepEqual(await f.adapter.shareStats(['id-5', 'id-6']), [{ remoteShareId: 'id-5', views: 5 }]);
  assert.deepEqual(f.calls.map(call => call.params.page_token), ['', 'next-1', 'next-2', 'next-3', 'next-4']);
  const cycle = fixture(({ params }) => ({ data: [], next_page_token: params.page_token === 'A' ? 'B' : 'A' }));
  assert.deepEqual(await cycle.adapter.shareStats(['missing']), []);
  assert.deepEqual(cycle.calls.map(call => call.params.page_token), ['', 'A', 'B']);
});

test('owner reads reject invalid IDs and foreign accounts before accessing the page', async () => {
  const f = fixture();
  assert.deepEqual(await f.adapter.shareStats([]), []);
  for (const ids of [undefined, 'mine', [1], [''], ['mine', `${HOME}s/mine`], [{ remoteShareId: 'mine' }]]) {
    await assert.rejects(f.adapter.shareStats(ids), TypeError);
  }
  await assert.rejects(f.adapter.checkShare({ provider: 'xunlei', accountId: 'other', remoteShareId: 'mine' }), TypeError);
  assert.equal(f.scripts.length, 0);
});

test('shareStats propagates verification and login failures without retries, private errors or partial success', async () => {
  for (const challenge of [
    { error: 'captcha_required', error_code: 9, error_description: 'private' },
    { share_status: 'USER_VIEW_RISK' }, { params: { risk_timeout_reject: 'true' } },
  ]) {
    const f = fixture((_, page) => page === 1 ? { data: [{ share_id: 'a', view_count: 1 }], next_page_token: 'next' } : challenge);
    await assert.rejects(f.adapter.shareStats(['a', 'b']), error => error.code === 'XUNLEI_VERIFICATION_REQUIRED' &&
      error.rateLimited && !error.uncertain && !error.message.includes('private'));
    assert.equal(f.calls.length, 2);
    assert.doesNotMatch(JSON.stringify(f.projections), /private/);
  }
  const login = fixture(() => { throw { status: 401 }; });
  await assert.rejects(login.adapter.shareStats(['mine']), { code: 'XUNLEI_LOGIN_REQUIRED', loginRequired: true });
});

test('shareStats rejects malformed owner pages and invalid cursors', async () => {
  for (const page of [{}, { data: {} }, { data: Array(101).fill({}) }, { data: [], next_page_token: {} },
    { data: [], next_page_token: 'bad\n' }, { data: [], has_more: true }]) {
    const f = fixture(() => page);
    await assert.rejects(f.adapter.shareStats(['mine']), { code: 'XUNLEI_INVALID_RESPONSE' });
    assert.equal(f.calls.length, 1);
  }
});

const SHARE_ID = 'MiX-Share_5';
const TRANSFER = { url: `${HOME}s/${SHARE_ID}`, code: 'Ab9C', target: ROOT };
const incoming = (overrides = {}) => ({
  share_id: SHARE_ID, share_status: 'OK', pass_code_token: 'page-only-exchange', file_num: '1',
  files: [file('source-A', 'actual.txt', 'owner-dir', false, { phase: 'PHASE_TYPE_COMPLETE' })], next_page_token: '', ...overrides,
});

test('transfer pages the share root and nested target, checkpoints once, polls the official task and returns only new matching entries', async () => {
  const target = { id: 'Dest-ID', path: '/Top/Target', name: 'Target' };
  const events = [];
  let written = false;
  const f = fixture(({ endpoint, params }) => {
    events.push(endpoint);
    if (endpoint === 'share') {
      if (!params.page_token) return incoming({ file_num: '2', next_page_token: 'next' });
      if (params.page_token === 'next') return incoming({ file_num: '2', pass_code_token: '', files: [], next_page_token: 'last' });
      return incoming({ file_num: '2', files: [file('Source-B', 'Folder', '', true)], pass_code_token: 'page-only-final' });
    }
    if (endpoint === 'files') {
      if (!params.page_token) return { files: written ? [file('new-dir', 'Folder', target.id, true)] : [], next_page_token: 'tail' };
      const files = [file('preexisting', 'actual.txt', target.id)];
      if (written) files.push(file('new-file', 'actual.txt', target.id));
      return { files };
    }
    if (endpoint === 'share/restore') {
      written = true;
      return { share_status: 'OK', restore_status: 'RESTORE_START', restore_task_id: 'Task-ID', params: { private: 'page-only-result' } };
    }
    if (endpoint === 'tasks/Task-ID') return { id: 'Task-ID', phase: 'PHASE_TYPE_COMPLETE', params: { share_id: SHARE_ID } };
  });
  const result = await f.adapter.transferShare({ url: `${TRANSFER.url}/?pwd=Ab9C#`, target, onSubmitting: async () => {
    await new Promise(setImmediate);
    events.push('checkpoint');
  } });
  assert.deepEqual(events, ['share', 'share', 'share', 'files', 'files', 'checkpoint', 'share/restore', 'tasks/Task-ID', 'files', 'files']);
  assert.ok(f.calls.every(call => call.kind === 'drive' && call.options.retry === 0));
  assert.deepEqual(f.calls[0].params, { share_id: SHARE_ID, pass_code: 'Ab9C', pass_code_token: '', page_token: '', limit: 30, scene: 'NORMAL', order: 'DEFAULT_ORDER', thumbnail_size: 'SIZE_MEDIUM' });
  assert.equal(f.calls[0].options.withCredentials, true);
  assert.equal(f.calls[2].params.pass_code_token, 'page-only-exchange');
  const write = f.calls[5];
  assert.equal(write.options.method, 'POST');
  assert.equal(write.options.withCaptcha, true);
  assert.deepEqual(write.params, { share_id: SHARE_ID, pass_code_token: 'page-only-final', parent_id: target.id, specify_parent_id: true, ancestor_ids: [], file_ids: ['source-A', 'Source-B'] });
  assert.ok(f.calls.filter(call => call.endpoint === 'files').every(call => call.params.parent_id === target.id));
  assert.deepEqual(result.entries.map(e => [e.id, e.parentId, e.path, e.isDirectory, e.size]), [
    ['new-file', target.id, '/Top/Target/actual.txt', false, 123], ['new-dir', target.id, '/Top/Target/Folder', true, 0],
  ]);
  assert.doesNotMatch(JSON.stringify([f.scripts, f.projections, result]), /page-only-/);
  assert.equal(f.forbiddenReads(), 0);
  assert.deepEqual(f.registeredKeys(), []);
  assert.deepEqual(f.navigations, []);
});

test('immediate root restore uses explicit empty parent and the returned id, even when the server renames the file', async () => {
  const f = fixture(({ endpoint }, count) => {
    if (endpoint === 'share') return incoming();
    if (endpoint === 'share/restore') return { restore_status: 'RESTORE_COMPLETE', file_id: 'new-id' };
    return { files: count === 2 ? [] : [file('unrelated'), file('new-id', 'actual (1).txt')] };
  });
  const result = await f.adapter.transferShare({ url: `${TRANSFER.url}?pass_code=Ab9C`, target: ROOT });
  assert.deepEqual(f.calls.map(call => call.endpoint), ['share', 'files', 'share/restore', 'files']);
  assert.equal(f.calls[0].params.pass_code, 'Ab9C');
  assert.equal(f.calls[2].params.parent_id, '');
  assert.equal(f.calls[2].params.specify_parent_id, true);
  assert.deepEqual(result, { entries: [entry('new-id', { name: 'actual (1).txt', path: '/actual (1).txt', modifiedAt: '2025-04-01T04:34:56.000Z' })] });
});

test('transfer rejects foreign, ambiguous or nested links, missing/mismatched codes and invalid targets before page access', async () => {
  const f = fixture();
  for (const invalid of [
    { url: 'http://pan.xunlei.com/s/abc' }, { url: 'https://user@pan.xunlei.com/s/abc' },
    { url: 'https://pan.xunlei.com.evil.test/s/abc' }, { url: `${HOME}share/list` },
    { url: `${TRANSFER.url}/other` }, { url: `${TRANSFER.url}?path=/folder` },
    { url: `${TRANSFER.url}?pwd=ab9c` }, { url: `${TRANSFER.url}?pwd=Ab9C&pwd=xxxx` },
    { code: '' }, { code: 'Ab9' }, { code: 'a12!' }, { code: 1234 },
    { target: { ...ROOT, id: '' } }, { target: { ...ROOT, accountId: 'other' } },
  ]) await assert.rejects(f.adapter.transferShare({ ...TRANSFER, ...invalid }), TypeError);
  assert.equal(f.scripts.length, 0);
});

test('unverified, inaccessible, empty or partially paged shares never reach the submission checkpoint', async () => {
  for (const override of [
    { share_status: 'PASS_CODE_EMPTY' }, { share_status: 'PASS_CODE_ERROR' }, { share_status: 'EXPIRED' },
    { share_status: undefined }, { share_id: SHARE_ID.toLowerCase() }, { pass_code_token: '' },
    { params: { restore_ext_info: 'protected' } }, { restore_count_left: '0' },
    { files: [], file_num: '0' }, { file_num: '2' }, { file_num: '201' },
    { file_num: '2', files: [file('dup'), file('dup')] }, { files: [file('')] },
    { files: [file('bad', 'bad.txt', '', false, { phase: 'PHASE_TYPE_RUNNING' })] },
    { files: [file('safe', 'private', '', true, { folder_type: 'SAFE' })] },
    { next_page_token: {} }, { next_page_token: 'loop', file_num: undefined }, { has_more: true },
  ]) {
    let submitted = 0;
    const f = fixture(() => incoming(override));
    await assert.rejects(f.adapter.transferShare({ ...TRANSFER, onSubmitting: () => submitted++ }), error => !error.uncertain);
    assert.equal(submitted, 0);
    assert.ok(f.calls.length > 0 && f.calls.length <= 2 && f.calls.every(call => call.endpoint === 'share' && !call.options.method));
    assert.deepEqual(f.registeredKeys(), []);
  }
  const risk = fixture(() => incoming({ params: { risk_timeout_reject: 'true' } }));
  await assert.rejects(risk.adapter.transferShare(TRANSFER), { code: 'XUNLEI_VERIFICATION_REQUIRED', rateLimited: true });
  assert.equal(risk.calls.length, 1);
});

test('an incomplete target or rejected async checkpoint discards the exchange without writing', async () => {
  for (const cancel of [false, true]) {
    let submitted = 0;
    const f = fixture(({ endpoint }) => endpoint === 'share' ? incoming() : { files: [], next_page_token: cancel ? '' : 'loop' });
    await assert.rejects(f.adapter.transferShare({ ...TRANSFER, onSubmitting: async () => {
      submitted++;
      throw Error('cancelled');
    } }), cancel ? /cancelled/ : {code:'XUNLEI_TARGET_INCOMPLETE'});
    assert.equal(submitted, cancel ? 1 : 0);
    assert.ok(f.calls.every(call => !call.options.method));
    assert.deepEqual(f.registeredKeys(), []);
  }
});

test('ambiguous submissions and mismatched tasks are uncertain, sanitized, and never retried', async () => {
  for (const mode of ['network', 'unknown', 'missing-task', 'wrong-task', 'wrong-share', 'failed', 'wrong-file']) {
    let submitted = 0;
    const f = fixture(({ endpoint }, count) => {
      if (endpoint === 'share') return incoming();
      if (endpoint === 'files') return { files: count === 2 ? [] : [file('matching-name')] };
      if (endpoint === 'share/restore') {
        if (mode === 'network') throw Error('page-only-private');
        if (mode === 'unknown') return { restore_status: 'UNKNOWN', file_id: 'matching-name' };
        return { restore_status: 'RESTORE_START', restore_task_id: mode === 'missing-task' ? '' : 'Task-ID' };
      }
      return { id: mode === 'wrong-task' ? 'other' : 'Task-ID', params: { share_id: mode === 'wrong-share' ? 'other' : SHARE_ID },
        phase: mode === 'failed' ? 'PHASE_TYPE_ERROR' : 'PHASE_TYPE_COMPLETE', file_id: mode === 'wrong-file' ? 'absent' : 'matching-name' };
    });
    await assert.rejects(f.adapter.transferShare({ ...TRANSFER, onSubmitting: () => submitted++ }), error => {
      assert.equal(error.uncertain, true);
      if (f.calls.some(call => call.endpoint.startsWith('tasks/'))) assert.equal(error.taskId, 'Task-ID');
      assert.doesNotMatch(error.message + JSON.stringify(error), /page-only-/);
      return true;
    });
    assert.equal(submitted, 1);
    assert.equal(f.calls.filter(call => call.endpoint === 'share/restore').length, 1);
    assert.deepEqual(f.registeredKeys(), []);
  }
});

test('transfer never invents results from an old id, partial batch, ambiguous diff, wrong parent or incomplete destination', async () => {
  for (const mode of ['old', 'partial', 'duplicate', 'size', 'parent', 'cursor']) {
    const f = fixture(({ endpoint }, count) => {
      if (endpoint === 'share') return mode === 'partial' ? incoming({ file_num: 2, files: [file('A'), file('B', 'missing.txt')] }) : incoming();
      if (endpoint === 'share/restore') return { restore_status: 'RESTORE_COMPLETE', file_id: mode === 'old' ? 'old' : '' };
      if (count === 2) return { files: [file('old')] };
      const files = [file('old'), file('new', 'actual.txt', mode === 'parent' ? 'another' : '', false, { size: mode === 'size' ? '456' : '123' })];
      if (mode === 'duplicate') files.push(file('other-new'));
      return { files, next_page_token: mode === 'cursor' ? 'loop' : '' };
    });
    await assert.rejects(f.adapter.transferShare(TRANSFER), { uncertain: true });
    assert.equal(f.calls.filter(call => call.endpoint === 'share/restore').length, 1);
  }
});
