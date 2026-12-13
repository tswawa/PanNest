'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const HOST_PATH = path.resolve(__dirname, '../electron/web-host.cjs');
const source = fs.readFileSync(HOST_PATH, 'utf8');
const account = (id = 'account-a', provider = 'baidu') => ({ id, provider, name: id, connection: 'unknown' });
const flush = () => new Promise((resolve) => setImmediate(resolve));

function event(details = {}) {
  return { ...details, prevented: false, preventDefault() { this.prevented = true; } };
}

function removeTestDirectory(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const child = path.join(directory, entry.name);
    if (entry.isDirectory()) removeTestDirectory(child);
    else fs.unlinkSync(child);
  }
  fs.rmdirSync(directory);
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function harness(t, settings = {}) {
  if (settings.timers) t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'web-host-test-'));
  const views = [];
  const popups = [];
  const sessions = new Map();
  const externalLinks = [];
  const changes = [];
  const logs = [];
  let nextContentsId = 1;

  class Inspector extends EventEmitter {
    constructor() {
      super();
      this.attached = false;
      this.attaches = [];
      this.commands = [];
      this.bodies = new Map();
    }
    isAttached() { return this.attached; }
    attach(version) { this.attaches.push(version); this.attached = true; }
    detach() { this.attached = false; this.emit('detach', {}, 'target_closed'); }
    async sendCommand(method, params) {
      this.commands.push({ method, params });
      if (!this.attached) throw new Error('Debugger detached');
      if (method === 'Network.enable' && settings.failNetwork) throw new Error('Network enable failed');
      if (method === 'Network.enable' && settings.requireNavigation && views.every(view => !view.webContents.loads.length)) throw new Error('Renderer has not been created by navigation');
      if (method === 'Network.getResponseBody') {
        if (!this.bodies.has(params.requestId)) throw new Error('Response unavailable');
        return this.bodies.get(params.requestId);
      }
      return {};
    }
  }

  class Contents extends EventEmitter {
    constructor(options) {
      super();
      this.id = nextContentsId++;
      this.options = options;
      this.destroyed = false;
      this.url = '';
      this.title = '';
      this.loading = false;
      this.loads = [];
      this.scripts = [];
      this.loginClicks = 0;
      this.loginButtonMounted = true;
      this.loginPopupVisible = false;
      this.debugger = new Inspector();
      this.historyActions = [];
      this.navigationHistory = {
        canGoBack: () => this.canBack === true,
        canGoForward: () => this.canForward === true,
        goBack: () => this.historyActions.push('back'),
        goForward: () => this.historyActions.push('forward'),
      };
    }
    isDestroyed() { return this.destroyed; }
    getURL() { return this.url; }
    getTitle() { return this.title; }
    isLoadingMainFrame() { return this.loading; }
    setZoomFactor(value) { this.zoomFactor = value; }
    setUserAgent(value) { this.userAgent = value; }
    setWindowOpenHandler(handler) { this.openHandler = handler; }
    async loadURL(url) {
      this.loads.push(url);
      this.loading = true;
      this.emit('did-start-navigation', event({ url, isMainFrame: true, isSameDocument: false }));
      this.emit('did-start-loading');
      if (this.loadError) throw this.loadError;
      this.url = url;
      this.emit('did-navigate', {}, url, this.httpStatus || 200);
      this.loading = false;
      this.emit('did-finish-load');
      this.emit('did-stop-loading');
    }
    async executeJavaScript(script, gesture) {
      this.scripts.push({ script, gesture });
      const document = {
        querySelector: (selector) => {
          if (selector === '#passport-login-pop') {
            return this.loginPopupVisible ? { getClientRects: () => [{}] } : null;
          }
          assert.equal(selector, '.bd-login-button button');
          return this.loginButtonMounted ? { click: () => { this.loginClicks++; } } : null;
        },
      };
      Object.defineProperty(document, 'cookie', { get() { throw new Error('Credentials must not be accessed.'); } });
      return vm.runInNewContext(script, { document, location: new URL(this.url) }, { timeout: 1000 });
    }
    reload() { this.reloaded = true; void this.loadURL(this.url); }
    openDevTools(options) { this.devtools = options; }
    close(options) { this.closeOptions = options; this.destroyed = true; this.emit('destroyed'); }
  }

  class AccountSession extends EventEmitter {
    constructor(profilePath) {
      super();
      this.profilePath = profilePath;
      this.ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) TestPanel/0.1 Chrome/140.0.0.0 Electron/45.0.0 Safari/537.36';
      this.clearStorageCalls = 0;
      this.clearCacheCalls = 0;
      this.flushStorageCalls = 0;
      this.flushCookieCalls = 0;
      this.cookies = { flushStore: async () => { this.flushCookieCalls++; } };
    }
    setPermissionRequestHandler(handler) { this.permissionRequest = handler; }
    setPermissionCheckHandler(handler) { this.permissionCheck = handler; }
    setDevicePermissionHandler(handler) { this.devicePermission = handler; }
    setDisplayMediaRequestHandler(handler) { this.displayMedia = handler; }
    getUserAgent() { return this.ua; }
    setUserAgent(ua) { this.ua = ua; }
    async flushStorageData() { this.flushStorageCalls++; }
    async clearStorageData() { this.clearStorageCalls++; }
    async clearCache() { this.clearCacheCalls++; }
  }

  class View {
    constructor(options) {
      this.options = options;
      this.webContents = new Contents(options);
      this.visible = true;
      this.visibilityCalls = [];
      if (settings.legacyViews) this.setVisible = undefined;
      views.push(this);
    }
    setVisible(visible) { this.visible = visible; this.visibilityCalls.push(visible); }
    setBounds(bounds) { this.bounds = bounds; }
  }

  class Popup extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.webContents = new Contents(options);
      this.destroyed = false;
      this.showCalls = 0;
      this.focusCalls = 0;
      popups.push(this);
    }
    isDestroyed() { return this.destroyed; }
    show() { this.shown = true; this.showCalls++; }
    focus() { this.focusCalls++; this.emit('focus'); }
    isMinimized() { return this.minimized === true; }
    restore() { this.minimized = false; }
    close() { this.destroy(); }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.webContents.close();
      this.emit('closed');
    }
  }

  const window = new EventEmitter();
  window.destroyed = false;
  window.size = [1000, 700];
  window.isDestroyed = () => window.destroyed;
  window.getContentSize = () => window.size;
  window.showCalls = 0;
  window.focusCalls = 0;
  window.show = () => { window.showCalls++; };
  window.focus = () => { window.focusCalls++; };
  window.contentView = {
    children: new Set(),
    addChildView(view) { this.children.add(view); },
    removeChildView(view) { this.children.delete(view); },
  };
  const electron = {
    BrowserWindow: Popup,
    WebContentsView: View,
    dialog: { showMessageBox: settings.showMessageBox },
    session: {
      fromPath(profilePath, options) {
        if (!sessions.has(profilePath)) sessions.set(profilePath, new AccountSession(profilePath));
        const instance = sessions.get(profilePath);
        instance.options = options;
        return instance;
      },
    },
    shell: { async openExternal(url) { externalLinks.push(url); } },
  };
  const loaded = new Module(HOST_PATH, module);
  loaded.filename = HOST_PATH;
  loaded.require = (name) => name === 'electron' ? electron : require(name);
  loaded._compile(source, HOST_PATH);
  const host = loaded.exports.createWebHost({
    window,
    root,
    profilesDir: path.join(root, 'profiles'),
    cacheDir: path.join(root, 'cache'),
    tmpDir: path.join(root, 'tmp'),
    log: (message, details) => logs.push({ message, details }),
    onChange: (state, marker) => changes.push({ state, marker }),
  });
  t.after(async () => {
    await host.destroy();
    removeTestDirectory(root);
    assert.equal(fs.existsSync(root), false, 'The web host fixture must be removed.');
  });
  async function observe(webContents, requestId, url, body, responseOptions = {}) {
    const inspector = webContents.debugger;
    inspector.bodies.set(requestId, { body: typeof body === 'string' ? body : JSON.stringify(body), base64Encoded: false });
    inspector.emit('message', {}, 'Network.responseReceived', {
      requestId,
      response: { url, mimeType: 'application/json', headers: {}, ...responseOptions },
    });
    inspector.emit('message', {}, 'Network.loadingFinished', { requestId, encodedDataLength: 100 });
    await flush();
  }
  return { host, window, root, views, popups, sessions, externalLinks, changes, logs, observe };
}

