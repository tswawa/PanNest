'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { createAdapter, FEATURES } = require('../electron/providers/uc.cjs');

const ACCOUNT = { id: 'test-uc', provider: 'uc' };
const ROOT = { id: '0', name: '/', path: '/' };
const HOME = 'https://drive.uc.cn/list#/list/all';
function ok(data, metadata) {
  return new Response(JSON.stringify({ status: 200, code: 0, data, ...(metadata ? { metadata } : {}) }));
}
function rejected(code, message = '', status = 200) {
  return new Response(JSON.stringify({ status: status === 200 ? 400 : status, code, message }), { status });
}
function raw(fid, fileName = `${fid}.txt`, parent = '0', directory = false) {
  return { fid, file_name: fileName, pdir_fid: parent, file: !directory, dir: directory, file_type: directory ? 0 : 1,
    size: directory ? 0 : 123, updated_at: 1700000000000 };
}
function entry(fid = 'f1', fileName = 'actual.txt', directory = false) {
  return { id: fid, provider: 'uc', accountId: ACCOUNT.id, parentId: '0', name: fileName, path: `/${fileName}`,
    isDirectory: directory, size: directory ? 0 : 123 };
}
function fixture(handler = () => { throw new Error('Unexpected request'); }, config = {}) {
  let url = config.url || HOME;
  let selected = config.selected || [];
  const calls = [];
  const results = [];
  const navigations = [];
  const context = {
    account: { ...ACCOUNT },
    session: new Proxy({}, { get() { throw new Error('Session credential/network access is forbidden'); } }),
    webContents: {
      getURL: () => url,
      loadURL: async value => { url = value; navigations.push(value); },
      executeJavaScript: async (script, userGesture) => {
        assert.equal(userGesture, false);
        const sandbox = {
          location: { origin: new URL(url).origin, href: url }, URL, AbortController, setTimeout, clearTimeout,
          document: { querySelectorAll: selector => selector.startsWith('.ant-table-row-selected')
            ? selected.map(fid => ({ getAttribute: attr => attr === 'data-row-key' ? fid : null })) : [] },
          fetch: async (href, options) => {
            const call = { url: new URL(href), options, body: options.body === undefined ? undefined : JSON.parse(options.body) };
            calls.push(call);
            assert.equal(options.credentials, 'include');
            assert.equal(options.redirect, 'error');
            assert.equal(options.cache, 'no-store');
            assert.ok(options.signal);
            assert.ok(!Object.keys(options.headers).some(key => /cookie|authorization/i.test(key)));
            if (call.url.origin === 'https://pc-api.uc.cn') {
              assert.equal(call.url.searchParams.get('pr'), 'UCBrowser');
              assert.equal(call.url.searchParams.get('fr'), 'pc');
            }
            return handler(call, calls.length);
          },
        };
        for (const key of ['localStorage', 'sessionStorage']) Object.defineProperty(sandbox, key, { get() { throw new Error(`${key} access forbidden`); } });
        Object.defineProperty(sandbox.document, 'cookie', { get() { throw new Error('Cookie access forbidden'); } });
        const result = await vm.runInNewContext(script, sandbox);
        const plain = JSON.parse(JSON.stringify(result));
        results.push(plain);
        return plain;
      },
    },
    getObserved: () => ({url,responses:config.responses||[]}),
  };
  return { adapter: createAdapter(context), calls, results, navigations, context,
    setUrl: value => { url = value; }, setSelected: value => { selected = value; } };
}
function endpoint(call) { return call.url.pathname.replace('/1/clouddrive', ''); }
async function fastTimers(t, operation) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let settled;
  operation().then(value => { settled = { value }; }, error => { settled = { error }; });
  for (let i = 0; !settled && i < 100; i++) { await new Promise(setImmediate); t.mock.timers.tick(600); }
  assert.ok(settled, 'Bounded task polling must settle');
  if (settled.error) throw settled.error;
  return settled.value;
}

