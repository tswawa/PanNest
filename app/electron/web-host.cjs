'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');
const { BrowserWindow, WebContentsView, session, shell, dialog } = require('electron');

const PROVIDERS = Object.freeze({
  baidu: {
    home: 'https://pan.baidu.com/disk/main#/index?category=all',
    login: 'https://pan.baidu.com/',
    domains: ['baidu.com', 'bdimg.com', 'baidupcs.com'],
  },
  quark: {
    home: 'https://pan.quark.cn/',
    login: 'https://pan.quark.cn/',
    domains: ['quark.cn', 'uc.cn', 'ucweb.com', 'myquark.cn'],
  },
  uc: {
    home:'https://drive.uc.cn/', login:'https://drive.uc.cn/', title:'UC网盘',
    domains:['uc.cn','ucweb.com'],
  },
  xunlei: {
    home:'https://pan.xunlei.com/', login:'https://pan.xunlei.com/', title:'迅雷云盘',
    domains:['xunlei.com','sandai.net'],
  },
  mobile: {
    home:'https://yun.139.com/w/', login:'https://yun.139.com/w/', title:'中国移动云盘',
    domains:['139.com','10086.cn','cmpassport.com'],
  },
});
// Compatibility routes reuse the same persistent profiles as unified accounts.
const WEB_DRIVES = Object.freeze({
  uc: {
    title: 'UC网盘', home: 'https://drive.uc.cn/',
    hosts: ['drive.uc.cn', 'api.open.uc.cn', 'open.weixin.qq.com'],
  },
  xunlei: {
    title: '迅雷云盘', home: 'https://pan.xunlei.com/',
    hosts: ['pan.xunlei.com', 'i.xunlei.com', 'login.xunlei.com', 'xluser-ssl.xunlei.com', 'open.weixin.qq.com'],
  },
  mobile: {
    title: '中国移动云盘', home: 'https://yun.139.com/w/',
    hosts: ['yun.139.com', 'passport.139.com', 'login.10086.cn', 'wap.cmpassport.com'],
  },
});
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_RING_BYTES = 16 * 1024 * 1024;
const MAX_RESPONSES = 64;
const MAX_PENDING = 128;
const MAX_IN_FLIGHT = 8;
const SECRET_KEY = /cookie|authorization|token|password|secret|credential|signature|ticket|bduss|stoken|headers|requestbody|responsebody/i;
const SECRET_QUERY = /token|auth|cookie|password|passwd|secret|sign|ticket|session|credential|bduss|stoken|^(?:code|pwd)$/i;
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function httpsUrl(value) {
  if (typeof value !== 'string' || value.length > 16384) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password &&
      (!url.port || url.port === '443') ? url : null;
  } catch {
    return null;
  }
}

