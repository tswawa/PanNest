'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { createAdapter } = require('../electron/providers/quark.cjs');

const ROOT = { id: '0', path: '/', name: '/' };
const HOME = 'https://pan.quark.cn/#/list/all/0';
const ACCOUNT = { id: 'test-quark-account', provider: 'quark', name: 'Test only', connection: 'unknown' };
const SELECTION_MESSAGE = '\u8bf7\u5728\u539f\u7f51\u9875\u9009\u62e9\u6587\u4ef6\u5e76\u5237\u65b0\u9009\u62e9';

function ok(data, metadata) {
  return new Response(JSON.stringify({ status: 200, code: 0, data, ...(metadata ? { metadata } : {}) }), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  });
}

function apiError(code, message, status = 200, remoteStatus = status) {
  return new Response(JSON.stringify({ status: remoteStatus, code, message }), { status });
}

function file(fid, name = `${fid}.txt`, parent = '0', directory = false) {
  return { fid, file_name: name, pdir_fid: parent, dir: directory, size: directory ? 0 : 123, updated_at: 1700000000 };
}

function entry(id = 'file-1') {
  return { id, provider: 'quark', accountId: ACCOUNT.id, parentId: '0', name: 'actual.txt', path: '/actual.txt', isDirectory: false, size: 123 };
}

function observedList(parent, files, extra = {}) {
  return {
    url: `https://drive-pc.quark.cn/1/clouddrive/file/sort?pdir_fid=${encodeURIComponent(parent)}`,
    at: Date.now(), body: { status: 200, code: 0, data: { list: files, ...extra } },
  };
}

function fixture(handler = () => { throw new Error('Unexpected session request'); }, config = {}) {
  let url = config.url || HOME;
  let observed = config.observed || { url, responses: [] };
  let page = config.page || { selectedIds: [], selectedEntries: [], breadcrumbs: [] };
  const calls = [];
  const scripts = [];
  const navigations = [];
  const logs = [];
  const adapter = createAdapter({
    account: { ...ACCOUNT },
    session: {
      async fetch(href, options) {
        const call = { url: new URL(href), options, method: options.method, body: options.body === undefined ? undefined : JSON.parse(options.body) };
        calls.push(call);
        return handler(call, calls.length);
      },
    },
    webContents: {
      getURL: () => url,
      executeJavaScript: async script => {
        scripts.push(script);
        return typeof page === 'function' ? page(script) : { ...page, url };
      },
      loadURL: async href => { navigations.push(href); url = href; },
    },
    getObserved: () => observed,
    log: (...args) => logs.push(args),
  });
  return {
    adapter, calls, scripts, navigations, logs,
    setUrl: value => { url = value; },
    setPage: value => { page = value; },
    setObserved: value => { observed = value; },
  };
}

function transferFixture(overrides = {}) {
  let listings = 0;
  const routes = {
    '/share/sharepage/token': () => ok({ stoken: 'test-stoken' }),
    '/share/sharepage/detail': () => ok({ list: [{ ...file('shared-file', 'saved.txt'), share_fid_token: 'test-fid-token' }] }),
    '/file/sort': ({ url }) => {
      const files = listings++ === 0 ? [] : [file('saved-file', 'saved.txt', url.searchParams.get('pdir_fid'))];
      return ok({ list: files }, { _total: files.length });
    },
    '/share/sharepage/save': () => ok({ task_id: 'save-task' }),
    '/task': () => ok({ status: 2 }),
    ...overrides,
  };
  return fixture(call => {
    const route = routes[call.url.pathname.slice('/1/clouddrive'.length)];
    assert.equal(typeof route, 'function', `Unexpected request path: ${call.url.pathname}`);
    return route(call);
  });
}

async function withFastTimers(t, operation) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let settled;
  const pending = operation();
  pending.then(value => { settled = { value }; }, error => { settled = { error }; });
  for (let attempt = 0; !settled && attempt < 200; attempt++) {
    await new Promise(setImmediate);
    t.mock.timers.tick(1100);
  }
  assert.ok(settled, 'Operation exceeded its bounded timers');
  if (settled.error) throw settled.error;
  return settled.value;
}

test('exports only the agreed adapter and source-qualified capabilities', () => {
  const { adapter } = fixture();
  assert.equal(adapter.homeUrl, HOME);
  assert.deepEqual(adapter.capabilities.passwordModes, ['none', 'random', 'custom']);
  assert.deepEqual(adapter.capabilities.expireDays, [0, 1, 7, 30]);
  assert.match(adapter.capabilities.source, /Source-code reference, not live-account verified/);
  assert.equal(adapter.uploadInputSelector(), 'input[type="file"]:not([webkitdirectory])');
  assert.deepEqual(Object.keys(require('../electron/providers/quark.cjs')), ['createAdapter']);
});

test('root comes from the current page hash, not a stale observed directory', async () => {
  const { adapter } = fixture(undefined, { observed: { url: HOME, responses: [observedList('old-folder', [])] } });
  assert.deepEqual(await adapter.currentDirectory(), ROOT);
});

test('nested directory resolves real ids and parent paths from observed JSON', async () => {
  const parent = 'a'.repeat(32);
  const child = 'b'.repeat(32);
  const url = `https://pan.quark.cn/#/list/all/${child}-Nested`;
  const { adapter } = fixture(undefined, {
    url,
    observed: { url, responses: [observedList('0', [file(parent, 'Parent', '0', true)]), observedList(parent, [file(child, 'Nested', parent, true)])] },
  });
  assert.deepEqual(await adapter.currentDirectory(), { id: child, name: 'Nested', path: '/Parent/Nested' });
});

test('current directory uses bounded DOM breadcrumbs and never invents a nested path', async () => {
  const id = 'c'.repeat(32);
  const { adapter, setPage } = fixture(undefined, {
    url: `https://pan.quark.cn/#/list/all/${id}-Sub`,
    page: { breadcrumbs: [{ name: 'All files', href: HOME }, { name: 'Parent', id: 'parent' }, { name: 'Sub' }] },
  });
  assert.deepEqual(await adapter.currentDirectory(), { id, name: 'Sub', path: '/Parent/Sub' });
  const unknown = fixture(undefined, { url: 'https://pan.quark.cn/#/list/all/unknown-Sub' });
  await assert.rejects(unknown.adapter.currentDirectory(), /full path cannot be confirmed/);
  setPage({ breadcrumbs: [] });
});

test('missing or conflicting ancestor ids cannot shorten a nested directory path', async () => {
  const id = 'e'.repeat(32);
  const url = `https://pan.quark.cn/#/list/all/${id}-Leaf`;
  for (const ancestor of [{ name: 'Missing ancestor id' }, { id: 'wrong', name: 'Parent', href: 'https://pan.quark.cn/#/list/all/actual-Parent' }]) {
    const f = fixture(undefined, { url, page: { breadcrumbs: [{ id: '0', name: '/' }, ancestor, { name: 'Leaf' }] } });
    await assert.rejects(f.adapter.currentDirectory(), /full path cannot be confirmed/);
  }
  const slashRoot = fixture(undefined, { url, page: { breadcrumbs: [{ name: '/' }, { name: 'Leaf' }] } });
  assert.deepEqual(await slashRoot.adapter.currentDirectory(), { id, path: '/Leaf', name: 'Leaf' });
});

test('recent observed own-drive directory is usable on an un-routed page, but not recent-files or share routes', async () => {
  const f = fixture(undefined, { url: 'https://pan.quark.cn/', observed: { url: HOME, responses: [observedList('0', [])] } });
  assert.deepEqual(await f.adapter.currentDirectory(), ROOT);
  f.setUrl('https://pan.quark.cn/#/list/recent');
  await assert.rejects(f.adapter.currentDirectory(), /current directory is unavailable/);
  f.setUrl('https://pan.quark.cn/s/publictoken');
  await assert.rejects(f.adapter.currentDirectory(), /current directory is unavailable/);
});

test('ignores observations from foreign hosts or API business failures', async () => {
  const parent = 'd'.repeat(32);
  const foreign = observedList('0', [file(parent, 'Fake path', '0', true)]);
  foreign.url = foreign.url.replace('drive-pc.quark.cn', 'attacker.example');
  const failure = observedList('0', [file(parent, 'Also fake', '0', true)]);
  failure.body.code = 999;
  const { adapter } = fixture(undefined, { url: `https://pan.quark.cn/#/list/all/${parent}-Leaf`, observed: { responses: [foreign, failure] } });
  await assert.rejects(adapter.currentDirectory(), /full path cannot be confirmed/);
});

test('lists all pages using real fids and normalizes remote entries', async () => {
  const f = fixture(({ url, options }) => {
    assert.equal(url.origin, 'https://drive-pc.quark.cn');
    assert.equal(url.pathname, '/1/clouddrive/file/sort');
    assert.equal(url.searchParams.get('pdir_fid'), 'folder');
    assert.equal(options.credentials, 'include');
    assert.equal(options.redirect, 'error');
    assert.equal(Object.keys(options.headers).some(key => /cookie|authorization/i.test(key)), false);
    const page = Number(url.searchParams.get('_page'));
    return ok({ list: [file(String(page), 'same.txt', 'folder', page === 1)] }, { _total: 3, _size: 1, _page: page });
  });
  const result = await f.adapter.list({ id: 'folder', path: '/Folder', name: 'Folder' });
  assert.equal(result.complete, true);
  assert.equal(f.calls.length, 3);
  assert.deepEqual(result.entries.map(value => value.id), ['1', '2', '3']);
  assert.deepEqual(result.entries[0], {
    id: '1', provider: 'quark', accountId: ACCOUNT.id, parentId: 'folder', name: 'same.txt',
    path: '/Folder/same.txt', isDirectory: true, size: 0, modifiedAt: '2023-11-14T22:13:20.000Z',
  });
});

test('without a total, requests through the empty terminal page instead of assuming a short page is complete', async () => {
  const f = fixture(({ url }) => ok({ list: url.searchParams.get('_page') === '1' ? [file('one')] : [] }));
  const result = await f.adapter.list(ROOT);
  assert.equal(result.complete, true);
  assert.equal(result.entries.length, 1);
  assert.equal(f.calls.length, 2);
});

test('repeated pages, changing totals, and early empty pages cannot claim completeness', async () => {
  const repeat = fixture(() => ok({ list: [file('one')] }, { _total: 10 }));
  assert.equal((await repeat.adapter.list(ROOT)).complete, false);
  assert.equal(repeat.calls.length, 2);
  const changing = fixture(({ url }) => {
    const page = Number(url.searchParams.get('_page'));
    return ok({ list: [file(String(page))] }, { _total: page === 1 ? 2 : 1 });
  });
  assert.equal((await changing.adapter.list(ROOT)).complete, false);
  const empty = fixture(() => ok({ list: [] }, { _total: 1 }));
  assert.equal((await empty.adapter.list(ROOT)).complete, false);
});

test('page upper bound returns complete false', async () => {
  const f = fixture(({ url }) => ok({ list: [file(`id-${url.searchParams.get('_page')}`)] }, { _total: 1000000 }));
  const result = await f.adapter.list(ROOT);
  assert.equal(result.complete, false);
  assert.equal(f.calls.length, 1000);
  assert.equal(result.entries.length, 1000);
});