function assertRemotePreferences(preferences, session) {
  assert.equal(preferences.session, session);
  assert.equal(preferences.sandbox, true);
  assert.equal(preferences.contextIsolation, true);
  assert.equal(preferences.nodeIntegration, false);
  assert.equal(preferences.nodeIntegrationInWorker, false);
  assert.equal(preferences.nodeIntegrationInSubFrames, false);
  assert.equal(preferences.webviewTag, false);
  assert.equal(preferences.webSecurity, true);
  assert.equal(preferences.allowRunningInsecureContent, false);
  assert.equal(preferences.backgroundThrottling, false);
  assert.equal(Object.hasOwn(preferences, 'preload'), false);
}

test('native navigation is started before renderer CDP initialization', async (t) => {
  const h = harness(t, { requireNavigation: true });
  const result = await h.host.ensure(account());
  assert.equal(result.webContents.loads.length, 1);
  assert.equal(result.webContents.debugger.isAttached(), true);
});

test('ensure creates project-local isolated sessions, secure pages and one reusable CDP attachment', async (t) => {
  const h = harness(t);
  const a = account();
  const [first, same] = await Promise.all([h.host.ensure(a), h.host.ensure(a)]);
  assert.equal(first.webContents, same.webContents);
  assert.equal(h.views.length, 1);
  assert.equal(first.session.profilePath, path.join(h.root, 'profiles', 'baidu', a.id));
  assert.deepEqual(first.session.options, { cache: true });
  assertRemotePreferences(h.views[0].options.webPreferences, first.session);
  assert.equal(h.window.contentView.children.has(h.views[0]), true);
  assert.equal(h.views[0].visible, false);
  assert.equal(first.session.ua.includes('Electron'), false);
  assert.equal(first.session.ua.includes('TestPanel'), false);
  assert.equal(first.webContents.userAgent,first.session.ua);
  assert.match(first.session.ua, /Chrome\/140\.0\.0\.0/);
  assert.deepEqual(first.webContents.debugger.attaches, ['1.3']);
  assert.equal(first.webContents.debugger.commands.filter((entry) => entry.method === 'Network.enable').length, 1);
  assert.equal(first.webContents.debugger.commands.some((entry) => entry.method === 'DOM.setFileInputFiles'), false);
  let permission;
  first.session.permissionRequest(first.webContents, 'media', (value) => { permission = value; });
  assert.equal(permission, false);
  assert.equal(first.session.permissionCheck(), false);
  assert.equal(first.session.devicePermission(), false);
  first.session.displayMedia({}, (value) => assert.deepEqual(value, {}));
  assert.equal(h.host.getContext(a.id).account.id, a.id);
  assert.equal(h.host.getContext(a.id).webContents, first.webContents);
  assert.equal(h.host.getState().url, '');
  const second = await h.host.ensure(account('account-b', 'quark'));
  assert.notEqual(first.session, second.session);
  assert.equal(second.session.profilePath, path.join(h.root, 'profiles', 'quark', 'account-b'));
  await assert.rejects(h.host.ensure({ ...a, provider: 'quark' }), /provider cannot change/);
});

test('switching accounts retains each page and respects hidden UI overlays', async (t) => {
  const h = harness(t);
  h.host.setBounds({ x: 220, y: 80, width: 780, height: 620, visible: true });
  await h.host.select(account());
  await h.host.navigate('https://pan.baidu.com/disk/main#/index?path=%2Fkept');
  const first = h.views[0];
  await h.host.select(account('account-b', 'quark'));
  const second = h.views[1];
  assert.equal(first.visible, false);
  assert.equal(first.webContents.isDestroyed(), false);
  assert.equal(second.visible, true);
  h.host.setVisible(false);
  assert.equal(second.visible, false);
  await h.host.select(account());
  assert.equal(first.visible, false);
  assert.match(h.host.getState().url, /kept/);
  assert.equal(first.webContents.loads.length, 2);
  h.host.setVisible(true);
  assert.equal(first.visible, true);
  assert.equal(second.visible, false);
  assert.equal(h.host.getState().visible, true);
});

test('bounds are finite, clamped to content and recalculated on resize', async (t) => {
  const h = harness(t);
  await h.host.select(account());
  h.host.setBounds({ x: -20.2, y: 60.4, width: 1200, height: 800, visible: true });
  assert.deepEqual(h.views[0].bounds, { x: 0, y: 60, width: 1000, height: 640 });
  h.window.size = [500, 300];
  h.window.emit('resize');
  assert.deepEqual(h.views[0].bounds, { x: 0, y: 60, width: 500, height: 240 });
  for (const value of [NaN, Infinity, '10', undefined]) {
    assert.throws(() => h.host.setBounds({ x: value, y: 0, width: 10, height: 10 }), /finite numeric/);
  }
  assert.throws(() => h.host.setBounds({ x: 0, y: 0, width: -1, height: 10 }), /negative/);
  assert.throws(() => h.host.setVisible(1), /boolean/);
  h.host.setBounds({ x: 700, y: 0, width: 20, height: 20, visible: true });
  assert.equal(h.views[0].bounds.width, 0);
  assert.equal(h.host.getState().visible, false);
});

test('official login pages fit within the embedded area and personal files return to normal zoom', async (t) => {
  const h = harness(t);
  h.host.setBounds({ x: 200, y: 80, width: 800, height: 600, visible: true });
  await h.host.select(account());
  const wc = h.views[0].webContents;
  assert.equal(wc.zoomFactor, 1);
  await h.host.navigate('https://pan.baidu.com/login');
  assert.equal(wc.zoomFactor, 800 / 1260);
  h.host.setBounds({ x: 200, y: 80, width: 800, height: 300, visible: true });
  assert.equal(wc.zoomFactor, 300 / 640);
  await h.host.navigate('https://pan.baidu.com/disk/main#/index?category=all');
  assert.equal(wc.zoomFactor, 1);
  await h.host.select(account('account-b', 'quark'));
  assert.equal(h.views[1].webContents.zoomFactor, 300 / 650);
  await h.host.navigate('https://pan.quark.cn/#/list/all/0');
  assert.equal(h.views[1].webContents.zoomFactor, 1);
});

test('legacy view visibility uses contentView removal and insertion without destroying pages', async (t) => {
  const h = harness(t, { legacyViews: true });
  h.host.setBounds({ x: 20, y: 20, width: 900, height: 600, visible: true });
  await h.host.select(account());
  assert.equal(h.window.contentView.children.has(h.views[0]), true);
  h.host.setVisible(false);
  assert.equal(h.window.contentView.children.size, 0);
  h.host.setVisible(true);
  await h.host.select(account('account-b', 'quark'));
  assert.equal(h.window.contentView.children.has(h.views[0]), false);
  assert.equal(h.window.contentView.children.has(h.views[1]), true);
  assert.equal(h.views[0].webContents.isDestroyed(), false);
});

test('navigation accepts official login domains, sends only HTTPS external links to shell and blocks unsafe schemes', async (t) => {
  const h = harness(t);
  await h.host.select(account());
  const wc = h.host.getContext('account-a').webContents;
  await h.host.navigate('https://passport.baidu.com/v2/?login');
  assert.match(wc.getURL(), /passport\.baidu\.com/);
  const before = wc.loads.length;
  await h.host.navigate('https://pan.baidu.com.attacker.invalid/path');
  assert.equal(wc.loads.length, before);
  assert.deepEqual(h.externalLinks, ['https://pan.baidu.com.attacker.invalid/path']);
  for (const url of ['file:///tmp/private', 'javascript:alert(1)', 'http://pan.baidu.com/', 'data:text/html,test', 'https://user:secret@pan.baidu.com/', 'https://pan.baidu.com:8443/']) {
    await assert.rejects(h.host.navigate(url), /HTTPS/);
  }
  const redirect = event({ url: 'file:///tmp/private', isMainFrame: true });
  wc.emit('will-redirect', redirect);
  assert.equal(redirect.prevented, true);
  const mainNavigation = event({ url: 'https://example.org/', isMainFrame: true });
  wc.emit('will-frame-navigate', mainNavigation);
  wc.emit('will-navigate', mainNavigation);
  await flush();
  assert.equal(mainNavigation.prevented, true);
  assert.equal(h.externalLinks.filter((url) => url === 'https://example.org/').length, 1);
  const frame = event({ url: 'https://example.net/frame', isMainFrame: false });
  wc.emit('will-frame-navigate', frame);
  assert.equal(frame.prevented, true);
  assert.equal(h.externalLinks.includes(frame.url), false);
  const login = event({ url: 'https://wappass.baidu.com/', isMainFrame: true });
  wc.emit('will-navigate', login);
  assert.equal(login.prevented, false);
  await h.host.select(account('account-b', 'quark'));
  await h.host.navigate('https://passport.uc.cn/');
  assert.match(h.host.getState().url, /passport\.uc\.cn/);
});

