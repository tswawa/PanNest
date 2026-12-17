'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { after, afterEach, before, beforeEach, test } = require('node:test');
const { _electron } = require('playwright');
const { expect } = require('playwright/test');

// Render the current Vue sources in a blank, isolated Electron window. No main.cjs,
// application database, provider adapter, saved profile, or cloud request is used.
const appRoot = path.resolve(__dirname, '..');
let temporary;
let server;
let application;
let page;
let origin;
let rendererErrors = [];
let blockedRequests = [];

function installPanelFixture() {
  const clone = value => JSON.parse(JSON.stringify(value));
  let clock = Date.UTC(2026, 0, 1);
  let nextId = 200;
  const listeners = new Set();
  const contents = new Map();
  const directories = new Map();
  const rules = [];
  const deferred = new Map();
  let loginError = '';
  const calls = { list: [], create: [], select: [], platform: [], web: [], login: [], bounds: [], move: [], pageDirectory: [], check: [], rename: [], remove: [],
    webCheck: [], webRemove: [], webSelect: [] };
  const account = (id, provider) => ({
    id, provider, name: ({ baidu: '百度测试账号', quark: '夸克测试账号', uc: 'UC真实昵称', xunlei: '迅雷真实昵称', mobile: '移动真实昵称' })[provider],
    features: provider === 'baidu' || provider === 'quark' ? undefined : { list: true, search: true },
    connection: 'connected', remoteUserId: `fixture-${id}`,
    quota: { used: 512 * 1024 ** 3, total: 2 * 1024 ** 4, updatedAt: new Date(clock).toISOString() },
    createdAt: new Date(clock).toISOString(), updatedAt: new Date(clock).toISOString(),
  });
  const state = {
    accounts: [account('baidu', 'baidu'), account('quark', 'quark')],
    selectedAccountId: 'baidu', jobs: [], cards: [],
    loginWindow: { open: false, provider: null, accountId: null },
    web: { url: 'https://example.invalid/unrelated-directory', title: '', loading: false, error: null, visible: false },
    paths: { root: '', data: '', exports: '' },
  };
  const restored = sessionStorage.getItem('fixture-web-only');
  if (restored) {
    sessionStorage.removeItem('fixture-web-only');
    state.webAccounts = JSON.parse(restored);
    state.accounts = [];
    state.selectedAccountId = null;
  }
  const publish = () => { for (const listener of listeners) listener(clone(state)); };
  const key = (accountId, remotePath) => `${accountId}:${remotePath}`;
  const root = provider => ({ id: provider === 'mobile' ? '/' : ['baidu', 'xunlei'].includes(provider) ? 'root' : '0', path: '/', name: '/' });
  function addEntry(owner, parent, id, name, isDirectory = true) {
    const entry = {
      id, name, provider: owner.provider, accountId: owner.id, parentId: parent.id,
      path: parent.path === '/' ? `/${name}` : `${parent.path}/${name}`,
      isDirectory, size: isDirectory ? 0 : 42,
    };
    contents.get(key(owner.id, parent.path)).push(entry);
    if (isDirectory) {
      directories.set(key(owner.id, entry.path), { id, path: entry.path, name });
      contents.set(key(owner.id, entry.path), []);
    }
    return entry;
  }
  function seed(owner) {
    const base = owner.rootDirectory || root(owner.provider);
    directories.set(key(owner.id, '/'), base);
    contents.set(key(owner.id, '/'), []);
    const prefix = owner.provider === 'baidu' ? '' : 'q';
    const project = addEntry(owner, base, `${prefix}101`, '项目');
    const archive = addEntry(owner, project, `${prefix}102`, '归档');
    addEntry(owner, archive, `${prefix}103`, '待移动.txt', false);
    addEntry(owner, archive, `${prefix}104`, '旧子目录');
  }
  state.accounts.forEach(seed);
  function validateDirectory(accountId, directory) {
    const expected = directories.get(key(accountId, directory.path));
    if (!expected || expected.id !== directory.id) throw Error(`Wrong directory: ${JSON.stringify(directory)}`);
  }
  window.panel = {
    getState: async () => clone(state),
    onState(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async setWebBounds(bounds) {
      calls.bounds.push(clone(bounds));
      if (bounds.visible) throw Error('Native navigation must keep the web view hidden');
    },
    async selectAccount(id) { calls.select.push(id); state.selectedAccountId = id; state.activeAccountId=id; publish(); },
    async selectWebAccount(provider) { calls.webSelect.push(provider); state.activeAccountId=`web-${provider}`; publish(); },
    async openPlatform(id, directory) { calls.platform.push(clone({ id, directory })); return { opened: true }; },
    async openWebDrive(provider) { calls.web.push(provider); return { opened: true }; },
    async checkWebDrive(provider) {
      calls.webCheck.push(provider);
      return clone(state.webAccounts?.find(a => a.provider === provider) ?? null);
    },
    async removeWebDrive(provider) {
      calls.webRemove.push(provider);
      state.webAccounts = state.webAccounts.filter(a => a.provider !== provider);
      if (state.activeAccountId === `web-${provider}`) state.activeAccountId = state.selectedAccountId;
      publish();
    },
    async loginAccount(provider, accountId) {
      calls.login.push(clone({ provider, accountId }));
      if (loginError) { const message = loginError; loginError = ''; throw Error(message); }
      state.loginWindow = { open: true, provider, accountId: accountId || null };
      publish();
      return { opened: true };
    },
    async listFiles(accountId, directory) {
      calls.list.push(clone({ accountId, directory }));
      validateDirectory(accountId, directory);
      const index = rules.findIndex(rule => rule.path === directory.path && (!rule.accountId || rule.accountId === accountId));
      const rule = index < 0 ? {} : rules.splice(index, 1)[0];
      const result = clone({ entries: contents.get(key(accountId, directory.path)), complete: rule.complete !== false });
      if (rule.token) return new Promise((resolve, reject) => deferred.set(rule.token, { resolve, reject, result }));
      if (rule.error) throw Error(rule.error);
      return result;
    },
    async searchFiles() { throw Error('Search fixture must supply results explicitly'); },
    async createFolder(accountId, directory, name) {
      calls.create.push(clone({ accountId, directory, name }));
      validateDirectory(accountId, directory);
      const owner = state.accounts.find(item => item.id === accountId);
      return clone(addEntry(owner, directory, `${owner.provider === 'baidu' ? '' : 'q'}${++nextId}`, name));
    },
    async moveEntries(input) {
      calls.move.push(clone(input));
      validateDirectory(input.accountId, input.target);
      for (const entry of input.entries) {
        const parentPath = entry.path.slice(0, entry.path.lastIndexOf('/')) || '/';
        contents.set(key(input.accountId, parentPath), contents.get(key(input.accountId, parentPath)).filter(item => item.id !== entry.id));
        contents.get(key(input.accountId, input.target.path)).push({ ...entry, parentId: input.target.id });
      }
      return { moved: input.entries.length };
    },
    async checkAccount(id) {
      calls.check.push(id);
      const owner = state.accounts.find(item => item.id === id);
      return { connection: owner.connection, remoteUserId: owner.remoteUserId, directory: root(owner.provider) };
    },
    async renameAccount(id, name) {
      calls.rename.push({ id, name });
      const owner = state.accounts.find(item => item.id === id);
      owner.name = name;
      owner.updatedAt = new Date(++clock).toISOString();
      publish();
    },
    async removeAccount(id) {
      calls.remove.push(id);
      state.accounts = state.accounts.filter(item => item.id !== id);
      if (state.selectedAccountId === id) state.selectedAccountId = state.accounts[0]?.id || null;
      publish();
    },
    async getCurrentDirectory() { calls.pageDirectory.push('getCurrentDirectory'); throw Error('Official page directory is unavailable'); },
    async getSelection() { throw Error('Official page DOM must not be used for native navigation'); },
  };
  window.__nativeUi = {
    calls,
    snapshot() { return clone(state); },
    setWebAccounts(accounts) { state.webAccounts = clone(accounts); publish(); },
    setFeatures(id, features, rootDirectory) { const owner = state.accounts.find(account => account.id === id); owner.features = features; if (rootDirectory) owner.rootDirectory = rootDirectory; publish(); },
    setCards(cards) { state.cards = cards; publish(); },
    repeatState() { publish(); },
    failNextLogin(message) { loginError = message; },
    setConnection(id, connection) {
      const owner = state.accounts.find(item => item.id === id);
      owner.connection = connection;
      owner.updatedAt = new Date(++clock).toISOString();
      publish();
    },
    setWebError(message) { state.web.error = message; publish(); },
    schedule(rule) { rules.push(rule); },
    release(token, error) {
      const pending = deferred.get(token);
      if (!pending) throw Error(`No deferred listing: ${token}`);
      deferred.delete(token);
      if (error) pending.reject(Error(error));
      else pending.resolve(pending.result);
    },
    publishConnected(id, provider, customRoot) {
      let owner = state.accounts.find(item => item.id === id);
      if (!owner) { owner = account(id, provider); if (customRoot) owner.rootDirectory = customRoot; state.accounts.push(owner); seed(owner); }
      owner.connection = 'connected';
      owner.updatedAt = new Date(++clock).toISOString();
      state.selectedAccountId = owner.id;
      state.activeAccountId = owner.id;
      publish(); // Real backend publishes the account before closing the login window.
    },
    closeLogin() { state.loginWindow = { open: false, provider: null, accountId: null }; publish(); },
    clearAccounts() { state.accounts = []; state.selectedAccountId = null; publish(); },
  };
}

before(async () => {
  temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'native-files-ui-'));
  const { createServer } = await import('vite');
  server = await createServer({
    root: appRoot,
    configFile: path.join(appRoot, 'vite.config.ts'),
    cacheDir: path.join(temporary, 'vite-cache'),
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, strictPort: false },
  });
  await server.listen();
  origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  const fixturePath = path.join(temporary, 'renderer.cjs');
  await fs.writeFile(fixturePath, `
    const { app, BrowserWindow } = require('electron');
    const path = require('node:path');
    app.setPath('userData', path.join(${JSON.stringify(temporary)}, 'profile'));
    app.setPath('sessionData', path.join(${JSON.stringify(temporary)}, 'session'));
    app.setAppLogsPath(path.join(${JSON.stringify(temporary)}, 'logs'));
    app.whenReady().then(() => {
      const window = new BrowserWindow({ width: 1280, height: 900, show: false,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
          partition: 'native-files-ui-fixture' } });
      window.loadURL('about:blank');
    });
    app.on('window-all-closed', () => app.quit());
  `);
  const env = { ...process.env, TEMP: temporary, TMP: temporary };
  delete env.ELECTRON_RUN_AS_NODE;
  application = await _electron.launch({
    executablePath: require('electron'), args: [fixturePath], cwd: appRoot, env, timeout: 20000,
  });
  page = await application.firstWindow();
  page.setDefaultTimeout(5000);
  page.setDefaultNavigationTimeout(20000);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  page.on('pageerror', error => rendererErrors.push(error.message));
  await page.route('**/*', route => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    blockedRequests.push(route.request().url());
    return route.abort();
  });
  await page.addInitScript(installPanelFixture);
}, { timeout: 40000 });