test('malformed entries, wrong pages, and missing business confirmation are real errors', async () => {
  const malformed = fixture(() => ok({ list: [{ fid: 'f', file_name: 'name-only' }] }, { _total: 1 }));
  await assert.rejects(malformed.adapter.list(ROOT), /omitted a real fid, file type, name, or valid size/);
  const wrongPage = fixture(() => ok({ list: [] }, { _total: 0, _page: 2 }));
  await assert.rejects(wrongPage.adapter.list(ROOT), /wrong directory page/);
  const noCode = fixture(() => new Response(JSON.stringify({ data: { list: [] } }), { status: 200 }));
  await assert.rejects(noCode.adapter.list(ROOT), /code=missing/);
  const badStatus = fixture(() => apiError(0, 'denied', 200, 403));
  await assert.rejects(badStatus.adapter.list(ROOT), /status=403, code=0/);
});

test('null business codes and missing file sizes cannot be mistaken for successful empty results', async () => {
  const invalidCode = fixture(() => new Response(JSON.stringify({ status: 200, code: null, data: { list: [] } }), { status: 200 }));
  await assert.rejects(invalidCode.adapter.list(ROOT), error => error.code === 'QUARK_API_ERROR');
  for (const size of [null, false, '']) {
    const invalidSize = fixture(() => ok({ list: [{ ...file('bad-size'), size }] }, { _total: 1 }));
    await assert.rejects(invalidSize.adapter.list(ROOT), error => error.code === 'QUARK_INVALID_ENTRY');
  }
});

test('inspect confirms both account identity and current-session directory access', async () => {
  const f = fixture(({ url }) => url.pathname === '/account/info' ? ok({ uid: 'real-response-id', nickname: 'Returned nickname' }) : ok({ list: [] }));
  const result = await f.adapter.inspect();
  assert.deepEqual(result, { connection: 'connected', directory: ROOT, remoteUserId: 'real-response-id', name: 'Returned nickname' });
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].url.origin, 'https://pan.quark.cn');
  assert.equal(f.calls[1].url.searchParams.get('pdir_fid'), '0');
});

test('identity survives the Quark /list redirect and preserves a 64-bit JSON uid exactly',async()=>{
  const f=fixture(({url})=>url.pathname==='/account/info'
    ? new Response('{"success":true,"code":"OK","data":{"uid":9007199254740993638,"nickname":"官方昵称"}}')
    : ok({list:[]}),{url:'https://pan.quark.cn/list', page:()=>{throw Error('Not mounted yet');}});
  assert.deepEqual(await f.adapter.inspectIdentity(),{connection:'connected',remoteUserId:'9007199254740993638',name:'官方昵称',directory:ROOT});
  assert.equal(f.scripts.length,0);
  assert.equal(f.calls[1].url.searchParams.get('pdir_fid'),'0');
  await assert.rejects(f.adapter.currentDirectory(),{code:'QUARK_DIRECTORY_UNAVAILABLE'});
});

test('verified drive without a profile uid can use an authoritative member user id, never just the nickname',async()=>{
  const f=fixture(({url})=>url.pathname==='/account/info'?ok({nickname:'工作盘'}):url.pathname.endsWith('/member')?ok({user_id:'quark-213'}):ok({list:[]}));
  assert.equal((await f.adapter.inspectIdentity()).remoteUserId,'quark-213');
  assert.equal(f.calls[2].url.searchParams.get('fetch_identity'),'true');
  const guest=fixture(({url})=>url.pathname==='/account/info'?ok({uid:0,nickname:'guest'}):apiError(31001,'require login',401));
  assert.equal((await guest.adapter.inspectIdentity()).connection,'login_required');
  assert.equal(guest.calls.length,2);
});

test('official Quark profile with no uid binds to stable member data, not nickname or quota',async()=>{
  let marker='abc123',createdAt=1712240000000,nickname='访客A',used=40;
  const f=fixture(({url})=>url.pathname==='/account/info'?ok({nickname,avatarUri:'',config:{}}):url.pathname.endsWith('/member')
    ?ok({uhx6:marker,created_at:createdAt,identity:[],use_capacity:used,total_capacity:100}):ok({list:[]}),{url:'https://pan.quark.cn/list'});
  const first=await f.adapter.inspectIdentity();
  assert.equal(first.connection,'connected');assert.match(first.remoteUserId,/^quark-member-[a-f0-9]{64}$/);
  nickname='改名测试';used=200;
  assert.equal((await f.adapter.inspectIdentity()).remoteUserId,first.remoteUserId);
  marker='zxy321';assert.notEqual((await f.adapter.inspectIdentity()).remoteUserId,first.remoteUserId);
  marker='abc123';createdAt+=1000;assert.notEqual((await f.adapter.inspectIdentity()).remoteUserId,first.remoteUserId);
  createdAt=0;assert.equal((await f.adapter.inspectIdentity()).connection,'unknown');
});

test('authenticated post-login and non-directory pages use root only for inspect', async (t) => {
  for (const url of ['https://pan.quark.cn/', 'https://pan.quark.cn/#/', 'https://pan.quark.cn/#/list/recent', 'https://pan.quark.cn/#/list/share']) {
    await t.test(url, async () => {
      const f = fixture(({ url: requestUrl }) => requestUrl.pathname === '/account/info' ? ok({ uid: 'signed-in-id', nickname: 'Signed in' }) : ok({ list: [] }), { url });
      await assert.rejects(f.adapter.currentDirectory(), { code: 'QUARK_DIRECTORY_UNAVAILABLE' });
      assert.equal(f.calls.length, 0);
      assert.deepEqual(await f.adapter.inspect(), { connection: 'connected', directory: ROOT, remoteUserId: 'signed-in-id', name: 'Signed in' });
      assert.equal(f.calls.length, 2);
      assert.equal(f.calls[1].url.searchParams.get('pdir_fid'), '0');
      await assert.rejects(f.adapter.currentDirectory(), { code: 'QUARK_DIRECTORY_UNAVAILABLE' });
      assert.equal(f.calls.length, 2);
      assert.equal(f.logs.length, 0);
    });
  }
});

test('inspect keeps unresolved directory paths and non-SPA pages strict after successful probes', async () => {
  for (const url of [
    'https://pan.quark.cn/#/list/all/unknown-Sub',
    'https://pan.quark.cn/#/list/all/%E0%A4%A',
    'https://pan.quark.cn/s/publictoken',
    'https://attacker.example/#/list/recent',
  ]) {
    const f = fixture(({ url: requestUrl }) => requestUrl.pathname === '/account/info' ? ok({ uid: 'id' }) : ok({ list: [] }), { url });
    await assert.rejects(f.adapter.inspect(), { code: 'QUARK_DIRECTORY_UNAVAILABLE' });
    assert.equal(f.calls.length, 2);
  }
});

test('post-login root fallback never masks auth, risk-control, malformed, or network failures', async t => {
  const url = 'https://pan.quark.cn/';
  for (const accountFailure of [true, false]) {
    const f = fixture(({ url: requestUrl }) => requestUrl.pathname === '/account/info'
      ? accountFailure ? apiError(401, 'login required', 401) : ok({ uid: 'id' })
      : apiError(401, 'not logged in'), { url });
    assert.deepEqual(await f.adapter.inspect(), { connection: 'login_required', directory: ROOT });
    assert.equal(f.calls.length, accountFailure ? 1 : 2);
  }
  for (const accountFailure of [true, false]) {
    const f = fixture(({ url: requestUrl }) => requestUrl.pathname === '/account/info' && !accountFailure ? ok({ uid: 'id' }) : apiError(32003, 'verification required', 200, 403), { url });
    await assert.rejects(f.adapter.inspect(), { code: 'QUARK_API_ERROR' });
    assert.equal(f.calls.length, accountFailure ? 1 : 2);
  }
  const malformed = fixture(({ url: requestUrl }) => requestUrl.pathname === '/account/info' ? ok({ uid: 'id' }) : ok({}), { url });
  await assert.rejects(malformed.adapter.inspect(), { code: 'QUARK_INVALID_RESPONSE' });
  const network = fixture(({ url: requestUrl }) => {
    if (requestUrl.pathname === '/account/info') return ok({ uid: 'id' });
    throw Error('private transport detail');
  }, { url });
  await assert.rejects(withFastTimers(t, () => network.adapter.inspect()), { code: 'QUARK_NETWORK_ERROR' });
  assert.equal(network.calls.length, 3);
});

test('inspect accepts modern identity fields only after primary user IDs', async () => {
  const cases = [
    [{ open_id: 'open-id', user_name: 'Modern user' }, 'open-id', 'Modern user'],
    [{ member_id: 'member-id', user_name: 'Member' }, 'member-id', 'Member'],
    [{ user: { open_id: 'nested-open-id', name: 'Nested user' } }, 'nested-open-id', 'Nested user'],
    [{ user_info: { open_id: 'info-open-id', name: 'User info' } }, 'info-open-id', 'User info'],
    [{ uid: 'primary-id', open_id: 'fallback-id', nickname: 'Primary', user_name: 'Fallback' }, 'primary-id', 'Primary'],
    [{ open_id: 'fallback-id', user: { userId: 'nested-primary-id', name: 'Nested' } }, 'nested-primary-id', 'Nested'],
  ];
  for (const [data, remoteUserId, name] of cases) {
    const f = fixture(({ url }) => url.pathname === '/account/info' ? ok(data) : ok({ list: [] }));
    assert.deepEqual(await f.adapter.inspect(), { connection: 'connected', directory: ROOT, remoteUserId, name });
  }
  const f = fixture(({ url }) => url.pathname === '/account/info' ? ok({ user_name: 'Name only', open_id: 'not a valid id' }) : ok({ list: [] }), { url: 'https://pan.quark.cn/#/list/recent' });
  assert.deepEqual(await f.adapter.inspect(), { connection: 'unknown', directory: ROOT, name: 'Name only' });
});

test('a nickname without an identity is unknown, never a fabricated user id', async () => {
  const f = fixture(({ url }) => url.pathname === '/account/info' ? ok({ nickname: 'A nickname is not an id' }) : ok({ list: [] }));
  const result = await f.adapter.inspect();
  assert.equal(result.connection, 'unknown');
  assert.equal(result.remoteUserId, undefined);
});

test('inspect reports login_required on actual auth failure and throws other API errors', async () => {
  const noLogin = fixture(() => apiError(401, 'login required', 401));
  assert.equal((await noLogin.adapter.inspect()).connection, 'login_required');
  const emptyAccount = fixture(() => ok(null));
  assert.equal((await emptyAccount.adapter.inspect()).connection, 'login_required');
  const directoryDenied = fixture(({ url }) => url.pathname === '/account/info' ? ok({ uid: 'id' }) : apiError(401, 'not logged in'));
  assert.equal((await directoryDenied.adapter.inspect()).connection, 'login_required');
  const forbidden = fixture(() => apiError(32003, 'risk control', 200, 403));
  await assert.rejects(forbidden.adapter.inspect(), /risk control/);
});

test('does not execute page inspection on another origin', async () => {
  const f = fixture(() => apiError(401, 'login required'), { url: 'https://login.quark.cn/' });
  assert.equal((await f.adapter.inspect()).connection, 'login_required');
  assert.equal(f.scripts.length, 0);
});

