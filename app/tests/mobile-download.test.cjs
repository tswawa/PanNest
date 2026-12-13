'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { createAdapter } = require('../electron/providers/mobile.cjs');

const LINK = 'https://yun.139.com/shareweb/#/w/i/Link_12';
const BASE = 'https://share-kd-njs.yun.139.com/yun-share';
const SERVICE = BASE + '/richlifeApp/devapp/IOutLink/';
const GENERAL = SERVICE + 'getOutLinkGeneral';
const LIST = SERVICE + 'getOutLinkInfoV6';
const DOWNLOAD = SERVICE + 'dlFromOutLinkV3';
const ADDRESS = 'https://example.yun.139.com/download?sign=SYNTHETIC';
const FOLDER = { caID: 'd', caName: '目录', path: 'root/folder-path' };
const file = n => ({ coID: `f${n}`, coName: `${n}.bin`, coSize: '3', path: `root/file-path-${n}` });
const success = data => ({ success: true, resultCode: '0', status: '200', data, config: { private: 'UNRELATED' } });
const copy = value => JSON.parse(JSON.stringify(value));

// Exercise the real /w/ program and relay-fetch policy without a browser or network.
function fixture(options = {}) {
  const calls = [], fetches = [], projected = [], scripts = [];
  const forbidden = () => assert.fail('unexpected access to page credentials or transport');
  const auth = { userDomainId: 'domain' };
  for (const key of ['token', 'authToken', 'accountPhone', 'AESKey']) Object.defineProperty(auth, key, { get: forbidden });
  const store = { state: { auth }, getters: { isPDSUser: true } };
  const top = { $options: { name: 'topButton' }, moduleType: 4, isSafeCatalog: false,
    $parent: { $options: { name: 'mCloud' }, $store: store, accountPhone: 'PAGE_ONLY' } };
  const modules = {
    '4360': { a: store }, '1891': { e: () => options.service || BASE },
    '4279': { a(request) {
      calls.push(copy(request));
      switch (request.url) {
        case GENERAL: return success({ isPasswd: options.protected ? 1 : 0 });
        case LIST: return options.list ? options.list(request.data.getOutLinkInfoReq) : success({ nodNum: 1, coLst: [file(1)] });
        case DOWNLOAD: return options.download ? options.download() : success({ redrUrl: ADDRESS });
        default: return forbidden();
      }
    } },
  };
  const webpackJsonp = [];
  webpackJsonp.push = chunk => modules[chunk[2][0][0]];
  const document = { scripts: [{ src: 'https://yun.139.com/w/static/js/app.bb3a2ae2.js' }],
    get cookie() { return forbidden(); }, querySelector: key => key === '.top_button' ? { __vue__: top } : null };
  const page = { URL, document, location: new URL('https://yun.139.com/w/#/index'), window: { webpackJsonp }, fetch: forbidden };
  const adapter = createAdapter({ account: { id: 'web-mobile', provider: 'mobile', remoteUserId: options.userId },
    webContents: { async executeJavaScript(source) {
      scripts.push(source);
      const response = copy(await vm.runInNewContext(source, page));
      projected.push(response);
      return response;
    } },
    session: { async fetch(url, init) {
      fetches.push({ url, init });
      return options.fetch ? options.fetch() : new Response(Uint8Array.of(1, 2, 3));
    } },
  });
  return { adapter, calls, auth, fetches, projected, scripts, resolve: input => adapter.resolveDownload({ url: LINK, ...input }) };
}

