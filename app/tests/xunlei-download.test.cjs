'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { createAdapter } = require('../electron/providers/xunlei.cjs');

const HOME = 'https://pan.xunlei.com/';
const ACCOUNT = { id: 'fixture', provider: 'xunlei' };
const LINK = { url: `${HOME}s/MiX-5`, code: 'Ab9C' };
const ORIGINAL = 'https://cdn.xunlei.com/object?sign=private-original';
const file = (id = 'public', parent_id = '', extra = {}) => ({
  id, parent_id, kind: 'drive#file', name: '示例.txt', size: '3', space: '', trashed: false,
  phase: 'PHASE_TYPE_COMPLETE', audit: { status: 'STATUS_OK' }, ...extra,
});
const folder = (id, parent = '') => file(id, parent, { kind: 'drive#folder', name: '目录', size: undefined });
const share = (overrides = {}) => ({
  share_id: 'MiX-5', share_status: 'OK', pass_code_token: 'page-only-token', file_num: '1',
  files: [file()], next_page_token: '', ...overrides,
});
const owner = { accountId: ACCOUNT.id, provider: ACCOUNT.provider };
const ownedEntry = { ...owner, id: 'personal', name: '示例.txt', size: 3, isDirectory: false, path: '/示例.txt', parentId: 'root' };
const ownedShare = { ...owner, ...LINK, status: 'active', remoteId: 'personal', remoteShareId: 'MiX-5' };
const owned = { ...LINK, ownedEntry, ownedShare };

// Run the serialized website code and the real relay against in-memory fakes.
function fixture(handler, fetch = () => new Response('abc')) {
  const calls = [], downloads = [], projected = [], scripts = [];
  let forbiddenReads = 0;
  const forbidden = () => { forbiddenReads++; throw Error('unexpected access'); };
  const client = { f(endpoint, params, options) {
    calls.push({ endpoint, params: structuredClone(params), options });
    return handler(endpoint, params, options);
  } };
  const load = id => id === 2 ? client : forbidden();
  load.p = '//static-pan.xunlei.com/prod/7b66fe42-1660924/';
  const window = { webpackJsonp: { push([, factories, [[key]]]) { factories[key]({}, {}, load); } } };
  for (const key of ['$nuxt', 'localStorage', 'sessionStorage']) Object.defineProperty(window, key, { get: forbidden });
  const document = Object.defineProperty({}, 'cookie', { get: forbidden });
  const page = vm.createContext({ window, document, location: new URL(HOME), AbortController, setTimeout, clearTimeout });
  const adapter = createAdapter({ account: ACCOUNT, log: forbidden,
    webContents: {
      getURL: () => HOME, loadURL: forbidden,
      async executeJavaScript(script, gesture) {
        assert.equal(gesture, false);
        scripts.push(script);
        const result = await vm.runInContext(script, page, { timeout: 1000 });
        projected.push(result);
        return result;
      },
    },
    session: { cookies: { get: forbidden }, fetch(url, options) { downloads.push({ url, options }); return fetch(url, options); } },
  });
  return { resolve: adapter.resolveDownload, calls, downloads, projected,
    check() {
      assert.ok(calls.every(({ options }) => !options.method && options.retry === 0 && options.signal instanceof AbortSignal));
      assert.ok(calls.every(({ endpoint }) => ['share', 'share/detail', 'share/file_info', 'files'].includes(endpoint) || /^files\/[A-Za-z0-9_-]+$/.test(endpoint)));
      assert.equal(forbiddenReads, 0);
      assert.doesNotMatch(JSON.stringify([scripts, projected]), /page-only-/);
      assert.doesNotMatch(JSON.stringify(scripts), /private-original/);
      assert.ok(!Object.getOwnPropertyNames(window).some(key => key.startsWith('workbench_')));
    },
  };
}