test('creates folders under the supplied non-root pdir_fid and retains the returned fid', async () => {
  const f = fixture(({ body, method, url }) => {
    assert.equal(method, 'POST');
    assert.equal(url.pathname, '/1/clouddrive/file');
    assert.deepEqual(body, { pdir_fid: 'parent-id', file_name: 'Child', dir_path: '', dir_init_lock: false });
    return ok({ fid: 'created-id' });
  });
  const result = await f.adapter.createFolder({ id: 'parent-id', name: 'Parent', path: '/Ancestor/Parent' }, 'Child');
  assert.deepEqual(result, { id: 'created-id', provider: 'quark', accountId: ACCOUNT.id, parentId: 'parent-id', name: 'Child', path: '/Ancestor/Parent/Child', isDirectory: true, size: 0 });
  const missing = fixture(() => ok({}));
  await assert.rejects(missing.adapter.createFolder(ROOT, 'Child'), error => error.uncertain && /no fid/.test(error.message));
});

test('folder name validation and remote conflict do not turn into success', async () => {
  const f = fixture(() => apiError(23008, 'same name conflict'));
  await assert.rejects(f.adapter.createFolder(ROOT, '../escape'), /folder name/);
  assert.equal(f.calls.length, 0);
  await assert.rejects(f.adapter.createFolder(ROOT, 'Existing'), /23008.*same name conflict/);
  assert.equal(f.calls.length, 1);
});

test('selection requires actual selected ids and never silently selects the directory', async () => {
  const f = fixture(undefined, { observed: { responses: [observedList('0', [file('a'), file('b')])] } });
  await assert.rejects(f.adapter.selection(), error => error.message === SELECTION_MESSAGE);
  assert.equal(f.calls.length, 0);
  f.setPage({ selectedIds: ['a'], selectionIncomplete: true });
  await assert.rejects(f.adapter.selection(), error => error.message === SELECTION_MESSAGE);
});