test('protected external share uses V6 folder paths, then obtains one fresh V3 address per open', async () => {
  const child = { ...file(2), path: FOLDER.path + '/child-path', downloadURL: 'UNRELATED' };
  let opens = 0;
  const f = fixture({ protected: true, list: ({ pCaID }) => pCaID === 'root'
    ? success({ nodNum: '2', caLst: [FOLDER], coLst: [file(1)] }) : success({ nodNum: 1, coLst: [child] }),
    download: () => ++opens === 1 ? success({ redrUrl: ADDRESS, downloadURL: 'UNRELATED' }) : success({ downloadURL: ADDRESS + '2' }) });
  const nodes = await f.resolve({ url: LINK + '&aB1Z' });
  assert.deepEqual(copy(nodes), [{ id: 'd', name: '目录', isDirectory: true,
    children: [{ id: 'f2', name: '2.bin', size: 3, isDirectory: false }] }, { id: 'f1', name: '1.bin', size: 3, isDirectory: false }]);
  assert.deepEqual(f.calls.map(c => c.url), [GENERAL, LIST, LIST]);
  assert.deepEqual(f.calls[0].data, { getOutLinkGeneralReq: { linkID: 'Link_12', isPasswd: 1 } });
  assert.deepEqual(f.calls[2].data, { getOutLinkInfoReq: { linkID: 'Link_12', passwd: 'aB1Z', account: 'PAGE_ONLY',
    caSrt: 0, coSrt: 0, srtDr: 1, bNum: 1, pCaID: FOLDER.path, eNum: 200 } });
  assert.equal(f.fetches.length, 0);
  const { signal } = new AbortController();
  const response = await nodes[0].children[0].open(signal);
  assert.ok(response instanceof Response);
  assert.deepEqual([...await response.bytes()], [1, 2, 3]);
  assert.deepEqual(f.calls[3], { url: DOWNLOAD, method: 'POST', headers: { caller: 'web' }, timeout: 15000,
    data: { dlFromOutLinkReqV3: { account: 'PAGE_ONLY', linkID: 'Link_12', coIDLst: { item: [child.path] } } } });
  assert.equal(f.fetches[0].init.signal, signal);
  assert.equal(f.fetches[0].init.headers.Referer, 'https://yun.139.com/');
  await nodes[0].children[0].open(signal);
  assert.deepEqual(f.fetches.map(x => x.url), [ADDRESS, ADDRESS + '2']);
  assert.deepEqual(f.calls.map(c => c.url), [GENERAL, LIST, LIST, DOWNLOAD, DOWNLOAD]);
  assert.doesNotMatch(JSON.stringify(f.projected), /PAGE_ONLY|UNRELATED|aB1Z/);
  assert.doesNotMatch(JSON.stringify([nodes, f.scripts]), /PAGE_ONLY|SYNTHETIC|UNRELATED/);
  assert.equal(f.adapter.features.share, true);
});

test('a saved Mobile share can relay only the exact original file', async () => {
  const f = fixture();
  const ownedEntry = { id: 'f1', name: '1.bin', path: '/1.bin', size: 3, isDirectory: false,
    provider: 'mobile', parentId: '/', accountId: 'web-mobile' };
  const ownedShare = { provider: 'mobile', accountId: 'web-mobile', remoteId: 'f1', url: LINK, code: '', status: 'active' };
  const [node] = await f.resolve({ownedEntry,ownedShare});
  assert.equal(node.id,'f1');
  await assert.rejects(f.resolve({ownedEntry:{...ownedEntry,size:2},ownedShare}),{code:'MOBILE_SHARE_MISMATCH'});
  assert.equal(f.fetches.length,0);
});

test('open links page through all 200-row windows, retaining empty subfolders', async () => {
  const f = fixture({ list: ({ bNum, pCaID }) => {
    if (pCaID !== 'root') return success({ nodNum: 0, caLst: [], coLst: [] });
    return bNum === 1 ? success({ nodNum: 201, caLst: [FOLDER], coLst: Array.from({ length: 199 }, (_, n) => file(n)), nextPageCursor: 'more' })
      : success({ nodNum: 201, coLst: [file(199)] });
  } });
  const nodes = await f.resolve({ url: 'https://caiyun.139.com/m/i?Link_12' });
  assert.deepEqual(f.calls.slice(1).map(({ data: { getOutLinkInfoReq: q } }) => [q.pCaID, q.bNum, q.eNum, q.passwd]),
    [['root', 1, 200, ''], ['root', 201, 400, ''], [FOLDER.path, 1, 200, '']]);
  assert.equal(nodes.length, 201);
  assert.deepEqual(nodes[0].children, []);
  assert.equal(nodes.at(-1).id, 'f199');
  assert.equal(f.fetches.length, 0);
});