test('external share pages root and folders, preserves hierarchy and lazily opens the official original', async () => {
  let exchanges = 0;
  const f = fixture((endpoint, params) => {
    if (endpoint === 'share') return share({ file_num: 2, pass_code_token: `page-only-${++exchanges}`,
      files: params.page_token ? [file('top')] : [folder('dir')], next_page_token: params.page_token ? '' : 'root-next' });
    if (endpoint === 'share/detail') {
      if (params.parent_id === 'empty') return { files: [], next_page_token: '' };
      return { files: params.page_token ? [folder('empty', 'dir')] : [file('child', 'dir')],
        file_num: 2, next_page_token: params.page_token ? '' : 'child-next' };
    }
    if (endpoint === 'share/file_info') return { file_info: file('child', 'dir', { web_content_link: ORIGINAL }), unrelated: 'page-only-data' };
  });
  const nodes = await f.resolve({ url: `${LINK.url}?pwd=Ab9C` });
  assert.deepEqual(JSON.parse(JSON.stringify(nodes)), [
    { id: 'dir', name: '目录', isDirectory: true, children: [
      { id: 'child', name: '示例.txt', isDirectory: false, size: 3 }, { id: 'empty', name: '目录', isDirectory: true, children: [] },
    ] }, { id: 'top', name: '示例.txt', isDirectory: false, size: 3 },
  ]);
  assert.equal(f.calls[0].options.withCaptcha, true);
  assert.equal(f.calls[1].params.pass_code_token, 'page-only-1');
  assert.deepEqual(f.calls.filter(c => c.endpoint === 'share/detail').map(c => [c.params.parent_id, c.params.page_token]),
    [['dir', ''], ['dir', 'child-next'], ['empty', '']]);
  assert.equal(f.downloads.length, 0);
  assert.doesNotMatch(JSON.stringify(f.projected), /private-original/);
  const signal = new AbortController().signal;
  const response = await nodes[0].children[0].open(signal);
  assert.ok(response instanceof Response);
  assert.equal(await response.text(), 'abc');
  assert.deepEqual(f.calls.at(-1).params, { share_id: 'MiX-5', file_id: 'child', folder_id: 'dir', pass_code: 'Ab9C',
    pass_code_token: `page-only-${exchanges}`, space: '', usage: 'CONSUME' });
  assert.ok(f.calls.every(c => c.options.withCredentials));
  assert.equal(f.downloads.length, 1);
  assert.equal(f.downloads[0].url, ORIGINAL);
  assert.equal(f.downloads[0].options.headers.Referer, HOME);
  assert.equal(f.downloads[0].options.signal, signal);
  assert.doesNotMatch(JSON.stringify(nodes), /private-original/);
  f.check();
});

test('owned file validates the live link, then uses only its exact personal ID for display and open', async () => {
  const f = fixture(endpoint => endpoint === 'share' ? share() : file('personal', '', { web_content_link: ORIGINAL }));
  const [node] = await f.resolve(owned);
  assert.equal(node.id, 'personal');
  assert.doesNotMatch(JSON.stringify([f.projected, node]), /private-original/);
  assert.equal(await (await node.open()).text(), 'abc');
  assert.deepEqual(f.calls.map(c => [c.endpoint, c.params.usage]), [
    ['share', undefined], ['files/personal', 'DISPLAY'], ['files/personal', 'CONSUME'],
  ]);
  f.check();
});

test('owned directory follows personal pagination and opens children by ID', async () => {
  const f = fixture((endpoint, params) => {
    if (endpoint === 'share') return share({ files: [folder('public')] });
    if (endpoint === 'files/personal') return folder('personal');
    if (endpoint === 'files') return params.page_token ? { files: [file('child', 'personal')] } : { files: [], next_page_token: 'more' };
    return file('child', 'personal', { web_content_link: ORIGINAL });
  });
  const [dir] = await f.resolve({ ...owned, ownedEntry: { ...ownedEntry, isDirectory: true, name: '目录', path: '/目录' } });
  assert.equal(await (await dir.children[0].open()).text(), 'abc');
  assert.deepEqual(f.calls.map(c => c.endpoint), ['share', 'files/personal', 'files', 'files', 'files/child']);
  assert.equal(f.calls[2].params.parent_id, 'personal');
  assert.equal(f.calls[3].params.page_token, 'more');
  f.check();
});

test('malformed links and inconsistent owner records cannot select a personal file', async () => {
  const f = fixture(() => share());
  for (const invalid of [
    { url: 'https://pan.xunlei.com.example/s/MiX-5' }, { url: `${LINK.url}?parentId=sub` }, { code: '' }, { code: 'ab9c' },
    { ownedShare: null }, { ownedEntry: null }, { ownedEntry: { ...ownedEntry, id: 'foreign' } },
    { ownedShare: { ...ownedShare, accountId: 'other' } }, { ownedShare: { ...ownedShare, status: 'revoked' } },
    { ownedShare: { ...ownedShare, expiresAt: '2001-01-01' } }, { ownedShare: { ...ownedShare, url: `${HOME}s/other` } },
  ]) await assert.rejects(f.resolve({ ...owned, ...invalid }), /迅雷/);
  assert.equal(f.calls.length, 0);
  const expired = fixture(() => share({ share_status: 'EXPIRED' }));
  await assert.rejects(expired.resolve(owned), /失效/);
  assert.deepEqual(expired.calls.map(c => c.endpoint), ['share']);
  const wrong = fixture(endpoint => endpoint === 'share' ? share() : file('not-personal'));
  await assert.rejects(wrong.resolve(owned), /清单/);
  assert.equal(wrong.downloads.length, 0);
});