test('selection uses ids, not duplicate display names, from observed own-drive JSON', async () => {
  const f = fixture(undefined, {
    observed: { responses: [observedList('0', [file('a', 'same.txt'), file('b', 'same.txt')])] },
    page: { selectedIds: ['b'] },
  });
  const result = await f.adapter.selection();
  assert.deepEqual(result.map(value => value.id), ['b']);
  assert.equal(result[0].path, '/same.txt');
  assert.equal(f.calls.length, 0);
  assert.equal(f.scripts.length, 1);
  assert.doesNotThrow(() => new vm.Script(f.scripts[0]));
  assert.doesNotMatch(f.scripts[0], /localStorage|sessionStorage|document\.cookie|fetch\(/);
});

test('selection refreshes metadata for only the selected ids and rejects missing ids', async () => {
  const f = fixture(() => ok({ list: [file('a'), file('b')] }, { _total: 2 }), { page: { selectedIds: ['b'] } });
  assert.deepEqual((await f.adapter.selection()).map(value => value.id), ['b']);
  assert.equal(f.calls.length, 1);
  const missing = fixture(() => ok({ list: [file('a')] }, { _total: 1 }), { page: { selectedIds: ['not-in-directory'] } });
  await assert.rejects(missing.adapter.selection(), error => error.message === SELECTION_MESSAGE);
});

test('selection rejects navigation or changed selection during metadata refresh', async () => {
  let f;
  f = fixture(() => {
    f.setPage({ selectedIds: ['other'] });
    return ok({ list: [file('a')] }, { _total: 1 });
  }, { page: { selectedIds: ['a'] } });
  await assert.rejects(f.adapter.selection(), error => error.message === SELECTION_MESSAGE);
});

test('constant page script reads selected row attributes, not names or browser credentials', async () => {
  const f = fixture();
  await f.adapter.currentDirectory();
  const script = f.scripts[0];
  const row = { getAttribute: attr => attr === 'data-row-key' ? 'real-fid' : null };
  const document = {
    querySelectorAll: selector => selector.includes('.ant-table-row-selected') ? [row] : [],
    querySelector: () => null,
  };
  Object.defineProperty(document, 'cookie', { get() { throw new Error('Cookies must not be read'); } });
  const result = vm.runInNewContext(script, { document, location: { href: HOME } }, { timeout: 1000 });
  assert.deepEqual(Array.from(result.selectedIds), ['real-fid']);
  assert.equal(result.selectionIncomplete, false);
});

test('constant page script rejects conflicting row ids and contradictory framework selections', async () => {
  const f = fixture();
  await f.adapter.currentDirectory();
  const script = f.scripts[0];
  const row = {
    getAttribute: attr => attr === 'data-row-key' ? 'attribute-id' : null,
    '__reactProps$test': { record: file('different-record-id') },
  };
  const rowsDocument = {
    querySelectorAll: selector => selector.includes('.ant-table-row-selected') ? [row] : [],
    querySelector: () => null,
  };
  const rowsResult = vm.runInNewContext(script, { document: rowsDocument, location: { href: HOME } }, { timeout: 1000 });
  assert.equal(rowsResult.selectionIncomplete, true);
  assert.deepEqual(Array.from(rowsResult.selectedIds), ['attribute-id']);
  const container = { '__reactProps$test': { selectedRowKeys: [], selectedFiles: [file('stale-selection')] } };
  const storeDocument = {
    querySelectorAll: selector => selector.includes('.ant-table-wrapper') ? [container] : [],
    querySelector: () => null,
  };
  const storeResult = vm.runInNewContext(script, { document: storeDocument, location: { href: HOME } }, { timeout: 1000 });
  assert.equal(storeResult.selectionIncomplete, true);
  assert.equal(storeResult.selectedIds.length, 0);
});

test('page script detects modern checked table and grid rows and aria-selected file IDs', async (t) => {
  const cases = [
    ['.ant-table-row', '.ant-checkbox-checked'],
    ['.file-item', '.ant-checkbox-checked'],
    ['.ant-list-item', '.ant-checkbox-checked'],
    ['[data-file-id]', '[data-file-id][aria-selected="true"]'],
  ];
  for (const [rowSelector, activeSelector] of cases) {
    await t.test(`${rowSelector} ${activeSelector}`, async () => {
      const selectedRow = {
        getAttribute: key => key === 'data-file-id' ? 'selected-fid' : null,
        querySelector: () => null,
        '__reactProps$test': { record: file('selected-fid') },
      };
      const checkbox = { closest: selector => {
        assert.ok(selector.split(',').map(value => value.trim()).includes(rowSelector));
        return selectedRow;
      } };
      const document = {
        querySelectorAll: selector => selector.split(',').map(value => value.trim()).includes(activeSelector)
          ? [activeSelector === '.ant-checkbox-checked' ? checkbox : selectedRow] : [],
        querySelector: () => null,
      };
      Object.defineProperty(document, 'cookie', { get() { throw Error('Cookies must not be read'); } });
      const f = fixture(undefined, { page: script => vm.runInNewContext(script, { document, location: { href: HOME } }, { timeout: 1000 }) });
      assert.deepEqual((await f.adapter.selection()).map(value => value.id), ['selected-fid']);
      assert.equal(f.calls.length, 0);
      assert.equal(f.logs.length, 0);
    });
  }
});

test('modern checkbox detection still rejects conflicting, incomplete, and header selections', async () => {
  for (const state of ['conflicting', 'incomplete', 'header']) {
    const selectedRow = {
      getAttribute: key => state !== 'incomplete' && key === 'data-file-id' ? 'attribute-id' : null,
      querySelector: () => state === 'header' ? {} : null,
      ...(state === 'conflicting' ? { '__reactProps$test': { record: file('different-id') } } : {}),
    };
    const document = {
      querySelectorAll: selector => selector.split(',').includes('.ant-checkbox-checked') ? [{ closest: () => selectedRow }] : [],
      querySelector: () => null,
    };
    const f = fixture(undefined, { page: script => vm.runInNewContext(script, { document, location: { href: HOME } }, { timeout: 1000 }) });
    await assert.rejects(f.adapter.selection(), { code: 'QUARK_SELECTION_REQUIRED' });
    assert.equal(f.calls.length, 0);
  }
});

test('constant page script reads bounded framework selections only when they agree', async () => {
  const f = fixture();
  await f.adapter.currentDirectory();
  const container = { '__reactProps$test': { selectedRowKeys: ['selected-fid'], selectedFiles: [file('selected-fid')] } };
  const document = {
    querySelectorAll: selector => selector.includes('.ant-table-wrapper') ? [container] : [],
    querySelector: () => null,
  };
  const result = vm.runInNewContext(f.scripts[0], { document, location: { href: HOME } }, { timeout: 1000 });
  assert.equal(result.selectionIncomplete, false);
  assert.deepEqual(Array.from(result.selectedIds), ['selected-fid']);
  assert.equal(result.selectedEntries[0].fid, 'selected-fid');
});

test('public share uses official share/task/password chain, no passcode and permanent expiry', async () => {
  const f = fixture(({ url, body, method }) => {
    if (url.pathname.endsWith('/share')) {
      assert.equal(method, 'POST');
      assert.deepEqual(body, { fid_list: ['file-1'], title: 'actual.txt', url_type: 1, expired_type: 1 });
      return ok({ task_id: 'task-id' });
    }
    if (url.pathname.endsWith('/task')) {
      assert.equal(url.searchParams.get('task_id'), 'task-id');
      return ok({ status: 2, share_id: 'share-id' });
    }
    assert.equal(url.pathname, '/1/clouddrive/share/password');
    assert.deepEqual(body, { share_id: 'share-id' });
    return ok({ share_url: 'https://pan.quark.cn/s/officialToken?from=pc', passcode: '' });
  });
  assert.deepEqual(await f.adapter.createShare(entry(), { passwordMode: 'none', expireDays: 0 }), {
    remoteShareId: 'share-id', taskId: 'task-id', url: 'https://pan.quark.cn/s/officialToken?from=pc', code: '',
  });
  assert.equal(f.calls.length, 3);
  assert.equal(f.logs.length, 0);
});

test('waits beyond a completed task without share_id and never recreates a random-code share', async t => {
  let polls = 0;
  let submittedCode;
  const f = fixture(({ url, body }) => {
    if (url.pathname.endsWith('/share')) {
      submittedCode = body.passcode;
      assert.match(submittedCode, /^[a-z0-9]{4}$/);
      assert.equal(body.url_type, 2);
      assert.equal(body.expired_type, 3);
      return ok({ task_id: 'task-async' });
    }
    if (url.pathname.endsWith('/task')) {
      polls++;
      return ok(polls === 1 ? { status: 2 } : { status: 2, share_id: 'share-ready' });
    }
    return ok({ share_url: 'https://pan.quark.cn/s/official', passcode: submittedCode, expired_at: 1800000000 });
  });
  const result = await withFastTimers(t, () => f.adapter.createShare(entry(), { passwordMode: 'random', expireDays: 7 }));
  assert.equal(result.code, submittedCode);
  assert.equal(result.expiresAt, '2027-01-15T08:00:00.000Z');
  assert.equal(polls, 2);
  assert.equal(f.calls.filter(call => call.url.pathname.endsWith('/share')).length, 1);
  assert.deepEqual(f.calls.filter(call => call.url.pathname.endsWith('/task')).map(call => call.url.searchParams.get('retry_index')), ['0', '1']);
});

test('custom codes and every supported expiry map to the API values', async () => {
  for (const [days, expiredType] of [[0, 1], [1, 2], [7, 3], [30, 4]]) {
    const f = fixture(({ url, body }) => {
      if (url.pathname.endsWith('/share')) {
        assert.equal(body.expired_type, expiredType);
        assert.equal(body.passcode, 'A1b2');
        assert.equal(body.url_type, 2);
        return ok({ task_id: 'task' });
      }
      if (url.pathname.endsWith('/task')) return ok({ status: 2, share_id: 'share' });
      return ok({ share_url: 'https://pan.quark.cn/s/token?pwd=A1b2', passcode: 'A1b2' });
    });
    assert.equal((await f.adapter.createShare(entry(), { passwordMode: 'custom', password: 'A1b2', expireDays: days })).code, 'A1b2');
  }
});

test('none, random, and custom shares accept only matching official passcodes including URL fallback', async () => {
  const cases = [
    [{ passwordMode: 'none', expireDays: 0 }, '', undefined],
    [{ passwordMode: 'none', expireDays: 0 }, '', ''],
    [{ passwordMode: 'random', password: 'a1b2', expireDays: 7 }, 'a1b2', undefined],
    [{ passwordMode: 'random', password: 'a1b2', expireDays: 7 }, 'a1b2', 'a1b2'],
    [{ passwordMode: 'custom', password: 'A1b2', expireDays: 30 }, 'A1b2', undefined],
    [{ passwordMode: 'custom', password: 'A1b2', expireDays: 30 }, 'A1b2', 'A1b2'],
  ];
  for (const [options, code, returnedCode] of cases) {
    const shareUrl = `https://pan.quark.cn/s/official${code ? `?pwd=${code}` : ''}`;
    const f = fixture(({ url, body }) => {
      if (url.pathname.endsWith('/share')) {
        assert.equal(body.url_type, code ? 2 : 1);
        assert.equal(body.passcode, code || undefined);
        return ok({ task_id: 'task' });
      }
      if (url.pathname.endsWith('/task')) return ok({ status: 2, share_id: 'share' });
      return ok({ share_url: shareUrl, ...(returnedCode === undefined ? {} : { passcode: returnedCode }) });
    });
    const result = await f.adapter.createShare(entry(), options);
    assert.equal(result.code, code);
    assert.equal(result.url, shareUrl);
    assert.equal(f.calls.length, 3);
    assert.equal(f.logs.length, 0);
  }
});

test('passcode matching remains case sensitive and rejects conflicting URL codes', async () => {
  for (const data of [
    { share_url: 'https://pan.quark.cn/s/token', passcode: 'a1b2' },
    { share_url: 'https://pan.quark.cn/s/token?pwd=a1b2' },
    { share_url: 'https://pan.quark.cn/s/token?pwd=a1b2', passcode: 'A1b2' },
    { share_url: 'https://pan.quark.cn/s/token?pwd=A1b2&pwd=a1b2', passcode: 'A1b2' },
  ]) {
    const f = fixture(({ url }) => url.pathname.endsWith('/share') ? ok({ task_id: 't' }) : url.pathname.endsWith('/task') ? ok({ status: 2, share_id: 's' }) : ok(data));
    await assert.rejects(f.adapter.createShare(entry(), { passwordMode: 'custom', password: 'A1b2', expireDays: 7 }), error => ['QUARK_INVALID_RESPONSE', 'QUARK_SHARE_OPTIONS_MISMATCH'].includes(error.code));
    assert.equal(f.calls.length, 3);
  }
});

test('task polling is bounded and pending errors retain task and any observed share id', async t => {
  const f = fixture(({ url }) => url.pathname.endsWith('/share') ? ok({ task_id: 'pending-task' }) : ok({ status: 1, share_id: 'pending-share' }));
  await assert.rejects(withFastTimers(t, () => f.adapter.createShare(entry(), { passwordMode: 'none', expireDays: 1 })), error => {
    assert.equal(error.code, 'QUARK_TASK_PENDING');
    assert.equal(error.taskId, 'pending-task');
    assert.equal(error.remoteShareId, 'pending-share');
    return true;
  });
  assert.equal(f.calls.length, 21);
  assert.equal(f.calls.filter(call => call.url.pathname.endsWith('/share')).length, 1);
});

test('failed task status and business errors retain known ids and never fetch or fabricate a URL', async () => {
  const failed = fixture(({ url }) => url.pathname.endsWith('/share') ? ok({ task_id: 'task-failed' }) : ok({ status: 3, message: 'review rejected' }));
  await assert.rejects(failed.adapter.createShare(entry(), { passwordMode: 'none', expireDays: 0 }), error => error.taskId === 'task-failed' && error.code === 'QUARK_TASK_FAILED' && error.taskStatus === 3);
  assert.equal(failed.calls.length, 2);
  const denied = fixture(({ url }) => {
    if (url.pathname.endsWith('/share')) return ok({ task_id: 'known-task' });
    if (url.pathname.endsWith('/task')) return ok({ status: 2, share_id: 'known-share' });
    return apiError(41013, 'share not available');
  });
  await assert.rejects(denied.adapter.createShare(entry(), { passwordMode: 'none', expireDays: 0 }), error => error.taskId === 'known-task' && error.remoteShareId === 'known-share' && /41013/.test(error.message));
});

test('a failed task still retains a share id when the response includes one', async () => {
  const f = fixture(({ url }) => url.pathname.endsWith('/share') ? ok({ task_id: 'failed-task' }) : ok({ status: 3, share_id: 'retained-share' }));
  await assert.rejects(f.adapter.createShare(entry(), { passwordMode: 'none', expireDays: 0 }), error => error.code === 'QUARK_TASK_FAILED' && error.taskId === 'failed-task' && error.remoteShareId === 'retained-share');
  assert.equal(f.calls.length, 2);
});

test('share creation is not retried after ambiguous network failure', async () => {
  const f = fixture(() => { throw new Error('cookie=secret must not appear'); });
  await assert.rejects(f.adapter.createShare(entry(), { passwordMode: 'random', expireDays: 1 }), error => {
    assert.equal(error.uncertain, true);
    assert.doesNotMatch(error.message, /secret/);
    return true;
  });
  assert.equal(f.calls.length, 1);
  assert.equal(f.logs.length, 0);
});

test('read-only failures have finite retries and do not create another share', async t => {
  let reads = 0;
  const f = fixture(({ url }) => {
    if (url.pathname.endsWith('/share')) return ok({ task_id: 'task' });
    if (url.pathname.endsWith('/task')) return ok({ status: 2, share_id: 'share' });
    return ++reads === 1 ? apiError(500, 'temporary', 503) : ok({ share_url: 'https://pan.quark.cn/s/official' });
  });
  const result = await withFastTimers(t, () => f.adapter.createShare(entry(), { passwordMode: 'none', expireDays: 0 }));
  assert.equal(result.remoteShareId, 'share');
  assert.equal(reads, 2);
  assert.equal(f.calls.filter(call => call.url.pathname.endsWith('/share')).length, 1);
});

test('untrusted URLs, missing official passcodes, or changed custom codes are rejected', async () => {
  for (const data of [
    { share_url: 'https://attacker.example/s/token', passcode: 'a1b2' },
    { share_url: 'https://pan.quark.cn.evil.test/s/token', passcode: 'a1b2' },
    { share_url: 'https://pan.quark.cn/download/token', passcode: 'a1b2' },
    { share_url: 'javascript:alert(1)', passcode: 'a1b2' },
    { share_url: 'https://user:secret@pan.quark.cn/s/token', passcode: 'a1b2' },
    { share_url: 'https://pan.quark.cn/s/token' },
    { share_url: 'https://pan.quark.cn/s/token', passcode: 'different' },
  ]) {
    const f = fixture(({ url }) => url.pathname.endsWith('/share') ? ok({ task_id: 't' }) : url.pathname.endsWith('/task') ? ok({ status: 2, share_id: 's' }) : ok(data));
    await assert.rejects(f.adapter.createShare(entry(), { passwordMode: 'custom', password: 'a1b2', expireDays: 7 }), error => ['QUARK_INVALID_RESPONSE', 'QUARK_SHARE_OPTIONS_MISMATCH'].includes(error.code) && error.taskId === 't' && error.remoteShareId === 's');
  }
});

test('official URL and passcode must agree without silently changing public mode', async () => {
  const f = fixture(({ url }) => {
    if (url.pathname.endsWith('/share')) return ok({ task_id: 'task' });
    if (url.pathname.endsWith('/task')) return ok({ status: 2, share_id: 'share' });
    return ok({ share_url: 'https://pan.quark.cn/s/token?pwd=a1b2', passcode: '' });
  });
  await assert.rejects(f.adapter.createShare(entry(), { passwordMode: 'none', expireDays: 0 }), error => error.code === 'QUARK_INVALID_RESPONSE' && error.taskId === 'task' && error.remoteShareId === 'share');
});

test('rejects invalid options and another account before making a request', async () => {
  const f = fixture();
  for (const options of [{ passwordMode: 'custom', password: 'bad', expireDays: 7 }, { passwordMode: 'none', expireDays: 5 }, { passwordMode: 'unrecognized', expireDays: 0 }]) {
    await assert.rejects(f.adapter.createShare(entry(), options), TypeError);
  }
  await assert.rejects(f.adapter.createShare({ ...entry(), accountId: 'other-account' }, { passwordMode: 'none', expireDays: 0 }), TypeError);
  assert.equal(f.calls.length, 0);
});

test('locate navigates only to an official real-directory hash, not a fabricated share link', async () => {
  const f = fixture();
  await f.adapter.locate({ ...entry('folder-fid'), name: 'Directory name', isDirectory: true });
  assert.equal(f.navigations[0], 'https://pan.quark.cn/#/list/all/folder-fid-Directory%20name');
  await f.adapter.locate({ ...entry(), parentId: 'real-parent-id' });
  assert.equal(f.navigations[1], 'https://pan.quark.cn/#/list/all/real-parent-id');
  await f.adapter.locate(entry());
  assert.equal(f.navigations[2], HOME);
  assert.equal(f.calls.length, 0);
});

test('quota reads member capacity fields and returns a fresh ISO timestamp', async () => {
  for (const [total, used] of [[1024, 512], ['2048', '12'], [0, 0], [100.5, 1.25]]) {
    const f = fixture(({ url, method }) => {
      assert.equal(method, 'GET');
      assert.equal(url.pathname, '/1/clouddrive/member');
      assert.equal(url.searchParams.get('fetch_subscribe'), 'true');
      assert.equal(url.searchParams.get('fetch_identity'), 'true');
      return ok({ total_capacity: total, use_capacity: used });
    });
    const started = Date.now();
    const result = await f.adapter.quota();
    assert.equal(result.total, Number(total));
    assert.equal(result.used, Number(used));
    assert.equal(new Date(result.updatedAt).toISOString(), result.updatedAt);
    assert.ok(Date.parse(result.updatedAt) >= started);
    assert.equal(f.calls.length, 1);
  }
});

test('quota rejects missing, coerced, negative, and nonfinite capacities', async () => {
  for (const field of ['total_capacity', 'use_capacity']) {
    for (const value of [undefined, null, false, [], {}, '', ' ', -1, '-1', 'NaN', 'Infinity', Infinity]) {
      const f = fixture(() => ok({ total_capacity: 100, use_capacity: 10, [field]: value }));
      await assert.rejects(f.adapter.quota(), { name: 'QuarkError', code: 'QUARK_INVALID_RESPONSE' });
      assert.equal(f.calls.length, 1);
    }
  }
  const missing = fixture(() => ok(null));
  await assert.rejects(missing.adapter.quota(), { code: 'QUARK_INVALID_RESPONSE' });
});

test('HTTP 429 is rate limited without retries even with invalid JSON or a success envelope', async () => {
  for (const response of [
    () => apiError(999, 'busy', 429),
    () => new Response('verification page', { status: 429 }),
    () => new Response(JSON.stringify({ status: 200, code: 0, data: {} }), { status: 429 }),
  ]) {
    const f = fixture(response);
    await assert.rejects(f.adapter.quota(), error => {
      assert.equal(error.code, 'QUARK_RATE_LIMITED');
      assert.equal(error.rateLimited, true);
      assert.equal(error.retryable, false);
      return true;
    });
    assert.equal(f.calls.length, 1);
  }
});

test('all numeric and string rate-limit codes stop immediately instead of retrying server errors', async () => {
  for (const code of [31005, 41012, 40001, 41017]) for (const value of [code, String(code)]) {
    const f = fixture(() => apiError(value, 'busy', 503));
    await assert.rejects(f.adapter.quota(), { code: 'QUARK_RATE_LIMITED', remoteCode: value, rateLimited: true, retryable: false });
    assert.equal(f.calls.length, 1);
  }
});

test('rate-limit and captcha messages are detected before truncation or secret redaction', async () => {
  for (const message of ['Too many requests', 'rate LIMIT reached', '\u64cd\u4f5c\u9891\u7e41', '\u8bf7\u8f93\u5165\u9a8c\u8bc1\u7801', 'CAPTCHA required', `${'x'.repeat(250)} captcha`, 'cookie=private captcha']) {
    const f = fixture(() => apiError(999, message));
    await assert.rejects(f.adapter.quota(), error => {
      assert.equal(error.code, 'QUARK_RATE_LIMITED');
      assert.equal(error.rateLimited, true);
      assert.equal(error.retryable, false);
      assert.doesNotMatch(error.message, /private/);
      return true;
    });
    assert.equal(f.calls.length, 1);
    assert.equal(f.logs.length, 0);
  }
});

test('non-rate-limited transient reads retain their existing bounded retries', async t => {
  const f = fixture((call, count) => count === 1 ? apiError(500, 'temporary failure', 503) : ok({ total_capacity: 100, use_capacity: 10 }));
  assert.equal((await withFastTimers(t, () => f.adapter.quota())).used, 10);
  assert.equal(f.calls.length, 2);
});

test('search trims its query, normalizes entries, resolves known parents, and remembers real fids', async () => {
  const f = fixture(({ url, method }) => {
    assert.equal(method, 'GET');
    assert.equal(url.pathname, '/1/clouddrive/file/search');
    for (const [key, value] of Object.entries({ q: 'report', _page: '1', _size: '100', _fetch_total: '1', _sort: 'file_type:asc,updated_at:desc' })) {
      assert.equal(url.searchParams.get(key), value);
    }
    const orphan = file('orphan', 'orphan.txt');
    delete orphan.pdir_fid;
    return ok({ list: [file('report', 'report.txt', 'nested'), file('unknown', 'other.txt', 'unknown-parent'), orphan] }, { _total: 3 });
  }, {
    observed: { responses: [observedList('0', [file('parent', 'Parent', '0', true)]), observedList('parent', [file('nested', 'Nested', 'parent', true)])] },
  });
  const result = await f.adapter.search('  report  ');
  assert.equal(result.complete, true);
  assert.deepEqual(result.entries[0], {
    id: 'report', provider: 'quark', accountId: ACCOUNT.id, parentId: 'nested', name: 'report.txt',
    path: '/Parent/Nested/report.txt', isDirectory: false, size: 123, modifiedAt: '2023-11-14T22:13:20.000Z',
  });
  assert.equal(result.entries[1].parentId, 'unknown-parent');
  assert.equal(result.entries[1].path, '/other.txt');
  assert.equal(result.entries[2].parentId, '0');
  assert.equal(result.entries[2].path, '/orphan.txt');
  f.setUrl('https://pan.quark.cn/#/list/all/nested-Nested');
  f.setPage({ selectedIds: ['report'] });
  assert.deepEqual(await f.adapter.selection(), [result.entries[0]]);
  assert.equal(f.calls.length, 1);
});

test('search uses known directory hints and directories returned later in the same response', async () => {
  const f = fixture(({ url }) => url.pathname.endsWith('/sort') ? ok({ list: [] }, { _total: 0 })
    : ok({ list: [file('child', 'child.txt', 'folder'), file('folder', 'Folder', 'parent', true)] }, { _total: 2 }));
  await f.adapter.list({ id: 'parent', path: '/Ancestor/Parent', name: 'Parent' });
  const result = await f.adapter.search('child');
  assert.equal(result.entries[0].path, '/Ancestor/Parent/Folder/child.txt');
  assert.equal(result.entries[1].isDirectory, true);
  assert.equal(result.entries[1].size, 0);
});

test('search clamps finite limits to integers from 1 through 100', async () => {
  for (const [limit, size] of [[-20, 1], [0, 1], [2.9, 2], [999, 100], ['3', 3]]) {
    const f = fixture(({ url }) => {
      assert.equal(url.searchParams.get('_size'), String(size));
      return ok({ list: [] });
    });
    assert.equal((await f.adapter.search('x', { limit })).complete, true);
  }
  const f = fixture(() => ok({ list: [] }));
  await f.adapter.search('x'.repeat(200));
  assert.equal(f.calls[0].url.searchParams.get('q').length, 200);
});

test('search rejects invalid queries and nonfinite limits before requesting', async () => {
  const f = fixture();
  for (const query of [undefined, null, 1, {}, '', '  ', 'x'.repeat(201)]) await assert.rejects(f.adapter.search(query), TypeError);
  for (const limit of [NaN, Infinity, -Infinity, 'not a number']) await assert.rejects(f.adapter.search('x', { limit }), TypeError);
  assert.equal(f.calls.length, 0);
});

test('search completeness requires both a short page and all reported results', async () => {
  for (const [count, limit, total, complete] of [[0, 100, undefined, true], [1, 100, undefined, true], [1, 1, 1, false], [1, 100, 2, false], [1, 100, 1, true], [0, 100, 1, false]]) {
    const f = fixture(() => ok({ list: Array.from({ length: count }, (_, index) => file(`id-${index}`)) }, total === undefined ? undefined : { _total: total }));
    assert.equal((await f.adapter.search('x', { limit })).complete, complete);
  }
  const nested = fixture(() => ok({ list: [file('one')], metadata: { _total: 2 } }));
  assert.equal((await nested.adapter.search('x')).complete, false);
  const dataTotal = fixture(() => ok({ list: [file('one')], total: 2 }));
  assert.equal((await dataTotal.adapter.search('x')).complete, false);
});

test('search fails closed on malformed entries, totals, pages, and envelopes', async () => {
  for (const data of [null, {}, { list: {} }, { list: [{ fid: 'one', file_name: 'incomplete' }] }, { list: [{ ...file('one'), pdir_fid: '/' }] }]) {
    const f = fixture(() => ok(data));
    await assert.rejects(f.adapter.search('x'), error => ['QUARK_INVALID_RESPONSE', 'QUARK_INVALID_ENTRY'].includes(error.code));
  }
  for (const total of [null, '', ' ', -1, 1.5, 'NaN', false, [], {}]) {
    const f = fixture(() => ok({ list: [] }, { _total: total }));
    await assert.rejects(f.adapter.search('x'), { code: 'QUARK_INVALID_RESPONSE' });
  }
  const page = fixture(() => ok({ list: [] }, { _page: 2 }));
  await assert.rejects(page.adapter.search('x'), { code: 'QUARK_PAGINATION_ERROR' });
  const envelope = fixture(() => apiError(999, 'not allowed'));
  await assert.rejects(envelope.adapter.search('x'), { code: 'QUARK_API_ERROR' });
});

test('rename posts a trimmed name, replaces only the basename, and refreshes cached metadata', async () => {
  for (const original of [entry(), { ...entry(), parentId: 'parent', path: '/Parent/actual.txt' }]) {
    const f = fixture(({ url, method, body }) => {
      assert.equal(url.pathname, '/1/clouddrive/file/rename');
      assert.equal(method, 'POST');
      assert.deepEqual(body, { fid: 'file-1', file_name: 'renamed.txt' });
      return ok({});
    }, { page: { selectedIds: ['file-1'] } });
    const result = await f.adapter.rename(original, '  renamed.txt  ');
    assert.deepEqual(result, { ...original, name: 'renamed.txt', path: original.path.replace('actual.txt', 'renamed.txt') });
    assert.equal(original.name, 'actual.txt');
    if (original.parentId === '0') assert.deepEqual(await f.adapter.selection(), [result]);
    assert.equal(f.calls.length, 1);
  }
});

test('renaming a directory updates its own and descendant directory hints', async () => {
  const folder = { ...entry('folder'), name: 'Folder', path: '/Parent/Folder', parentId: 'parent', isDirectory: true, size: 0 };
  const f = fixture(({ url }) => url.pathname.endsWith('/sort') ? ok({ list: [] }, { _total: 0 }) : ok({}));
  await f.adapter.list({ id: 'folder', name: 'Folder', path: folder.path });
  await f.adapter.list({ id: 'child', name: 'Child', path: '/Parent/Folder/Child' });
  assert.equal((await f.adapter.rename(folder, 'New')).path, '/Parent/New');
  f.setUrl('https://pan.quark.cn/#/list/all/folder-New');
  assert.deepEqual(await f.adapter.currentDirectory(), { id: 'folder', name: 'New', path: '/Parent/New' });
  f.setUrl('https://pan.quark.cn/#/list/all/child-Child');
  assert.equal((await f.adapter.currentDirectory()).path, '/Parent/New/Child');
});

test('rename rejects all reserved characters, dot names, empty names, and oversized names', async () => {
  const f = fixture(() => ok({}));
  for (const name of [undefined, null, 1, '', '  ', '.', '..', ' . ', ' .. ', 'x'.repeat(256), ...Array.from('\\/:*?"<>|', character => `bad${character}name`), 'bad\u0000name', 'bad\u001fname', 'bad\nname']) {
    await assert.rejects(f.adapter.rename(entry(), name), TypeError);
  }
  assert.equal(f.calls.length, 0);
  const result = await f.adapter.rename(entry(), ` ${'x'.repeat(255)} `);
  assert.equal(result.name.length, 255);
  assert.equal(f.calls.length, 1);
});

test('rename, move, and remove reject foreign entries, invalid fids, and every root representation', async () => {
  const f = fixture();
  for (const value of [null, { ...entry(), provider: 'other' }, { ...entry(), accountId: 'other' }, ...['', '/', 'a/b', '../x', null, '0', 0].map(id => ({ ...entry(), id })), { ...entry(), path: '/' }, { ...entry(), path: 'relative' }, { ...entry(), path: '/a/../b' }]) {
    await assert.rejects(f.adapter.rename(value, 'New'), TypeError);
    await assert.rejects(f.adapter.move([value], ROOT), TypeError);
    await assert.rejects(f.adapter.remove([value]), TypeError);
  }
  assert.equal(f.calls.length, 0);
});

test('move and remove validate entire nonempty batches of at most 200 distinct entries', async () => {
  const f = fixture(() => ok({}));
  for (const entries of [undefined, {}, [], new Array(1), [entry(), entry()], Array.from({ length: 201 }, (_, index) => entry(`file-${index}`)), [entry(), { ...entry('bad'), accountId: 'other' }]]) {
    await assert.rejects(f.adapter.move(entries, ROOT), TypeError);
    await assert.rejects(f.adapter.remove(entries), TypeError);
  }
  assert.equal(f.calls.length, 0);
  const entries = Array.from({ length: 200 }, (_, index) => entry(`file-${index}`));
  assert.deepEqual(await f.adapter.move(entries, ROOT), { moved: 200 });
  assert.deepEqual(await f.adapter.remove(entries), { removed: 200 });
  assert.equal(f.calls.length, 2);
});

test('move posts the complete batch and supports root or non-root destinations', async () => {
  for (const target of [ROOT, { id: 'target', path: '/Archive', name: 'Archive' }]) {
    const entries = [entry(), entry('file-2')];
    const f = fixture(({ url, method, body }) => {
      assert.equal(url.pathname, '/1/clouddrive/file/move');
      assert.equal(method, 'POST');
      assert.deepEqual(body, { action_type: 1, to_pdir_fid: target.id, filelist: ['file-1', 'file-2'], exclude_fids: [] });
      return ok({});
    });
    assert.deepEqual(await f.adapter.move(entries, target), { moved: 2 });
    assert.equal(f.calls.length, 1);
    assert.equal(entries[0].path, '/actual.txt');
  }
});

test('move rejects self, same-path, and ancestor destinations without rejecting sibling name prefixes', async () => {
  const folder = { ...entry('folder'), name: 'Folder', path: '/Folder', isDirectory: true, size: 0 };
  const f = fixture(() => ok({}));
  for (const target of [{ id: 'folder', path: '/Elsewhere', name: 'Elsewhere' }, { id: 'other', path: '/Folder', name: 'Folder' }, { id: 'child', path: '/Folder/Child', name: 'Child' }, { id: 'leaf', path: '/Folder/Child/Leaf', name: 'Leaf' }]) {
    await assert.rejects(f.adapter.move([folder], target), /itself or one of its descendants/);
  }
  await assert.rejects(f.adapter.move([{ ...folder, path: '/Folder/' }], { id: 'child', path: '/Folder/Child', name: 'Child' }), TypeError);
  for (const target of [null, { id: '0', path: '/Wrong', name: 'Wrong' }, { id: 'not-root', path: '/', name: '/' }, { id: '/', path: '/Wrong', name: 'Wrong' }]) {
    await assert.rejects(f.adapter.move([folder], target), TypeError);
  }
  assert.equal(f.calls.length, 0);
  assert.deepEqual(await f.adapter.move([folder], { id: 'sibling', path: '/Folder2', name: 'Folder2' }), { moved: 1 });
});

test('move waits for its task and updates cached paths only after completion', async t => {
  let polls = 0;
  const folder = { ...entry('folder'), name: 'Folder', path: '/Folder', isDirectory: true, size: 0 };
  const f = fixture(({ url }) => {
    if (url.pathname.endsWith('/move')) return ok({ task_id: 'move-task' });
    assert.equal(url.pathname, '/1/clouddrive/task');
    assert.equal(url.searchParams.get('task_id'), 'move-task');
    return ok({ status: polls++ === 0 ? 1 : 2 });
  });
  assert.deepEqual(await withFastTimers(t, () => f.adapter.move([folder], { id: 'target', name: 'Archive', path: '/Archive' })), { moved: 1 });
  assert.deepEqual(f.calls.slice(1).map(call => call.url.searchParams.get('retry_index')), ['0', '1']);
  f.setUrl('https://pan.quark.cn/#/list/all/folder-Folder');
  assert.equal((await f.adapter.currentDirectory()).path, '/Archive/Folder');
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
});

test('remove posts action_type 2 and waits for a returned task before reporting success', async t => {
  let polls = 0;
  const f = fixture(({ url, method, body }) => {
    if (url.pathname.endsWith('/delete')) {
      assert.equal(method, 'POST');
      assert.deepEqual(body, { action_type: 2, filelist: ['file-1', 'file-2'], exclude_fids: [] });
      return ok({ task_id: 'delete-task' });
    }
    assert.equal(url.pathname, '/1/clouddrive/task');
    assert.equal(url.searchParams.get('task_id'), 'delete-task');
    return ok({ status: polls++ === 0 ? 0 : 2 });
  });
  assert.deepEqual(await withFastTimers(t, () => f.adapter.remove([entry(), entry('file-2')])), { removed: 2 });
  assert.equal(polls, 2);
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
  const immediate = fixture(() => ok({}));
  assert.deepEqual(await immediate.adapter.remove([entry()]), { removed: 1 });
  assert.equal(immediate.calls.length, 1);
});

test('mutation tasks reject failure, malformed data, and invalid task ids without reporting success', async () => {
  for (const method of ['move', 'remove']) {
    for (const data of [{ status: 3 }, { status: null }, { status: 999 }, null]) {
      const f = fixture(({ url }) => url.pathname.endsWith('/task') ? ok(data) : ok({ task_id: 'mutation-task' }));
      await assert.rejects(f.adapter[method]([entry()], ROOT), { code: data === null ? 'QUARK_INVALID_RESPONSE' : 'QUARK_TASK_FAILED', taskId: 'mutation-task' });
      assert.equal(f.calls.length, 2);
    }
    const malformed = fixture(() => ok({ task_id: '/not-a-task' }));
    await assert.rejects(malformed.adapter[method]([entry()], ROOT), { code: 'QUARK_INVALID_RESPONSE', uncertain: true });
    assert.equal(malformed.calls.length, 1);
  }
});

test('mutation task polling is bounded and retains pending task ids without repeating writes', async t => {
  await withFastTimers(t, async () => {
    for (const method of ['move', 'remove']) {
      const f = fixture(({ url }) => url.pathname.endsWith('/task') ? ok({ status: 1 }) : ok({ task_id: 'pending-task' }));
      await assert.rejects(f.adapter[method]([entry()], ROOT), { code: 'QUARK_TASK_PENDING', taskId: 'pending-task', uncertain: true });
      assert.equal(f.calls.length, 21);
      assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
    }
  });
});

test('mutation writes are never retried after API errors or ambiguous network failures', async () => {
  for (const method of ['rename', 'move', 'remove']) {
    for (const network of [false, true]) {
      const f = fixture(() => {
        if (network) throw new Error('cookie=private transport detail');
        return apiError(23008, 'remote conflict');
      });
      const pending = method === 'rename' ? f.adapter.rename(entry(), 'New') : f.adapter[method]([entry()], ROOT);
      await assert.rejects(pending, error => {
        assert.equal(error.code, network ? 'QUARK_NETWORK_ERROR' : 'QUARK_API_ERROR');
        if (network) assert.equal(error.uncertain, true);
        assert.doesNotMatch(error.message, /private/);
        return true;
      });
      assert.equal(f.calls.length, 1);
      assert.equal(f.logs.length, 0);
    }
  }
});

test('shareStats throttles own-share pages and stops once exact share ids match', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture((call, page) => ok({ list: [page === 1
    ? { share_id: 'other', title: 'same.txt', file_name: 'same.txt', pwd_id: 'wanted', click_pv: 99 }
    : { share_id: 'wanted', title: 'same.txt', share_url: 'private', nickname: 'private', click_pv: 8, save_pv: '2', download_pv: 1 },
  ] }, { _page: page, _size: 1, _total: 10 }));
  assert.deepEqual(await f.adapter.shareStats([]), []);
  assert.equal(f.calls.length, 0);
  const pending = f.adapter.shareStats(['wanted', 'wanted']);
  await new Promise(setImmediate);
  assert.equal(f.calls.length, 1);
  t.mock.timers.tick(300);
  assert.deepEqual(await pending, [{ remoteShareId: 'wanted', downloads: 1, saves: 2, views: 8 }]);
  assert.deepEqual(f.calls.map(call => call.url.searchParams.get('_page')), ['1', '2']);
  for (const { url, method, options } of f.calls) {
    assert.equal(method, 'GET');
    assert.equal(url.origin + url.pathname, 'https://drive-pc.quark.cn/1/clouddrive/share/mypage/detail');
    assert.equal(url.searchParams.get('_size'), '100');
    assert.equal(options.credentials, 'include');
    assert.doesNotMatch(url.href, /wanted|same\.txt/);
  }
  assert.deepEqual([f.logs, f.scripts, f.navigations], [[], [], []]);
});

