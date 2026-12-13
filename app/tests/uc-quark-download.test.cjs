'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const Module = require('node:module');
const uc = require('../electron/providers/uc.cjs');
const quark = require('../electron/providers/quark.cjs');

const token = { data: { stoken: 'share-key+/=' } };
const page = (list, metadata = { _total: list.length }) => ({ data: { list }, metadata });
const row = (fid, extra) => ({ fid, file_name: `${fid}.txt`, file_type: 1, size: '3', share_fid_token: `file-key-${fid}`, ...extra });
const folder = { fid: 'dir', file_name: 'docs', dir: true, file: false };
const signed = 'https://cdn.invalid/file?sig=private';
const download = (fid, extra) => ({ data: [{ fid, download_url: signed, ...extra }] });

function setup(t, provider) {
  const isUC = provider === 'uc';
  const origin = isUC ? 'https://drive.uc.cn' : 'https://pan.quark.cn';
  const url = `${origin}/s/abC123`;
  const account = { id: 'account', provider };
  const entry = { id: 'txt', name: 'note.txt', path: '/note.txt', accountId: account.id, provider, parentId: '0', size: 3, isDirectory: false };
  const share = { remoteId: entry.id, remoteShareId: '123', provider, accountId: account.id, status: 'active',
    url, code: '', name: entry.name, path: entry.path };
  const replies = [], api = [], streams = [];
  async function fetch(value, init) {
    const u = new URL(value);
    api.push({ host: u.host, path: u.pathname, query: Object.fromEntries(u.searchParams), method: init.method,
      credentials: init.credentials, redirect: init.redirect, body: init.body && JSON.parse(init.body) });
    const next = replies.shift();
    if (!next) throw new Error('Unexpected request');
    if (typeof next === 'function') return next(init);
    return Response.json({ status: 200, code: 0, ...next });
  }
  const session = isUC ? {} : { fetch };
  const webContents = isUC ? { getURL: () => `${origin}/list#/list/all`,
    executeJavaScript: script => vm.runInNewContext(script, {
      location: { origin }, fetch, URL, AbortController, setTimeout, clearTimeout,
    }) } : undefined;
  const { resolveDownload } = (isUC ? uc : quark).createAdapter({ account, session, webContents });

  // Replace only the parent-owned relay import. No real sessions, files or CDN traffic.
  const response = new Response('txt');
  const relay = { async fetchDriveFile(options) { streams.push(options); return response; } };
  const original = Module.prototype.require;
  t.mock.method(Module.prototype, 'require', function(id) {
    if (id === '../relay-fetch.cjs' && this.filename.endsWith('uc-quark-download.cjs')) return relay;
    return original.call(this, id);
  });
  return { resolveDownload, url, origin, api, session, replies, streams, relay, response,
    own: { url, ownedEntry: entry, ownedShare: share } };
}

