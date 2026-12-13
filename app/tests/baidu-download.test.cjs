'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAdapter } = require('../electron/providers/baidu.cjs');

const account = { provider: 'baidu', id: 'offline', remoteUserId: '42' };
const owner = { provider: account.provider, accountId: account.id };
const url = 'https://pan.baidu.com/s/11example';
const token = 'test-bdstoken-only-0123456789';
const dlink = 'https://d.pcs.baidu.com/file/test?sign=private-link';
const entry = { ...owner, id: '9007199254740993123', path: '/A+B/a.txt', name: 'a.txt', size: 3, isDirectory: false };
const share = { ...owner, remoteId: entry.id, remoteShareId: '44', status: 'active', url, code: 'a1b2' };
const pair = { url, code: 'A1B2', ownedEntry: entry, ownedShare: share };
const row = { fs_id: entry.id, path: entry.path, server_filename: entry.name, size: '3', isdir: 0 };
const listing = { uk: 51, shareid: '55', list: [row] };

// Use the real relay fetcher, but keep all session traffic inside this fixture.
function harness(handle) {
  const calls = [];
  const session = {
    get cookies() { throw Error('No access to cookies'); },
    async fetch(value, init) {
      const request = { url: new URL(value), init, form: new URLSearchParams(init.body) };
      calls.push(request);
      const data = await handle(request);
      return data instanceof Response ? data : Response.json({ errno: 0, ...data });
    },
  };
  const home = 'https://pan.baidu.com/disk/main';
  const webContents = { getURL: () => home, executeJavaScript: async () => ({ url: home, token }) };
  return { adapter: createAdapter({ account, session, webContents }), calls, paths: () => calls.map(c => c.url.pathname) };
}

function ownedRequest({ url }, override={}) {
  if (url.pathname === '/share/verify') return { randsk: 'test-key' };
  if (url.pathname === '/share/list') return { ...listing, shareid: share.remoteShareId, ...override };
  if (url.pathname === '/share/tplconfig') return { data: { sign: 'test', timestamp: 1234 } };
  if (url.pathname === '/api/sharedownload') return { list: [{ ...row, dlink }] };
  throw Error('Unexpected API');
}

test('verified owner uses share authorization, exact ID and streamed HTTPS redirects', async () => {
  const signal = new AbortController().signal;
  const h = harness(({ url }) => {
    if (url.hostname === 'pan.baidu.com') return ownedRequest({url});
    if (url.hostname === 'd.pcs.baidu.com') return Response.redirect('https://cdn.baidupcs.com/file/test', 302);
    return new Response('txt');
  });
  const files = await h.adapter.resolveDownload({ ...pair, url: 'https://pan.baidu.com/share/init?surl=1example' });
  assert.deepEqual(h.paths(), ['/share/verify','/share/list']);
  assert.deepEqual(JSON.parse(JSON.stringify(files)), [{ id: entry.id, name: entry.name, size: 3, isDirectory: false }]);
  const response = await files[0].open(signal);
  assert.ok(response instanceof Response);
  assert.equal(await response.text(), 'txt');
  assert.deepEqual(h.paths(), ['/share/verify','/share/list','/share/tplconfig','/api/sharedownload','/file/test','/file/test']);
  const [meta, first, last] = h.calls.slice(-3);
  assert.equal(meta.form.get('primaryid'), share.remoteShareId);
  assert.equal(meta.form.get('fid_list'), `[${entry.id}]`);
  assert.equal(meta.url.searchParams.get('bdstoken'), token);
  assert.equal(first.url.href, dlink);
  assert.equal(last.url.hostname, 'cdn.baidupcs.com');
  assert.equal(last.init.signal, signal);
  assert.equal(first.init.headers.Referer, 'https://pan.baidu.com/');
  assert.ok(h.calls.every(c => c.init.credentials === 'include' && !c.init.headers.Cookie));
});