test('integration contract exposes module features, share options and official routes', async () => {
  const { adapter } = fixture();
  assert.deepEqual(Object.keys(FEATURES), ['list', 'search', 'createFolder', 'rename', 'move', 'remove', 'upload', 'share', 'transfer', 'shareStats']);
  assert.ok(Object.values(FEATURES).every(value => value === true));
  assert.equal(adapter.features, FEATURES);
  for (const method of ['inspect', 'inspectIdentity', 'currentDirectory', 'list', 'quota', 'search', 'createFolder', 'rename', 'move', 'remove', 'selection', 'createShare', 'resumeShare', 'shareStats', 'checkShare', 'transferShare', 'locate']) assert.equal(typeof adapter[method], 'function', method);
  assert.deepEqual(adapter.rootDirectory, ROOT);
  assert.equal(adapter.directoryUrl(ROOT), HOME);
  assert.equal(adapter.directoryUrl({ id: 'folder1', name: '中文 空格', path: '/中文 空格' }), 'https://drive.uc.cn/list#/list/all/folder1-%E4%B8%AD%E6%96%87%20%E7%A9%BA%E6%A0%BC');
  assert.deepEqual(await adapter.currentDirectory(), ROOT);
  assert.deepEqual(adapter.capabilities.passwordModes, ['none', 'random', 'custom']);
  assert.deepEqual(adapter.capabilities.expireDays, [0, 1, 7, 30]);
  assert.equal(adapter.capabilities.source, `UC desktop: ${adapter.capabilities.evidence[0]}`);
  assert.equal(adapter.uploadInputSelector(), 'input[type="file"]:not([webkitdirectory])');
});

test('root upload readiness requires a fresh list response and accepts the official omitted root parameter',async()=>{
  const observations=[{url:'https://pc-api.uc.cn/1/clouddrive/file/sort?pr=UCBrowser&fr=pc',at:99,body:{status:200,code:0,data:{list:[]}}}];
  const f=fixture(undefined,{responses:observations});
  assert.equal((await f.adapter.navigationSnapshot(ROOT,{since:100})).ready,false);
  observations[0].at=101;
  assert.equal((await f.adapter.navigationSnapshot(ROOT,{since:100})).ready,true);
  observations[0].url+='&pdir_fid=other-directory';
  assert.equal((await f.adapter.navigationSnapshot(ROOT,{since:100})).ready,false);
  assert.equal(f.calls.length,0,'Checking readiness never submits a cloud request');
});

test('identity projects API uid/nickname inside the page without exporting credential fields', async () => {
  const f = fixture(call => call.url.pathname === '/account/info'
    ? new Response('{"success":true,"code":"OK","data":{"uid":9007199254740993,"nickname":"示例网盘用户","kps":"DO-NOT-EXPORT","mobilekps":"DO-NOT-EXPORT"}}')
    : ok({ list: [] }, { _total: 0 }));
  assert.deepEqual(await f.adapter.inspect(), { connection: 'connected', directory: ROOT, remoteUserId: '9007199254740993', name: '示例网盘用户' });
  assert.ok(!JSON.stringify(f.results).includes('DO-NOT-EXPORT'));
  assert.ok(!JSON.stringify(f.results).includes('kps'));
  assert.equal(f.calls.length, 2);
});

test('an interrupted UC identity read retries once without repeating any write or login rejection', async t => {
  const f=fixture((call,n)=>{
    if(n===1||n===3)throw Error('interrupted');
    return endpoint(call)==='/account/info' ? Response.json({success:true,code:'OK',data:{uid:456}}) : ok({list:[]});
  });
  const result=await fastTimers(t,()=>f.adapter.inspectIdentity());
  assert.equal(result.remoteUserId,'456');
  assert.deepEqual(f.calls.map(endpoint),['/account/info','/account/info','/file/sort','/file/sort']);
  assert.ok(f.calls.every(c=>c.options.method==='GET'));
  const expired=fixture(()=>rejected(401,'',401));
  assert.equal((await expired.adapter.inspect()).connection,'login_required');
  assert.equal(expired.calls.length,1);
});

test('missing identity remains unconfirmed; login errors and drive restrictions never become connected', async () => {
  const missing = fixture(call => call.url.pathname === '/account/info' ? new Response(JSON.stringify({ success: true, code: 'OK', data: { nickname: '示例网盘用户' } })) : ok({ list: [] }));
  assert.deepEqual(await missing.adapter.inspectIdentity(), { connection: 'unknown', identityUnavailable: true, directory: ROOT, name: '示例网盘用户' });
  const signedOut = fixture(() => rejected(401, '未登录', 401));
  assert.deepEqual(await signedOut.adapter.inspect(), { connection: 'login_required', directory: ROOT });
  const blocked = fixture(call => call.url.pathname === '/account/info' ? new Response(JSON.stringify({ success: true, code: 'OK', data: { uid: 123, nickname: '示例网盘用户' } })) : rejected(42001, '账号涉嫌违规，暂时无法使用该功能'));
  await assert.rejects(blocked.adapter.inspect(), { code: 'UC_API_ERROR', remoteCode: 42001 });
});

