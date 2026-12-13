'use strict';

const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const { after, before, describe, test } = require('node:test');
const { chromium } = require('playwright');
const { inspectProfile } = require('../electron/providers/xunlei-profile.cjs');

const HOME = 'https://pan.xunlei.com/';
const UNKNOWN = { connection: 'unknown' };

describe('Xunlei visible account fields', () => {
  let browser, page;

  before(async () => {
    browser = await chromium.launch({
      channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
      chromiumSandbox: true,
    });
    page = await browser.newPage({ offline: true, serviceWorkers: 'block' });
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
  });
  after(async () => browser?.close());

  async function inspect(html, documentURL = HOME) {
    await page.goto(documentURL);
    await page.setContent(`<!doctype html>${html}`);
    const calls = [];
    const result = await inspectProfile({
      webContents: {
        getURL: () => HOME,
        executeJavaScript(source, gesture) {
          calls.push(gesture);
          return page.evaluate(source);
        },
      },
      session: new Proxy({}, { get() { throw new Error('No session access expected'); } }),
    });
    assert.deepEqual(calls, [false]);
    return result;
  }

  test('prefers the visible nickname and parses the sidebar usage in bytes', async () => {
    const result = await inspect(`
      <div class="web-header"><div class="user-info">
        <span class="user-name">130****0000</span>
        <span class="nickname"> 星 河<span aria-hidden="true">hidden</span>·云 </span>
      </div></div>
      <main><div class="quota">5 GB / 6 GB</div></main>
      <aside><div class="space-info">已用 <span>128 GB</span> / <span>2 TB</span></div></aside>`);
    assert.deepEqual(result, {
      connection: 'connected', name: '星 河·云', quota: { used: 128 * 1024 ** 3, total: 2 * 1024 ** 4 },
    });
  });

  test('masks a phone label, without inventing an ID or unsupported quota', async () => {
    for (const phone of ['130' + '0'.repeat(8), '+86 130-0000-0000', '130****0000']) {
      assert.deepEqual(await inspect(`
        <div class="user-menu"><span class="name">${phone}</span><div class="capacity">可用 2 TB</div></div>`),
      { connection: 'connected', name: '130****0000' });
    }
  });

  test('recognizes the public sign-in frame only when rendered, not a loading shell', async () => {
    const loginPage = content => `<div class="wrapper login-page"><div class="login-web">
      <div class="login-wrap">${content}</div></div></div>`;
    assert.deepEqual(await inspect(loginPage('<iframe></iframe>')), { connection: 'login_required' });
    assert.deepEqual(await inspect(loginPage('<button>扫码登录</button>')), { connection: 'login_required' });
    assert.deepEqual(await inspect(loginPage('<iframe hidden></iframe>')), UNKNOWN);
    assert.deepEqual(await inspect(loginPage('加载中...')), UNKNOWN);
  });

  test('ignores the site title, share owners, file names, hidden fields and quota alone', async () => {
    assert.deepEqual(await inspect(`
      <title>迅雷云盘</title>
      <header class="share-header"><span class="nickname">分享者</span></header>
      <main><div class="user-info"><span class="user-name">文件作者</span></div></main>
      <div class="web-header">
        <span class="nickname" style="opacity:0">stale</span>
        <span class="user-name" style="display:none">hidden</span>
        <span class="nickname" style="position:absolute;left:-9999px">offscreen</span>
        <span class="user-name" aria-busy="true">not ready</span>
        <input class="username" value="not an account label">
        <span class="login-btn" hidden>立即登录</span>
      </div>
      <aside><span class="quota">1 GB / 2 TB</span></aside>`), UNKNOWN);
    for (const value of ['加载中...', '未登录', '迅雷云盘', '128 GB / 2 TB']) {
      assert.deepEqual(await inspect(`<div class="web-header"><span class="user-name">${value}</span></div>`), UNKNOWN);
    }
  });

  test('checks the renderer origin even if the host still reports the official URL', async () => {
    assert.deepEqual(await inspect('<div class="user-menu"><b class="nickname">Wrong page</b></div>',
      'https://example.invalid/'), UNKNOWN);
  });
});

test('does not evaluate on untrusted, destroyed or still-loading pages', async () => {
  let evaluations = 0;
  for (const state of [
    ...['http://pan.xunlei.com/', 'https://pan.xunlei.com.example.invalid/', 'https://pan.xunlei.com:8443/',
      'https://login.xunlei.com/', 'blob:https://pan.xunlei.com/id', 'about:blank'].map(url => ({ getURL: () => url })),
    { isDestroyed: () => true }, { isLoadingMainFrame: () => true },
  ]) {
    const webContents = { getURL: () => HOME, executeJavaScript() { evaluations++; }, ...state };
    assert.deepEqual(await inspectProfile({ webContents }), UNKNOWN);
  }
  assert.equal(evaluations, 0);
});

test('discards results on navigation or a closed renderer', async () => {
  let url = HOME;
  const webContents = {
    getURL: () => url,
    async executeJavaScript() {
      url = `${HOME}s/another-page`;
      return { name: 'Previous owner' };
    },
  };
  assert.deepEqual(await inspectProfile({ webContents }), UNKNOWN);
  webContents.executeJavaScript = async () => { throw new Error('Renderer closed'); };
  assert.deepEqual(await inspectProfile({ webContents }), UNKNOWN);
});