test('shareStats preserves zero and omits unknown, unrelated or invalid counts', async () => {
  const invalid = [null, false, '', ' ', -1, 1.5, '1e3', [], {}, '9007199254740992'];
  const list = [
    { share_id: 'zero', download_pv: '0', save_pv: 0, click_pv: null },
    { share_id: 'unknown', file_num: 10, click_uv: 3, save_count: 4, download_count: 8 },
    ...invalid.map((value, i) => ({ share_id: `bad-${i}`, download_pv: value, save_pv: value, click_pv: value })),
  ];
  const f = fixture(() => ok({ list }, { _total: 500 }));
  assert.deepEqual(await f.adapter.shareStats(list.map(row => row.share_id)), [{ remoteShareId: 'zero', downloads: 0, saves: 0 }]);
  assert.equal(f.calls.length, 1);
});

test('shareStats distinguishes adjacent large integer IDs and leading zeros without filename matches', async () => {
  const f = fixture(() => new Response(`{"code":0,"data":{"list":[
    {"share_id":9007199254740992,"file_name":"missing","click_pv":91},
    {"share_id":9007199254740993,"click_pv":3},
    {"share_id":7,"title":"007","save_pv":92},
    {"share_id":"007","save_pv":4}
  ]},"metadata":{"_total":4}}`));
  assert.deepEqual(await f.adapter.shareStats(['9007199254740993', '007', 'missing']), [
    { remoteShareId: '9007199254740993', views: 3 }, { remoteShareId: '007', saves: 4 },
  ]);
  assert.equal(f.calls.length, 1);
});