test('quota uses real byte values and rejects missing, negative and rounded capacities', async () => {
  const f = fixture(call => {
    assert.equal(endpoint(call), '/member');
    assert.equal(call.url.searchParams.get('fetch_subscribe'), 'true');
    return ok({ use_capacity: '3774873', total_capacity: 10737418240 });
  });
  const quota = await f.adapter.quota();
  assert.equal(quota.used, 3774873);
  assert.equal(quota.total, 10737418240);
  assert.ok(Date.parse(quota.updatedAt));
  for (const data of [{}, { use_capacity: -1, total_capacity: 1 }, { use_capacity: 0, total_capacity: 9007199254740992 }, { use_capacity: null, total_capacity: 10 }]) await assert.rejects(fixture(() => ok(data)).adapter.quota(), { code: 'UC_INVALID_RESPONSE' });
});

test('paged directory normalizes real UC records and follows total across short pages', async () => {
  const f = fixture(call => {
    const page = Number(call.url.searchParams.get('_page'));
    assert.equal(endpoint(call), '/file/sort');
    assert.equal(call.url.searchParams.get('pdir_fid'), '0');
    return ok({ list: page === 1 ? [raw('d1', 'Parent', '0', true)] : [raw('f1')] }, { _total: 2, _page: page, _size: 100 });
  });
  const result = await f.adapter.list(ROOT);
  assert.equal(result.complete, true);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(result.entries[0], { ...entry('d1', 'Parent', true), modifiedAt: '2023-11-14T22:13:20.000Z' });
  assert.equal(result.entries[1].id, 'f1');
});

test('pagination duplicates, changed totals, and premature emptiness remain incomplete', async () => {
  for (const variant of ['duplicate', 'total-change', 'empty']) {
    const f = fixture(call => {
      const page = Number(call.url.searchParams.get('_page'));
      return ok({ list: page === 1 ? [raw('f1')] : variant === 'empty' ? [] : [raw(variant === 'duplicate' ? 'f1' : 'f2')] }, { _total: variant === 'total-change' && page > 1 ? 3 : 2, _page: page });
    });
    assert.equal((await f.adapter.list(ROOT)).complete, false, variant);
    assert.ok(f.calls.length <= 4);
  }
});

test('wrong pages and malformed records fail instead of returning an empty successful list', async () => {
  await assert.rejects(fixture(() => ok({ list: [] }, { _page: 2, _total: 0 })).adapter.list(ROOT), { code: 'UC_PAGINATION_ERROR' });
  for (const data of [{}, { list: null }, { list: [raw('f1', 'wrong.txt', 'other')] }, { list: [{ ...raw('f1'), file: true, dir: true }] }, { list: [{ ...raw('f1'), fid: 9007199254740992 }] }, { list: [{ ...raw('f1'), size: -1 }] }]) await assert.rejects(fixture(() => ok(data)).adapter.list(ROOT));
  await assert.rejects(fixture(() => ok({ list: [] }, { _total: null })).adapter.list(ROOT));
});

test('nested directory ancestry uses file/info, never a guessed root path', async () => {
  const f = fixture(call => {
    assert.equal(endpoint(call), '/file/info');
    const fid = call.url.searchParams.get('fid');
    return ok(fid === 'child' ? raw('child', 'Nested', 'parent', true) : raw('parent', 'Parent', '0', true));
  }, { url: 'https://drive.uc.cn/list#/list/all/child-Nested' });
  assert.deepEqual(await f.adapter.currentDirectory(), { id: 'child', name: 'Nested', path: '/Parent/Nested' });
  assert.equal(f.calls.length, 2);
  const cycle = fixture(() => ok(raw('child', 'Nested', 'child', true)), { url: 'https://drive.uc.cn/list#/list/all/child-Nested' });
  await assert.rejects(cycle.adapter.currentDirectory(), { code: 'UC_DIRECTORY_UNAVAILABLE' });
  assert.equal(cycle.calls.length, 1);
});