test('controlled login popups keep the same session, strip inherited preload and close with the parent', async (t) => {
  const h = harness(t);
  await h.host.select(account());
  const context = h.host.getContext('account-a');
  const handler = context.webContents.openHandler;
  assert.equal(handler({ url: 'javascript:alert(1)' }).action, 'deny');
  assert.equal(handler({ url: 'https://example.org/' }).action, 'deny');
  const allowed = handler({ url: 'https://passport.baidu.com/v2/' });
  assert.equal(allowed.action, 'allow');
  assert.equal(allowed.outlivesOpener, false);
  const popupContents = allowed.createWindow({ title: 'Login', webPreferences: { preload: '/local/preload.cjs', nodeIntegration: true } });
  const popup = h.popups[0];
  assert.equal(popup.webContents, popupContents);
  assert.equal(popup.options.parent, h.window);
  assertRemotePreferences(popup.options.webPreferences, context.session);
  assert.equal(popup.options.show, false);
  popup.emit('ready-to-show');
  assert.equal(popup.shown, true);
  const unsafe = event({ url: 'file:///local', isMainFrame: true });
  popupContents.emit('will-navigate', unsafe);
  assert.equal(unsafe.prevented, true);
  h.window.destroyed = true;
  h.window.emit('closed');
  assert.equal(popup.isDestroyed(), true);
  assert.equal(context.webContents.isDestroyed(), true);
  assert.equal(context.session.clearStorageCalls, 0);
  assert.equal(context.session.clearCacheCalls, 0);
});

test('top-level loading, title, HTTP and renderer errors update state without promoting subframe errors', async (t) => {
  const h = harness(t);
  await h.host.select(account());
  const wc = h.host.getContext('account-a').webContents;
  assert.equal(h.host.getState().loading, false);
  wc.title = 'Actual provider title';
  wc.emit('page-title-updated', {}, wc.title);
  assert.equal(h.host.getState().title, wc.title);
  wc.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://subframe.invalid/', false);
  assert.equal(h.host.getState().error, null);
  wc.emit('did-fail-load', {}, -3, 'ERR_ABORTED', wc.url, true);
  assert.equal(h.host.getState().error, null);
  wc.emit('did-fail-provisional-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', wc.url, true);
  assert.match(h.host.getState().error, /-105/);
  wc.httpStatus = 503;
  await h.host.navigate('https://pan.baidu.com/');
  assert.match(h.host.getState().error, /HTTP 503/);
  wc.httpStatus = 200;
  await h.host.navigate('https://pan.baidu.com/disk/main');
  assert.equal(h.host.getState().error, null);
  wc.loadError = Object.assign(new Error('connection failed'), { code: 'ERR_CONNECTION_RESET' });
  await assert.rejects(h.host.navigate('https://pan.baidu.com/disk/main'), /ERR_CONNECTION_RESET/);
  assert.equal(h.host.getState().loading, false);
  wc.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.match(h.host.getState().error, /renderer stopped/);
  assert.ok(h.changes.length > 0);
});

test('CDP observes only provider business JSON, redacts URL credentials and emits markers without fake task success', async (t) => {
  const h = harness(t);
  await h.host.select(account());
  const context = h.host.getContext('account-a');
  await h.observe(context.webContents, 'list', 'https://pan.baidu.com/api/list?dir=%2Freal&bdstoken=private-token', { errno: -6 }, {
    headers: { 'Set-Cookie': 'must-not-be-kept', 'Content-Length': '12' },
  });
  const responses = context.getObserved().responses;
  assert.equal(responses.length, 1);
  assert.deepEqual(responses[0].body, { errno: -6 });
  assert.match(responses[0].url, /dir=%2Freal/);
  assert.equal(responses[0].url.includes('private-token'), false);
  assert.equal(Object.hasOwn(responses[0], 'headers'), false);
  const marker = h.changes.find((item) => item.marker).marker;
  assert.deepEqual(Object.keys(marker).sort(), ['accountId', 'at', 'type', 'url']);
  assert.equal(marker.accountId, 'account-a');
  assert.equal(marker.type, 'response');
  assert.equal(h.changes.some((item) => item.marker?.status === 'completed'), false);
  for (const [id, url, options] of [
    ['wrong-domain', 'https://pan.baidu.com.attacker.invalid/api/list', {}],
    ['login', 'https://passport.baidu.com/v2/login', {}],
    ['wrong-path', 'https://pan.baidu.com/api/loginStatus', {}],
    ['html', 'https://pan.baidu.com/api/list', { mimeType: 'text/html' }],
    ['large-length', 'https://pan.baidu.com/api/list', { headers: { 'content-length': String(3 * 1024 * 1024) } }],
  ]) await h.observe(context.webContents, id, url, { ignored: true }, options);
  assert.equal(context.getObserved().responses.length, 1);
  assert.equal(JSON.stringify(h.logs).includes('must-not-be-kept'), false);
  await h.host.select(account('account-b', 'quark'));
  const quark = h.host.getContext('account-b');
  await h.observe(quark.webContents, 'quark-list', 'https://drive-pc.quark.cn/1/clouddrive/file/sort?pdir_fid=0', { code: 0, data: { list: [] } });
  assert.equal(quark.getObserved().responses.length, 1);
  assert.equal(context.getObserved().responses.length, 1);
  await h.observe(quark.webContents, 'quark-auth', 'https://drive-pc.quark.cn/1/clouddrive/file/upload/auth', { token: 'not-observed' });
  assert.equal(quark.getObserved().responses.length, 1);
});

test('Baidu template variables are observed on both official hosts without leaking query credentials', async (t) => {
  const h = harness(t);
  await h.host.ensure(account());
  const context = h.host.getContext('account-a');
  const fields = JSON.stringify(['uk', 'username', 'bdstoken']);
  const secrets = {
    bdstoken: 'fixture-query-value',
    access_token: 'fixture-access-value',
    Authorization: 'fixture-auth-value',
    Cookie: 'fixture-cookie-value',
    password: 'fixture-password-value',
    signature: 'fixture-signature-value',
    BDUSS: 'fixture-session-value',
    code: 'fixture-code-value',
    pwd: 'fixture-pwd-value',
  };
  const body = { errno: 0, result: { uk: '123', username: 'fixture-user', bdstoken: 'fixture-body-value' } };
  for (const hostname of ['pan.baidu.com', 'yun.baidu.com']) {
    const url = new URL(`https://${hostname}/api/gettemplatevariable`);
    url.search = new URLSearchParams({ fields, ...secrets }).toString();
    url.searchParams.append('bdstoken', 'fixture-duplicate-value');
    url.hash = 'fixture-fragment-value';
    await h.observe(context.webContents, hostname, url.href, body, {
      headers: { 'Set-Cookie': 'fixture-header-value' },
    });
    const observed = context.getObserved().responses.at(-1);
    assert.deepEqual(observed.body, body);
    const clean = new URL(observed.url);
    assert.equal(clean.hostname, hostname);
    assert.deepEqual([...clean.searchParams], [['fields', fields]]);
    assert.equal(clean.hash, '');
    context.log('Template response', { url: url.href, headers: { Authorization: 'fixture-header-value' } });
  }
  for (const [index, url] of [
    'https://pan.baidu.com/api/gettemplatevariable-untrusted',
    'https://pan.baidu.com.attacker.invalid/api/gettemplatevariable',
    'https://passport.baidu.com/api/gettemplatevariable',
  ].entries()) await h.observe(context.webContents, `ignored-template-${index}`, url, body);
  assert.equal(context.getObserved().responses.length, 2);
  assert.equal(context.webContents.debugger.commands.filter(({ method }) => method === 'Network.getResponseBody').length, 2);
  const markers = h.changes.filter(({ marker }) => marker).map(({ marker }) => marker);
  assert.equal(markers.length, 2);
  assert.ok(markers.every((marker) => !Object.hasOwn(marker, 'body') && !Object.hasOwn(marker, 'headers')));
  const publicRecords = JSON.stringify({ markers, logs: h.logs });
  for (const value of [...Object.values(secrets), body.result.bdstoken, 'fixture-duplicate-value', 'fixture-fragment-value', 'fixture-header-value']) {
    assert.equal(publicRecords.includes(value), false);
  }
});