test('public code verification, complete listing and per-file website authorization never transfer to the source', async () => {
  const key = 'opaque+/=';
  const h = harness(({ url }) => {
    switch (url.pathname) {
      case '/share/verify': return { randsk: key };
      case '/share/list': return { ...listing, total: 2, list: [row, { fs_id: 2, server_filename: 'b.txt', size: 0, isdir: '0' }] };
      case '/share/tplconfig': return { data: { sign: 'web-sign', timestamp: 1234 } };
      case '/api/sharedownload': return { list: [{ fs_id: entry.id, dlink }] };
      case '/file/test': return new Response('txt');
      default: throw Error('Unexpected API');
    }
  });
  const files = await h.adapter.resolveDownload({ url: `${url}?pwd=A1b2` });
  assert.deepEqual(h.paths(), ['/share/verify', '/share/list']);
  assert.deepEqual(files.map(file => [file.id, file.size]), [[entry.id, 3], ['2', 0]]);
  assert.equal(await (await files[0].open()).text(), 'txt');
  assert.deepEqual(h.paths(), ['/share/verify', '/share/list', '/share/tplconfig', '/api/sharedownload', '/file/test']);
  const [verify, list, config, auth] = h.calls;
  assert.equal(verify.form.get('pwd'), 'a1b2');
  assert.equal(verify.url.searchParams.get('surl'), '1example');
  assert.equal(list.url.searchParams.get('shorturl'), '1example');
  assert.equal(list.url.searchParams.get('sekey'), key);
  assert.equal(config.url.searchParams.get('surl'), '11example');
  assert.equal(auth.url.searchParams.get('sign'), 'web-sign');
  assert.equal(auth.url.searchParams.get('timestamp'), '1234');
  assert.equal(auth.form.get('fid_list'), `[${entry.id}]`);
  assert.equal(auth.form.get('primaryid'), listing.shareid);
  assert.equal(auth.form.get('uk'), String(listing.uk));
  assert.deepEqual(JSON.parse(auth.form.get('extra')), { sekey: key });
  assert.doesNotMatch(JSON.stringify(files), /opaque|bdstoken|private-link|web-sign/);
});

test('invalid URLs, mismatched or incomplete ownership and client-only files stop before any request', async () => {
  const h = harness(() => listing);
  for (const input of [
    { url: dlink }, { url: 'https://pan.baidu.com.example.org/s/token' }, { url: 'http://pan.baidu.com/s/1example' },
    { url: `${url}?pwd=zzzz`, code: 'abcd' }, { url, code: 'abc' }, { url, ownedEntry: entry }, { url, ownedShare: share },
    { ...pair, ownedEntry: { ...entry, accountId: 'other' } }, { ...pair, ownedEntry: { ...entry, isDirectory: true } },
    { ...pair, ownedEntry: { ...entry, size: 50 * 1024 * 1024 + 1 } },
    ...[{ accountId: 'other' }, { provider: 'other' }, { status: 'revoked' }, { url: `${url}other` },
      { code: 'zzzz' }, { expiresAt: '2021-01-01' }, { remoteId: '1' }, { remoteId: undefined }]
      .map(patch => ({ ...pair, ownedShare: { ...share, ...patch } })),
  ]) await assert.rejects(h.adapter.resolveDownload(input));
  assert.equal(h.calls.length, 0);
});

test('library share must still contain the exact recorded file before authorization', async () => {
  for (const patch of [
    {shareid:'123'}, {list:[row,{...row,fs_id:'2'}]},
    ...[{ fs_id: '8' }, { server_filename: 'other.txt' }, { size: 1 }, { isdir: 1 }, { can_download: 0 }].map(p=>({list:[{...row,...p}]})),
  ]) {
    const h = harness(req=>ownedRequest(req,patch));
    await assert.rejects(h.adapter.resolveDownload(pair));
    assert.deepEqual(h.paths(), ['/share/verify','/share/list']);
  }
});