test('search resolves real parent IDs and requests plain file names', async () => {
  const f = fixture(call => {
    if (endpoint(call) === '/file/search') {
      assert.equal(call.url.searchParams.get('q'), 'movie');
      assert.equal(call.url.searchParams.get('_is_hl'), '0');
      return ok({ list: [raw('f1', 'movie.mp4', 'parent')] }, { _total: 1, _page: 1 });
    }
    assert.equal(call.url.searchParams.get('fid'), 'parent');
    return ok(raw('parent', 'Videos', '0', true));
  });
  const result = await f.adapter.search(' movie ');
  assert.equal(result.entries[0].path, '/Videos/movie.mp4');
  assert.equal(result.entries[0].parentId, 'parent');
  assert.equal(result.complete, true);
  await assert.rejects(f.adapter.search(''));
});

test('folder creation and rename send verified UC JSON fields and return owned entries', async () => {
  const f = fixture(call => {
    if (endpoint(call) === '/file') {
      assert.deepEqual(call.body, { pdir_fid: '0', file_name: 'Folder', dir_path: '', dir_init_lock: false });
      return ok({ fid: 'd1' });
    }
    assert.equal(endpoint(call), '/file/rename');
    assert.deepEqual(call.body, { fid: 'd1', file_name: 'Renamed' });
    return ok({});
  });
  const folder = await f.adapter.createFolder(ROOT, 'Folder');
  assert.deepEqual(folder, entry('d1', 'Folder', true));
  const renamed = await f.adapter.rename(folder, 'Renamed');
  assert.equal(renamed.path, '/Renamed');
  assert.equal(renamed.id, folder.id);
});

test('invalid names, foreign entries, root operations, duplicate fids and recursive moves do not submit', async () => {
  const f = fixture();
  for (const value of ['', '..', 'bad/name', 'bad\\name']) await assert.rejects(f.adapter.createFolder(ROOT, value));
  await assert.rejects(f.adapter.rename({ ...entry(), accountId: 'foreign' }, 'x'));
  await assert.rejects(f.adapter.remove([{ ...entry(), id: '0', path: '/' }]));
  await assert.rejects(f.adapter.remove([entry(), entry()]));
  await assert.rejects(f.adapter.move([entry('d1', 'Folder', true)], { id: 'd2', path: '/Folder/Child', name: 'Child' }));
  assert.equal(f.calls.length, 0);
});

test('move/delete retain real task ids, poll status and use SYNC=1/ASYNC=2', async t => {
  let polls = 0;
  const f = fixture(call => {
    if (endpoint(call) === '/task') return ok({ status: ++polls === 1 ? 1 : 2 });
    if (endpoint(call) === '/file/move') {
      assert.deepEqual(call.body, { action_type: 1, to_pdir_fid: 'target', filelist: ['f1'], exclude_fids: [] });
      return ok({ task_id: 'move1' });
    }
    assert.deepEqual(call.body, { action_type: 2, filelist: ['f1'], exclude_fids: [] });
    return ok({ task_id: 'delete1' });
  });
  await fastTimers(t, async () => {
    assert.deepEqual(await f.adapter.move([entry()], { id: 'target', path: '/Target', name: 'Target' }), { moved: 1 });
    assert.deepEqual(await f.adapter.remove([entry()]), { removed: 1 });
  });
  assert.equal(f.calls.filter(call => call.options.method === 'POST').length, 2);
});

test('failed and paused tasks never report mutation completion', async () => {
  for (const status of [3, 4]) {
    const f = fixture(call => endpoint(call) === '/task' ? ok({ status }) : ok({ task_id: 'delete1' }));
    await assert.rejects(f.adapter.remove([entry()]), error => error.code === (status === 3 ? 'UC_TASK_FAILED' : 'UC_TASK_PENDING') && error.taskId === 'delete1' && error.uncertain);
    assert.equal(f.calls.length, 2);
  }
});

test('page transport rejects foreign pages and never uses session.fetch or credential stores', async () => {
  const f = fixture(() => ok({ list: [] }, { _total: 0 }), { url: 'https://example.com/' });
  await assert.rejects(f.adapter.list(ROOT), { code: 'UC_PAGE_REQUIRED' });
  assert.equal(f.calls.length, 0);
  f.setUrl(HOME);
  assert.equal((await f.adapter.list(ROOT)).complete, true);
});

