'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { after, afterEach, before, beforeEach, test } = require('node:test');
const { chromium } = require('playwright');
const { expect } = require('playwright/test');

// Only mount the assigned components with synthetic accounts and the shared CSS.
// The browser uses a temporary profile; App, Electron, providers and saved data never load.
const appRoot = path.resolve(__dirname, '..');
let temporary, server, browser, context, page, origin;
let errors = [];
let externalRequests = [];

function mountFixture({ createApp, h, reactive }, AccountsView, SideNav) {
  const updatedAt = '2026-01-01T00:00:00.000Z';
  const quota = { used: 80 * 1024 ** 3, total: 1024 ** 4, updatedAt };
  const state = reactive({
    activeAccountId: 'native-a', page: 'accounts', busy: false,
    pending: new Set(), openingWeb: undefined,
    jobCount: 3, failedCount: 2, shareCount: 7,
    accounts: [
      { id: 'native-a', provider: 'baidu', name: '平台昵称·月', connection: 'connected', quota },
      { id: 'native-expired', provider: 'quark', name: '过期平台账号', connection: 'login_required', quota: { ...quota, used: quota.total * 0.9 } },
      { id: 'native-unknown', provider: 'baidu', name: '很长的平台真实昵称'.repeat(12), connection: 'unknown' },
      { id: 'web-uc', provider: 'uc', name: 'UC平台昵称', connection: 'connected', quota },
      { id: 'web-xunlei', provider: 'xunlei', name: '迅雷平台昵称', connection: 'login_required', quota },
      { id: 'web-mobile', provider: 'mobile', name: '移动平台昵称'.repeat(12), connection: 'error' },
    ].map(account => ({ ...account, createdAt: updatedAt, updatedAt })),
  });
  const calls = [];
  function handlers(source, names) {
    return Object.fromEntries(names.map(name => [`on${name[0].toUpperCase()}${name.slice(1)}`, (...args) => {
      calls.push({ source, name, args: JSON.parse(JSON.stringify(args)) });
      if (name === 'select') state.activeAccountId = args[0];
      if (name === 'navigate') state.page = args[0];
    }]));
  }
  window.__accountCompact = { state, calls };
  createApp({ render() {
    const shared = { accounts: state.accounts,
      selectedId: state.activeAccountId, busy: state.busy };
    return h('div', { class: 'panel-app' }, [
      h('div', { class: 'top-bar' }, '组件检查'),
      h('div', { class: 'workspace-body' }, [
        h(SideNav, { ...shared, page: state.page, jobCount: state.jobCount,
          failedCount: state.failedCount, shareCount: state.shareCount,
          ...handlers('sidebar', ['navigate', 'select', 'selectWeb', 'web', 'login']) }),
        h('main', { class: 'workspace-main' }, h(AccountsView, {
          ...shared, pending: state.pending, openingWeb: state.openingWeb,
          ...handlers('cards', ['add', 'select', 'selectWeb', 'web', 'checkWeb', 'removeWeb', 'login', 'rename', 'check', 'platform', 'remove']),
        })),
      ]),
    ]);
  } }).mount('#app');
}

before(async () => {
  temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'account-compact-ui-'));
  const [{ createServer }, { default: vue }] = await Promise.all([import('vite'), import('@vitejs/plugin-vue')]);
  const fixture = 'virtual:account-compact-ui';
  server = await createServer({
    root: appRoot, configFile: false, cacheDir: path.join(temporary, 'vite-cache'), logLevel: 'error',
    plugins: [vue(), {
      name: 'account-compact-ui',
      resolveId(id) { if (id === fixture) return `\0${fixture}`; },
      load(id) {
        if (id !== `\0${fixture}`) return;
        return `import * as Vue from 'vue';
          import AccountsView from '/src/components/AccountsView.vue';
          import SideNav from '/src/components/SideNav.vue';
          import '/src/style.css';
          (${mountFixture.toString()})(Vue, AccountsView, SideNav);`;
      },
      configureServer(vite) {
        vite.middlewares.use(async (request, response, next) => {
          if (request.url !== '/__account-compact-ui') return next();
          const html = await vite.transformIndexHtml(request.url,
            `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body>
            <div id="app"></div><script type="module" src="/@id/${fixture}"></script></body></html>`);
          response.setHeader('Content-Type', 'text/html; charset=utf-8');
          response.end(html);
        });
      },
    }],
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false },
  });
  await server.listen();
  origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  const candidates = [chromium.executablePath(),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'];
  let executablePath;
  for (const candidate of candidates) {
    if (await fs.access(candidate).then(() => true, () => false)) { executablePath = candidate; break; }
  }
  assert.ok(executablePath, 'An installed Chromium browser is required for this focused fixture');
  browser = await chromium.launch({ executablePath, headless: true, timeout: 15000 });
}, { timeout: 30000 });