test('shareStats scans at most five pages for unmatched shares', async t => {
  const f = fixture((call, page) => ok({ list: [{ share_id: `record-${page}`, save_pv: 1 }] }, { _page: page, _total: 8 }));
  assert.deepEqual(await withFastTimers(t, () => f.adapter.shareStats(['record-6'])), []);
  assert.equal(f.calls.length, 5);
});

test('shareStats stops on rate limits without retrying or exposing remote details', async t => {
  await withFastTimers(t, async () => {
    for (const [status, code] of [[429, 999], [503, 41012]]) {
      const f = fixture((call, page) => page === 1 ? ok({ list: [{ share_id: 'other' }] }, { _total: 5 })
        : new Response(JSON.stringify({ code, message: 'private https://example.test/', data: { share_id: 'private' } }), { status }));
      await assert.rejects(f.adapter.shareStats(['private']), error => {
        assert.equal(error.code, 'QUARK_RATE_LIMITED');
        assert.equal(error.rateLimited, true);
        assert.equal(error.retryable, false);
        assert.doesNotMatch(`${error.stack} ${JSON.stringify(error)}`, /private|example\.test/);
        return true;
      });
      assert.equal(f.calls.length, 2);
      assert.equal(f.logs.length, 0);
    }
  });
});

test('checkShare posts the official pwd_id and passcode and reports active only with a stoken', async () => {
  for (const code of ['', 'A1b2']) {
    const f = fixture(({ url, method, body }) => {
      assert.equal(url.pathname, '/1/clouddrive/share/sharepage/token');
      assert.equal(method, 'POST');
      assert.deepEqual(body, { pwd_id: 'officialToken', passcode: code });
      return ok({ stoken: 'private-stoken' });
    });
    const result = await f.adapter.checkShare({ provider: 'quark', url: 'https://pan.quark.cn/s/officialToken/?from=pc', code });
    assert.equal(result.status, 'active');
    assert.equal(result.reason, undefined);
    assert.equal(new Date(result.checkedAt).toISOString(), result.checkedAt);
    assert.doesNotMatch(JSON.stringify(result), /private-stoken/);
    assert.equal(f.calls.length, 1);
    assert.equal(f.logs.length, 0);
  }
});