for (const provider of ['uc', 'quark']) {
  const isUC = provider === 'uc';
  const apiHost = isUC ? 'pc-api.uc.cn' : 'drive-pc.quark.cn';
  const shareHost = isUC ? apiHost : 'drive-h.quark.cn';

  test(`${provider}: own TXT uses only its bound ID and returns the relay Response`, async t => {
    const f = setup(t, provider);
    f.replies.push(token, download('txt', { file_name: 'note.txt', size: '3' }));
    const files = await f.resolveDownload({ ...f.own, signal: new AbortController().signal });
    assert.deepEqual(JSON.parse(JSON.stringify(files)), [{ id: 'txt', name: 'note.txt', size: 3, isDirectory: false }]);
    assert.equal(f.api.length, 1);
    assert.equal(f.streams.length, 0);
    const { signal } = new AbortController();
    const response = await files[0].open(signal);
    assert.equal(response, f.response);
    assert.equal(await response.text(), 'txt');
    assert.deepEqual(f.api.map(r => [r.host, r.path, r.method]), [
      [shareHost, '/1/clouddrive/share/sharepage/token', 'POST'], [apiHost, '/1/clouddrive/file/download', 'POST'],
    ]);
    assert.ok(f.api.every(r => r.credentials === 'include' && r.redirect === 'error' && r.query.fr === 'pc'
      && r.query.pr === (isUC ? 'UCBrowser' : 'ucpro')));
    assert.equal(f.api[0].body.pwd_id, 'abC123');
    assert.equal(f.api[0].body.passcode, '');
    assert.deepEqual(f.api[1].body, { fids: ['txt'] });
    assert.deepEqual(f.streams, [{ provider, session: f.session, url: signed, referer: `${f.origin}/`, signal }]);
    assert.equal(f.streams[0].session, f.session);
    assert.equal(f.streams[0].signal, signal);
  });

  test(`${provider}: paged external share keeps its tree and per-file access scoped to open`, async t => {
    const f = setup(t, provider);
    f.replies.push(token, page([folder, row('top')]),
      page([row('one', { pdir_fid: 'dir' })], { _page: 1, _size: 1, _total: 2, _has_more: 1 }),
      page([row('two', { pdir_fid: 'dir' })], { _page: 2, _size: 1, _total: 2, _has_more: 0 }),
      download('two'));
    const files = await f.resolveDownload({ url: `${f.url}?pwd=Ab12` });
    assert.deepEqual(JSON.parse(JSON.stringify(files)), [
      { id: 'dir', name: 'docs', isDirectory: true, children: [
        { id: 'one', name: 'one.txt', size: 3, isDirectory: false },
        { id: 'two', name: 'two.txt', size: 3, isDirectory: false },
      ] }, { id: 'top', name: 'top.txt', size: 3, isDirectory: false },
    ]);
    assert.equal(f.api[0].body.passcode, isUC ? 'Ab12' : 'ab12');
    assert.deepEqual(f.api.slice(1).map(r => [r.query.pdir_fid, r.query._page]), [['0', '1'], ['dir', '1'], ['dir', '2']]);
    assert.ok(f.api.slice(1).every(r => r.method === 'GET' && r.host === shareHost && r.query._fetch_total === '1'
      && r.path === '/1/clouddrive/share/sharepage/detail' && r.query.pwd_id === 'abC123' && r.query.stoken === token.data.stoken));
    assert.equal(await files[0].children[1].open(new AbortController().signal), f.response);
    assert.equal(f.api[4].path, '/1/clouddrive/file/download');
    assert.equal(f.api[4].host, apiHost);
    assert.deepEqual(f.api[4].body, { fids: ['two'], pwd_id: 'abC123', stoken: token.data.stoken, fids_token: ['file-key-two'] });
    assert.equal(f.streams.length, 1);
  });

  test(`${provider}: rejects wrong link, account, code, revoked or unrelated owner before native download`, async t => {
    const f = setup(t, provider);
    const { ownedShare, ownedEntry } = f.own;
    for (const change of [
      { url: 'https://other.invalid/s/abC123' }, { url: `${f.url}?pwd=abcd`, code: '1234' },
      { ownedShare: undefined }, { ownedEntry: undefined }, { ownedEntry: { ...ownedEntry, accountId: 'other' } },
      { ownedShare: { ...ownedShare, url: `${f.url}Z` } }, { ownedShare: { ...ownedShare, remoteId: 'other' } },
      { ownedShare: { ...ownedShare, status: 'revoked' } }, { ownedShare: { ...ownedShare, code: '1234' } },
    ]) await assert.rejects(f.resolveDownload({ ...f.own, ...change }), /链接|不匹配|提取码/);
    assert.equal(f.api.length, 0);
    for (const reply of [{ code: 41007 }, { code: 41019 }, { code: 41021 }, { data: {} }]) {
      f.replies.push({ message: signed, ...reply });
      await assert.rejects(f.resolveDownload(f.own), error => {
        assert.doesNotMatch(error.stack + JSON.stringify(error), /private|https:|share-key/);
        return true;
      });
    }
    assert.equal(f.api.length, 4);
    assert.ok(f.api.every(r => r.path.endsWith('/token')));
    assert.equal(f.streams.length, 0);
  });

  test(`${provider}: refuses incomplete, conflicting or unsafe listings without opening any file`, async t => {
    const f = setup(t, provider);
    for (const replies of [
      [page([row('x')], { _total: 2 }), page([], { _total: 2 })],
      [page([row('x')], { _total: 2 }), page([row('x')], { _total: 2 })],
      [page([row('x')], { _total: 2 }), page([row('y')], { _total: 3 })],
      [page([row('x')], { _total: 1, _has_more: 1 })], [page([row('x')], { _page: 2 })],
      [page([folder]), page([folder])], [page([folder]), page([row('x', { pdir_fid: 'unrelated' })])],
      [page([row('x', { share_fid_token: '' })])], [page([row('x', { file_name: '..\x5cfile' })])],
      [{ data: { list: [row('x')], share: { partial_violation: true } } }],
    ]) {
      f.replies.push(token, ...replies);
      await assert.rejects(f.resolveDownload({ url: f.url }), /分享/);
      assert.equal(f.replies.length, 0);
    }
    assert.ok(f.api.every(r => r.path.endsWith('/token') || r.path.endsWith('/detail')));
    assert.equal(f.streams.length, 0);
  });

  test(`${provider}: never relays a different file or exposes errors, respects abort`, async t => {
    const f = setup(t, provider);
    const signal = AbortSignal.abort(new Error(signed));
    await assert.rejects(f.resolveDownload({ ...f.own, signal }), { name: 'AbortError' });
    assert.equal(f.api.length, 0);
    f.replies.push(token, download('other'), download('txt', { size: 100 }), download('txt', { download_url: 'http://cdn.invalid' }), download('txt'));
    const [file] = await f.resolveDownload(f.own);
    await assert.rejects(file.open(signal), { name: 'AbortError' });
    assert.equal(f.api.length, 1);
    for (let i = 0; i < 3; i++) await assert.rejects(file.open(), /不匹配|无法下载/);
    assert.equal(f.streams.length, 0);
    f.relay.fetchDriveFile = async () => { throw new Error(signed); };
    await assert.rejects(file.open(), error => {
      assert.match(error.message, /无法下载/);
      assert.doesNotMatch(error.stack + JSON.stringify(error), /private|https:/);
      return true;
    });
  });
}