test('network failures never replay writes, and malformed or restricted responses are explicit errors', async () => {
  const f = fixture(() => { throw new Error('cookie: DO-NOT-EXPORT'); });
  await assert.rejects(f.adapter.rename(entry(), 'x'), error => error.code === 'UC_NETWORK_ERROR' && error.uncertain && !error.message.includes('DO-NOT-EXPORT'));
  assert.equal(f.calls.length, 1);
  for (const response of [() => new Response('<html>verification</html>'), () => rejected(42001, '账号涉嫌违规，暂时无法使用该功能'), () => ok({}), () => new Response(JSON.stringify({ data: { list: [] } }))]) await assert.rejects(fixture(response).adapter.list(ROOT));
  await assert.rejects(fixture(() => new Response('captcha', { status: 429 })).adapter.list(ROOT), { code: 'UC_RATE_LIMITED', rateLimited: true });
});

test('selection uses fresh real list records and rejects changed or unresolved selected rows', async () => {
  const f = fixture(() => ok({ list: [raw('f1')] }, { _total: 1 }), { selected: ['f1'] });
  assert.deepEqual((await f.adapter.selection()).map(value => value.id), ['f1']);
  f.setSelected(['unknown']);
  await assert.rejects(f.adapter.selection(), { code: 'UC_SELECTION_REQUIRED' });
  f.setSelected([]);
  await assert.rejects(f.adapter.selection(), { code: 'UC_SELECTION_REQUIRED' });
  const changing = fixture(() => { changing.setSelected(['f2']); return ok({ list: [raw('f1')] }, { _total: 1 }); }, { selected: ['f1'] });
  await assert.rejects(changing.adapter.selection(), { code: 'UC_SELECTION_REQUIRED' });
});

function shareFixture(overrides = {}) {
  const routes = {
    '/share': () => ok({ task_id: 'share1' }),
    '/task': () => ok({ status: 2, share_id: '9007199254740993' }),
    '/share/password': () => ok({ share_url: 'https://drive.uc.cn/s/abc123', passcode: 'aB12', share_id: '9007199254740993' }),
    ...overrides,
  };
  return fixture(call => { assert.ok(routes[endpoint(call)], `Unexpected path ${endpoint(call)}`); return routes[endpoint(call)](call); });
}
test('share creation uses verified expiry/password enums and confirms official response', async () => {
  const f = shareFixture();
  const result = await f.adapter.createShare(entry(), { passwordMode: 'custom', password: 'aB12', expireDays: 7 });
  assert.deepEqual(f.calls[0].body, { fid_list: ['f1'], title: 'actual.txt', url_type: 2, expired_type: 3, passcode: 'aB12' });
  assert.deepEqual(result, { taskId: 'share1', remoteShareId: '9007199254740993', url: 'https://drive.uc.cn/s/abc123', code: 'aB12' });
  const publicShare = shareFixture({ '/share/password': () => ok({ share_url: 'https://drive.uc.cn/s/abc123' }) });
  await publicShare.adapter.createShare(entry(), { passwordMode: 'none', expireDays: 0 });
  assert.deepEqual(publicShare.calls[0].body, { fid_list: ['f1'], title: 'actual.txt', url_type: 1, expired_type: 1 });
});

test('share failure retains checkpoint; resume never recreates an existing share', async () => {
  const f = shareFixture({ '/share/password': () => ok({ share_url: 'https://drive.uc.cn/s/abc123', passcode: 'wrong' }) });
  await assert.rejects(f.adapter.createShare(entry(), { passwordMode: 'custom', password: 'aB12', expireDays: 1 }), error => error.taskId === 'share1' && error.remoteShareId === '9007199254740993' && error.uncertain);
  const resumed = shareFixture();
  await resumed.adapter.resumeShare(entry(), { passwordMode: 'random', expireDays: 7 }, { taskId: 'share1' });
  assert.ok(resumed.calls.every(call => endpoint(call) !== '/share'));
  const missing = shareFixture({ '/share': () => ok({}) });
  await assert.rejects(missing.adapter.createShare(entry(), { passwordMode: 'none', expireDays: 0 }), { uncertain: true });
  assert.equal(missing.calls.length, 1);
});