test('checkShare classifies every expired, revoked, and wrong-passcode code', async () => {
  for (const [codes, status] of [[[41004, 41008, 41010], 'expired'], [[41003, 41006, 41009, 41011, 41028], 'revoked'], [[41002], 'active']]) {
    for (const code of codes) for (const remoteCode of [code, String(code)]) {
      const f = fixture(() => apiError(remoteCode, code === 41002 ? 'invalid passcode' : 'unavailable'));
      const result = await f.adapter.checkShare({ provider: 'quark', url: 'https://pan.quark.cn/s/token' });
      assert.equal(result.status, status);
      assert.equal(result.reason, code === 41002 ? '\u63d0\u53d6\u7801\u4e0d\u5339\u914d' : undefined);
      assert.equal(new Date(result.checkedAt).toISOString(), result.checkedAt);
      assert.equal(f.calls.length, 1);
    }
  }
});

test('checkShare classifies message-only failures without exposing the remote reason', async () => {
  for (const [messages, status] of [[['\u5df2\u8fc7\u671f', 'link expired'], 'expired'], [['\u5df2\u53d6\u6d88', '\u5df2\u5220\u9664', '\u8fdd\u89c4', '\u4e0d\u5b58\u5728', 'invalid link', 'deleted', 'cancelled'], 'revoked'], [['\u63d0\u53d6\u7801\u9519\u8bef', 'invalid passcode'], 'active']]) {
    for (const message of messages) {
      const f = fixture(() => apiError(999, `${message} stoken=private-stoken`));
      const result = await f.adapter.checkShare({ provider: 'quark', url: 'https://pan.quark.cn/s/token' });
      assert.equal(result.status, status);
      assert.equal(result.reason, status === 'active' ? '\u63d0\u53d6\u7801\u4e0d\u5339\u914d' : undefined);
      assert.doesNotMatch(JSON.stringify(result), /private-stoken/);
      assert.equal(f.logs.length, 0);
    }
  }
});

test('checkShare returns unknown for unclassified errors, transport failures, and missing token confirmation', async () => {
  for (const response of [
    () => apiError(999, 'unexpected failure'),
    () => new Response('invalid private JSON', { status: 200 }),
    () => { throw new Error('private network detail'); },
    () => ok({}),
    () => ok(null),
    () => ok({ stoken: '' }),
    () => ok({ stoken: {} }),
    () => new Response(JSON.stringify({ status: 200, data: { stoken: 'private-stoken' } }), { status: 200 }),
  ]) {
    const f = fixture(response);
    const result = await f.adapter.checkShare({ provider: 'quark', url: 'https://pan.quark.cn/s/token' });
    assert.equal(result.status, 'unknown');
    assert.equal(result.reason, undefined);
    assert.doesNotMatch(JSON.stringify(result), /private/);
    assert.equal(f.calls.length, 1);
  }
});

test('checkShare does not swallow rate-limit or login-required errors', async () => {
  for (const [code, expected] of [[41012, 'QUARK_RATE_LIMITED'], [31001, 'QUARK_LOGIN_REQUIRED']]) {
    const f = fixture(() => apiError(code, 'unavailable'));
    await assert.rejects(f.adapter.checkShare({ provider: 'quark', url: 'https://pan.quark.cn/s/token' }), { code: expected });
    assert.equal(f.calls.length, 1);
  }
});

test('checkShare and transferShare reject foreign, credential-bearing, non-HTTPS, or malformed URLs before requests', async () => {
  const f = fixture();
  for (const url of [undefined, null, {}, 'not a URL', 'javascript:alert(1)', 'http://pan.quark.cn/s/token', 'https://attacker.example/s/token', 'https://pan.quark.cn.evil.test/s/token', 'https://user:private@pan.quark.cn/s/token', 'https://pan.quark.cn:8443/s/token', 'https://pan.quark.cn/download/token', 'https://pan.quark.cn/s/', 'https://pan.quark.cn/s/a/b', 'https://pan.quark.cn/s/%2ftoken']) {
    await assert.rejects(f.adapter.checkShare({ provider: 'quark', url }), TypeError);
    await assert.rejects(f.adapter.transferShare({ url, target: ROOT }), TypeError);
  }
  for (const share of [null, {}, { provider: 'other', url: 'https://pan.quark.cn/s/token' }]) await assert.rejects(f.adapter.checkShare(share), TypeError);
  assert.equal(f.calls.length, 0);
});

test('transferShare validates the target and passcode before obtaining a token', async () => {
  const f = fixture();
  const url = 'https://pan.quark.cn/s/token';
  for (const code of [null, 1234, 'bad', 'abcde', 'a b1', '\u4e2d\u6587\u4ee3\u7801', 'A1b2\n']) {
    await assert.rejects(f.adapter.transferShare({ url, code, target: ROOT }), TypeError);
  }
  for (const target of [undefined, null, { id: 'target', path: '/', name: '/' }, { id: '0', path: '/Other', name: 'Other' }, { id: '/', path: '/Other', name: 'Other' }]) {
    await assert.rejects(f.adapter.transferShare({ url, target }), TypeError);
  }
  assert.equal(f.calls.length, 0);
});

test('transferShare performs token, detail, before-list, save, bounded task polling, then after-list', async t => {
  const target = { id: 'target', path: '/Archive', name: 'Archive' };
  let submissions = 0;
  let listings = 0;
  let polls = 0;
  const f = fixture(({ url, method, body, options }) => {
    assert.equal(url.origin, 'https://drive-pc.quark.cn');
    assert.equal(options.credentials, 'include');
    if (url.pathname.endsWith('/token')) {
      assert.equal(method, 'POST');
      assert.deepEqual(body, { pwd_id: 'officialToken', passcode: 'A1b2' });
      return ok({ stoken: 'private-stoken' });
    }
    if (url.pathname.endsWith('/detail')) {
      assert.equal(method, 'GET');
      for (const [key, value] of Object.entries({ pwd_id: 'officialToken', stoken: 'private-stoken', pdir_fid: '0', force: '0', _page: '1', _size: '100', _fetch_banner: '0', _fetch_share: '1', _fetch_total: '1', _sort: 'file_type:asc,updated_at:desc' })) {
        assert.equal(url.searchParams.get(key), value);
      }
      return ok({ list: [{ fid: 'shared-file', share_fid_token: 'private-fid-token' }, { fid: 'shared-folder', share_fid_token: 'private-folder-token' }] });
    }
    if (url.pathname.endsWith('/sort')) {
      assert.equal(url.searchParams.get('pdir_fid'), 'target');
      const files = [file('old', 'same.txt', 'target')];
      if (listings++ > 0) files.push(file('saved-file', 'same.txt', 'target'), file('private', 'private.txt', 'target'), file('saved-folder', 'Folder', 'target', true));
      return ok({ list: files }, { _total: files.length });
    }
    if (url.pathname.endsWith('/save')) {
      assert.equal(submissions, 1);
      assert.equal(method, 'POST');
      assert.deepEqual(body, { fid_list: ['shared-file', 'shared-folder'], fid_token_list: ['private-fid-token', 'private-folder-token'], to_pdir_fid: 'target', pwd_id: 'officialToken', stoken: 'private-stoken', pdir_fid: '0', scene: 'link' });
      return ok({ task_id: 'save-task' });
    }
    assert.equal(url.pathname, '/1/clouddrive/task');
    assert.equal(url.searchParams.get('task_id'), 'save-task');
    assert.equal(url.searchParams.get('retry_index'), String(polls));
    return ok(polls++ === 0 ? { status: 1 } : { status: 2, save_as_top_fids: ['saved-file', 'saved-folder'] });
  });
  const onSubmitting = async () => {
    await Promise.resolve();
    assert.deepEqual(f.calls.map(call => call.url.pathname.split('/').at(-1)), ['token', 'detail', 'sort']);
    submissions++;
  };
  const result = await withFastTimers(t, () => f.adapter.transferShare({ url: 'https://pan.quark.cn/s/officialToken', code: 'A1b2', target, onSubmitting }));
  assert.deepEqual(f.calls.map(call => call.url.pathname.split('/').at(-1)), ['token', 'detail', 'sort', 'save', 'task', 'task', 'sort']);
  assert.deepEqual(result.entries.map(value => value.id), ['saved-file', 'saved-folder']);
  assert.equal(result.entries[0].path, '/Archive/same.txt');
  assert.equal(result.entries[0].accountId, ACCOUNT.id);
  assert.equal(result.entries[1].isDirectory, true);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.equal(f.calls.filter(call => call.url.pathname.endsWith('/save')).length, 1);
  assert.equal(f.logs.length, 0);
});

test('transferShare supports immediate saves, default empty passcodes, and the root destination', async () => {
  const f = transferFixture({ '/share/sharepage/save': () => ok({}) });
  const result = await f.adapter.transferShare({ url: 'https://pan.quark.cn/s/token', target: ROOT });
  assert.deepEqual(result.entries.map(value => value.id), ['saved-file']);
  assert.equal(result.entries[0].path, '/saved.txt');
  assert.equal(f.calls[0].body.passcode, '');
  assert.equal(f.calls.find(call => call.url.pathname.endsWith('/save')).body.to_pdir_fid, '0');
  assert.equal(f.calls.some(call => call.url.pathname.endsWith('/task')), false);
});

test('transferShare accepts top-level and nested save_as_top_fids even when saved ids existed before', async () => {
  for (const data of [{ status: 2, save_as_top_fids: ['saved-file'] }, { status: 2, save_as: { save_as_top_fids: ['saved-file'] } }]) {
    const f = transferFixture({
      '/file/sort': () => ok({ list: [file('saved-file')] }, { _total: 1 }),
      '/task': () => ok(data),
    });
    assert.deepEqual((await f.adapter.transferShare({ url: 'https://pan.quark.cn/s/token', target: ROOT })).entries.map(value => value.id), ['saved-file']);
  }
});

test('transferShare keeps IDs from the save response if the task returns no IDs', async () => {
  let listings = 0;
  const f = transferFixture({
    '/share/sharepage/save': () => ok({ task_id: 'save-task', save_as_top_fids: ['confirmed'] }),
    '/task': () => ok({ status: 2, save_as_top_fids: [] }),
    '/file/sort': () => listings++ ? ok({ list: [file('other', 'saved.txt'), file('confirmed')] }, { _total: 2 }) : ok({ list: [] }, { _total: 0 }),
  });
  const result = await f.adapter.transferShare({ url: 'https://pan.quark.cn/s/token', target: ROOT });
  assert.deepEqual(result.entries.map(item => item.id), ['confirmed']);
});