function hasDomain(hostname, domain) {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

function allowedNavigation(provider, url) {
  if (WEB_DRIVES[provider]) return WEB_DRIVES[provider].hosts.includes(url.hostname) || PROVIDERS[provider].domains.some(domain=>hasDomain(url.hostname,domain));
  return PROVIDERS[provider].domains.some((domain) => hasDomain(url.hostname, domain));
}

function businessResponse(provider, url) {
  if (provider === 'baidu') {
    if (['pan.baidu.com', 'yun.baidu.com'].includes(url.hostname)) {
      return /^\/api\/(?:list|search|filemetas|create|filemanager|precreate|rapidupload|upload|taskquery|gettemplatevariable)(?:\/|$)/.test(url.pathname) ||
        /^\/share\/(?:set|list|record|records|cancel|transfer|taskquery)(?:\/|$)/.test(url.pathname);
    }
    return (hasDomain(url.hostname, 'pcs.baidu.com') || hasDomain(url.hostname, 'baidupcs.com')) &&
      /^\/rest\/2\.0\/pcs\/(?:file|superfile2)\/?$/.test(url.pathname);
  }
  if(provider==='uc')return ['pc-api.uc.cn','drive.uc.cn'].includes(url.hostname)&&/^\/1\/clouddrive\/(?:file|share|task|member)(?:\/|$)/.test(url.pathname)&&!/\/upload\/auth(?:\/|$)/.test(url.pathname);
  if(provider==='xunlei')return ['api-pan.xunlei.com','pan.xunlei.com'].includes(url.hostname)&&/^\/(?:drive\/v1\/(?:files|about|tasks|share|shares)|v1\/(?:user|users))(?:\/|$)/.test(url.pathname);
  if(provider==='mobile')return hasDomain(url.hostname,'139.com')&&/file|catalog|disk|capacity|user|account|share|batch/i.test(url.pathname)&&!/login|auth|token|passport/i.test(url.pathname);
  return ['drive-pc.quark.cn', 'drive-h.quark.cn', 'drive.quark.cn', 'drive-m.quark.cn'].includes(url.hostname) &&
    /^\/1\/clouddrive\/(?:file|share|task)(?:\/|$)/.test(url.pathname) &&
    !/^\/1\/clouddrive\/file\/upload\/auth(?:\/|$)/.test(url.pathname);
}

function observationUrl(url) {
  const clean = new URL(url.href);
  for (const key of [...clean.searchParams.keys()]) {
    if (SECRET_QUERY.test(key)) clean.searchParams.delete(key);
  }
  clean.hash = '';
  return clean.href;
}

function logText(value) {
  return String(value).replace(/https?:\/\/[^\s"'<>]+/g, (value) => {
    const url = httpsUrl(value);
    return url ? observationUrl(url) : '[redacted-url]';
  }).replace(/\b(cookie|authorization|[\w-]*token|password|secret|bduss|stoken)\s*[:=]\s*[^\r\n,;]+/gi, '$1=[redacted]').slice(0, 1024);
}

function logDetails(value, depth = 0) {
  if (value == null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return logText(value);
  if (value instanceof Error) return { name: value.name, message: logText(value.message) };
  if (depth >= 3) return '[omitted]';
  if (Array.isArray(value)) return value.slice(0, 12).map((item) => logDetails(item, depth + 1));
  if (typeof value !== 'object') return '[omitted]';
  const result = {};
  for (const [key, item] of Object.entries(value).slice(0, 32)) {
    if (!SECRET_KEY.test(key)) result[key] = logDetails(item, depth + 1);
  }
  return result;
}

function remotePreferences(accountSession) {
  return {
    session: accountSession,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    webviewTag: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    navigateOnDragDrop: false,
    safeDialogs: true,
    spellcheck: false,
    backgroundThrottling: false,
  };
}

function createWebHost(options) {
  const { window, log, onChange } = options;
  if (!window || !window.contentView) throw new TypeError('A BrowserWindow with contentView is required.');
  if (typeof options.root !== 'string' || !path.isAbsolute(options.root)) {
    throw new TypeError('root must be an absolute project path.');
  }
  const root = path.resolve(options.root);
  function projectDirectory(value, name) {
    const directory = value === undefined ? path.join(root, name) : value;
    if (typeof directory !== 'string' || !path.isAbsolute(directory)) {
      throw new TypeError(`${name} must be an absolute project path.`);
    }
    const resolved = path.resolve(directory);
    const relative = path.relative(root, resolved);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error(`${name} must be inside the project root.`);
    }
    fs.mkdirSync(resolved, { recursive: true });
    return resolved;
  }
  const profilesDir = projectDirectory(options.profilesDir, 'profiles');
  projectDirectory(options.cacheDir, 'cache');
  projectDirectory(options.tmpDir, 'tmp');
  const exportsDir = projectDirectory(undefined, 'exports');
  const entries = new Map();
  const loginWindows = new Map();
  const platformWindows = new Map();
  const sessionOwners = new Map();
  const cleanups = new Set();
  const removing = new Set();
  let activeId = null;
  let destroyed = false;
  let selectionRevision = 0;
  let requestedVisible = false;
  let requestedBounds = { x: 0, y: 0, width: 0, height: 0 };

  function accountLog(entry, message, details) {
    if (typeof log !== 'function') return;
    try {
      log(logText(message), {
        accountId: entry ? entry.account.id : null,
        provider: entry ? entry.account.provider : null,
        ...(details === undefined ? {} : { details: logDetails(details) }),
      });
    } catch {
      // Logging must not interrupt browser cleanup or permission callbacks.
    }
  }

  function windowAlive() {
    return !destroyed && !window.isDestroyed();
  }

  function alive(entry) {
    return !destroyed && !entry.disposed && !entry.webContents.isDestroyed();
  }

  function currentEntry() {
    const entry = entries.get(activeId);
    return entry && alive(entry) ? entry : null;
  }

  function getState() {
    const entry = currentEntry();
    if (!entry) return { url: '', title: '', loading: false, error: null, visible: false };
    return {
      url: entry.webContents.getURL() || entry.url,
      title: entry.webContents.getTitle() || entry.title,
      loading: entry.loading,
      error: entry.error,
      visible: entry.visible,
    };
  }

  function notify(marker) {
    if (destroyed || typeof onChange !== 'function') return;
    try {
      onChange(getState(), marker);
    } catch {
      accountLog(null, 'web-host.change-listener-failed');
    }
  }

  function contentSize() {
    if (!windowAlive()) return { width: 0, height: 0 };
    const [width, height] = window.getContentSize();
    return {
      width: Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0,
      height: Number.isFinite(height) ? Math.max(0, Math.floor(height)) : 0,
    };
  }

  function clampedBounds() {
    const size = contentSize();
    const left = Math.max(0, Math.min(size.width, Math.floor(requestedBounds.x)));
    const top = Math.max(0, Math.min(size.height, Math.floor(requestedBounds.y)));
    const right = Math.max(left, Math.min(size.width, Math.ceil(requestedBounds.x + requestedBounds.width)));
    const bottom = Math.max(top, Math.min(size.height, Math.ceil(requestedBounds.y + requestedBounds.height)));
    return { x: left, y: top, width: right - left, height: bottom - top };
  }

  function detachView(entry) {
    if (!entry.attached) return;
    try {
      window.contentView.removeChildView(entry.view);
    } catch {
      accountLog(entry, 'web-host.view-detach-failed');
    }
    entry.attached = false;
  }

  function showView(entry, visible) {
    const shouldShow = Boolean(visible && alive(entry) && windowAlive());
    if (typeof entry.view.setVisible === 'function') {
      try {
        entry.view.setVisible(shouldShow);
        if (!entry.attached && windowAlive()) {
          window.contentView.addChildView(entry.view);
          entry.attached = true;
        }
        entry.visible = shouldShow && entry.attached;
        return;
      } catch {
        accountLog(entry, 'web-host.view-visibility-fallback');
      }
    }
    if (shouldShow && !entry.attached) {
      window.contentView.addChildView(entry.view);
      entry.attached = true;
    } else if (!shouldShow) {
      detachView(entry);
    }
    entry.visible = shouldShow && entry.attached;
  }

  function fitLogin(entry, bounds) {
    const url = httpsUrl(entry.webContents.getURL() || entry.url);
    const login = url && (entry.account.provider === 'baidu'
      ? url.hostname === 'pan.baidu.com' && !url.pathname.startsWith('/disk/')
      : url.hostname === 'pan.quark.cn' && !url.hash.startsWith('#/list/'));
    const minimum = entry.account.provider === 'baidu' ? { width: 1260, height: 640 } : { width: 1040, height: 650 };
    const factor = login && bounds.width && bounds.height
      ? Math.max(0.45, Math.min(1, bounds.width / minimum.width, bounds.height / minimum.height)) : 1;
    entry.webContents.setZoomFactor(factor);
  }

  function layoutBounds(entry, bounds = clampedBounds()) {
    // Explicit embedded rectangles remain clamped, including those outside the content area.
    return !requestedVisible || !requestedBounds.width || !requestedBounds.height || entry.account.id !== activeId
      ? { x: 0, y: 0, width: 1280, height: 850 } : bounds;
  }

  function applyLayout() {
    const bounds = clampedBounds();
    for (const entry of entries.values()) {
      if (!alive(entry)) continue;
      const pageBounds = layoutBounds(entry, bounds);
      entry.view.setBounds(pageBounds);
      fitLogin(entry, pageBounds);
      showView(entry, entry.account.id === activeId && requestedVisible && bounds.width > 0 && bounds.height > 0);
    }
  }

  function setBounds(value) {
    if (destroyed) return;
    if (!value || ['x', 'y', 'width', 'height'].some((key) => typeof value[key] !== 'number' || !Number.isFinite(value[key]))) {
      throw new TypeError('Web bounds must contain finite numeric x, y, width and height.');
    }
    if (value.width < 0 || value.height < 0) throw new RangeError('Web bounds cannot have negative dimensions.');
    if (value.visible !== undefined && typeof value.visible !== 'boolean') throw new TypeError('visible must be boolean.');
    requestedBounds = { x: value.x, y: value.y, width: value.width, height: value.height };
    if (value.visible !== undefined) requestedVisible = value.visible;
    applyLayout();
    notify();
  }

  function setVisible(visible) {
    if (destroyed) return;
    if (typeof visible !== 'boolean') throw new TypeError('visible must be boolean.');
    requestedVisible = visible;
    applyLayout();
    notify();
  }

  function validateAccount(account) {
    if (!account || typeof account.provider !== 'string' || !Object.hasOwn(PROVIDERS, account.provider)) throw new TypeError('Unsupported account provider.');
    if (typeof account.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(account.id) || WINDOWS_DEVICE.test(account.id)) {
      throw new TypeError('Account id must be a safe, non-reserved path segment.');
    }
  }

  function external(entry, url) {
    return Promise.resolve().then(() => shell.openExternal(url.href)).catch(() => {
      accountLog(entry, 'web-host.external-open-failed');
      throw new Error('Could not open the HTTPS link in the system browser.');
    });
  }

  function navigationDetails(event, url, isMainFrame = true) {
    return {
      url: typeof event.url === 'string' ? event.url : url,
      isMainFrame: typeof event.isMainFrame === 'boolean' ? event.isMainFrame : isMainFrame,
    };
  }

  function guardNavigation(entry, event, details) {
    const url = httpsUrl(details.url);
    if (url && allowedNavigation(entry.account.provider, url)) return;
    event.preventDefault();
    if (url && details.isMainFrame) void external(entry, url).catch(() => {});
    else accountLog(entry, 'web-host.navigation-blocked', { isMainFrame: details.isMainFrame });
  }

  function installSecurity(entry, contents) {
    const disposers = [];
    function listen(event, listener) {
      contents.on(event, listener);
      disposers.push(() => contents.removeListener(event, listener));
    }
    listen('will-navigate', (event, url) => guardNavigation(entry, event, navigationDetails(event, url)));
    listen('will-frame-navigate', (event) => {
      if (!event.isMainFrame) guardNavigation(entry, event, navigationDetails(event, undefined, false));
    });
    listen('will-redirect', (event, url, _inPlace, isMainFrame) => {
      guardNavigation(entry, event, navigationDetails(event, url, isMainFrame));
    });
    listen('will-attach-webview', (event) => event.preventDefault());
    contents.setWindowOpenHandler((details) => {
      const url = httpsUrl(details.url);
      if (!url || !alive(entry) || !windowAlive()) return { action: 'deny' };
      if (!allowedNavigation(entry.account.provider, url)) {
        void external(entry, url).catch(() => {});
        return { action: 'deny' };
      }
      return {
        action: 'allow',
        outlivesOpener: false,
        overrideBrowserWindowOptions: { parent: window, webPreferences: remotePreferences(entry.session) },
        createWindow: (popupOptions) => {
          if (!alive(entry) || !windowAlive()) throw new Error('Account browser has been closed.');
          const size = contentSize();
          const popup = new BrowserWindow({
            ...popupOptions,
            parent: window,
            width: Math.max(320, Math.min(1040, size.width)),
            height: Math.max(240, Math.min(800, size.height)),
            show: false,
            modal: false,
            alwaysOnTop: false,
            fullscreen: false,
            kiosk: false,
            autoHideMenuBar: true,
            webPreferences: remotePreferences(entry.session),
          });
          entry.popups.add(popup);
          const unlisten = installSecurity(entry, popup.webContents);
          popup.once('ready-to-show', () => {
            if (alive(entry) && !popup.isDestroyed()) popup.show();
          });
          popup.once('closed', () => {
            unlisten();
            entry.popups.delete(popup);
          });
          return popup.webContents;
        },
      };
    });
    return () => {
      for (const dispose of disposers) dispose();
      if (!contents.isDestroyed()) contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    };
  }

  function configureSession(entry) {
    const accountSession = entry.session;
    let owners = sessionOwners.get(accountSession);
    if (!owners) {
      owners = new Set();
      sessionOwners.set(accountSession, owners);
      accountSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
      accountSession.setPermissionCheckHandler(() => false);
      accountSession.setDevicePermissionHandler(() => false);
      accountSession.setDisplayMediaRequestHandler((_request, callback) => callback({}));
      const userAgent = accountSession.getUserAgent().replace(/\b([a-zA-Z][\w.-]*)\/([^\s()]+)/g, (product, name) => {
        return ['Mozilla', 'AppleWebKit', 'Chrome', 'Safari'].includes(name) ? product : '';
      }).replace(/\s{2,}/g, ' ').trim();
      accountSession.setUserAgent(userAgent);
      const onDownload = (event, item, contents) => {
        const owner = [...owners].find((candidate) => alive(candidate) && (contents === candidate.webContents ||
          [...candidate.popups].some((popup) => !popup.isDestroyed() && popup.webContents === contents)));
        const urls = typeof item.getURLChain === 'function' ? item.getURLChain() : [item.getURL()];
        if (!owner || !urls.length || urls.some((url) => !httpsUrl(url))) {
          event.preventDefault();
          return;
        }
        try {
          const directory = path.join(exportsDir, 'web-downloads', owner.account.provider, owner.account.id);
          fs.mkdirSync(directory, { recursive: true });
          let name = String(item.getFilename()).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').slice(0, 160);
          if (!name || WINDOWS_DEVICE.test(name)) name = `download-${name || 'file'}`;
          item.setSavePath(path.join(directory, `${Date.now()}-${randomBytes(4).toString('hex')}-${name}`));
          owner.downloads.add(item);
          item.once('done', () => owner.downloads.delete(item));
        } catch {
          event.preventDefault();
          accountLog(owner, 'web-host.download-path-failed');
        }
      };
      owners.onDownload = onDownload;
      accountSession.on('will-download', onDownload);
    }
    // The view was created before the session UA was set. UC's file worker
    // otherwise selects its desktop fs reader, which is unavailable in a sandbox.
    entry.webContents.setUserAgent(accountSession.getUserAgent());
    owners.add(entry);
    entry.disposers.push(() => {
      owners.delete(entry);
      if (!owners.size) {
        accountSession.removeListener('will-download', owners.onDownload);
        sessionOwners.delete(accountSession);
      }
    });
  }

  function stateListeners(entry) {
    const contents = entry.webContents;
    function listen(event, listener) {
      contents.on(event, listener);
      entry.disposers.push(() => contents.removeListener(event, listener));
    }
    function update() {
      if (!alive(entry)) return;
      entry.url = contents.getURL() || entry.url;
      entry.title = contents.getTitle() || entry.title;
      fitLogin(entry, layoutBounds(entry));
      notify();
    }
    listen('did-start-navigation', (event, url, inPlace, isMainFrame) => {
      const details = navigationDetails(event, url, isMainFrame);
      if (!details.isMainFrame) return;
      entry.url = details.url || entry.url;
      entry.loading = !(event.isSameDocument ?? inPlace);
      entry.error = null;
      update();
    });
    listen('did-navigate', (_event, url, status) => {
      entry.url = url || contents.getURL();
      entry.error = status >= 400 ? `Page returned HTTP ${status}.` : null;
      update();
    });
    listen('did-navigate-in-page', (event, url, isMainFrame) => {
      if (!navigationDetails(event, url, isMainFrame).isMainFrame) return;
      update();
    });
    listen('did-start-loading', () => {
      if (typeof contents.isLoadingMainFrame !== 'function' || contents.isLoadingMainFrame()) entry.loading = true;
      update();
    });
    listen('did-stop-loading', () => {
      entry.loading = false;
      update();
    });
    listen('did-finish-load', () => {
      entry.loading = false;
      update();
    });
    listen('page-title-updated', (_event, title) => {
      entry.title = title || '';
      update();
    });
    const fail = (_event, errorCode, errorDescription, _url, isMainFrame) => {
      if (isMainFrame !== true || errorCode === -3) return;
      entry.loading = false;
      entry.error = `Page load failed (${errorCode}): ${logText(errorDescription)}`;
      accountLog(entry, 'web-host.page-load-failed', { code: errorCode });
      update();
    };
    listen('did-fail-load', fail);
    listen('did-fail-provisional-load', fail);
    listen('render-process-gone', (_event, details) => {
      entry.loading = false;
      entry.error = 'The remote page renderer stopped. Reload the account page to retry.';
      accountLog(entry, 'web-host.renderer-gone', { reason: details.reason });
      update();
    });
    listen('devtools-closed', () => {
      void attachObserver(entry).catch(() => {
        accountLog(entry, 'web-host.observer-reattach-failed');
      });
    });
    listen('destroyed', () => {
      if (entry.disposed) return;
      entry.loading = false;
      entry.pending.clear();
      entry.responses.length = 0;
      entry.ringBytes = 0;
      entry.observationEpoch += 1;
      disposeEntry(entry);
      entries.delete(entry.account.id);
      if (activeId === entry.account.id) activeId = null;
      notify();
    });
  }

  function remember(entry, metadata, result, epoch) {
    if (!alive(entry) || epoch !== entry.observationEpoch || typeof result.body !== 'string') return;
    if (result.body.length > Math.ceil(MAX_BODY_BYTES * 4 / 3) + 8) return;
    const bodyText = result.base64Encoded ? Buffer.from(result.body, 'base64').toString('utf8') : result.body;
    const bytes = Buffer.byteLength(bodyText, 'utf8');
    if (bytes > MAX_BODY_BYTES) return;
    let body;
    try {
      body = JSON.parse(bodyText);
    } catch {
      return;
    }
    const response = { url: metadata.url, body, at: metadata.at };
    entry.responses.push({ response, bytes });
    entry.ringBytes += bytes;
    while (entry.responses.length > MAX_RESPONSES || entry.ringBytes > MAX_RING_BYTES) {
      entry.ringBytes -= entry.responses.shift().bytes;
    }
    notify({ type: 'response', accountId: entry.account.id, url: response.url, at: response.at });
  }

  function networkMessage(entry, method, params) {
    if (!alive(entry)) return;
    if (method === 'Network.responseReceived') {
      const response = params.response;
      if (!response || String(response.mimeType).split(';')[0].trim().toLowerCase() !== 'application/json') return;
      const url = httpsUrl(response.url);
      if (!url || !businessResponse(entry.account.provider, url)) return;
      const length = Object.entries(response.headers || {}).find(([key]) => key.toLowerCase() === 'content-length');
      if (length && Number(length[1]) > MAX_BODY_BYTES) return;
      if (response.encodedDataLength > MAX_BODY_BYTES) return;
      if (entry.pending.size >= MAX_PENDING) entry.pending.delete(entry.pending.keys().next().value);
      entry.pending.set(params.requestId, { url: observationUrl(url), at: Date.now() });
    } else if (method === 'Network.loadingFailed') {
      entry.pending.delete(params.requestId);
    } else if (method === 'Network.loadingFinished') {
      const metadata = entry.pending.get(params.requestId);
      entry.pending.delete(params.requestId);
      if (!metadata || params.encodedDataLength > MAX_BODY_BYTES || entry.inFlight >= MAX_IN_FLIGHT) return;
      const epoch = entry.observationEpoch;
      entry.inFlight += 1;
      void Promise.resolve().then(() => entry.webContents.debugger.sendCommand('Network.getResponseBody', { requestId: params.requestId }))
        .then((result) => remember(entry, metadata, result, epoch))
        .catch(() => accountLog(entry, 'web-host.response-body-unavailable'))
        .finally(() => { entry.inFlight -= 1; });
    }
  }

  async function attachObserver(entry) {
    if (!alive(entry)) throw new Error('Account browser has been closed.');
    const inspector = entry.webContents.debugger;
    if (entry.observerReady) return entry.observerReady;
    if (inspector.isAttached() && entry.networkEnabled) return;
    entry.observerReady = (async () => {
      if (!inspector.isAttached()) inspector.attach('1.3');
      let timer;
      try {
        await Promise.race([
          inspector.sendCommand('Network.enable', { maxTotalBufferSize: MAX_RING_BYTES, maxResourceBufferSize: MAX_BODY_BYTES, maxPostDataSize: 0 }),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('The account page connection timed out. Reload the page to retry.')), 15000); }),
        ]);
      } finally { clearTimeout(timer); }
      if (!alive(entry)) throw new Error('Account browser has been closed.');
      entry.networkEnabled = true;
    })();
    try {
      await entry.observerReady;
    } finally {
      entry.observerReady = null;
    }
  }

  function installObserver(entry) {
    const inspector = entry.webContents.debugger;
    const onMessage = (_event, method, params) => networkMessage(entry, method, params);
    const onDetach = () => {
      entry.networkEnabled = false;
      entry.pending.clear();
      entry.observationEpoch += 1;
      if (alive(entry)) accountLog(entry, 'web-host.observer-detached');
    };
    inspector.on('message', onMessage);
    inspector.on('detach', onDetach);
    entry.disposers.push(() => inspector.removeListener('message', onMessage));
    entry.disposers.push(() => inspector.removeListener('detach', onDetach));
  }

  async function load(entry, url) {
    if (!alive(entry)) throw new Error('Account browser has been closed.');
    const revision = ++entry.navigationRevision;
    entry.loading = true;
    entry.error = null;
    entry.url = url;
    notify();
    try {
      await entry.webContents.loadURL(url);
    } catch (error) {
      if (!alive(entry) || revision !== entry.navigationRevision || error.errno === -3 || error.code === 'ERR_ABORTED') return;
      entry.loading = false;
      entry.error = `Page load failed: ${logText(error.code || error.message || 'unknown error')}`;
      accountLog(entry, 'web-host.navigation-failed', { code: error.code || error.errno });
      notify();
      throw new Error(entry.error);
    }
  }

  function releaseResources(entry) {
    for (const dispose of entry.disposers.splice(0)) {
      try { dispose(); } catch { /* A closing renderer may have already removed its listeners. */ }
    }
    for (const item of entry.downloads) {
      try { item.cancel(); } catch { /* A download may have completed during cleanup. */ }
    }
    entry.downloads.clear();
    for (const popup of [...entry.popups]) {
      if (!popup.isDestroyed()) popup.destroy();
    }
    entry.popups.clear();
  }

  function disposeEntry(entry) {
    if (entry.disposed) return;
    entry.disposed = true;
    entry.observationEpoch += 1;
    entry.responses.length = 0;
    entry.pending.clear();
    entry.ringBytes = 0;
    releaseResources(entry);
    showView(entry, false);
    detachView(entry);
    if (!entry.webContents.isDestroyed()) {
      try {
        if (entry.webContents.debugger.isAttached()) entry.webContents.debugger.detach();
      } catch {
        accountLog(entry, 'web-host.observer-cleanup-failed');
      }
      entry.webContents.close({ waitForBeforeUnload: false });
    }
  }

  function focusWindow(browser) {
    if (browser.isDestroyed()) return;
    if (browser.isMinimized?.()) browser.restore();
    browser.show();
    browser.focus();
  }

  function createStandalone(account, options) {
    const profilePath = path.join(profilesDir, account.provider, account.id);
    fs.mkdirSync(profilePath, { recursive: true });
    const accountSession = session.fromPath(profilePath, { cache: true });
    const browser = new BrowserWindow({
      ...options, parent: window, autoHideMenuBar: true, backgroundColor: '#ffffff',
      webPreferences: remotePreferences(accountSession),
    });
    const entry = {
      account: { ...account }, session: accountSession, profilePath, window: browser,
      webContents: browser.webContents, disposed: false,
      popups: new Set(), downloads: new Set(), disposers: [],
    };
    try {
      configureSession(entry);
      entry.disposers.push(installSecurity(entry, entry.webContents));
      const allowClose = (event) => event.preventDefault();
      entry.webContents.on('will-prevent-unload', allowClose);
      entry.disposers.push(() => entry.webContents.removeListener('will-prevent-unload', allowClose));
    } catch (error) {
      entry.disposed = true;
      releaseResources(entry);
      browser.destroy();
      throw error;
    }
    return entry;
  }

  function standaloneLoad(entry, url, onReady) {
    void Promise.resolve().then(() => {
      if (alive(entry)) return entry.webContents.loadURL(url);
    }).catch(() => accountLog(entry, 'web-host.standalone-load-failed')).finally(() => {
      if (alive(entry)) onReady?.();
    });
  }

  function trackCleanup(task) {
    const pending = Promise.resolve(task).catch(() => accountLog(null, 'web-host.window-cleanup-failed'))
      .finally(() => cleanups.delete(pending));
    cleanups.add(pending);
    return pending;
  }

  async function clearTemporarySession(entry) {
    await Promise.allSettled([
      Promise.resolve().then(() => entry.session.clearStorageData()),
      Promise.resolve().then(() => entry.session.clearCache()),
    ]);
    try {
      await fs.promises.rm(entry.profilePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      accountLog(entry, 'web-host.temporary-profile-cleanup-failed');
    }
  }

  function getLoginState() {
    const entry = [...loginWindows.values()].filter((value) => !value.window.isDestroyed()).at(-1);
    return entry ? { open: true, provider: entry.account.provider, accountId: entry.accountId }
      : { open: false, provider: null, accountId: null };
  }

  function quarkSession(id) {
    validateAccount({id,provider:'quark'});
    return session.fromPath(path.join(profilesDir,'quark',id),{cache:true});
  }

  function openLoginWindow({ provider, accountId, pendingId, onInspect, onSuccess, onMismatch, onClosed } = {}) {
    const existingId = accountId == null ? null : accountId;
    const resumable = provider==='quark' && !existingId && !!pendingId;
    validateAccount({ provider, id: existingId ?? (resumable ? pendingId : 'new') });
    if (typeof onInspect !== 'function' || typeof onSuccess !== 'function') {
      throw new TypeError('Login inspection and success callbacks are required.');
    }
    if (!windowAlive()) throw new Error('Web host has been closed.');
    if (removing.has(existingId)) throw new Error('Account session is being removed.');
    const key = `${provider}:${existingId || 'new'}`;
    const current = loginWindows.get(key);
    if (current && alive(current) && !current.window.isDestroyed()) {
      loginWindows.delete(key);
      loginWindows.set(key, current);
      focusWindow(current.window);
      notify();
      return { opened: true };
    }
    const id = existingId || (resumable ? pendingId : randomUUID());
    const entry = createStandalone({ id, provider }, {
      width: 1120, height: 780, minWidth: 900, minHeight: 640, show: false,
      title: `登录${PROVIDERS[provider].title || (provider==='baidu'?'百度网盘':'夸克网盘')}`,
    });
    entry.accountId = existingId;
    const loginWin = entry.window;
    let inspecting = false;
    let inspectionTask;
    let completed = false;
    let discardSession = false;
    let stopped = false;
    let prompted = false;
    let prompting = false;
    let pollTimer;
    let promptTimer;
    function stopPolling() {
      stopped = true;
      clearInterval(pollTimer);
    }
    function promptBaiduLogin() {
      if (provider !== 'baidu' || prompted || prompting || !alive(entry)) return;
      const url = httpsUrl(entry.webContents.getURL());
      if (!url || url.hostname !== 'pan.baidu.com' || url.pathname !== '/') return;
      prompting = true;
      void Promise.resolve().then(() => {
        if (!alive(entry)) return;
        return entry.webContents.executeJavaScript(`(() => {
          if (location.origin !== 'https://pan.baidu.com' || location.pathname !== '/') return false;
          const popup = document.querySelector('#passport-login-pop');
          if (popup?.getClientRects().length) return true;
          const button = document.querySelector('.bd-login-button button');
          if (button) button.click();
          return Boolean(button);
        })()`, false);
      }).then((result) => {
        if (result) {
          prompted = true;
          clearTimeout(promptTimer);
        }
      }).catch(() => accountLog(entry, 'web-host.login-prompt-unavailable'))
        .finally(() => { prompting = false; });
    }
    function inspectLogin() {
      if (inspecting || stopped || !alive(entry) || loginWin.isDestroyed()) return;
      inspecting = true;
      inspectionTask = (async () => {
        try {
          const result = await onInspect({ id, provider, session: entry.session, webContents: entry.webContents });
          if (stopped || !alive(entry) || loginWin.isDestroyed() || result?.connection !== 'connected' || !result.remoteUserId) return;
          let success;
          try {
            success = await onSuccess({ id, provider, remoteUserId: result.remoteUserId, name: result.name, directory: result.directory });
          } catch (error) {
            stopPolling();
            if (alive(entry) && typeof onMismatch === 'function') {
              void Promise.resolve().then(() => onMismatch(error)).catch(() => accountLog(entry, 'web-host.login-mismatch-listener-failed'));
            }
            return;
          }
          discardSession = success?.discardSession === true;
          stopPolling();
          try {
            await entry.session.flushStorageData();
            await entry.session.cookies.flushStore();
          } catch {
            accountLog(entry, 'web-host.login-storage-flush-failed');
          }
          completed = true;
          if (!loginWin.isDestroyed()) loginWin.close();
          if (windowAlive()) focusWindow(window);
        } catch {
          if (alive(entry)) accountLog(entry, 'web-host.login-inspection-unavailable');
        } finally {
          inspecting = false;
        }
      })();
    }
    function listen(event, listener) {
      entry.webContents.on(event, listener);
      entry.disposers.push(() => entry.webContents.removeListener(event, listener));
    }
    const show = () => { if (alive(entry) && !loginWin.isDestroyed()) loginWin.show(); };
    loginWin.once('ready-to-show', show);
    entry.disposers.push(() => clearTimeout(promptTimer));
    listen('dom-ready', promptBaiduLogin);
    listen('did-finish-load', () => {
      promptBaiduLogin();
      // Retain the timer handle so later load events cannot schedule extra retries.
      if (provider === 'baidu' && !prompted && !promptTimer) {
        promptTimer = setTimeout(promptBaiduLogin, 600);
        promptTimer.unref?.();
      }
    });
    listen('did-finish-load', inspectLogin);
    listen('did-navigate-in-page', inspectLogin);
    loginWin.once('closed', () => {
      stopPolling();
      if (loginWindows.get(key) === entry) loginWindows.delete(key);
      entry.disposed = true;
      releaseResources(entry);
      notify();
      trackCleanup((async () => {
        // Let an accepted login finish saving before deciding whether its profile is temporary.
        await inspectionTask;
        if (resumable && !completed) {
          // A user may close the popup between QR approval and the next probe.
          // Keep this single pending profile so startup can verify it by ID.
          await Promise.allSettled([entry.session.flushStorageData(), entry.session.cookies.flushStore()]);
        } else if (!existingId && (!completed || discardSession)) await clearTemporarySession(entry);
        if (typeof onClosed === 'function') await onClosed({ completed, provider, accountId: existingId });
      })());
    });
    loginWindows.set(key, entry);
    pollTimer = setInterval(inspectLogin, 1200);
    pollTimer.unref?.();
    notify();
    standaloneLoad(entry, PROVIDERS[provider].login, show);
    return { opened: true };
  }

  function webAccount(provider) {
    if (typeof provider !== 'string' || !Object.hasOwn(WEB_DRIVES, provider)) throw new Error('不支持的网页版网盘');
    return { id: `web-${provider}`, provider };
  }

  function openWebDrive(provider) {
    return showPlatform(webAccount(provider), WEB_DRIVES[provider]);
  }

  function watchWebAccount(entry) {
    const { id, provider } = entry.account;
    let timer, reading;
    function schedule(delay) {
      clearTimeout(timer);
      timer = setTimeout(() => { void read(); }, delay);
      timer.unref?.();
    }
    function read() {
      if (reading) return reading;
      if (!alive(entry) || removing.has(id)) return;
      reading = Promise.resolve().then(() => options.inspectWebProfile(provider, entry.webContents))
        .catch(() => ({ connection: 'unknown' }))
        .then(profile => {
          reading = null;
          if (!alive(entry) || removing.has(id)) return;
          if (profile.connection !== 'unknown') options.onWebProfile(provider, profile);
          if (!entry.background) schedule(profile.connection === 'connected' && profile.quota ? 60000 : 2500);
          return profile;
        });
      return reading;
    }
    const refresh = () => schedule(400);
    entry.readProfile = read;
    entry.webContents.on('did-finish-load', refresh);
    entry.webContents.on('did-navigate-in-page', refresh);
    entry.window.on('focus', refresh);
    entry.disposers.push(() => {
      clearTimeout(timer);
      entry.webContents.removeListener('did-finish-load', refresh);
      entry.webContents.removeListener('did-navigate-in-page', refresh);
      entry.window.removeListener('focus', refresh);
    });
  }

  async function checkWebDrive(provider) {
    const account = webAccount(provider);
    const existing = platformWindows.get(account.id);
    if (existing) return existing.readProfile();
    // Temporary hidden view uses the existing site profile, not a second login session.
    showPlatform(account, WEB_DRIVES[provider], undefined, undefined, true);
    const entry = platformWindows.get(account.id);
    let result;
    try {
      for (let i=0; i<20 && alive(entry); i++) {
        await new Promise(resolve => setTimeout(resolve, 600));
        if (!alive(entry)) break;
        if (entry.webContents.isLoadingMainFrame()) continue;
        result = await entry.readProfile();
        if (result?.connection === 'connected' && (result.quota || i>=8)) break;
        if (result?.connection === 'login_required' && i>=7) break;
      }
      return result;
    } finally {
      if (entry.background && alive(entry)) entry.window.destroy();
    }
  }

  async function restoreWebDrives() {
    for (const provider of Object.keys(WEB_DRIVES)) {
      if (!windowAlive()) break;
      if (!fs.existsSync(path.join(profilesDir, provider, `web-${provider}`))) continue;
      await checkWebDrive(provider).catch(() => accountLog(null, 'web-host.profile-restore-unavailable'));
    }
  }

  async function removeWebDrive(provider) {
    const { id } = webAccount(provider);
    const siteSession = session.fromPath(path.join(profilesDir, provider, id), { cache: true });
    removing.add(id);
    try {
      platformWindows.get(id)?.window.destroy();
      await Promise.all([siteSession.clearStorageData(), siteSession.clearCache()]);
    } finally { removing.delete(id); }
  }

  function openPlatformWindow(account, { url, onRefresh } = {}) {
    validateAccount(account);
    return showPlatform(account, PROVIDERS[account.provider], url, onRefresh);
  }

  function showPlatform(account, site, url, onRefresh, background=false) {
    if (!windowAlive()) throw new Error('Web host has been closed.');
    if (removing.has(account.id)) throw new Error('Account session is being removed.');
    const target = httpsUrl(url === undefined ? site.home : url);
    if (!target || !allowedNavigation(account.provider, target)) throw new Error('Only official credential-free HTTPS platform URLs are allowed.');
    const current = platformWindows.get(account.id);
    if (current && current.account.provider !== account.provider) throw new Error('Account provider cannot change.');
    if (current && alive(current) && !current.window.isDestroyed()) {
      if (typeof onRefresh === 'function') current.onRefresh = onRefresh;
      current.background = false;
      focusWindow(current.window);
      if (url !== undefined) standaloneLoad(current, target.href);
      return { opened: true };
    }
    const entry = createStandalone(account, {
      width: site.hosts ? 1366 : 1220, height: 820, minWidth: 900, minHeight: 640, show: !background,
      title: site.title || (account.provider === 'baidu' ? '百度网盘官网' : '夸克网盘官网'),
    });
    entry.onRefresh = onRefresh;
    entry.background = background;
    if (site.hosts) {
      if (options.inspectWebProfile) watchWebAccount(entry);
      entry.webContents.on('did-fail-load', async (_event, code, _description, _url, mainFrame) => {
        if (!mainFrame || code === -3 || !alive(entry) || entry.background) return;
        const { response } = await dialog.showMessageBox(entry.window, {
          type: 'warning', message: `${site.title}暂时无法打开`, buttons: ['重试', '关闭'], cancelId: 1,
        });
        if (!alive(entry)) return;
        if (response === 0) standaloneLoad(entry, site.home);
        else entry.window.close();
      });
    }
    let refreshTimer;
    function refresh() {
      if (!windowAlive() || removing.has(account.id) || typeof entry.onRefresh !== 'function') return;
      void Promise.resolve().then(() => {
        if (windowAlive() && !removing.has(account.id)) return entry.onRefresh();
      }).catch(() => accountLog(entry, 'web-host.platform-refresh-failed'));
    }
    entry.window.on('focus', () => {
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(refresh, 200);
    });
    entry.window.once('closed', () => {
      clearTimeout(refreshTimer);
      if (platformWindows.get(account.id) === entry) platformWindows.delete(account.id);
      entry.disposed = true;
      releaseResources(entry);
      refresh();
    });
    platformWindows.set(account.id, entry);
    standaloneLoad(entry, target.href);
    return { opened: true };
  }

  async function ensure(account) {
    validateAccount(account);
    if (!windowAlive()) throw new Error('Web host has been closed.');
    if (removing.has(account.id)) throw new Error('Account session is being removed.');
    let entry = entries.get(account.id);
    if (entry && entry.account.provider !== account.provider) throw new Error('Account provider cannot change.');
    if (entry && !alive(entry)) {
      disposeEntry(entry);
      entries.delete(account.id);
      entry = null;
    }
    if (!entry) {
      const profilePath = path.join(profilesDir, account.provider, account.id);
      fs.mkdirSync(profilePath, { recursive: true });
      // fromPath roots persistent storage and Chromium's session cache in this project profile.
      const accountSession = session.fromPath(profilePath, { cache: true });
      const view = new WebContentsView({ webPreferences: remotePreferences(accountSession) });
      entry = {
        account: { ...account }, session: accountSession, view, webContents: view.webContents,
        disposed: false, attached: false, visible: false, loading: false, error: null, url: '', title: '',
        popups: new Set(), downloads: new Set(), disposers: [], responses: [], pending: new Map(),
        ringBytes: 0, inFlight: 0, observationEpoch: 0, navigationRevision: 0,
        networkEnabled: false, observerReady: null, ready: null,
      };
      entries.set(account.id, entry);
      try {
        configureSession(entry);
        entry.disposers.push(installSecurity(entry, entry.webContents));
        stateListeners(entry);
        installObserver(entry);
        applyLayout();
        const created = entry;
        entry.ready = (async () => {
          // Starting navigation creates the renderer that receives CDP commands.
          void load(created, PROVIDERS[created.account.provider].home).catch(() => {});
          await attachObserver(created);
        })();
      } catch (error) {
        disposeEntry(entry);
        entries.delete(account.id);
        throw error;
      }
    }
    try {
      await entry.ready;
      await attachObserver(entry);
      if (!alive(entry)) throw new Error('Account browser has been closed.');
      return { session: entry.session, webContents: entry.webContents };
    } catch (error) {
      if (entries.get(account.id) === entry) {
        disposeEntry(entry);
        entries.delete(account.id);
      }
      accountLog(entry, 'web-host.ensure-failed');
      throw error;
    }
  }

  async function select(account) {
    validateAccount(account);
    const revision = ++selectionRevision;
    await ensure(account);
    if (destroyed || revision !== selectionRevision) return;
    activeId = account.id;
    applyLayout();
    notify();
  }

  function getContext(accountId) {
    const entry = entries.get(accountId);
    if (!entry || !alive(entry)) throw new Error('Account browser has not been ensured or has been closed.');
    return {
      account: { ...entry.account },
      session: entry.session,
      webContents: entry.webContents,
      getObserved: () => ({
        url: alive(entry) ? entry.webContents.getURL() || entry.url : '',
        responses: alive(entry) ? entry.responses.map(({ response }) => ({ ...response })) : [],
      }),
      log: (message, details) => accountLog(entry, message, details),
    };
  }

  async function navigate(value, accountId = activeId) {
    const url = httpsUrl(value);
    if (!url) throw new Error('Only credential-free HTTPS navigation is allowed.');
    const entry = entries.get(accountId);
    if (!entry || !alive(entry)) throw new Error('No active account browser.');
    if (!allowedNavigation(entry.account.provider, url)) return external(entry, url);
    await entry.ready;
    await load(entry, url.href);
  }

  async function action(command) {
    if (!['reload', 'back', 'forward', 'login', 'devtools'].includes(command)) throw new TypeError('Unsupported web action.');
    const entry = currentEntry();
    if (!entry) return;
    const contents = entry.webContents;
    if (command === 'devtools') {
      contents.openDevTools({ mode: 'detach', activate: true });
      return;
    }
    if (command === 'login') return navigate(PROVIDERS[entry.account.provider].login, entry.account.id);
    await attachObserver(entry);
    if (!alive(entry)) return;
    if (command === 'reload') {
      entry.error = null;
      entry.loading = true;
      contents.reload();
      notify();
    } else {
      const history = contents.navigationHistory || contents;
      if (command === 'back' && history.canGoBack()) history.goBack();
      if (command === 'forward' && history.canGoForward()) history.goForward();
    }
  }

  async function remove(accountId) {
    const entry = entries.get(accountId);
    const windows = [...loginWindows.values(), ...platformWindows.values()].filter((value) => value.account.id === accountId);
    if (!entry && !windows.length) return;
    const sessions = new Set([...(entry ? [entry.session] : []), ...windows.map((value) => value.session)]);
    removing.add(accountId);
    entries.delete(accountId);
    if (activeId === accountId) {
      activeId = null;
      selectionRevision += 1;
    }
    try {
      for (const value of windows) if (!value.window.isDestroyed()) value.window.destroy();
      if (entry) disposeEntry(entry);
      notify();
      // Only explicit account removal clears authentication; shutdown keeps persistent sessions.
      const cleanup = await Promise.allSettled([...sessions].flatMap((accountSession) => [
        Promise.resolve().then(() => accountSession.clearStorageData()),
        Promise.resolve().then(() => accountSession.clearCache()),
      ]));
      if (cleanup.some((result) => result.status === 'rejected')) {
        accountLog(entry, 'web-host.account-storage-clear-failed');
        throw new Error('The account view was removed, but clearing its session storage failed.');
      }
    } finally {
      removing.delete(accountId);
    }
  }

  function resize() {
    if (destroyed) return;
    applyLayout();
    notify();
  }

  function destroy() {
    if (destroyed) return Promise.all([...cleanups]);
    destroyed = true;
    selectionRevision += 1;
    window.removeListener('resize', resize);
    window.removeListener('closed', destroy);
    for (const entry of [...loginWindows.values(), ...platformWindows.values()]) {
      if (!entry.window.isDestroyed()) entry.window.destroy();
    }
    loginWindows.clear();
    platformWindows.clear();
    for (const entry of entries.values()) disposeEntry(entry);
    entries.clear();
    activeId = null;
    return Promise.all([...cleanups]);
  }

  window.on('resize', resize);
  window.once('closed', destroy);
  return { ensure, select, setBounds, setVisible, navigate, action, getContext, getState, remove, destroy, quarkSession,
    openLoginWindow, openPlatformWindow, openWebDrive, checkWebDrive, restoreWebDrives, removeWebDrive, getLoginState };
}

module.exports = { createWebHost };