test('rejects incomplete, cyclic, oversized, flagged or malformed trees without fetching a prefix', async () => {
  for (const data of [{ nodNum: 0 }, { nodNum: 701 }, { nodNum: 2, coLst: [file(1)] }, { nodNum: 1, caLst: [FOLDER] },
    { nodNum: 1, coLst: [file(1)], nextPageCursor: 'more' }, { nodNum: 2, coLst: [file(1), { ...file(2), path: file(1).path }] },
    ...[{ coName: '..' }, { coSize: null }, { coSize: Number.MAX_SAFE_INTEGER + 1 }, { path: 'root/../x' }, { illegalResult: 3 }]
      .map(overrides => ({ nodNum: 1, coLst: [{ ...file(1), ...overrides }] }))]) {
    const f = fixture({ list: () => success(data) });
    await assert.rejects(f.resolve(), /移动云盘/);
    assert.ok(f.calls.length <= 3 && f.calls.every(c => [GENERAL, LIST].includes(c.url)));
    assert.equal(f.fetches.length, 0);
  }
});

test('invalid sources, code failures and untrusted account pages cannot reach the download endpoint', async () => {
  const invalid = fixture();
  for (const input of [{ ownedEntry: file(1) }, { ownedShare: {} }, { url: LINK.replace('139.com', '139.com.example') },
    { url: LINK + '&Ab12', code: 'ab12' }]) await assert.rejects(invalid.resolve(input), /移动云盘/);
  assert.equal(invalid.scripts.length, 0);
  for (const options of [{ userId: 'other' }, { service: 'https://example.org/yun-share' }]) {
    const f = fixture(options);
    await assert.rejects(f.resolve(), /移动云盘/);
    assert.equal(f.calls.length, 0);
  }
  const protectedLink = fixture({ protected: true });
  await assert.rejects(protectedLink.resolve(), /提取码/);
  assert.equal(protectedLink.calls.length, 1);
  for (const [resultCode, code] of [['9188', 'MOBILE_SHARE_CODE'], ['9173', 'MOBILE_RATE_LIMITED'], ['200000401', 'MOBILE_LOGIN_REQUIRED']]) {
    const f = fixture({ protected: true, list: () => ({ success: false, resultCode }) });
    await assert.rejects(f.resolve({ code: 'AB12' }), { code, message: /移动云盘/ });
    assert.deepEqual(f.calls.map(c => c.url), [GENERAL, LIST]);
  }
});

test('a login switch before or during V3 cannot authorize a subsequent fetch', async () => {
  for (const before of [true, false]) {
    const f = fixture({ download() { f.auth.userDomainId = 'other'; return success({ redrUrl: ADDRESS }); } });
    const [node] = await f.resolve();
    if (before) f.auth.userDomainId = 'other';
    await assert.rejects(node.open(), { code: 'MOBILE_ACCOUNT_MISMATCH', message: /账号/ });
    assert.equal(f.calls.length, before ? 2 : 3);
    assert.equal(f.fetches.length, 0);
  }
});

test('rejected, missing or untrusted URLs and HTTP denials never trigger a fallback or leak addresses', async () => {
  for (const download of [() => ({ success: false, resultCode: '403', data: { redrUrl: ADDRESS } }),
    () => ({ ...success({ redrUrl: ADDRESS }), code: '403' }), () => success({ taskId: 'not-a-download' }),
    () => success({ redrUrl: 'https://139.com.example/?sign=SYNTHETIC', downloadURL: ADDRESS }), () => { throw Error(ADDRESS); }, null]) {
    const f = fixture({ download, fetch: () => new Response(null, { status: 403 }) });
    const [node] = await f.resolve();
    await assert.rejects(node.open(), error => {
      assert.match(error.message, /[\u4e00-\u9fff]/);
      assert.doesNotMatch(error.stack + JSON.stringify(error), /SYNTHETIC|https:|PAGE_ONLY/);
      return true;
    });
    assert.deepEqual(f.calls.map(c => c.url), [GENERAL, LIST, DOWNLOAD]);
    assert.equal(f.fetches.length, download ? 0 : 1);
  }
});

test('cancellation interrupts pending website reads and prevents follow-up requests', async () => {
  const f = fixture({ download: () => new Promise(() => {}) });
  await assert.rejects(f.resolve({ signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(f.calls.length, 0);
  const [node] = await f.resolve();
  await assert.rejects(node.open(AbortSignal.abort()), { name: 'AbortError' });
  const controller = new AbortController();
  const pending = node.open(controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(f.calls.map(c => c.url), [GENERAL, LIST, DOWNLOAD]);
  assert.equal(f.fetches.length, 0);
});