test('Quark business responses include mobile hosts but never upload authorization endpoints', async (t) => {
  const h = harness(t);
  await h.host.ensure(account('quark', 'quark'));
  const context = h.host.getContext('quark');
  const hosts = ['drive-pc.quark.cn', 'drive-h.quark.cn', 'drive.quark.cn', 'drive-m.quark.cn'];
  for (const hostname of hosts) {
    await h.observe(context.webContents, `list-${hostname}`, `https://${hostname}/1/clouddrive/file/sort?pdir_fid=0&access_token=fixture-quark-value`, { code: 0, data: { list: [] } });
    for (const suffix of ['', '/', '/refresh']) {
      await h.observe(context.webContents, `auth-${hostname}-${suffix}`, `https://${hostname}/1/clouddrive/file/upload/auth${suffix}`, { ignored: true });
    }
  }
  await h.observe(context.webContents, 'quark-spoof', 'https://drive-m.quark.cn.attacker.invalid/1/clouddrive/file/sort', { ignored: true });
  const responses = context.getObserved().responses;
  assert.equal(responses.length, hosts.length);
  assert.deepEqual(responses.map(({ url }) => new URL(url).hostname), hosts);
  assert.ok(responses.every(({ url }) => !new URL(url).searchParams.has('access_token')));
  assert.equal(context.webContents.debugger.commands.filter(({ method }) => method === 'Network.getResponseBody').length, hosts.length);
});

test('response bodies support base64, reject malformed and oversize JSON, and obey ring count and byte budgets', async (t) => {
  const h = harness(t);
  await h.host.ensure(account());
  const context = h.host.getContext('account-a');
  const inspector = context.webContents.debugger;
  inspector.bodies.set('base64', { body: Buffer.from('{"errno":0}').toString('base64'), base64Encoded: true });
  inspector.emit('message', {}, 'Network.responseReceived', { requestId: 'base64', response: { url: 'https://pan.baidu.com/share/set', mimeType: 'application/json' } });
  inspector.emit('message', {}, 'Network.loadingFinished', { requestId: 'base64', encodedDataLength: 20 });
  await flush();
  assert.deepEqual(context.getObserved().responses[0].body, { errno: 0 });
  await h.observe(context.webContents, 'invalid', 'https://pan.baidu.com/api/list', 'not JSON');
  await h.observe(context.webContents, 'oversize', 'https://pan.baidu.com/api/list', JSON.stringify({ text: 'x'.repeat(2 * 1024 * 1024) }));
  assert.equal(context.getObserved().responses.length, 1);
  for (let index = 0; index < 70; index++) {
    await h.observe(context.webContents, `small-${index}`, 'https://pan.baidu.com/api/list', { index });
  }
  let responses = context.getObserved().responses;
  assert.equal(responses.length, 64);
  assert.equal(responses[0].body.index, 6);
  for (let index = 0; index < 10; index++) {
    await h.observe(context.webContents, `large-${index}`, 'https://pan.baidu.com/api/list', { index, text: 'x'.repeat(1800000) });
  }
  responses = context.getObserved().responses;
  assert.ok(responses.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item.body)), 0) <= 16 * 1024 * 1024);
  assert.equal(responses.at(-1).body.index, 9);
});

test('late response bodies cannot repopulate a removed account ring', async (t) => {
  const h = harness(t);
  await h.host.select(account());
  const context = h.host.getContext('account-a');
  const inspector = context.webContents.debugger;
  let finishBody;
  inspector.bodies.set('late', new Promise((resolve) => { finishBody = resolve; }));
  inspector.emit('message', {}, 'Network.responseReceived', { requestId: 'late', response: { url: 'https://pan.baidu.com/api/list', mimeType: 'application/json' } });
  inspector.emit('message', {}, 'Network.loadingFinished', { requestId: 'late', encodedDataLength: 20 });
  await flush();
  await h.host.remove('account-a');
  finishBody({ body: '{"errno":0}', base64Encoded: false });
  await flush();
  assert.deepEqual(context.getObserved().responses, []);
  assert.equal(context.session.clearStorageCalls, 1);
  assert.equal(context.session.clearCacheCalls, 1);
  assert.equal(context.webContents.isDestroyed(), true);
  assert.equal(h.changes.some((item) => item.marker), false);
  assert.throws(() => h.host.getContext('account-a'), /not been ensured/);
});

test('downloads are saved under project exports, not the system download directory', async (t) => {
  const h = harness(t);
  await h.host.select(account());
  const context = h.host.getContext('account-a');
  function download(urls = ['https://d.pcs.baidu.com/file']) {
    const item = new EventEmitter();
    item.getURLChain = () => urls;
    item.getFilename = () => '../CON:<unsafe>.txt';
    item.setSavePath = (value) => { item.savedPath = value; };
    item.cancel = () => { item.cancelled = true; };
    return item;
  }
  const allowed = download();
  const allowedEvent = event();
  context.session.emit('will-download', allowedEvent, allowed, context.webContents);
  assert.equal(allowedEvent.prevented, false);
  assert.ok(allowed.savedPath.startsWith(path.join(h.root, 'exports', 'web-downloads', 'baidu', 'account-a') + path.sep));
  assert.equal(path.basename(allowed.savedPath).includes(':'), false);
  const unsafe = download(['https://pan.baidu.com/file', 'file:///tmp/private']);
  const unsafeEvent = event();
  context.session.emit('will-download', unsafeEvent, unsafe, context.webContents);
  assert.equal(unsafeEvent.prevented, true);
  const foreignEvent = event();
  context.session.emit('will-download', foreignEvent, download(), {});
  assert.equal(foreignEvent.prevented, true);
  h.host.destroy();
  assert.equal(allowed.cancelled, true);
  assert.equal(context.session.clearStorageCalls, 0);
});

test('all toolbar actions tolerate no active account and act only on the selected account', async (t) => {
  const h = harness(t);
  for (const command of ['reload', 'back', 'forward', 'login', 'devtools']) await h.host.action(command);
  await h.host.select(account());
  const wc = h.host.getContext('account-a').webContents;
  wc.canBack = true;
  wc.canForward = true;
  await h.host.action('back');
  await h.host.action('forward');
  assert.deepEqual(wc.historyActions, ['back', 'forward']);
  await h.host.action('reload');
  assert.equal(wc.reloaded, true);
  await h.host.action('devtools');
  assert.equal(wc.devtools.mode, 'detach');
  await h.host.action('login');
  assert.equal(wc.url, 'https://pan.baidu.com/');
  await assert.rejects(h.host.action('invalid'), /Unsupported/);
  wc.debugger.detach();
  await h.host.action('reload');
  assert.equal(wc.debugger.attaches.length, 2);
  await h.host.remove('account-a');
  for (const command of ['reload', 'back', 'forward', 'login', 'devtools']) await h.host.action(command);
});

test('unsafe account ids and observer failures fail closed without clearing authentication on shutdown', async (t) => {
  const h = harness(t, { failNetwork: true });
  for (const id of ['../other', '.', 'a/b', 'a\\b', 'CON', 'NUL', 'a:stream']) {
    await assert.rejects(h.host.ensure(account(id)), /path segment/);
  }
  await assert.rejects(h.host.ensure(account('account-c', 'unknown')), /provider/);
  await assert.rejects(h.host.ensure(account()), /Network enable failed/);
  assert.equal(h.views[0].webContents.isDestroyed(), true);
  assert.equal(h.window.contentView.children.size, 0);
  assert.equal([...h.sessions.values()][0].clearStorageCalls, 0);
});

test('adapter logs keep account identity while excluding credential keys and URL tokens', async (t) => {
  const h = harness(t);
  await h.host.ensure(account());
  h.host.getContext('account-a').log('Provider response', {
    token: 'top-secret',
    headers: { Cookie: 'cookie-secret' },
    nested: { authorization: 'Bearer secret', count: 5 },
    url: 'https://pan.baidu.com/api/list?dir=%2F&bdstoken=query-secret',
  });
  const record = h.logs.at(-1);
  assert.equal(record.details.accountId, 'account-a');
  assert.equal(record.details.provider, 'baidu');
  assert.equal(record.details.details.nested.count, 5);
  assert.equal(JSON.stringify(record).includes('secret'), false);
});