beforeEach(async () => {
  errors = [];
  externalRequests = [];
  context = await browser.newContext({ viewport: { width: 1320, height: 900 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    externalRequests.push(route.request().url());
    return route.abort();
  });
  page = await context.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`${origin}/__account-compact-ui`);
  await expect(page.locator('.account-card')).toHaveCount(6);
});

afterEach(async () => {
  try {
    assert.deepEqual(errors, [], 'No renderer errors');
    assert.deepEqual(externalRequests, [], 'No external requests');
  } finally { if (context) await context.close(); }
});

after(async () => {
  try { if (browser) await browser.close(); }
  finally {
    if (server) await server.close();
    if (temporary) await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, { timeout: 15000 });

const card = id => page.locator(`.account-card[data-account-id="${id}"]`);
const action = (id, name) => card(id).getByRole('button', { name, exact: true });
const calls = () => page.evaluate(() => window.__accountCompact.calls);
const clearCalls = () => page.evaluate(() => { window.__accountCompact.calls.length = 0; });
const selectId = id => page.evaluate(value => { window.__accountCompact.state.activeAccountId = value; }, id);

test('native blank and account name select the exact account, including expired accounts', async () => {
  for (const id of ['native-a', 'native-expired', 'native-unknown']) {
    await clearCalls();
    const name = await card(id).locator('h2').innerText();
    await expect(card(id).locator('.account-card-open')).toHaveAccessibleName(`切换账号：${name}`);
    await card(id).click({ position: { x: 6, y: 6 } });
    assert.deepEqual(await calls(), [{ source: 'cards', name: 'select', args: [id] }]);
    await expect(card(id)).toHaveClass(/current/);
    await expect(card(id).locator('.account-card-open')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.sidebar-account')).toHaveAttribute('data-account-id', id);
  }
  await clearCalls();
  const heading = await card('native-a').locator('h2').boundingBox();
  // The overlay intentionally receives pointer events above noninteractive copy.
  await page.mouse.click(heading.x + heading.width / 2, heading.y + heading.height / 2);
  assert.deepEqual(await calls(), [{ source: 'cards', name: 'select', args: ['native-a'] }]);
  await expect(action('native-a', '重新登录')).toHaveCount(0);
  await expect(action('native-expired', '重新登录')).toBeVisible();
  await expect(page.getByRole('button', { name: '重命名账号' })).toHaveCount(0);
  assert.doesNotMatch(await page.locator('.accounts-grid').innerText(), /已连接/);
});

test('all providers select through account IDs and use explicit platform and login actions', async () => {
  for (const provider of ['uc', 'xunlei', 'mobile']) {
    const id = `web-${provider}`;
    await clearCalls();
    await card(id).click({ position: { x: 6, y: 6 } });
    assert.deepEqual(await calls(), [{ source: 'cards', name: 'select', args: [id] }]);
    await expect(card(id)).toHaveClass(/current/);
    await expect(card(id).locator('.account-card-open')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.account-card.current')).toHaveCount(1);
    await expect(page.locator('.sidebar-account')).toHaveAttribute('data-account-id', id);
    await clearCalls();
    await action(id, '网页版').click();
    assert.deepEqual(await calls(), [{ source: 'cards', name: 'platform', args: [(await page.evaluate(() => window.__accountCompact.state.accounts)).find(account => account.id === id)] }]);
  }
  await expect(action('web-uc', '重新登录')).toHaveCount(0);
  await clearCalls();
  await action('web-xunlei', '重新登录').click();
  assert.deepEqual(await calls(), [{ source: 'cards', name: 'login', args: ['xunlei', 'web-xunlei'] }]);
});

test('every nested button emits only its own event with the original account or provider', async () => {
  const { accounts } = await page.evaluate(() => window.__accountCompact.state);
  for (const account of accounts) {
    const cases = [
      ['网页版', 'platform', [account]],
      ['检查状态', 'check', [account]],
      ['退出', 'remove', [account]],
    ];
    if (account.connection === 'login_required') cases.push(['重新登录', 'login', [account.provider, account.id]]);
    for (const [label, name, args] of cases) {
      await clearCalls();
      await action(account.id, label).locator('span').click();
      assert.deepEqual(await calls(), [{ source: 'cards', name, args }], `${account.id}: ${label}`);
      await expect(page.locator('.account-card.current')).toHaveAttribute('data-account-id', 'native-a');
    }
  }
  await clearCalls();
  await page.getByRole('button', { name: '登录网盘', exact: true }).click();
  assert.deepEqual(await calls(), [{ source: 'cards', name: 'add', args: [] }]);
});

test('sidebar shows one current account above management and selects without launching or logging in', async () => {
  const current = page.locator('.sidebar-account');
  const { accounts } = await page.evaluate(() => window.__accountCompact.state);
  for (const account of accounts) {
    await selectId(account.id);
    await expect(current).toHaveCount(1);
    await expect(current).toHaveAttribute('data-account-id', account.id);
    await expect(current).toHaveAccessibleName(`切换账号：${account.name}`);
    await expect(current.locator('.sidebar-account-name')).toHaveText(account.name);
    await expect(current.locator('.sidebar-provider-tag')).not.toBeEmpty();
    await expect(current).toHaveClass(/selected/);
    await expect(page.locator('.side-nav .lucide-arrow-up-right')).toHaveCount(0);
    await clearCalls();
    await current.click();
    assert.deepEqual(await calls(), [{ source: 'sidebar', name: 'select', args: [account.id] }]);
  }
});

test('sidebar offers only files, transfers, shared links and account management', async () => {
  const nav = page.locator('.side-nav');
  const pages = [['全部文件', 'files'], ['传输任务', 'jobs'], ['分享仓库', 'library'], ['账号管理', 'accounts']];
  await expect(nav.locator('.nav-scroll button')).toHaveCount(3);
  await expect(nav.locator('.nav-label')).toHaveText(pages.map(([label]) => label));
  for (const [label, target] of pages) {
    const button = nav.getByTitle(label, { exact: true });
    await button.click();
    assert.deepEqual((await calls()).at(-1), { source: 'sidebar', name: 'navigate', args: [target] });
    await expect(button).toHaveAttribute('aria-current', 'page');
  }
  await expect(page.locator('.nav-badge.active')).toHaveText('3');
  await page.evaluate(() => { window.__accountCompact.state.jobCount = 0; });
  await expect(page.locator('.nav-badge.danger')).toHaveText('2');
  await expect(page.locator('.nav-item').filter({ hasText: '分享仓库' }).locator('.nav-badge')).toHaveText('7');
});

test('sidebar falls back to the first unified account and handles no accounts', async () => {
  const current = page.locator('.sidebar-account');
  await selectId(undefined);
  await expect(current).toHaveAttribute('data-account-id', 'native-a');
  await page.evaluate(() => { window.__accountCompact.state.accounts = window.__accountCompact.state.accounts.slice(3); });
  await expect(current).toHaveAttribute('data-account-id', 'web-uc');
  await page.evaluate(() => { window.__accountCompact.state.accounts = []; });
  await expect(current).toHaveCount(0);
  await expect(page.locator('.sidebar-management')).toBeVisible();
});

test('busy and operation locks disable their controls while blank selection stays independent', async () => {
  await page.evaluate(() => {
    window.__accountCompact.state.pending = new Set(['platform:native-a', 'check:native-a', 'check:web-uc', 'platform:web-uc']);
    window.__accountCompact.state.openingWeb = 'uc';
  });
  await expect(action('native-a', '网页版')).toBeDisabled();
  await expect(action('native-a', '检查状态')).toBeDisabled();
  await expect(action('web-uc', '检查状态')).toBeDisabled();
  await expect(action('web-uc', '网页版')).toBeDisabled();
  await card('native-a').locator('.account-card-open').focus();
  await page.keyboard.press('Enter');
  await card('web-uc').locator('.account-card-open').focus();
  await page.keyboard.press('Space');
  assert.deepEqual(await calls(), [
    { source: 'cards', name: 'select', args: ['native-a'] },
    { source: 'cards', name: 'select', args: ['web-uc'] },
  ]);
  await page.evaluate(() => { window.__accountCompact.state.busy = true; });
  for (const button of await page.locator('.account-card button, .sidebar-account').all()) await expect(button).toBeDisabled();
});

for (const width of [960, 1320]) {
  test(`${width}px: equal compact cards, uniform controls, tight tracks and one bottom block fit without overflow`, async () => {
    await page.setViewportSize({ width, height: 900 });
    const metrics = await page.locator('.account-card').evaluateAll(elements => elements.map(element => {
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      const buttons = [...element.querySelectorAll('.account-card-actions button')].map(button => {
        const rect = button.getBoundingClientRect();
        const css = getComputedStyle(button);
        const icon = button.querySelector('svg');
        return { name: button.textContent.trim(), x: rect.x - box.x, y: rect.y - box.y,
          right: rect.right - box.x, height: rect.height,
          style: [css.backgroundColor, css.borderColor, css.color, css.fontSize, css.padding, css.borderRadius],
          icon: [icon.getAttribute('class'), icon.getAttribute('width'), icon.getAttribute('height')] };
      });
      const overflow = [...element.querySelectorAll('.account-card-heading, .account-provider-tag, .account-card-status, .account-quota, .account-card-actions button')]
        .filter(item => { const rect = item.getBoundingClientRect(); return rect.left < box.left || rect.right > box.right || rect.bottom > box.bottom; })
        .map(item => item.className);
      return { id: element.dataset.accountId, x: box.x, y: box.y, width: box.width, height: box.height,
        padding: parseFloat(style.padding), radius: parseFloat(style.borderRadius), buttons, overflow };
    }));
    assert.equal(metrics.length, 6);
    for (const item of metrics) {
      assert.ok(item.width <= 360 && item.width >= 300, JSON.stringify(item));
      assert.ok(item.height >= 135 && item.height <= 165, JSON.stringify(item));
      assert.equal(item.width, metrics[0].width, 'Equal native and web widths');
      assert.equal(item.height, metrics[0].height, 'Equal native and web heights');
      assert.ok(item.padding <= 12 && item.radius <= 8, 'Compact padding and corners');
      assert.deepEqual(item.overflow, [], item.id);
      assert.deepEqual(item.buttons.map(button => button.name), item.id.includes('expired') || item.id === 'web-xunlei'
        ? ['网页版', '检查状态', '重新登录', '退出'] : ['网页版', '检查状态', '退出']);
      for (const button of item.buttons) {
        assert.equal(button.height, 26);
        assert.equal(button.y, item.buttons[0].y, 'Every control shares a baseline');
        assert.equal(button.y, metrics[0].buttons[0].y, 'Rows align across cards');
        const reference = metrics.find(candidate => candidate.buttons.some(control => control.name === button.name))
          .buttons.find(control => control.name === button.name);
        assert.deepEqual(button.style, reference.style, `${button.name}: uniform native/web styling`);
        assert.deepEqual(button.icon, reference.icon, `${button.name}: uniform native/web icon`);
      }
      assert.ok(Math.abs(item.buttons.at(-1).right - (item.width - 13)) <= 1, 'Exit is aligned to the right');
    }
    const firstRow = metrics.filter(item => item.y === metrics[0].y);
    assert.equal(firstRow.length, width === 960 ? 2 : 3);
    for (let index = 1; index < firstRow.length; index++) {
      assert.equal(firstRow[index].x - firstRow[index - 1].x - firstRow[index - 1].width, 12, 'No unused fr gaps');
    }
    const dimensions = await page.evaluate(() => {
      const nodes = ['html', '.accounts-page', '.local-body', '.side-nav', '.sidebar-account'];
      const sizes = nodes.map(selector => { const node = document.querySelector(selector); return {
        selector, client: node.clientWidth, scroll: node.scrollWidth,
      }; });
      const current = document.querySelector('.sidebar-account').getBoundingClientRect();
      const management = document.querySelector('.sidebar-management').getBoundingClientRect();
      const nav = document.querySelector('.side-nav').getBoundingClientRect();
      const heading = document.querySelector('.sidebar-account-heading').getBoundingClientRect();
      const quota = document.querySelector('.sidebar-account-quota').getBoundingClientRect();
      return { sizes, currentBottom: current.bottom, managementTop: management.top,
        bottomGap: nav.bottom - management.bottom, headingBottom: heading.bottom, quotaTop: quota.top };
    });
    for (const size of dimensions.sizes) assert.ok(size.scroll <= size.client + 1, JSON.stringify(size));
    assert.ok(dimensions.managementTop - dimensions.currentBottom >= 0 && dimensions.managementTop - dimensions.currentBottom <= 12);
    assert.equal(dimensions.bottomGap, 12, 'Management stays at the bottom');
    assert.ok(dimensions.quotaTop >= dimensions.headingBottom, 'Quota sits below the current name and provider');
    await expect(card('native-a').locator('.quota-bar > span')).toBeVisible();
    await expect(card('native-expired').locator('.quota-bar > span')).toHaveClass(/high/);
    await expect(card('native-expired').locator('.quota-text')).toContainText('TB');
    await expect(card('web-xunlei').locator('.quota-bar > span')).toBeVisible();
    await expect(card('native-unknown').locator('.quota-text')).toHaveText('容量未知');
    await page.evaluate(() => {
      window.__accountCompact.state.accounts = window.__accountCompact.state.accounts.slice(0, 1);
    });
    await expect(page.locator('.account-card')).toHaveCount(1);
    assert.equal((await card('native-a').boundingBox()).width, metrics[0].width, 'A single card never stretches');
  });
}