test('share denials, verification and incomplete roots are actionable and never restore', async () => {
  for (const [override, code] of [
    [{ share_status: 'PASS_CODE_ERROR' }, 'XUNLEI_SHARE_CODE'], [{ pass_code_token: '' }, 'XUNLEI_SHARE_CODE'],
    [{ share_id: 'other' }, 'XUNLEI_SHARE_UNAVAILABLE'], [{ params: { restore_ext_info: 'restricted' } }, 'XUNLEI_SHARE_UNAVAILABLE'],
    [{ params: { risk_timeout_reject: 'true' } }, 'XUNLEI_VERIFICATION_REQUIRED'], [{ error_code: 16 }, 'XUNLEI_LOGIN_REQUIRED'],
    [{ file_num: '2' }, 'XUNLEI_SHARE_INCOMPLETE'], [{ has_more: true }, 'XUNLEI_SHARE_INCOMPLETE'],
    [{ params: { can_download: 'false' } }, 'XUNLEI_DOWNLOAD_DENIED'],
    [{ files: [file('x', '', { audit: { status: 'STATUS_SENSITIVE_RESOURCE' } })] }, 'XUNLEI_DOWNLOAD_DENIED'],
  ]) {
    const f = fixture(() => share({ ...override, error_description: 'page-only-secret' }));
    await assert.rejects(f.resolve(LINK), error => {
      assert.equal(error.code, code);
      assert.match(error.message, /迅雷/);
      if (code === 'XUNLEI_VERIFICATION_REQUIRED') assert.equal(error.rateLimited, true);
      if (code === 'XUNLEI_LOGIN_REQUIRED') assert.equal(error.loginRequired, true);
      assert.doesNotMatch(error.message, /page-only-/);
      return true;
    });
    assert.deepEqual(f.calls.map(c => c.endpoint), ['share']);
    f.check();
  }
});

test('partial pages, cycles, duplicates, protected and invalid children reject the whole tree', async () => {
  const row = file('leaf', 'dir');
  for (const child of [
    { files: [], has_more: true }, { files: [], next_page_token: 'repeat' }, { files: [row], file_num: 2 },
    { files: [row, row] }, { files: [folder('dir', 'dir')] }, { files: [file('leaf', 'other')] },
    ...[{ name: '../file' }, { size: '9007199254740992' }, { phase: 'PHASE_TYPE_RUNNING' }, { space: 'SPACE_SAFE' },
      { trashed: true }, { kind: 'unknown' }].map(extra => ({ files: [{ ...row, ...extra }] })),
  ]) {
    const f = fixture(endpoint => endpoint === 'share' ? share({ files: [folder('dir')] }) : child);
    await assert.rejects(f.resolve(LINK), /清单/);
    assert.ok(f.calls.length <= 4);
    assert.equal(f.downloads.length, 0);
    f.check();
  }
});

test('open refuses changed metadata, blocked, preview-only and untrusted links without fallback', async () => {
  for (const extra of [
    { id: 'wrong' }, { size: 4 }, { name: 'other.txt' }, { client_only: true }, { can_download: false },
    { web_content_link: '', medias: [{ link: { url: ORIGINAL } }] }, { web_content_link: 'https://xunlei.com.example/?sign=private-original' },
  ]) {
    const f = fixture(endpoint => endpoint === 'share' ? share() : { file_info: file('public', '', { web_content_link: ORIGINAL, ...extra }) });
    const [node] = await f.resolve(LINK);
    await assert.rejects(node.open(), error => /下载|清单/.test(error.message) && !error.message.includes('private-original'));
    assert.equal(f.downloads.length, 0);
    assert.deepEqual(f.calls.map(c => c.endpoint), ['share', 'share', 'share/file_info']);
    f.check();
  }
});

test('relay errors never reveal the URL and cancellation stops both metadata and file requests', async () => {
  const f = fixture(endpoint => endpoint === 'share' ? share() : { file_info: file('public', '', { web_content_link: ORIGINAL }) },
    url => { throw Error(url); });
  const [node] = await f.resolve(LINK);
  await assert.rejects(node.open(), error => /下载/.test(error.message) && !error.message.includes('private-original'));
  const cancelled = AbortSignal.abort();
  await assert.rejects(f.resolve({ ...LINK, signal: cancelled }), { name: 'AbortError' });
  await assert.rejects(node.open(cancelled), { name: 'AbortError' });
  assert.equal(f.calls.length, 3);
  assert.equal(f.downloads.length, 1);
  f.check();
  const pending = fixture((endpoint, params, options) => new Promise((_, reject) => {
    options.signal.addEventListener('abort', () => reject(Error('page-only-request')), { once: true });
  }));
  const controller = new AbortController();
  const read = pending.resolve({ ...LINK, signal: controller.signal });
  controller.abort();
  await assert.rejects(read, { name: 'AbortError' });
  await new Promise(setImmediate);
  assert.equal(pending.calls[0].options.signal.aborted, true);
  pending.check();
});