test('explicit removal blocks rebuilding the same session until storage cleanup has finished', async (t) => {
  const h = harness(t);
  await h.host.select(account());
  const old = h.host.getContext('account-a');
  let finishCleanup;
  old.session.clearStorageData = () => new Promise((resolve) => { finishCleanup = resolve; });
  const removal = h.host.remove('account-a');
  await assert.rejects(h.host.ensure(account()), /being removed/);
  assert.equal(h.views.length, 1);
  finishCleanup();
  await removal;
  const replacement = await h.host.ensure(account());
  assert.notEqual(replacement.webContents, old.webContents);
  assert.equal(replacement.session, old.session);
  assert.equal(old.session.listenerCount('will-download'), 1);
});

test('observations from a background account keep its marker id and do not change the active page', async (t) => {
  const h = harness(t);
  await h.host.ensure(account());
  const background = h.host.getContext('account-a');
  await h.host.select(account('account-b', 'quark'));
  const activeUrl = h.host.getState().url;
  await h.observe(background.webContents, 'background-upload', 'https://d.pcs.baidu.com/rest/2.0/pcs/superfile2?method=upload&access_token=private', { errno: 0, fs_id: '123' });
  assert.equal(background.getObserved().responses.length, 1);
  const change = h.changes.at(-1);
  assert.equal(change.marker.accountId, 'account-a');
  assert.equal(change.state.url, activeUrl);
  assert.equal(change.marker.url.includes('private'), false);
});

test('CDP bounds pending requests and concurrent body reads and ignores failed requests', async (t) => {
  const h = harness(t);
  await h.host.ensure(account());
  const context = h.host.getContext('account-a');
  const inspector = context.webContents.debugger;
  for (let index = 0; index < 130; index++) {
    const requestId = `pending-${index}`;
    inspector.bodies.set(requestId, { body: '{"errno":0}', base64Encoded: false });
    inspector.emit('message', {}, 'Network.responseReceived', { requestId, response: { url: 'https://pan.baidu.com/api/list', mimeType: 'application/json' } });
  }
  inspector.emit('message', {}, 'Network.loadingFinished', { requestId: 'pending-0' });
  inspector.emit('message', {}, 'Network.loadingFailed', { requestId: 'pending-129' });
  inspector.emit('message', {}, 'Network.loadingFinished', { requestId: 'pending-129' });
  await flush();
  assert.equal(inspector.commands.filter((item) => item.method === 'Network.getResponseBody').length, 0);
  const finish = [];
  for (let index = 2; index < 22; index++) {
    inspector.bodies.set(`pending-${index}`, new Promise((resolve) => finish.push(resolve)));
    inspector.emit('message', {}, 'Network.loadingFinished', { requestId: `pending-${index}` });
  }
  await flush();
  assert.equal(inspector.commands.filter((item) => item.method === 'Network.getResponseBody').length, 8);
  for (const resolve of finish) resolve({ body: '{"errno":0}', base64Encoded: false });
  await flush();
  assert.equal(context.getObserved().responses.length, 8);
});

test('the last concurrent selection wins without destroying either account page', async (t) => {
  const h = harness(t);
  h.host.setBounds({ x: 200, y: 80, width: 800, height: 620, visible: true });
  await Promise.all([h.host.select(account()), h.host.select(account('account-b', 'quark'))]);
  assert.match(h.host.getState().url, /pan\.quark\.cn/);
  assert.equal(h.views[0].visible, false);
  assert.equal(h.views[1].visible, true);
  assert.equal(h.views.every((view) => !view.webContents.isDestroyed()), true);
});

test('unexpected webContents destruction disposes popups and ring without deleting the persistent session', async (t) => {
  const h = harness(t);
  await h.host.select(account());
  const context = h.host.getContext('account-a');
  await h.observe(context.webContents, 'before-close', 'https://pan.baidu.com/api/list', { errno: 0 });
  const popup = context.webContents.openHandler({ url: 'https://passport.baidu.com/' });
  popup.createWindow({});
  context.webContents.close();
  assert.equal(h.popups[0].isDestroyed(), true);
  assert.deepEqual(context.getObserved().responses, []);
  assert.equal(context.session.clearStorageCalls, 0);
  assert.equal(context.session.listenerCount('will-download'), 0);
  assert.equal(h.host.getState().visible, false);
  h.host.destroy();
  h.host.destroy();
});

test('hidden background pages keep a desktop viewport while visible embedded bounds remain clamped', async (t) => {
  const h = harness(t);
  const desktop = { x: 0, y: 0, width: 1280, height: 850 };
  await h.host.select(account());
  assert.deepEqual(h.views[0].bounds, desktop);
  assert.equal(h.views[0].webContents.zoomFactor, 1);
  h.host.setBounds({ x: 200, y: 80, width: 800, height: 600, visible: true });
  assert.deepEqual(h.views[0].bounds, { x: 200, y: 80, width: 800, height: 600 });
  await h.host.ensure(account('background', 'quark'));
  assert.deepEqual(h.views[1].bounds, desktop);
  h.host.setVisible(false);
  assert.deepEqual(h.views[0].bounds, desktop);
  h.host.setBounds({ x: 0, y: 0, width: 0, height: 0, visible: true });
  assert.deepEqual(h.views[0].bounds, desktop);
  assert.equal(h.host.getState().visible, false);
});

test('login windows isolate fresh profiles, share existing profiles and focus one window per login key', async (t) => {
  const h = harness(t, { timers: true });
  const callbacks = { onInspect: async () => ({ connection: 'login_required' }), onSuccess: async () => {} };
  assert.deepEqual(h.host.getLoginState(), { open: false, provider: null, accountId: null });
  assert.deepEqual(h.host.openLoginWindow({ provider: 'baidu', ...callbacks }), { opened: true });
  const login = h.popups[0];
  const preferences = login.options.webPreferences;
  const freshSession = preferences.session;
  const freshId = path.basename(freshSession.profilePath);
  assert.match(freshId, /^[a-f0-9-]{36}$/);
  assert.equal(freshSession.profilePath, path.join(h.root, 'profiles', 'baidu', freshId));
  assert.deepEqual(freshSession.options, { cache: true });
  assertRemotePreferences(preferences, freshSession);
  assert.deepEqual([login.options.width, login.options.height, login.options.minWidth, login.options.minHeight], [1120, 780, 900, 640]);
  assert.equal(login.options.parent, h.window);
  assert.equal(login.options.autoHideMenuBar, true);
  assert.equal(login.options.show, false);
  assert.equal(login.options.title, '登录百度网盘');
  assert.equal(login.options.backgroundColor, '#ffffff');
  login.emit('ready-to-show');
  assert.equal(login.shown, true);
  await flush();
  assert.deepEqual(login.webContents.loads, ['https://pan.baidu.com/']);
  assert.equal(login.webContents.loginClicks, 1);
  login.webContents.emit('dom-ready');
  login.webContents.emit('did-finish-load');
  await flush();
  assert.equal(login.webContents.loginClicks, 1);
  assert.equal(freshSession.ua.includes('Electron'), false);
  assert.equal(freshSession.ua.includes('TestPanel'), false);
  assert.deepEqual(h.host.getLoginState(), { open: true, provider: 'baidu', accountId: null });
  login.minimized = true;
  h.host.openLoginWindow({ provider: 'baidu', ...callbacks });
  assert.equal(h.popups.length, 1);
  assert.equal(login.focusCalls, 1);
  assert.equal(login.minimized, false);
  h.host.openLoginWindow({ provider: 'quark', ...callbacks });
  await flush();
  assert.equal(h.popups[1].shown, true, 'A finished load shows the window even without ready-to-show.');
  assert.equal(h.popups[1].options.title, '登录夸克网盘');
  assert.notEqual(h.popups[1].options.webPreferences.session, freshSession);
  const existing = await h.host.ensure(account());
  h.host.openLoginWindow({ provider: 'baidu', accountId: 'account-a', ...callbacks });
  assert.equal(h.popups[2].options.webPreferences.session, existing.session);
  assert.deepEqual(h.host.getLoginState(), { open: true, provider: 'baidu', accountId: 'account-a' });
  assert.equal(h.views.length, 1, 'Fresh login must not create a background account page.');
});