test('guest shares never fall back to personal files for partial, unsafe or unsupported listings', async () => {
  for (const patch of [
    { has_more: 1 }, { total: 3 }, { shareid: undefined }, { uk: 0 }, { list: [] }, { list: [row, row] },
    { list: [row, { ...row, fs_id: 2, size: 50 * 1024 * 1024 }] },
    ...[{ size: null }, { size: -1 }, { size: 1.5 }, { fs_id: Number.MAX_SAFE_INTEGER + 1 }, { isdir: 1 },
      { forbid_download: 1 }, { server_filename: '../a' }, { server_filename: '..\x5ca' }, { server_filename: 'x.APK' }, { server_filename: 'x.exe' }]
      .map(value => ({ list: [{ ...row, ...value }] })),
  ]) {
    const h = harness(() => ({ ...listing, ...patch }));
    await assert.rejects(h.adapter.resolveDownload({ url }));
    assert.deepEqual(h.paths(), ['/share/list']);
  }
});

test('verification, permissions and login errors are terminal and never include server secrets', async () => {
  for (const [data, code] of [
    [{ errno: -20 }, 'BAIDU_RATE_LIMITED'], [{ errno: 110 }, 'BAIDU_RATE_LIMITED'],
    [{ errno: -6 }, 'BAIDU_LOGIN_REQUIRED'], [{ errno: dlink }, 'BAIDU_API_ERROR'],
    [{ errno: 118 }, 'BAIDU_API_ERROR'], [{ randsk: 1 }, 'BAIDU_ERROR'],
  ]) {
    const h = harness(() => ({ ...data, errmsg: `${dlink} ${token} a1b2` }));
    await assert.rejects(h.adapter.resolveDownload({ url, code: 'a1b2' }), error => {
      assert.equal(error.code, code);
      assert.doesNotMatch(error.message, /private-link|bdstoken|a1b2/);
      return true;
    });
    assert.deepEqual(h.paths(), ['/share/verify']);
  }
  for (const response of [{ errno: -20 }, { errno: 118 }, { list: [{ fs_id: '9', dlink }] }]) {
    const h = harness(({ url }) => {
      if (url.pathname === '/share/list') return listing;
      if (url.pathname === '/share/tplconfig') return { data: { sign: 'website', timestamp: '123' } };
      return response;
    });
    const [file] = await h.adapter.resolveDownload({ url });
    await assert.rejects(file.open());
    assert.deepEqual(h.paths(), ['/share/list', '/share/tplconfig', '/api/sharedownload']);
  }
});

test('login documents and foreign CDN redirects do not become files', async () => {
  for (const response of [
    new Response('<html>login</html>', { headers: { 'Content-Type': 'text/html' } }),
    Response.json({ errno: 110 }), Response.redirect('https://example.org/other?sign=private-link', 302),
  ]) {
    const h = harness(req => req.url.hostname === 'pan.baidu.com' ? ownedRequest(req) : response);
    const [file] = await h.adapter.resolveDownload(pair);
    await assert.rejects(file.open(), error => !error.message.includes('private-link'));
    assert.deepEqual(h.paths(), ['/share/verify','/share/list','/share/tplconfig','/api/sharedownload','/file/test']);
  }
});

test('abort stops resolution or an in-flight metadata request before the file is fetched', async () => {
  const controller = new AbortController();
  const h = harness(({ init, url }) => {
    if (url.pathname !== '/share/tplconfig') return ownedRequest({url});
    controller.abort();
    init.signal.throwIfAborted();
  });
  await assert.rejects(h.adapter.resolveDownload({ url, signal: AbortSignal.abort() }), { name: 'AbortError' });
  const [file] = await h.adapter.resolveDownload(pair);
  await assert.rejects(file.open(AbortSignal.abort()), { name: 'AbortError' });
  await assert.rejects(file.open(controller.signal), { name: 'AbortError' });
  assert.equal(h.calls.at(-1).init.signal.aborted, true);
  assert.deepEqual(h.paths(), ['/share/verify','/share/list','/share/tplconfig']);
});