beforeEach(async () => {
  rendererErrors = [];
  blockedRequests = [];
  await page.goto(origin);
  await nativeDirectory('/');
});

afterEach(async () => {
  assert.deepEqual(rendererErrors, [], 'Vue renderer errors');
  assert.deepEqual(blockedRequests, [], 'The fixture must not request any external service');
  const calls = await page.evaluate(() => window.__nativeUi.calls);
  assert.deepEqual(calls.pageDirectory, [], 'Default, create, and navigation must not read the official page directory');
  assert.ok(calls.bounds.every(bounds => bounds.visible === false));
});

after(async () => {
  try {
    if (application) await application.close();
  } finally {
    if (server) await server.close();
    if (temporary) await fs.rm(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, { timeout: 20000 });

async function nativeDirectory(remotePath) {
  await expect(page.locator('.files-page .breadcrumbs button').last()).toHaveAttribute('title', remotePath);
  await expect(page.locator('.files-page .file-table-area')).toHaveAttribute('aria-busy', 'false');
  await expect(page.locator('.files-page .file-table-scroll')).toBeVisible();
}

async function selectTools(provider) {
  const name = provider === 'baidu' ? '百度测试账号' : '夸克测试账号';
  await page.locator('.sidebar-management').click();
  await page.locator('.account-card').getByRole('button',{name:`切换账号：${name}`,exact:true}).click();
  await nativeDirectory('/');
  await expect(page.locator('.sidebar-account')).toHaveCount(1);
  await expect(page.locator('.sidebar-account')).toContainText(name);
}

async function openLoginPicker() {
  await page.locator('.side-nav').getByRole('button', { name: '账号管理', exact: true }).click();
  await page.locator('.accounts-page').getByRole('button', { name: '登录网盘', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '登录网盘', exact: true });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function createNativeFolder(name) {
  await page.locator('.files-page').getByRole('button', { name: '新建文件夹', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: '文件夹名称' }).fill(name);
  await dialog.getByRole('button', { name: '创建文件夹', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.files-page .file-name').filter({ hasText: name })).toBeVisible();
}

async function enterNative(name, remotePath) {
  await page.locator('.files-page .file-name').filter({ hasText: name }).click();
  await nativeDirectory(remotePath);
}

async function nestedMovePicker(rule) {
  await enterNative('项目', '/项目');
  await enterNative('归档', '/项目/归档');
  await page.getByRole('checkbox', { name: '选择 待移动.txt', exact: true }).check();
  if (rule) await page.evaluate(value => window.__nativeUi.schedule(value), rule);
  await page.locator('.files-page').getByRole('button', { name: '移动', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('.picker-breadcrumbs button').last()).toHaveAttribute('title', '/项目/归档');
  return dialog;
}

async function pickerDirectory(dialog, remotePath) {
  await expect(dialog.locator('.picker-breadcrumbs button').last()).toHaveAttribute('title', remotePath);
  await expect(dialog.getByRole('button', { name: '移动到此处', exact: true })).toBeEnabled();
}

test('native files start at provider root and sidebar account selection never opens a platform', async () => {
  const initial = await page.evaluate(() => window.__nativeUi.calls);
  assert.deepEqual(initial.list[0], { accountId: 'baidu', directory: { id: 'root', path: '/', name: '/' } });
  assert.deepEqual(initial.platform, []);
  await expect(page.locator('.files-page').getByRole('button', { name: /官网/ })).toHaveCount(0);
  await expect(page.locator('.top-bar').getByRole('button',{name:'使用说明'})).toBeVisible();
  await expect(page.locator('.account-switcher, #account-menu')).toHaveCount(0);
  for (const label of ['传输任务', '分享仓库', '账号管理', '全部文件']) {
    await page.locator('.side-nav').getByRole('button', { name: label, exact: true }).click();
  }
  await nativeDirectory('/');
  await selectTools('quark');
  const calls = await page.evaluate(() => window.__nativeUi.calls);
  assert.deepEqual(calls.select, ['quark']);
  assert.deepEqual(calls.platform, []);
  assert.deepEqual(calls.list.at(-1).directory, { id: '0', path: '/', name: '/' });
});

test('Command click selects folders and Command Shift extends the selection without opening them', async () => {
  await enterNative('项目','/项目');
  await enterNative('归档','/项目/归档');
  const folder = page.locator('.file-name[title="旧子目录"]');
  const txt = page.locator('.file-name[title="待移动.txt"]');
  await folder.click({ modifiers: ['Meta'] });
  await expect(page.getByRole('checkbox', { name: '选择 旧子目录' })).toBeChecked();
  await txt.click({ modifiers: ['Meta','Shift'] });
  await expect(page.locator('tr[aria-selected="true"]')).toHaveCount(2);
  await folder.click({ modifiers: ['Meta'] });
  await expect(page.getByRole('checkbox', { name: '选择 旧子目录' })).not.toBeChecked();
  await expect(page.getByRole('checkbox', { name: '选择 待移动.txt' })).toBeChecked();
  await nativeDirectory('/项目/归档');
});

test('book opens the offline README with local screenshots, navigation and zoom, then restores the current folder', async () => {
  await enterNative('项目', '/项目');
  const book = page.locator('.top-bar').getByRole('button', { name: '使用说明' });
  const guide = page.getByRole('dialog', { name: '使用说明' });
  const article = guide.locator('article');
  const nav = guide.getByRole('navigation', { name: '说明书目录' });
  const url = 'https://github.com/tswawa/PanNest';
  await book.click();
  await expect(guide).toBeVisible();
  await expect(article.locator('h1')).toHaveText('PanNest');
  await expect(article.getByRole('link', { name: url })).toHaveAttribute('href', url);
  await expect(article.getByRole('link', { name: 'Releases' })).toHaveAttribute('href', url + '/releases/latest');
  await expect(article.locator('h1 img')).toHaveJSProperty('naturalWidth', 512);
  await expect(article.locator('table tbody tr')).toHaveCount(4);
  const screenshots = article.locator('.guide-image img');
  await expect(screenshots).toHaveCount(5);
  await expect.poll(() => screenshots.evaluateAll(nodes => nodes.every(img => img.complete && img.naturalWidth > 600))).toBe(true);
  await nav.getByRole('button', { name: '链接转存' }).click();
  await expect(article.getByRole('heading', { name: '链接转存' })).toBeInViewport();
  await article.getByRole('img', {name:/为不同账号选择转存目录/}).click();
  await expect(page.getByRole('dialog',{name:'查看大图'})).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(guide).toBeVisible();
  await nav.getByRole('button', { name: '交流与建议' }).click();
  await expect(article.getByRole('link', {name:'GitHub Issues'})).toHaveAttribute('href', url + '/issues');
  await expect(article.locator('li').last()).toHaveText('QQ 电子商务交流群：1125134674，互相交流学习。');
  await expect(article.locator('li').last()).toBeInViewport();
  await page.keyboard.press('Escape');
  await expect(guide).toHaveCount(0);
  await expect(book).toBeFocused();
  await nativeDirectory('/项目');
});

test('sidebar account names, right-hand provider tags, capacity and management stay at the bottom', async () => {
  const sidebar = page.locator('.side-nav');
  const footer = sidebar.locator('.sidebar-footer');
  const row = footer.getByRole('button', { name: '切换账号：百度测试账号', exact: true });
  await expect(row).toHaveAttribute('aria-pressed', 'true');
  await expect(row.locator('.sidebar-provider-tag')).toHaveText('百度网盘');
  await expect(row.locator('.sidebar-account-quota')).toHaveText('512 GB / 2 TB');
  assert.equal(await row.locator('.quota-bar > span').evaluate(element => element.style.width), '25%');
  await expect(sidebar).not.toContainText(/网盘官网|· 官网|工具账号|已连接/);
  await expect(page.locator('.top-bar')).not.toContainText(/测试账号/);
  const positions = await footer.evaluate(element => {
    const management = element.querySelector('.sidebar-management').getBoundingClientRect();
    const lastAccount = element.querySelector('.sidebar-account:last-child').getBoundingClientRect();
    const name = element.querySelector('.sidebar-account-name').getBoundingClientRect();
    const provider = element.querySelector('.sidebar-provider-tag').getBoundingClientRect();
    return {
      bottomGap: element.closest('.side-nav').getBoundingClientRect().bottom - management.bottom,
      accountBottom: lastAccount.bottom, managementTop: management.top,
      nameRight: name.right, providerLeft: provider.left, nameTop: name.top, providerTop: provider.top,
    };
  });
  assert.ok(positions.bottomGap >= 8 && positions.bottomGap <= 16, 'Management is pinned to the sidebar bottom');
  assert.ok(positions.accountBottom <= positions.managementTop, 'Accounts are immediately above management');
  assert.ok(positions.providerLeft >= positions.nameRight, 'Provider tag is to the right of the name');
  assert.ok(Math.abs(positions.nameTop - positions.providerTop) < 4, 'Name and provider share one row');
});

test('account card blank area switches and only its website button opens a website', async () => {
  await page.locator('.side-nav').getByRole('button', { name: '账号管理', exact: true }).click();
  const card = page.locator('.account-card').filter({ hasText: '夸克测试账号' });
  assert.equal(await card.locator('button button, [role="button"] button').count(), 0, 'No nested button traps');
  await card.click({ position: { x: 8, y: 8 } });
  await nativeDirectory('/');
  await page.locator('.sidebar-management').click();
  await card.getByRole('button',{name:'网页版',exact:true}).click();
  const calls = await page.evaluate(() => window.__nativeUi.calls);
  assert.deepEqual(calls.platform, [{ id: 'quark' }]);
  assert.deepEqual(calls.select, ['quark']);
  assert.deepEqual(calls.login, []);
  assert.equal((await page.evaluate(() => window.__nativeUi.snapshot())).selectedAccountId, 'quark');
});

test('account inner controls preserve check and confirmed logout without renaming platform nicknames or opening a website', async () => {
  await page.locator('.side-nav').getByRole('button', { name: '账号管理', exact: true }).click();
  let card = page.locator('.account-card').filter({ hasText: '夸克测试账号' });
  await card.getByRole('button', { name: '切换账号：夸克测试账号', exact: true }).click();
  await nativeDirectory('/');
  await page.locator('.side-nav').getByRole('button', { name: '账号管理', exact: true }).click();
  await expect(card.getByRole('button', { name: '重命名账号', exact: true })).toHaveCount(0);
  await card.getByRole('button', { name: '检查状态', exact: true }).click();
  await expect(card.getByRole('button', { name: '检查状态', exact: true })).toBeEnabled();
  await card.getByRole('button', { name: '退出', exact: true }).click();
  let confirmation = page.getByRole('dialog', { name: '退出账号', exact: true });
  assert.deepEqual(await page.evaluate(() => window.__nativeUi.calls.remove), []);
  await confirmation.getByRole('button', { name: '取消', exact: true }).click();
  await expect(page.locator('.account-card')).toHaveCount(2);
  await card.getByRole('button', { name: '退出', exact: true }).click();
  confirmation = page.getByRole('dialog', { name: '退出账号', exact: true });
  await confirmation.getByRole('button', { name: '确认退出', exact: true }).click();
  await expect(confirmation).toHaveCount(0);
  await expect(page.locator('.account-card')).toHaveCount(1);
  const calls = await page.evaluate(() => window.__nativeUi.calls);
  assert.deepEqual(calls.platform, []);
  assert.deepEqual(calls.select, ['quark']);
  assert.deepEqual(calls.rename, []);
  assert.deepEqual(calls.check, ['quark']);
  assert.deepEqual(calls.login, []);
  assert.deepEqual(calls.remove, ['quark']);
});

for (const provider of ['baidu', 'quark', 'uc', 'xunlei', 'mobile']) {
  test(`one management login button opens a centered picker and chooses ${provider} without inventing a successful login`, async () => {
    const dialog = await openLoginPicker();
    await expect(page.locator('.accounts-page .view-header').getByRole('button')).toHaveCount(1);
    await expect(dialog.locator('.provider-login')).toHaveCount(5);
    await expect(dialog.locator('.web-drives')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: '百度网盘', exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: '夸克网盘', exact: true })).toBeVisible();
    const position = await dialog.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2, width: innerWidth, height: innerHeight };
    });
    assert.ok(Math.abs(position.x - position.width / 2) < 2 && Math.abs(position.y - position.height / 2) < 2, 'Login picker is centered');
    await dialog.getByRole('button', { name: ({ baidu: '百度网盘', quark: '夸克网盘', uc: 'UC网盘', xunlei: '迅雷云盘', mobile: '中国移动云盘' })[provider], exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.accounts-page')).toBeVisible();
    await expect(page.locator('.account-card')).toHaveCount(2);
    assert.deepEqual(await page.evaluate(() => window.__nativeUi.calls.login), [{ provider }]);
    assert.deepEqual(await page.evaluate(() => window.__nativeUi.calls.platform), []);
    assert.equal((await page.evaluate(() => window.__nativeUi.snapshot())).accounts.length, 2);
  });
}

test('all five first-start choices use the same login API without creating accounts early', async () => {
  await page.evaluate(() => window.__nativeUi.clearAccounts());
  await expect(page.locator('.connect-view .provider-login')).toHaveCount(5);
  for (const [provider, label] of Object.entries({ baidu: '百度网盘', quark: '夸克网盘', uc: 'UC网盘', xunlei: '迅雷云盘', mobile: '中国移动云盘' })) {
    await page.getByRole('button', { name: `登录${label}`, exact: true }).click();
    await page.evaluate(() => window.__nativeUi.closeLogin());
    assert.deepEqual((await page.evaluate(() => window.__nativeUi.calls.login)).at(-1), { provider });
  }
  const calls = await page.evaluate(() => window.__nativeUi.calls);
  assert.deepEqual(calls.web, []);
  assert.deepEqual(calls.select, []);
  assert.deepEqual(calls.platform, []);
  assert.equal((await page.evaluate(() => window.__nativeUi.snapshot())).accounts.length, 0);
});

const updatedAt = '2026-01-01T00:00:00.000Z';
const webSessions = [
  { id: 'web-uc', provider: 'uc', name: '资料盘 · 甲', connection: 'connected', updatedAt,
    quota: { used: 256 * 1024 ** 3, total: 1024 ** 4, updatedAt } },
  { id: 'web-xunlei', provider: 'xunlei', name: '星河', connection: 'unknown', updatedAt },
  { id: 'web-mobile', provider: 'mobile', name: '旅行相册', connection: 'login_required', updatedAt },
];

test('web sessions restore losslessly into management and sidebar without a native account', async () => {
  await page.evaluate(accounts => sessionStorage.setItem('fixture-web-only', JSON.stringify(accounts)), webSessions);
  await page.reload();
  const grid = page.locator('.accounts-grid');
  const sidebar = page.locator('.sidebar-footer');
  await expect(page.locator('.accounts-page .count-pill')).toHaveText('3');
  await expect(grid.locator('.account-card h2')).toHaveText(webSessions.map(a => a.name));
  await expect(sidebar.locator('.sidebar-account-name')).toHaveText(webSessions.map(a => a.name));
  await expect(sidebar.locator('.sidebar-provider-tag')).toHaveText(['UC网盘 · Web', '迅雷云盘 · Web', '中国移动云盘 · Web']);
  await expect(grid.locator('.quota-text')).toHaveText('256 GB / 1 TB');
  await expect(sidebar.locator('.sidebar-account-quota')).toHaveText('256 GB / 1 TB');
  assert.equal(await grid.locator('.quota-bar > span').evaluate(el => el.style.width), '25%');
  await expect(grid.locator('[data-drive="xunlei"]')).toContainText('待检查');
  await expect(grid.locator('[data-drive="mobile"]')).toContainText('登录失效');
  await expect(page.locator('.connect-view, .web-drives, .toast-host:popover-open')).toHaveCount(0);
  await grid.locator('[data-drive="uc"]').click({ position: { x: 8, y: 8 } });
  await grid.locator('[data-drive="mobile"] .account-card-open').press('Enter');
  await sidebar.locator('[data-account-id="web-xunlei"]').click();
  const picker = await openLoginPicker();
  await expect(picker.locator('.web-drive')).toHaveCount(3);
  await picker.getByRole('button', { name: '打开UC网盘网页版' }).click();
  await expect(picker).toHaveCount(0);
  const calls = await page.evaluate(() => window.__nativeUi.calls);
  assert.deepEqual(calls.web, ['uc', 'mobile', 'xunlei', 'uc']);
  assert.deepEqual([...calls.select, ...calls.webSelect, ...calls.login, ...calls.list], []);
  assert.deepEqual((await page.evaluate(() => window.__nativeUi.snapshot())).webAccounts, webSessions);
});

test('web sessions appear only on verified login, notify once, refresh and clear only on confirmation', async () => {
  await page.evaluate(() => window.__nativeUi.clearAccounts());
  await page.getByRole('button',{name:'登录迅雷云盘',exact:true}).click();
  await page.evaluate(()=>window.__nativeUi.closeLogin());
  await expect(page.locator('.connect-view')).toBeVisible();
  const session = { ...webSessions[1], connection: 'connected' };
  await page.evaluate(account => window.__nativeUi.setWebAccounts([account]), session);
  const card = page.locator('.accounts-grid .web-account-card');
  const toast = page.locator('.toast-host:popover-open');
  await expect(toast).toHaveText('已连接：星河');
  await toast.click();
  await page.evaluate(() => window.__nativeUi.repeatState());
  await expect(toast).toHaveCount(0);
  await expect(card).toContainText('迅雷云盘');
  await expect(card).toContainText('Web');
  await expect(card.locator('.account-quota, .quota-bar')).toHaveCount(0);
  await expect(page.locator('.sidebar-account-quota, .web-drive[data-drive="xunlei"]')).toHaveCount(0);
  await page.evaluate(() => { window.panel.checkWebDrive = async () => null; });
  await card.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(toast).toContainText('无法确认登录状态');
  await expect(card.locator('h2')).toHaveText(session.name);
  await card.getByRole('button', { name: '退出', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '退出账号' });
  await expect(confirm).toContainText('不会删除云端文件');
  await confirm.getByRole('button', { name: '取消' }).click();
  assert.deepEqual(await page.evaluate(() => window.__nativeUi.calls.webRemove), []);
  await card.getByRole('button', { name: '退出', exact: true }).click();
  await confirm.getByRole('button', { name: '确认退出' }).click();
  await expect(page.locator('.accounts-page .count-pill')).toHaveText('0');
  await expect(page.locator('.sidebar-web-account, .web-account-card')).toHaveCount(0);
  await expect(page.locator('.web-drive[data-drive="xunlei"]')).toHaveCount(0);
  const calls = await page.evaluate(() => window.__nativeUi.calls);
  assert.deepEqual(calls.webRemove, ['xunlei']);
  assert.deepEqual(calls.remove, []);
  assert.deepEqual(calls.login, [{provider:'xunlei'}]);
  assert.deepEqual(calls.web, []);
});

test('web sessions count with native cards but never become upload or bulk transfer targets', async () => {
  await page.locator('.sidebar-management').click();
  await expect(page.locator('.accounts-page .web-drive')).toHaveCount(0);
  await page.evaluate(account => window.__nativeUi.setWebAccounts([account]), webSessions[0]);
  await expect(page.locator('.accounts-grid .account-card')).toHaveCount(3);
  await expect(page.locator('.accounts-page .count-pill')).toHaveText('3');
  await expect(page.locator('.accounts-page .web-drive')).toHaveCount(2);
  await page.locator('.sidebar-web-account').click();
  await page.locator('.web-account-card').getByRole('button', { name: '刷新', exact: true }).click();
  const calls = await page.evaluate(() => window.__nativeUi.calls);
  assert.deepEqual(calls.web, ['uc']);
  assert.deepEqual(calls.webCheck, ['uc']);
  assert.deepEqual([...calls.select, ...calls.webSelect, ...calls.platform], []);
  assert.equal((await page.evaluate(() => window.__nativeUi.snapshot())).selectedAccountId, 'baidu');
  await page.locator('.side-nav').getByRole('button', { name: '全部文件' }).click();
  await nativeDirectory('/');
  await page.evaluate(() => {
    window.panel.selectLocalFiles = async () => [{ paths: ['test.txt'], name: 'test.txt', size: 12 }];
    window.panel.getCapabilities = async () => ({ passwordModes: ['none'], expireDays: [0], source: 'fixture' });
  });
  const toolbar = page.locator('.files-toolbar');
  const nativeNames = ['百度测试账号', '夸克测试账号'];
  await toolbar.getByRole('button', { name: '上传文件', exact: true }).click();
  await expect(page.locator('.upload-target-card strong')).toHaveText(nativeNames);
  await page.getByRole('dialog').getByRole('button', { name: '取消' }).click();
  await toolbar.getByRole('button', { name: '转存链接' }).click();
  const targets = page.locator('.transfer-target .account-name');
  await expect(targets).toHaveText(nativeNames);
  await page.getByRole('tab', { name: '本机文件' }).click();
  await expect(targets).toHaveText(nativeNames);
});

for (const [provider, rootId] of [['uc', '0'], ['xunlei', 'root'], ['mobile', '/']]) {
  test(`${provider} uses the native account card, nickname, files and explicit website action`, async () => {
    const id = `web-${provider}`;
    await page.evaluate(({ id, provider }) => window.__nativeUi.publishConnected(id, provider), { id, provider });
    await page.locator('.sidebar-management').click();
    const card = page.locator(`.account-card[data-account-id="${id}"]`);
    await expect(page.locator('.accounts-page .count-pill')).toHaveText('3');
    await expect(card.locator('h2')).toHaveText(({ uc: 'UC真实昵称', xunlei: '迅雷真实昵称', mobile: '移动真实昵称' })[provider]);
    await card.locator('.account-card-open').click({ position: { x: 8, y: 8 } });
    await nativeDirectory('/');
    await expect(page.locator('[data-entry-id="q101"]')).toContainText('项目');
    await expect(page.locator('.sidebar-account')).toHaveCount(1);
    await expect(page.locator('.sidebar-account')).toHaveAttribute('data-account-id', id);
    assert.deepEqual((await page.evaluate(() => window.__nativeUi.calls.list)).at(-1), { accountId: id, directory: { id: rootId, path: '/', name: '/' } });
    await expect(page.locator('.files-toolbar').getByRole('button', { name: /上传|新建文件夹|转存链接/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '分享', exact: true })).toHaveCount(0);
    await enterNative('项目', '/项目');
    await page.locator('.sidebar-management').click();
    await card.getByRole('button', { name: '网页版', exact: true }).click();
    assert.deepEqual(await page.evaluate(() => window.__nativeUi.calls.platform), [{ id }]);
    assert.deepEqual(await page.evaluate(() => window.__nativeUi.calls.web), []);
    await card.getByRole('button', { name: '退出', exact: true }).click();
    await page.getByRole('button', { name: '确认退出' }).click();
    await expect(card).toHaveCount(0);
    assert.deepEqual(await page.evaluate(() => window.__nativeUi.calls.remove), [id]);
  });
}

test('feature changes gate native actions and honor adapter root directories', async () => {
  await page.evaluate(() => window.__nativeUi.setFeatures('baidu', { list: true, upload: false, share: false, createFolder: false, rename: false, move: false, remove: false, transfer: false }));
  await expect(page.locator('.files-toolbar').getByRole('button', { name: /上传|新建文件夹|转存链接/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '更多操作', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '分享', exact: true })).toHaveCount(0);
  await page.evaluate(() => window.__nativeUi.setFeatures('baidu', { list: false, upload: false, share: false, createFolder: false, rename: false, move: false, remove: false, transfer: false }));
  await expect(page.getByRole('heading', { name: '暂不支持读取文件', exact: true })).toBeVisible();
  const count = (await page.evaluate(() => window.__nativeUi.calls.list)).length;
  await page.getByRole('button', { name: '刷新文件', exact: true }).click();
  assert.equal((await page.evaluate(() => window.__nativeUi.calls.list)).length, count);
  await page.evaluate(() => window.__nativeUi.setFeatures('baidu', { list: true, createFolder: true }));
  await nativeDirectory('/');
  await expect(page.getByRole('button', { name: '新建文件夹', exact: true })).toBeVisible();
});

test('adapter rootDirectory is used for a newly connected account', async () => {
  const dialog = await openLoginPicker();
  await dialog.getByRole('button', { name: 'UC网盘', exact: true }).click();
  await page.evaluate(() => {
    window.__nativeUi.publishConnected('adapter-uc', 'uc', { id: 'adapter-root', path: '/', name: '/' });
    window.__nativeUi.closeLogin();
  });
  await nativeDirectory('/');
  await expect(page.locator('[data-entry-id="q101"]')).toContainText('项目');
  assert.deepEqual((await page.evaluate(() => window.__nativeUi.calls.list)).at(-1), {
    accountId: 'adapter-uc', directory: { id: 'adapter-root', path: '/', name: '/' },
  });
});

test('UC batch reshare sends backend-supported provider options', async () => {
  await page.evaluate(() => {
    const fixture = window.__nativeUi;
    fixture.publishConnected('web-uc', 'uc');
    fixture.setFeatures('web-uc', { list: true, share: true });
    fixture.calls.capabilities = [];
    fixture.calls.reshares = [];
    window.panel.getCapabilities = async id => {
      fixture.calls.capabilities.push(id);
      return { passwordModes: ['none'], expireDays: [0], source: 'UC fixture' };
    };
    window.panel.batchReshare = async input => { fixture.calls.reshares.push(input); return []; };
    fixture.setCards([{ id: 'uc-card', title: 'UC资料', createdAt: '2026-01-01', updatedAt: '2026-01-01', shares: [{
      id: 'uc-share', accountId: 'web-uc', provider: 'uc', cardId: 'uc-card', remoteId: 'q103', remoteShareId: 'remote-share',
      name: 'UC资料', path: '/项目/归档/待移动.txt', url: 'https://drive.uc.cn/s/fixture', code: '', createdAt: '2026-01-01', status: 'revoked',
    }] }]);
  });
  await page.locator('.side-nav').getByTitle('分享仓库', { exact: true }).click();
  await page.getByRole('button', { name: '批量补链 (1)', exact: true }).click();
  await expect(page.getByRole('button', { name: '批量补链 (1)', exact: true })).toBeEnabled();
  const calls = await page.evaluate(() => window.__nativeUi.calls);
  assert.deepEqual(calls.capabilities, ['web-uc']);
  assert.deepEqual(calls.reshares, [{ shareIds: ['uc-share'], optionsByProvider: {
    uc: { passwordMode: 'none', password: undefined, expireDays: 0, autoShare: true, conflictPolicy: 'stop' },
  } }]);
});

test('cross-account search renders all five providers and locates a UC result natively', async () => {
  await page.evaluate(() => {
    for (const provider of ['uc', 'xunlei', 'mobile']) window.__nativeUi.publishConnected(`web-${provider}`, provider);
    window.panel.searchFiles = async ({ query }) => {
      if (query !== '待移动') throw Error('Unexpected search');
      const accounts = window.__nativeUi.snapshot().accounts;
      return { errors: [], results: accounts.map(account => ({
        id: account.provider === 'baidu' ? '103' : 'q103', parentId: account.provider === 'baidu' ? '102' : 'q102',
        name: '待移动.txt', path: '/项目/归档/待移动.txt', isDirectory: false, size: 42,
        accountId: account.id, accountName: account.name, provider: account.provider,
      })) };
    };
  });
  await page.locator('.scope-toggle').click();
  await page.getByRole('searchbox', { name: '搜索文件' }).fill('待移动');
  await page.getByRole('searchbox', { name: '搜索文件' }).press('Enter');
  await expect(page.locator('.search-account-cell .provider-pill')).toHaveText(['百度网盘', '夸克网盘', 'UC网盘', '迅雷云盘', '中国移动云盘']);
  const row = page.locator('.file-table tbody tr').filter({ hasText: 'UC真实昵称' });
  await expect(row.getByRole('button', { name: '分享', exact: true })).toHaveCount(0);
  await row.getByRole('button', { name: '定位', exact: true }).click();
  await nativeDirectory('/项目/归档');
  assert.equal((await page.evaluate(() => window.__nativeUi.calls.select)).at(-1), 'web-uc');
  assert.deepEqual(await page.evaluate(() => window.__nativeUi.calls.platform), []);
});

test('a failed login-window request leaves the picker available for retry', async () => {
  const dialog = await openLoginPicker();
  await page.evaluate(() => window.__nativeUi.failNextLogin('登录窗口打开失败测试'));
  await dialog.getByRole('button', { name: '百度网盘', exact: true }).click();
  await expect(page.locator('.toast-host:popover-open')).toContainText('登录窗口打开失败测试');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: '百度网盘', exact: true })).toBeEnabled();
  assert.equal((await page.evaluate(() => window.__nativeUi.snapshot())).loginWindow.open, false);
  await dialog.getByRole('button', { name: '夸克网盘', exact: true }).click();
  await expect(dialog).toHaveCount(0);
});

test('expired account selection never opens login automatically; the explicit re-login button keeps existing data', async () => {
  await page.evaluate(() => window.__nativeUi.setConnection('baidu', 'login_required'));
  const row = page.locator('.sidebar-accounts').getByRole('button', { name: '切换账号：百度测试账号', exact: true });
  await expect(row).toContainText('登录失效');
  assert.deepEqual(await page.evaluate(() => window.__nativeUi.calls.login), [], 'Expiry never opens a QR window automatically');
  await row.click();
  await page.locator('.side-nav').getByRole('button', { name: '账号管理', exact: true }).click();
  const card = page.locator('.account-card').filter({ hasText: '百度测试账号' });
  await expect(card).toContainText('登录失效');
  await card.click({ position: { x: 8, y: 8 } });
  assert.deepEqual(await page.evaluate(()=>window.__nativeUi.calls.login),[]);
  await page.locator('.sidebar-management').click();
  await card.getByRole('button', { name: '重新登录', exact: true }).press('Space');
  const calls = await page.evaluate(() => window.__nativeUi.calls);
  assert.deepEqual(calls.login, [{ provider: 'baidu', accountId: 'baidu' }]);
  assert.deepEqual(calls.platform, []);
  assert.deepEqual(calls.select, []);
  const snapshot = await page.evaluate(() => window.__nativeUi.snapshot());
  assert.equal(snapshot.accounts.length, 2);
  assert.equal(snapshot.accounts[1].quota.total, 2 * 1024 ** 4);
  await page.evaluate(() => window.__nativeUi.closeLogin());
  const picker = await openLoginPicker();
  await picker.getByRole('button', { name: '百度网盘', exact: true }).click();
  assert.deepEqual((await page.evaluate(() => window.__nativeUi.calls.login)).at(-1), { provider: 'baidu' });
});

test('expiry produces one notification per state transition, with no repeats or automatic login on snapshots/network errors', async () => {
  await page.evaluate(() => window.__nativeUi.setConnection('baidu', 'login_required'));
  const toast = page.locator('.toast-host:popover-open');
  await expect(toast).toContainText('百度测试账号 登录失效，请重新登录');
  await toast.click();
  await page.evaluate(() => {
    window.__nativeUi.repeatState();
    window.__nativeUi.repeatState();
    window.__nativeUi.setWebError('Network timeout');
    window.__nativeUi.setConnection('quark', 'error');
    window.__nativeUi.repeatState();
  });
  await expect(toast).toHaveCount(0);
  await expect(page.locator('.sidebar-account.expired')).toHaveCount(1);
  assert.deepEqual(await page.evaluate(() => window.__nativeUi.calls.login), []);
  await page.evaluate(() => window.__nativeUi.setConnection('baidu', 'connected'));
  await nativeDirectory('/');
  await expect(toast).toHaveCount(0);
  await page.evaluate(() => window.__nativeUi.setConnection('baidu', 'login_required'));
  await expect(toast).toContainText('百度测试账号 登录失效，请重新登录');
  assert.deepEqual(await page.evaluate(() => window.__nativeUi.calls.login), []);
});

for (const provider of ['baidu', 'quark']) {
  test(`${provider}: create repeatedly at root, enter new folders, and use parent/root breadcrumbs`, async () => {
    if (provider === 'quark') await selectTools(provider);
    await createNativeFolder('新建 甲');
    await createNativeFolder('第二个_目录');
    await enterNative('新建 甲', '/新建 甲');
    await createNativeFolder('内部');
    await enterNative('内部', '/新建 甲/内部');
    await page.locator('.files-page .breadcrumbs').getByRole('button', { name: '新建 甲', exact: true }).click();
    await nativeDirectory('/新建 甲');
    await page.locator('.files-page .breadcrumbs').getByRole('button', { name: '全部文件', exact: true }).click();
    await nativeDirectory('/');
    await expect(page.locator('.files-page .file-name').filter({ hasText: '第二个_目录' })).toBeVisible();
    const calls = await page.evaluate(() => window.__nativeUi.calls);
    assert.equal(calls.create.length, 3);
    assert.ok(calls.create.slice(0, 2).every(call => call.directory.id === (provider === 'baidu' ? 'root' : '0') && call.directory.path === '/'));
    assert.equal(calls.create[2].directory.path, '/新建 甲');
    assert.deepEqual(calls.platform, []);
  });
}

test('new login returns from another tab to native files at root across separate success/close states', async () => {
  const dialog = await openLoginPicker();
  await dialog.getByRole('button', { name: '夸克网盘', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await page.locator('.side-nav').getByRole('button', { name: '分享仓库', exact: true }).click();
  await page.evaluate(() => window.__nativeUi.publishConnected('new-quark', 'quark'));
  await page.evaluate(() => window.__nativeUi.closeLogin());
  await nativeDirectory('/');
  const calls = await page.evaluate(() => window.__nativeUi.calls);
  assert.equal(calls.list.at(-1).accountId, 'new-quark');
  assert.equal(calls.list.at(-1).directory.id, '0');
  assert.deepEqual(calls.platform, []);
});

test('re-login of an already connected account resets its remembered nested folder and returns from jobs', async () => {
  await enterNative('项目', '/项目');
  await enterNative('归档', '/项目/归档');
  await page.locator('.side-nav').getByRole('button', { name: '账号管理', exact: true }).click();
  await page.evaluate(()=>window.panel.loginAccount('baidu','baidu'));
  await page.locator('.side-nav').getByRole('button', { name: '传输任务', exact: true }).click();
  await page.evaluate(() => window.__nativeUi.publishConnected('baidu', 'baidu'));
  await page.evaluate(() => window.__nativeUi.closeLogin());
  await nativeDirectory('/');
  assert.equal((await page.evaluate(() => window.__nativeUi.calls.list)).at(-1).directory.id, 'root');
});

test('cancelling login for a connected account preserves the current tab and remembered directory', async () => {
  await enterNative('项目', '/项目');
  await page.locator('.side-nav').getByRole('button', { name: '账号管理', exact: true }).click();
  await page.evaluate(()=>window.panel.loginAccount('baidu','baidu'));
  await page.locator('.side-nav').getByRole('button', { name: '分享仓库', exact: true }).click();
  await page.evaluate(() => window.__nativeUi.closeLogin());
  await expect(page.locator('.library-page')).toBeVisible();
  await page.locator('.side-nav').getByRole('button', { name: '全部文件', exact: true }).click();
  await nativeDirectory('/项目');
});

test('account management stays at the sidebar bottom before the first login', async () => {
  await page.evaluate(() => window.__nativeUi.clearAccounts());
  await expect(page.locator('.sidebar-management')).toBeVisible();
  await page.locator('.sidebar-management').click();
  await expect(page.locator('.accounts-page')).toBeVisible();
  await expect(page.locator('.account-card')).toHaveCount(0);
  await page.getByRole('button', { name: '登录网盘', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '登录网盘', exact: true });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '百度网盘', exact: true }).click();
  await page.evaluate(() => window.__nativeUi.publishConnected('first-baidu', 'baidu'));
  await page.evaluate(() => window.__nativeUi.closeLogin());
  await nativeDirectory('/');
});

test('first account login transitions from ConnectView to native root', async () => {
  await page.evaluate(() => window.__nativeUi.clearAccounts());
  await page.getByRole('button', { name: /登录百度网盘/ }).click();
  await page.evaluate(() => window.__nativeUi.publishConnected('first-baidu', 'baidu'));
  await page.evaluate(() => window.__nativeUi.closeLogin());
  await nativeDirectory('/');
  assert.equal((await page.evaluate(() => window.__nativeUi.calls.list)).at(-1).accountId, 'first-baidu');
});

test('nested Quark picker resolves unknown ancestors, browses root, creates repeatedly, and confirms the real target', async () => {
  await selectTools('quark');
  const dialog = await nestedMovePicker();
  await pickerDirectory(dialog, '/项目/归档');
  await dialog.locator('.picker-breadcrumbs').getByRole('button', { name: '项目', exact: true }).click();
  await pickerDirectory(dialog, '/项目');
  assert.deepEqual((await page.evaluate(() => window.__nativeUi.calls.list)).at(-1).directory, { id: 'q101', path: '/项目', name: '项目' });
  await dialog.locator('.picker-breadcrumbs').getByRole('button', { name: '全部文件', exact: true }).click();
  await pickerDirectory(dialog, '/');
  for (const name of ['接收目录', '另一个目录']) {
    await dialog.getByRole('textbox', { name: '新建文件夹', exact: true }).fill(name);
    await dialog.getByRole('button', { name: '创建文件夹', exact: true }).click();
    await expect(dialog.locator('.picker-folder-row').filter({ hasText: name })).toBeVisible();
  }
  await dialog.locator('.picker-folder-row').filter({ hasText: '接收目录' }).click();
  await pickerDirectory(dialog, '/接收目录');
  await dialog.getByRole('textbox', { name: '新建文件夹', exact: true }).fill('子目录');
  await dialog.getByRole('button', { name: '创建文件夹', exact: true }).click();
  await dialog.locator('.picker-folder-row').filter({ hasText: '子目录' }).click();
  await pickerDirectory(dialog, '/接收目录/子目录');
  await dialog.getByRole('button', { name: '移动到此处', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const calls = await page.evaluate(() => window.__nativeUi.calls);
  assert.deepEqual(calls.create.map(call => call.directory.path), ['/', '/', '/接收目录']);
  assert.equal(calls.move[0].target.path, '/接收目录/子目录');
  assert.equal(calls.move[0].target.id, 'q203');
  assert.deepEqual(calls.platform, []);
});

test('picker rejects incomplete/error listings and only accepts a successfully refreshed directory', async () => {
  const dialog = await nestedMovePicker({ path: '/项目/归档', complete: false });
  const confirm = dialog.getByRole('button', { name: '移动到此处', exact: true });
  await expect(dialog.getByRole('alert')).toContainText('目录列表不完整');
  await expect(confirm).toBeDisabled();
  await expect(dialog.getByRole('textbox', { name: '新建文件夹', exact: true })).toBeDisabled();
  await page.evaluate(() => window.__nativeUi.schedule({ path: '/项目/归档', error: '读取失败测试' }));
  await dialog.getByRole('button', { name: '重试', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('读取失败测试');
  await expect(confirm).toBeDisabled();
  assert.deepEqual(await page.evaluate(() => window.__nativeUi.calls.move), []);
  await dialog.getByRole('button', { name: '重试', exact: true }).click();
  await expect(confirm).toBeEnabled();
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
});

test('an incomplete ancestor lookup cannot enable picker confirmation', async () => {
  const dialog = await nestedMovePicker();
  await pickerDirectory(dialog, '/项目/归档');
  await page.evaluate(() => window.__nativeUi.schedule({ path: '/', complete: false }));
  await dialog.locator('.picker-breadcrumbs').getByRole('button', { name: '项目', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('目录列表不完整');
  await expect(dialog.getByRole('button', { name: '移动到此处', exact: true })).toBeDisabled();
  await dialog.locator('.picker-breadcrumbs').getByRole('button', { name: '全部文件', exact: true }).click();
  await pickerDirectory(dialog, '/');
});

for (const staleError of [false, true]) {
  test(`picker ignores a late ${staleError ? 'error' : 'listing'} after navigating back to root`, async () => {
    const dialog = await nestedMovePicker({ path: '/项目/归档', token: 'old-picker' });
    await expect(dialog.getByRole('button', { name: '移动到此处', exact: true })).toBeDisabled();
    await dialog.locator('.picker-breadcrumbs').getByRole('button', { name: '全部文件', exact: true }).click();
    await pickerDirectory(dialog, '/');
    await page.evaluate(error => window.__nativeUi.release('old-picker', error), staleError ? '过时读取错误' : undefined);
    await expect(dialog.locator('.picker-folder-row').filter({ hasText: '项目' })).toBeVisible();
    await expect(dialog.locator('.picker-folder-row').filter({ hasText: '旧子目录' })).toHaveCount(0);
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    await pickerDirectory(dialog, '/');
  });
}

test('native file navigation ignores a stale list after returning to root', async () => {
  await page.evaluate(() => window.__nativeUi.schedule({ path: '/项目', token: 'old-files' }));
  await page.locator('.files-page .file-name').filter({ hasText: '项目' }).click();
  await expect(page.locator('.files-page .breadcrumbs button').last()).toHaveAttribute('title', '/项目');
  await page.locator('.files-page .breadcrumbs').getByRole('button', { name: '全部文件', exact: true }).click();
  await nativeDirectory('/');
  await page.evaluate(() => window.__nativeUi.release('old-files'));
  await expect(page.locator('.files-page .file-name').filter({ hasText: '项目' })).toBeVisible();
  await expect(page.locator('.files-page .file-name').filter({ hasText: '归档' })).toHaveCount(0);
  await nativeDirectory('/');
});