test('Baidu login retries after dom-ready misses the button and prompts only once', async (t) => {
  const h = harness(t, { timers: true });
  h.host.openLoginWindow({ provider: 'baidu', onInspect: async () => null, onSuccess: () => {} });
  const wc = h.popups[0].webContents;
  wc.loginButtonMounted = false;
  wc.loadURL = async (url) => {
    wc.url = url;
    wc.emit('dom-ready');
  };
  await flush();
  assert.equal(wc.scripts.length, 1);
  assert.equal(wc.loginClicks, 0);
  wc.loginButtonMounted = true;
  const pending = deferred();
  const execute = wc.executeJavaScript.bind(wc);
  wc.executeJavaScript = async (...args) => {
    const result = await execute(...args);
    await pending.promise;
    return result;
  };
  wc.emit('did-finish-load');
  await flush();
  assert.equal(wc.scripts.length, 2);
  assert.equal(wc.loginClicks, 1);
  wc.emit('dom-ready');
  wc.emit('did-finish-load');
  await flush();
  assert.equal(wc.scripts.length, 2, 'An in-flight prompt must not run concurrently.');
  pending.resolve();
  await flush();
  wc.emit('dom-ready');
  wc.emit('did-finish-load');
  t.mock.timers.tick(600);
  await flush();
  assert.equal(wc.scripts.length, 2, 'A successful click completes prompting and cancels the retry.');
  assert.equal(wc.loginClicks, 1);
});

for (const mounted of [true, false]) {
  test(`Baidu login retries once after 600ms when the button ${mounted ? 'mounts late' : 'stays missing'}`, async (t) => {
    const h = harness(t, { timers: true });
    h.host.openLoginWindow({ provider: 'baidu', onInspect: async () => null, onSuccess: () => {} });
    const wc = h.popups[0].webContents;
    wc.loginButtonMounted = false;
    await flush();
    assert.equal(wc.scripts.length, 1);
    assert.equal(wc.loginClicks, 0);
    t.mock.timers.tick(599);
    await flush();
    assert.equal(wc.scripts.length, 1);
    wc.loginButtonMounted = mounted;
    t.mock.timers.tick(1);
    await flush();
    assert.equal(wc.scripts.length, 2);
    assert.equal(wc.loginClicks, mounted ? 1 : 0);
    t.mock.timers.tick(5000);
    await flush();
    assert.equal(wc.scripts.length, 2, 'The delayed retry must be bounded.');
    assert.equal(wc.loginClicks, mounted ? 1 : 0);
  });
}

test('Baidu login treats an already-visible passport dialog as prompted without clicking', async (t) => {
  const h = harness(t, { timers: true });
  h.host.openLoginWindow({ provider: 'baidu', onInspect: async () => null, onSuccess: () => {} });
  const wc = h.popups[0].webContents;
  wc.loginPopupVisible = true;
  await flush();
  assert.equal(wc.scripts.length, 1);
  assert.equal(wc.loginClicks, 0);
  wc.loginPopupVisible = false;
  wc.emit('dom-ready');
  wc.emit('did-finish-load');
  t.mock.timers.tick(600);
  await flush();
  assert.equal(wc.scripts.length, 1);
  assert.equal(wc.loginClicks, 0);
});

for (const shutdown of ['close', 'destroy']) {
  test(`Baidu login clears its pending prompt retry on ${shutdown}`, async (t) => {
    const h = harness(t, { timers: true });
    h.host.openLoginWindow({ provider: 'baidu', onInspect: async () => null, onSuccess: () => {} });
    const wc = h.popups[0].webContents;
    wc.loginButtonMounted = false;
    await flush();
    const clear = t.mock.method(globalThis, 'clearTimeout');
    if (shutdown === 'close') h.popups[0].close();
    else await h.host.destroy();
    assert.equal(clear.mock.callCount(), 1, 'Window disposal must clear the scheduled retry.');
    t.mock.timers.tick(600);
    await flush();
    assert.equal(wc.scripts.length, 1);
    assert.equal(wc.loginClicks, 0);
  });
}

test('login polling is serialized through inspection and account saving, flushes storage and closes on verified identity', async (t) => {
  const h = harness(t, { timers: true });
  const probe = deferred(), saved = deferred();
  const inspections = [], successes = [], closed = [];
  const directory = { id: '0', path: '/', name: '/' };
  h.host.openLoginWindow({
    provider: 'quark',
    onInspect: async (context) => { inspections.push(context); return probe.promise; },
    onSuccess: async (identity) => { successes.push(identity); return saved.promise; },
    onClosed: (state) => closed.push(state),
  });
  await flush();
  const login = h.popups[0];
  assert.equal(inspections.length, 1);
  assert.equal(inspections[0].webContents, login.webContents);
  assert.equal(inspections[0].session, login.options.webPreferences.session);
  t.mock.timers.tick(3600);
  login.webContents.emit('did-navigate-in-page');
  login.webContents.emit('did-finish-load');
  await flush();
  assert.equal(inspections.length, 1);
  probe.resolve({ connection: 'connected', remoteUserId: 'verified-owner', name: 'Official owner', directory });
  await flush();
  assert.deepEqual(successes, [{ id: inspections[0].id, provider: 'quark', remoteUserId: 'verified-owner', name: 'Official owner', directory }]);
  t.mock.timers.tick(2400);
  await flush();
  assert.equal(inspections.length, 1, 'Saving the identity remains part of the serialized inspection.');
  assert.equal(login.isDestroyed(), false);
  saved.resolve();
  await flush();
  const session = inspections[0].session;
  assert.equal(session.flushStorageCalls, 1);
  assert.equal(session.flushCookieCalls, 1);
  assert.equal(login.isDestroyed(), true);
  assert.equal(h.window.focusCalls, 1);
  assert.deepEqual(h.host.getLoginState(), { open: false, provider: null, accountId: null });
  assert.deepEqual(closed, [{ completed: true, provider: 'quark', accountId: null }]);
  assert.equal(session.clearStorageCalls, 0);
  assert.equal(fs.existsSync(session.profilePath), true);
  const warmed = await h.host.ensure(account(inspections[0].id, 'quark'));
  assert.equal(warmed.session, session);
});

test('login probes retry transient failures every 1200ms and never accept an unverified identity', async (t) => {
  const h = harness(t, { timers: true });
  let probes = 0, successes = 0;
  h.host.openLoginWindow({
    provider: 'baidu',
    onInspect: async () => {
      probes++;
      if (probes === 1) throw new Error('Temporary page failure');
      if (probes === 2) return { connection: 'connected' };
      if (probes === 3) return { connection: 'login_required', remoteUserId: 'unverified' };
      return { connection: 'connected', remoteUserId: 'verified' };
    },
    onSuccess: () => { successes++; },
  });
  await flush();
  assert.equal(probes, 1);
  t.mock.timers.tick(1199);
  await flush();
  assert.equal(probes, 1);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(probes, 2);
  assert.equal(successes, 0);
  h.popups[0].webContents.emit('did-navigate-in-page');
  await flush();
  assert.equal(probes, 3);
  assert.equal(successes, 0);
  t.mock.timers.tick(1200);
  await flush();
  assert.equal(probes, 4);
  assert.equal(successes, 1);
  assert.equal(h.popups[0].isDestroyed(), true);
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(probes, 4);
});

test('mismatched login stops polling, reports the error and clears only the abandoned fresh session', async (t) => {
  const h = harness(t, { timers: true });
  const errors = [], closed = [];
  const mismatch = new Error('Identity mismatch');
  let probes = 0;
  h.host.openLoginWindow({
    provider: 'quark',
    onInspect: async () => { probes++; return { connection: 'connected', remoteUserId: 'wrong-owner' }; },
    onSuccess: () => { throw mismatch; },
    onMismatch: (error) => errors.push(error),
    onClosed: (state) => closed.push(state),
  });
  await flush();
  const login = h.popups[0], session = login.options.webPreferences.session;
  assert.deepEqual(errors, [mismatch]);
  assert.equal(login.isDestroyed(), false);
  t.mock.timers.tick(4800);
  login.webContents.emit('did-finish-load');
  await flush();
  assert.equal(probes, 1);
  login.close();
  await h.host.destroy();
  assert.deepEqual(closed, [{ completed: false, provider: 'quark', accountId: null }]);
  assert.equal(session.clearStorageCalls, 1);
  assert.equal(session.clearCacheCalls, 1);
  assert.equal(fs.existsSync(session.profilePath), false);
});