test('UC share status codes use UC meanings, including canceled 41012 and expired 41019', async () => {
  for (const [code, status] of [[41019, 'expired'], [41012, 'revoked'], [41010, 'revoked'], [41006, 'revoked'], [41008, 'active'], [41007, 'active'], [41016, 'active'], [41022, 'unknown']]) {
    const f = fixture(() => rejected(code));
    const result = await f.adapter.checkShare({ provider: 'uc', url: 'https://drive.uc.cn/s/abc123' });
    assert.equal(result.status, status, String(code));
  }
  const limited = fixture(() => rejected(41017));
  await assert.rejects(limited.adapter.checkShare({ provider: 'uc', url: 'https://drive.uc.cn/s/abc123' }), { code: 'UC_RATE_LIMITED' });
});

test('share statistics preserve numeric share ids and distinguish unknown counters from zero', async () => {
  const f = fixture(() => new Response('{"status":200,"code":0,"data":{"list":[{"share_id":9007199254740993,"click_pv":0,"save_pv":"12","download_pv":-1}]},"metadata":{"_page":1,"_total":1}}'));
  assert.deepEqual(await f.adapter.shareStats(['9007199254740993']), [{ remoteShareId: '9007199254740993', views: 0, saves: 12 }]);
  assert.equal(endpoint(f.calls[0]), '/share/mypage/detail');
});

function transferFixture(overrides = {}) {
  let lists = 0;
  const routes = {
    '/share/sharepage/token': () => ok({ stoken: 'share-scoped-key' }),
    '/share/sharepage/detail': () => ok({ list: [{ ...raw('source', 'saved.txt'), share_fid_token: 'file-scoped-key' }] }, { _total: 1 }),
    '/file/sort': () => { const rows = lists++ ? [raw('saved', 'saved.txt')] : []; return ok({ list: rows }, { _total: rows.length }); },
    '/share/sharepage/save': () => ok({ task_id: 'save1' }),
    '/task': () => ok({ status: 2 }),
    ...overrides,
  };
  return fixture(call => { assert.ok(routes[endpoint(call)]); return routes[endpoint(call)](call); });
}
test('transfer submits exact share API fields once and returns only confirmed new owned files', async () => {
  const f = transferFixture();
  let submitting = 0;
  const result = await f.adapter.transferShare({ url: 'https://drive.uc.cn/s/abc123', target: ROOT, onSubmitting: () => { submitting++; } });
  assert.equal(submitting, 1);
  const saves = f.calls.filter(call => endpoint(call) === '/share/sharepage/save');
  assert.equal(saves.length, 1);
  assert.deepEqual(saves[0].body, { to_pdir_fid: '0', fid_list: ['source'], fid_token_list: ['file-scoped-key'], pwd_id: 'abc123', stoken: 'share-scoped-key', pdir_fid: '0' });
  assert.equal(result.entries[0].id, 'saved');
  assert.equal(result.entries[0].path, '/saved.txt');
  assert.equal(result.entries[0].accountId, ACCOUNT.id);
});

test('incomplete share listings and missing share file keys never submit transfer', async () => {
  for (const rows of [() => ok({ list: [{ ...raw('source'), share_fid_token: 'key' }] }, { _page: 2, _total: 1 }), () => ok({ list: [raw('source')] }, { _total: 1 })]) {
    const f = transferFixture({ '/share/sharepage/detail': rows });
    await assert.rejects(f.adapter.transferShare({ url: 'https://drive.uc.cn/s/abc123', target: ROOT }));
    assert.ok(f.calls.every(call => endpoint(call) !== '/share/sharepage/save'));
  }
});

test('transfer cannot report success for existing or ambiguous matching files', async t => {
  const f = transferFixture({ '/file/sort': () => ok({ list: [raw('old', 'saved.txt')] }, { _total: 1 }) });
  await fastTimers(t, async () => {
    await assert.rejects(f.adapter.transferShare({ url: 'https://drive.uc.cn/s/abc123', target: ROOT }), error => error.taskId === 'save1' && error.uncertain);
  });
  assert.equal(f.calls.filter(call => endpoint(call) === '/share/sharepage/save').length, 1);
});

test('locate navigates the real original directory using its official route', async () => {
  const f = fixture();
  await f.adapter.locate(entry('d1', 'Folder', true));
  assert.equal(f.navigations[0], 'https://drive.uc.cn/list#/list/all/d1-Folder');
});