test('transferShare without IDs requires one unique new metadata match per source, including numbered copies', async () => {
  const source = { ...file('source', 'report.txt'), share_fid_token: 'test-token' };
  const folder = { fid: 'folder', file_name: 'Folder', file_type: 0, share_fid_token: 'folder-token' };
  const old = file('old', 'report.txt');
  const copy = file('copy', 'report (1).txt');
  const savedFolder = file('saved-folder', 'Folder', '0', true);
  const sibling = file('private');
  for (const { sources, added, expected } of [
    { sources: [source, folder], added: [savedFolder, sibling, copy], expected: ['copy', 'saved-folder'] },
    { sources: [{ fid: 'source', share_fid_token: 'test-token' }], added: [sibling] },
    { sources: [source], added: [sibling] },
    { sources: [folder], added: [file('new', 'Folder')] },
    { sources: [source], added: [{ ...copy, size: 456 }] },
    { sources: [source, folder], added: [copy, sibling] },
    { sources: [source], added: [copy, file('other', 'report (2).txt')] },
  ]) {
    let listings = 0;
    const f = transferFixture({
      '/share/sharepage/detail': () => ok({ list: sources }, { _total: sources.length }),
      '/file/sort': () => {
        const list = listings++ ? [old, ...added] : [old];
        return ok({ list }, { _total: list.length });
      },
    });
    const result = f.adapter.transferShare({ url: 'https://pan.quark.cn/s/token', target: ROOT });
    if (expected) assert.deepEqual((await result).entries.map(item => item.id), expected);
    else await assert.rejects(result, { code: 'QUARK_INVALID_RESPONSE', taskId: 'save-task', uncertain: true });
    assert.equal(f.calls.filter(call => call.url.pathname.endsWith('/save')).length, 1);
  }
});

test('transferShare propagates checkpoint rejection before saving and never checkpoints failed verification', async () => {
  const cancelled = new Error('cancelled');
  let submissions = 0;
  const options = { url: 'https://pan.quark.cn/s/token', code: 'A1b2', target: ROOT, onSubmitting: async () => {
    submissions++;
    await Promise.resolve();
    throw cancelled;
  } };
  const denied = transferFixture({ '/share/sharepage/token': () => apiError(41002, 'invalid passcode') });
  await assert.rejects(denied.adapter.transferShare(options), { code: 'QUARK_API_ERROR' });
  assert.equal(submissions, 0);
  const f = transferFixture();
  await assert.rejects(f.adapter.transferShare(options), error => error === cancelled);
  assert.equal(submissions, 1);
  assert.deepEqual(f.calls.map(call => call.url.pathname.split('/').at(-1)), ['token', 'detail', 'sort']);
});

test('transferShare refuses incomplete share details before checkpointing or saving', async () => {
  const list = Array.from({ length: 100 }, (_, i) => ({ fid: `source-${i}`, share_fid_token: 'test-token' }));
  for (const detail of [
    () => ok({ list }, { _total: '101' }), () => ok({ list }),
    () => ok({ list: list.slice(0, 1), metadata: { _total: 2 } }),
    () => ok({ list: list.slice(0, 1), total: 2 }), () => ok({ list: list.slice(0, 1), has_more: true }),
    () => ok({ list: list.slice(0, 1) }, { _page: 2 }),
  ]) {
    let submitted = false;
    const f = transferFixture({ '/share/sharepage/detail': detail });
    await assert.rejects(f.adapter.transferShare({ url: 'https://pan.quark.cn/s/token', target: ROOT,
      onSubmitting: () => { submitted = true; } }), { code: 'QUARK_PAGINATION_ERROR' });
    assert.equal(submitted, false);
    assert.equal(f.calls.length, 2);
  }
});

test('transferShare rejects missing tokens and empty or malformed share details before any save', async () => {
  for (const stoken of [undefined, null, '', ' ', {}, 'private\nvalue']) {
    const f = transferFixture({ '/share/sharepage/token': () => ok({ stoken }) });
    await assert.rejects(f.adapter.transferShare({ url: 'https://pan.quark.cn/s/token', target: ROOT }), { code: 'QUARK_INVALID_RESPONSE' });
    assert.equal(f.calls.length, 1);
  }
  for (const data of [null, {}, { list: [] }, { list: {} }, { list: [null] }, { list: [{ fid: '0', share_fid_token: 'private' }] }, { list: [{ fid: '/bad', share_fid_token: 'private' }] }, { list: [{ fid: 'real' }] }, { list: [{ fid: 'real', share_fid_token: '' }] }, { list: [{ fid: 'real', share_fid_token: {} }] }, { list: [{ fid: 'duplicate', share_fid_token: 'private' }, { fid: 'duplicate', share_fid_token: 'private' }] }]) {
    const f = transferFixture({ '/share/sharepage/detail': () => ok(data) });
    await assert.rejects(f.adapter.transferShare({ url: 'https://pan.quark.cn/s/token', target: ROOT }), error => {
      assert.equal(error.code, 'QUARK_INVALID_RESPONSE');
      assert.doesNotMatch(error.message, /private/);
      return true;
    });
    assert.equal(f.calls.length, 2);
    assert.equal(f.logs.length, 0);
  }
});

test('transferShare never saves after an incomplete before-list', async () => {
  const f = transferFixture({ '/file/sort': () => ok({ list: [] }, { _total: 1 }) });
  let submitted = false;
  await assert.rejects(f.adapter.transferShare({ url: 'https://pan.quark.cn/s/token', target: ROOT,
    onSubmitting: () => { submitted = true; } }), { code: 'QUARK_PAGINATION_ERROR' });
  assert.equal(submitted, false);
  assert.equal(f.calls.length, 3);
  assert.equal(f.calls.some(call => call.url.pathname.endsWith('/save')), false);
});

test('transferShare never repeats an ambiguous save and does not expose token or transport secrets', async () => {
  for (const network of [false, true]) {
    const f = transferFixture({ '/share/sharepage/save': () => {
      if (network) throw new Error('private-stoken test-fid-token cookie=private');
      return apiError(999, 'stoken=test-stoken share_fid_token=test-fid-token passcode=A1b2 cookie=private');
    } });
    await assert.rejects(f.adapter.transferShare({ url: 'https://pan.quark.cn/s/token', code: 'A1b2', target: ROOT }), error => {
      assert.equal(error.code, network ? 'QUARK_NETWORK_ERROR' : 'QUARK_API_ERROR');
      if (network) assert.equal(error.uncertain, true);
      assert.doesNotMatch(`${error.stack} ${JSON.stringify(error)}`, /test-stoken|test-fid-token|A1b2|private/);
      return true;
    });
    assert.equal(f.calls.length, 4);
    assert.equal(f.calls.filter(call => call.url.pathname.endsWith('/save')).length, 1);
    assert.equal(f.logs.length, 0);
  }
});

test('transferShare rejects failed and indefinitely pending save tasks without another save or after-list', async t => {
  const failed = transferFixture({ '/task': () => ok({ status: 3 }) });
  await assert.rejects(failed.adapter.transferShare({ url: 'https://pan.quark.cn/s/token', target: ROOT }), { code: 'QUARK_TASK_FAILED', taskId: 'save-task' });
  assert.equal(failed.calls.length, 5);
  const pending = transferFixture({ '/task': () => ok({ status: 1 }) });
  await assert.rejects(withFastTimers(t, () => pending.adapter.transferShare({ url: 'https://pan.quark.cn/s/token', target: ROOT })), { code: 'QUARK_TASK_PENDING', taskId: 'save-task', uncertain: true });
  assert.equal(pending.calls.filter(call => call.url.pathname.endsWith('/task')).length, 20);
  assert.equal(pending.calls.filter(call => call.url.pathname.endsWith('/save')).length, 1);
  assert.equal(pending.calls.filter(call => call.url.pathname.endsWith('/sort')).length, 1);
});

test('transferShare fails closed when saved fids or the after-list cannot confirm the saved entries', async () => {
  for (const topFids of [null, 'bad', ['0'], ['/bad'], [null], ['not-in-target'], ['saved-file', 'missing'], ['saved-file', 'saved-file']]) {
    const f = transferFixture({ '/task': () => ok({ status: 2, save_as_top_fids: topFids }) });
    await assert.rejects(f.adapter.transferShare({ url: 'https://pan.quark.cn/s/token', target: ROOT }), { code: 'QUARK_INVALID_RESPONSE', uncertain: true });
    assert.equal(f.calls.filter(call => call.url.pathname.endsWith('/save')).length, 1);
  }
  for (const total of [0, 1]) {
    const f = transferFixture({ '/file/sort': () => ok({ list: [] }, { _total: total }) });
    await assert.rejects(f.adapter.transferShare({ url: 'https://pan.quark.cn/s/token', target: ROOT }), { code: total === 1 ? 'QUARK_PAGINATION_ERROR' : 'QUARK_INVALID_RESPONSE' });
  }
  let listings = 0;
  const f = transferFixture({ '/file/sort': () => ok({ list: [] }, { _total: listings++ === 0 ? 0 : 1 }) });
  await assert.rejects(f.adapter.transferShare({ url: 'https://pan.quark.cn/s/token', target: ROOT }), { code: 'QUARK_INVALID_RESPONSE', uncertain: true });
});

test('transferShare retains the save task id and an uncertain outcome if final verification fails', async () => {
  let listings = 0;
  const f = transferFixture({ '/file/sort': () => listings++ === 0 ? ok({ list: [] }, { _total: 0 }) : ok({ list: [{ fid: 'incomplete' }] }, { _total: 1 }) });
  await assert.rejects(f.adapter.transferShare({ url: 'https://pan.quark.cn/s/token', target: ROOT }), { code: 'QUARK_INVALID_ENTRY', taskId: 'save-task', uncertain: true });
  assert.equal(f.calls.filter(call => call.url.pathname.endsWith('/save')).length, 1);
  assert.equal(f.calls.filter(call => call.url.pathname.endsWith('/sort')).length, 2);
});

test('rate limits during transfer detail reads or mutation polling stop without retries or extra writes', async () => {
  const transfer = transferFixture({ '/share/sharepage/detail': () => apiError(40001, 'verification required') });
  await assert.rejects(transfer.adapter.transferShare({ url: 'https://pan.quark.cn/s/token', target: ROOT }), { code: 'QUARK_RATE_LIMITED', rateLimited: true, retryable: false });
  assert.equal(transfer.calls.length, 2);
  const move = fixture(({ url }) => url.pathname.endsWith('/move') ? ok({ task_id: 'move-task' }) : apiError(41017, 'verification required'));
  await assert.rejects(move.adapter.move([entry()], ROOT), { code: 'QUARK_RATE_LIMITED', rateLimited: true, retryable: false, taskId: 'move-task' });
  assert.equal(move.calls.length, 2);
});

test('inspect handles live Quark account/info code=OK envelope for both guest and signed-in sessions', async () => {
  const guest = fixture(({ url }) => {
    if (url.pathname === '/account/info') {
      return new Response(JSON.stringify({ success: true, data: {}, code: 'OK' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ status: 401, code: 31001, message: 'require login [guest]' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
  }, { url: 'https://pan.quark.cn/' });
  assert.deepEqual(await guest.adapter.inspect(), { connection: 'login_required', directory: ROOT });

  const signedIn = fixture(({ url }) => {
    if (url.pathname === '/account/info') {
      return new Response(JSON.stringify({ success: true, data: { uid: 'q-live-uid', nickname: 'Quark Live' }, code: 'OK' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return ok({ list: [] });
  }, { url: 'https://pan.quark.cn/' });
  assert.deepEqual(await signedIn.adapter.inspect(), { connection: 'connected', remoteUserId: 'q-live-uid', name: 'Quark Live', directory: ROOT });

  const clouddriveRejectsOk = fixture(() => new Response(JSON.stringify({ success: true, code: 'OK', data: { list: [] } }), { status: 200 }));
  await assert.rejects(clouddriveRejectsOk.adapter.list(ROOT), error => error.code === 'QUARK_API_ERROR');
});