test('closing a pending Quark QR window flushes and reuses the same isolated profile instead of wiping the scan',async t=>{
  const h=harness(t,{timers:true});
  const probe=deferred();let completed=false;
  const config={provider:'quark',pendingId:'pending-qr-test',onInspect:()=>probe.promise,onSuccess:()=>{completed=true;}};
  h.host.openLoginWindow(config);await flush();
  const browser=h.popups[0],original=browser.options.webPreferences.session;
  assert.equal(original,h.host.quarkSession('pending-qr-test'));
  browser.close();probe.resolve({connection:'login_required'});await flush();
  assert.equal(original.clearStorageCalls,0);assert.equal(original.clearCacheCalls,0);
  assert.equal(original.flushStorageCalls,1);assert.equal(original.flushCookieCalls,1);
  assert.equal(completed,false);
  h.host.openLoginWindow({...config,onInspect:async()=>({connection:'connected',remoteUserId:'real-id'})});
  await flush();assert.equal(h.popups[1].options.webPreferences.session,original);
  assert.equal(completed,true);assert.equal(original.clearStorageCalls,0);
  assert.throws(()=>h.host.openLoginWindow({...config,pendingId:'../invalid'}),/safe/);
});

test('cancelling a fresh login waits for its late probe without saving the account or leaving its profile', async (t) => {
  const h = harness(t, { timers: true });
  const probe = deferred(), closed = [];
  let successes = 0;
  h.host.openLoginWindow({
    provider: 'baidu', onInspect: () => probe.promise, onSuccess: () => { successes++; },
    onClosed: (state) => closed.push(state),
  });
  await flush();
  const login = h.popups[0], session = login.options.webPreferences.session;
  login.close();
  assert.equal(h.host.getLoginState().open, false);
  probe.resolve({ connection: 'connected', remoteUserId: 'too-late' });
  await h.host.destroy();
  assert.equal(successes, 0);
  assert.equal(session.clearStorageCalls, 1);
  assert.equal(session.clearCacheCalls, 1);
  assert.equal(session.flushStorageCalls, 0);
  assert.equal(session.listenerCount('will-download'), 0);
  assert.equal(fs.existsSync(session.profilePath), false);
  assert.deepEqual(closed, [{ completed: false, provider: 'baidu', accountId: null }]);
});

test('cancelling re-login retains the existing persistent session and disposes its official popups', async (t) => {
  const h = harness(t, { timers: true });
  const closed = [];
  const original = await h.host.ensure(account());
  h.host.openLoginWindow({
    provider: 'baidu', accountId: 'account-a', onInspect: async () => ({ connection: 'login_required' }),
    onSuccess: () => {}, onClosed: (state) => closed.push(state),
  });
  await flush();
  const login = h.popups[0];
  const popup = login.webContents.openHandler({ url: 'https://passport.baidu.com/' });
  popup.createWindow({ webPreferences: { preload: '/unsafe.cjs', nodeIntegration: true } });
  const child = h.popups[1];
  assertRemotePreferences(child.options.webPreferences, original.session);
  login.close();
  await flush();
  assert.equal(child.isDestroyed(), true);
  assert.equal(original.webContents.isDestroyed(), false);
  assert.equal(original.session.clearStorageCalls, 0);
  assert.equal(original.session.clearCacheCalls, 0);
  assert.equal(fs.existsSync(original.session.profilePath), true);
  assert.deepEqual(closed, [{ completed: false, provider: 'baidu', accountId: 'account-a' }]);
});

test('successful duplicate login can discard the temporary session without deleting the original account profile', async (t) => {
  const h = harness(t, { timers: true });
  const original = await h.host.ensure(account('original', 'quark'));
  const closed = [];
  h.host.openLoginWindow({
    provider: 'quark', onInspect: async () => ({ connection: 'connected', remoteUserId: 'same-owner' }),
    onSuccess: () => ({ discardSession: true }), onClosed: (state) => closed.push(state),
  });
  await flush();
  const temporary = h.popups[0].options.webPreferences.session;
  await h.host.destroy();
  assert.equal(h.popups[0].isDestroyed(), true);
  assert.equal(temporary.clearStorageCalls, 1);
  assert.equal(temporary.clearCacheCalls, 1);
  assert.equal(fs.existsSync(temporary.profilePath), false);
  assert.equal(original.session.clearStorageCalls, 0);
  assert.equal(fs.existsSync(original.session.profilePath), true);
  assert.deepEqual(closed, [{ completed: true, provider: 'quark', accountId: null }]);
});

test('standalone official pages enforce remote security, restricted permissions and one shared download policy', async (t) => {
  const h = harness(t, { timers: true });
  const original = await h.host.ensure(account());
  h.host.openLoginWindow({ provider: 'baidu', accountId: 'account-a', onInspect: async () => null, onSuccess: () => {} });
  h.host.openPlatformWindow(account());
  await flush();
  const [login, platform] = h.popups;
  assert.equal(original.session.listenerCount('will-download'), 1);
  for (const browser of [login, platform]) {
    assertRemotePreferences(browser.options.webPreferences, original.session);
    const unsafe = event({ url: 'file:///private/local', isMainFrame: true });
    browser.webContents.emit('will-navigate', unsafe);
    assert.equal(unsafe.prevented, true);
    const foreign = event({ url: 'https://pan.baidu.com.attacker.invalid/', isMainFrame: true });
    browser.webContents.emit('will-redirect', foreign);
    assert.equal(foreign.prevented, true);
    const official = event({ url: 'https://passport.baidu.com/', isMainFrame: true });
    browser.webContents.emit('will-navigate', official);
    assert.equal(official.prevented, false);
    const media = [];
    original.session.permissionRequest(browser.webContents, 'media', (value) => media.push(value));
    assert.deepEqual(media, [false]);
    assert.equal(original.session.permissionCheck(), false);
    assert.equal(original.session.devicePermission(), false);
    original.session.displayMedia({}, (value) => assert.deepEqual(value, {}));
  }
  for (const contents of [original.webContents, login.webContents, platform.webContents]) {
    const item = new EventEmitter();
    item.getURLChain = () => ['https://d.pcs.baidu.com/file'];
    item.getFilename = () => 'report.txt';
    item.setSavePath = (value) => { item.path = value; };
    item.cancel = () => {};
    const download = event();
    original.session.emit('will-download', download, item, contents);
    assert.equal(download.prevented, false);
    assert.equal(path.dirname(item.path), path.join(h.root, 'exports', 'web-downloads', 'baidu', 'account-a'));
  }
  await flush();
  assert.deepEqual(h.externalLinks, ['https://pan.baidu.com.attacker.invalid/', 'https://pan.baidu.com.attacker.invalid/']);
  assert.equal(login.webContents.debugger.isAttached(), false, 'Login traffic must not be observed.');
});

test('web-only drives have distinct persistent sandboxed sessions; activating an open window does not reset it', async t => {
  const h = harness(t);
  for (const [provider, home, authHost] of [
    ['uc', 'https://drive.uc.cn/', 'api.open.uc.cn'],
    ['xunlei', 'https://pan.xunlei.com/', 'i.xunlei.com'],
    ['mobile', 'https://yun.139.com/w/', 'login.10086.cn'],
  ]) {
    assert.deepEqual(h.host.openWebDrive(provider), { opened: true });
    await flush();
    const win = h.popups.at(-1), contents = win.webContents;
    const profile = path.join(h.root, 'profiles', provider, `web-${provider}`);
    assert.ok(h.sessions.has(profile));
    assertRemotePreferences(win.options.webPreferences, h.sessions.get(profile));
    assert.deepEqual(contents.loads, [home]);
    assert.equal(contents.debugger.isAttached(), false);
    const login = event({ url: `https://${authHost}/`, isMainFrame: false });
    contents.emit('will-frame-navigate', login);
    assert.equal(login.prevented, false);
    const foreign = event({ url: `https://${authHost}.invalid/`, isMainFrame: false });
    contents.emit('will-frame-navigate', foreign);
    assert.equal(foreign.prevented, true);
    win.minimized = true;
    h.host.openWebDrive(provider);
    await flush();
    assert.equal(win.focusCalls, 1);
    assert.equal(win.minimized, false);
    assert.deepEqual(contents.loads, [home]);
    assert.equal(h.host.getLoginState().open, false);
    assert.equal(h.host.getState().visible, false);
  }
  assert.equal(h.popups.length, 3);
  assert.equal(h.views.length, 0);
  const original = h.popups[0].options.webPreferences.session;
  h.popups[0].close();
  h.host.openWebDrive('uc');
  assert.equal(h.popups.at(-1).options.webPreferences.session, original);
  assert.equal(original.clearStorageCalls, 0);
  await h.host.destroy();
  assert.ok(h.popups.every(win => win.isDestroyed()));
});

test('legacy shortcuts reject arbitrary identifiers while all five providers have native workers and login windows', async t => {
  const h = harness(t);
  for (const invalid of ['https://example.org', 'baidu', 'quark', 'toString', '__proto__', ['uc'], null]) {
    assert.throws(() => h.host.openWebDrive(invalid), /网页版网盘/);
  }
  for(const provider of ['uc','xunlei','mobile']){
    const original=await h.host.ensure(account(`web-${provider}`,provider));
    assert.equal(original.webContents.userAgent,original.session.getUserAgent());
    assert.ok(!original.webContents.userAgent.includes('Electron'));
    assertRemotePreferences(original.webContents.options.webPreferences,original.session);
    h.host.openPlatformWindow(account(`web-${provider}`,provider));
    await flush();
    assert.equal(h.popups.at(-1).options.webPreferences.session,original.session,'Official window and native worker use the existing login session');
    const login=h.host.openLoginWindow({provider,onInspect:async()=>({connection:'unknown'}),onSuccess:async()=>{}});
    assert.deepEqual(login,{opened:true});
    assert.equal(h.host.getLoginState().provider,provider);
  }
  assert.equal(h.views.length,3);
});

test('a failed web-drive landing offers a direct retry of the provider home or close', async t => {
  const answers = [0, 1];
  const h = harness(t, { showMessageBox: async () => ({ response: answers.shift() }) });
  h.host.openWebDrive('mobile');
  await flush();
  const win = h.popups[0];
  win.webContents.emit('did-fail-load', {}, -3, '', '', true);
  win.webContents.emit('did-fail-load', {}, -105, '', '', false);
  assert.equal(answers.length, 2);
  win.webContents.emit('did-fail-load', {}, -105, '', '', true);
  await flush();
  assert.deepEqual(win.webContents.loads, ['https://yun.139.com/w/', 'https://yun.139.com/w/']);
  win.webContents.emit('did-fail-load', {}, -105, '', '', true);
  await flush();
  assert.equal(win.isDestroyed(), true);
});

test('platform windows share the persistent session, navigate only on request and debounce focus refreshes', async (t) => {
  const h = harness(t, { timers: true });
  const a = account('platform', 'quark');
  const original = await h.host.ensure(a);
  let refreshes = 0;
  const onRefresh = async () => { refreshes++; };
  assert.deepEqual(h.host.openPlatformWindow(a, { onRefresh }), { opened: true });
  await flush();
  const platform = h.popups[0];
  assert.deepEqual([platform.options.width, platform.options.height, platform.options.minWidth, platform.options.minHeight], [1220, 820, 900, 640]);
  assert.equal(platform.options.show, true);
  assert.equal(platform.options.parent, h.window);
  assert.equal(platform.options.title, '夸克网盘官网');
  assertRemotePreferences(platform.options.webPreferences, original.session);
  assert.deepEqual(platform.webContents.loads, ['https://pan.quark.cn/']);
  h.host.openPlatformWindow(a, { onRefresh });
  await flush();
  assert.equal(h.popups.length, 1);
  assert.equal(platform.focusCalls, 1);
  assert.equal(platform.webContents.loads.length, 1);
  const url = 'https://pan.quark.cn/#/list/all/folder42-Reports';
  h.host.openPlatformWindow(a, { url, onRefresh });
  await flush();
  assert.equal(platform.webContents.getURL(), url);
  platform.emit('focus');
  t.mock.timers.tick(199);
  await flush();
  assert.equal(refreshes, 0);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(refreshes, 1);
  platform.emit('focus');
  platform.close();
  await flush();
  assert.equal(refreshes, 2);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(refreshes, 2);
  assert.equal(original.session.clearStorageCalls, 0);
  assert.equal(original.session.listenerCount('will-download'), 1);
  h.host.openPlatformWindow(a, { onRefresh: () => { throw new Error('Refresh unavailable'); } });
  await flush();
  assert.equal(h.popups.length, 2);
  h.popups[1].close();
  await flush();
  assert.equal(h.logs.at(-1).message, 'web-host.platform-refresh-failed');
});

test('remove closes login and platform windows before clearing a session even without a background view', async (t) => {
  const h = harness(t, { timers: true });
  const a = account();
  let probes = 0, refreshes = 0;
  h.host.openLoginWindow({ provider: a.provider, accountId: a.id, onInspect: async () => { probes++; return null; }, onSuccess: () => {} });
  h.host.openPlatformWindow(a, { onRefresh: () => { refreshes++; } });
  h.host.openPlatformWindow(account('other', 'quark'));
  await flush();
  const session = h.popups[0].options.webPreferences.session;
  session.clearStorageData = async () => {
    session.clearStorageCalls++;
    assert.equal(h.popups[0].isDestroyed(), true);
    assert.equal(h.popups[1].isDestroyed(), true);
  };
  await h.host.remove(a.id);
  assert.equal(session.clearStorageCalls, 1);
  assert.equal(session.clearCacheCalls, 1);
  assert.equal(session.listenerCount('will-download'), 0);
  assert.equal(h.popups[2].isDestroyed(), false);
  assert.equal(h.host.getLoginState().open, false);
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(probes, 1);
  assert.equal(refreshes, 0);
});

test('destroy closes every official window and popup, cleans temporary profiles and retains saved authentication', async (t) => {
  const h = harness(t, { timers: true });
  const callbacks = { onInspect: async () => null, onSuccess: () => {} };
  const existing = await h.host.ensure(account());
  h.host.openLoginWindow({ provider: 'baidu', accountId: 'account-a', ...callbacks });
  h.host.openLoginWindow({ provider: 'quark', ...callbacks });
  let refreshes = 0;
  h.host.openPlatformWindow(account(), { onRefresh: () => { refreshes++; } });
  await flush();
  const temporary = h.popups[1].options.webPreferences.session;
  h.popups[2].webContents.openHandler({ url: 'https://passport.baidu.com/' }).createWindow({});
  await h.host.destroy();
  await h.host.destroy();
  assert.equal(h.popups.every((browser) => browser.isDestroyed()), true);
  assert.equal(existing.webContents.isDestroyed(), true);
  assert.equal(existing.session.clearStorageCalls, 0);
  assert.equal(existing.session.clearCacheCalls, 0);
  assert.equal(temporary.clearStorageCalls, 1);
  assert.equal(temporary.clearCacheCalls, 1);
  assert.equal(fs.existsSync(temporary.profilePath), false);
  assert.equal(refreshes, 0);
  assert.equal(existing.session.listenerCount('will-download'), 0);
  assert.deepEqual(h.host.getLoginState(), { open: false, provider: null, accountId: null });
});

test('standalone windows reject unsafe profiles, providers and destinations before creating any browser', async (t) => {
  const h = harness(t);
  const callbacks = { onInspect: async () => null, onSuccess: () => {} };
  for (const provider of ['unknown', '__proto__', 'constructor', null, ['baidu'], {}]) {
    assert.throws(() => h.host.openLoginWindow({ provider, ...callbacks }), /provider/);
    assert.throws(() => h.host.openPlatformWindow(account('safe', provider)), /provider/);
  }
  for (const accountId of ['', '../escape', 'a/b', 'a\\b', 'CON', 'NUL', 'a:stream', 42]) {
    assert.throws(() => h.host.openLoginWindow({ provider: 'baidu', accountId, ...callbacks }), /path segment/);
    assert.throws(() => h.host.openPlatformWindow(account(accountId)), /path segment/);
  }
  for (const url of ['file:///private', 'http://pan.baidu.com/', 'https://user:secret@pan.baidu.com/', 'https://pan.baidu.com:8443/', 'https://pan.baidu.com.attacker.invalid/', 'https://pan.quark.cn/']) {
    assert.throws(() => h.host.openPlatformWindow(account(), { url }), /official credential-free HTTPS/);
  }
  assert.equal(h.popups.length, 0);
  assert.equal(h.sessions.size, 0);
});
