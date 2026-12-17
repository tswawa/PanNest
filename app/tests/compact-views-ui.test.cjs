'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { after, afterEach, before, beforeEach, test } = require('node:test');
const { _electron } = require('playwright');
const { expect } = require('playwright/test');

// Mount only the two current components in a shell with the real shared CSS.
// This never loads App.vue, main.cjs, a provider, a database, or a saved profile.
const appRoot = path.resolve(__dirname, '..');
let temporary;
let server;
let application;
let page;
let origin;
let rendererErrors = [];
let blockedRequests = [];

function mountFixture({ createApp, h, reactive }, LibraryView, JobsView) {
  const createdAt = '2026-01-01T08:00:00.000Z';
  const accounts = ['baidu', 'quark'].map(provider => ({
    id: provider, provider, name: `${provider === 'baidu' ? '百度' : '夸克'}测试账号`,
    connection: 'connected', createdAt, updatedAt: createdAt,
  }));
  accounts.push({ id: 'baidu-work', provider: 'baidu', name: '小林的工作资料',
    connection: 'connected', createdAt, updatedAt: createdAt });
  accounts.push(...[
    { id: 'web-uc', provider: 'uc', name: '云上小林' },
    { id: 'web-xunlei', provider: 'xunlei', name: '追风的月' },
    { id: 'web-mobile', provider: 'mobile', name: '移动资料号' },
  ].map(account => ({ ...account, connection: 'connected', createdAt, updatedAt: createdAt, features: { list: true, share: false, transfer: false, shareStats: false } })));
  const share = (id, provider, cardId, name, extra = {}) => ({
    id, provider, cardId, name, accountId: provider, remoteId: id, remoteShareId: id,
    path: `/项目/归档/${name}`, url: `https://example.invalid/secret-link-${id}`,
    code: `SECRET-CODE-${id}`, status: 'active', createdAt, ...extra,
  });
  const cards = [
    { id: 'merged', title: '项目资源合集', createdAt, updatedAt: createdAt, shares: [
      share('merged-z', 'baidu', 'merged', '项目说明与参考资料.zip', { expiresAt: '2035-01-01T00:00:00.000Z' }),
      share('merged-a', 'quark', 'merged', '项目资源合集补充文件.zip', { expiresAt: '2020-01-01T00:00:00.000Z' }),
    ] },
    { id: 'single', title: '单个报告.pdf', createdAt, updatedAt: createdAt,
      shares: [share('single-share', 'baidu', 'single', '单个报告.pdf')] },
    { id: 'orphan', title: '已退出账号的资源', createdAt, updatedAt: createdAt,
      shares: [share('orphan-share', 'quark', 'orphan', '历史资源.zip', { accountId: 'removed', status: 'revoked' })] },
  ];
  const job = (id, kind, status, extra = {}) => ({
    id, kind, status, accountId: 'baidu', provider: 'baidu', name: `${id}-资源文件.zip`,
    localPaths: [], target: { id: 'target', path: `/项目/${'很长的目标文件夹/'.repeat(12)}归档`, name: '归档' },
    options: { passwordMode: 'none', expireDays: 0, autoShare: true },
    progress: 0, size: 1024, transferred: 0, stageMessage: '', createdAt, updatedAt: createdAt, ...extra,
  });
  const longError = `上传未完成：${'连接中断，请检查目标目录。'.repeat(28)}\n完整错误末尾：FIXTURE-ERROR-END`;
  const jobs = [
    job('upload-known', 'upload', 'uploading', { progress: 42, transferred: 430, stageMessage: '正在上传文件' }),
    job('upload-unknown', 'upload', 'confirming', { accountId: 'baidu-work', stageMessage: '等待网盘报告上传进度' }),
    job('upload-queued', 'upload', 'queued', { provider: 'mobile', accountId: 'web-mobile' }),
    job('upload-failed', 'upload', 'failed', { progress: 23, transferred: 235, error: longError }),
    job('transfer-active', 'transfer', 'transferring', { provider: 'quark', accountId: 'quark', size: 0 }),
    job('transfer-cancelled', 'transfer', 'cancelled', { provider: 'quark', accountId: 'quark', size: 0 }),
    job('share-active', 'share', 'sharing', { provider: 'uc', accountId: 'web-uc', progress: 100, transferred: 1024 }),
    job('share-completed', 'share', 'completed', { progress: 100, shareId: 'merged-z', stageMessage: '分享已生成并保存到仓库' }),
    job('share-interrupted', 'share', 'interrupted', {
      stageMessage: 'Interrupted by application restart.', error: 'The previous run ended before this job completed.',
    }),
    job('share-unavailable', 'share', 'completed', { provider: 'xunlei', accountId: 'web-xunlei', shareId: 'removed-share' }),
  ];
  const recent = { batchId: 'batch-retry', createdAt: '2026-02-01T08:00:00.000Z' };
  const batchJobs = [
    job('old-cancelled', 'transfer', 'cancelled', { batchId: 'batch-old' }),
    job('new-completed', 'transfer', 'completed', { ...recent, accountId: 'quark', provider: 'quark' }),
    job('new-failed', 'transfer', 'failed', recent),
    job('new-interrupted', 'transfer', 'interrupted', recent),
  ];
  const state = reactive({
    view: 'library', accounts, cards, jobs, selectedIds: [], copiedIds: new Set(),
    pending: new Set(), busy: false, shareIds: new Set(['merged-z']),
    focusBatchId: undefined, canTransfer: undefined,
  });
  const calls = [];
  const record = name => (...args) => calls.push({ name, args: JSON.parse(JSON.stringify(args)) });
  const handlers = names => Object.fromEntries(names.map(name => [
    `on${name[0].toUpperCase()}${name.slice(1)}`, record(name),
  ]));
  window.__compactUi = { state, calls, longError, batchJobs };
  createApp({ render() {
    const view = state.view === 'library' ? h(LibraryView, {
      cards: state.cards, accounts: state.accounts, selectedIds: state.selectedIds,
      copiedIds: state.copiedIds, pending: state.pending, busy: state.busy,
      ...handlers(['preview', 'merge', 'mergeCards', 'split', 'export', 'exportCsv', 'checkShares', 'syncStats', 'batchReshare', 'transfer', 'rename', 'remove', 'reshare', 'locate']),
      'onUpdate:selectedIds': ids => { record('selection')(ids); state.selectedIds = ids; },
      onCopy: ids => { record('copy')(ids); state.copiedIds = new Set(ids); },
    }) : h(JobsView, {
      jobs: state.jobs, accounts: state.accounts, shareIds: state.shareIds, pending: state.pending,
      focusBatchId: state.focusBatchId, canTransfer: state.canTransfer,
      ...handlers(['refresh', 'stopAll', 'clear', 'retry', 'retryBatch', 'transfer', 'cancel', 'copy']),
    });
    return h('div', { class: 'panel-app' }, [
      h('div', { class: 'top-bar' }, '隔离组件检查'),
      h('div', { class: 'workspace-body' }, [
        h('aside', { class: 'side-nav' }), h('main', { class: 'workspace-main' }, view),
      ]),
    ]);
  } }).mount('#app');
}

before(async () => {
  temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'compact-views-ui-'));
  const { createServer } = await import('vite');
  const fixtureModule = 'virtual:compact-views-ui-fixture';
  server = await createServer({
    root: appRoot,
    configFile: path.join(appRoot, 'vite.config.ts'),
    cacheDir: path.join(temporary, 'vite-cache'),
    logLevel: 'error',
    plugins: [{
      name: 'compact-views-ui-fixture',
      resolveId(id) { if (id === fixtureModule) return `\0${fixtureModule}`; },
      load(id) {
        if (id !== `\0${fixtureModule}`) return;
        return `import * as Vue from 'vue';
          import LibraryView from '/src/components/LibraryView.vue';
          import JobsView from '/src/components/JobsView.vue';
          import '/src/style.css';
          (${mountFixture.toString()})(Vue, LibraryView, JobsView);`;
      },
      configureServer(vite) {
        vite.middlewares.use(async (request, response, next) => {
          if (request.url !== '/__compact-views-ui') return next();
          const html = await vite.transformIndexHtml(request.url,
            `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body>
            <div id="app"></div><script type="module" src="/@id/${fixtureModule}"></script></body></html>`);
          response.setHeader('Content-Type', 'text/html; charset=utf-8');
          response.end(html);
        });
      },
    }],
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
      const window = new BrowserWindow({ width: 1320, height: 900, show: false,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false,
          backgroundThrottling: false, partition: 'compact-views-ui-fixture' } });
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
}, { timeout: 40000 });

beforeEach(async () => {
  rendererErrors = [];
  blockedRequests = [];
  await page.setViewportSize({ width: 1320, height: 900 });
  await page.goto(`${origin}/__compact-views-ui`);
  await expect(page.locator('.share-card')).toHaveCount(3);
});

afterEach(async () => {
  assert.deepEqual(rendererErrors, [], 'Vue renderer errors');
  assert.deepEqual(blockedRequests, [], 'No external requests are permitted');
});

after(async () => {
  try {
    if (application) await application.close();
  } finally {
    if (server) await server.close();
    if (temporary) await fs.rm(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, { timeout: 20000 });

const card = id => page.locator(`.share-card[data-card-id="${id}"]`);
const row = id => page.locator(`.job-row[data-job-id="${id}"]`);
const member = id => page.locator(`.share-record[data-share-id="${id}"]`);
const accountFilter = id => page.getByRole('group', { name: '账号筛选', exact: true }).locator(`button[data-account-id="${id}"]`);
const calls = name => page.evaluate(value => window.__compactUi.calls.filter(call => call.name === value), name);

async function jobsView() {
  await page.evaluate(() => { window.__compactUi.state.view = 'jobs'; });
  await expect(page.locator('.job-row')).toHaveCount(10);
}

async function showBatch() {
  await page.evaluate(() => {
    const { state, batchJobs } = window.__compactUi;
    state.jobs.push(...batchJobs);
    state.focusBatchId = 'batch-retry';
    state.canTransfer = true;
    state.view = 'jobs';
  });
  await expect(page.locator('.job-row')).toHaveCount(3);
}

async function shareMenu(id) {
  const menu = member(id).locator('.share-menu');
  await menu.locator('summary').click();
  await expect(menu).toHaveAttribute('open', '');
  return menu;
}

async function cardMenu(id) {
  const menu = card(id).locator('.card-menu');
  await menu.locator('summary').click();
  await expect(menu).toHaveAttribute('open', '');
  return menu;
}

async function setPending(values) {
  await page.evaluate(ids => { window.__compactUi.state.pending = new Set(ids); }, values);
}

async function addScrollableCard() {
  await page.evaluate(() => {
    const { cards } = window.__compactUi.state;
    const [merged, single] = cards;
    cards.unshift({ ...merged, id: 'many', title: '项目归档与参考资料合集（完整版）',
      shares: [1, 2, 3, 4].map(n => ({
        ...merged.shares[(n - 1) % 2], cardId: 'many', id: `part-${n}`,
        name: `第${n}卷 · 项目归档与参考资料（含附录及补充文件）.zip`, expiresAt: undefined,
      })),
    });
    // Leave enough content below the first row to detect leaked wheel input.
    for (let i = 0; i < 16; i++) {
      const id = `extra-${i}`;
      cards.push({ ...single, id, title: `报告 ${i + 1}.pdf`, shares: [{ ...single.shares[0], id, cardId: id }] });
    }
  });
  await expect(card('many').locator('.share-record')).toHaveCount(4);
}

async function expectParts(...numbers) {
  await expect.poll(() => card('many').locator('.card-shares').evaluate(list => {
    const bounds = list.getBoundingClientRect();
    return [...list.querySelectorAll('.share-record')].flatMap(row => {
      const rect = row.getBoundingClientRect();
      if (rect.top >= bounds.bottom || rect.bottom <= bounds.top) return [];
      return rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1 ? [row.dataset.shareId] : ['clipped'];
    });
  }), { timeout: 10000 }).toEqual(numbers.map(n => `part-${n}`));
}

const cardPadding = { x: 64, y: 6 };

async function dragFromTo(from, to, whileOver) {
  const point = (locator, offset) => locator.evaluate((element, padding) => {
    const rect = element.getBoundingClientRect();
    const isCard = element.matches('.share-card');
    const x = rect.left + (isCard ? padding.x : rect.width / 2);
    const y = rect.top + (isCard ? padding.y : rect.height / 2);
    const hit = document.elementFromPoint(x, y);
    if (isCard && hit !== element) throw new Error('Expected blank card padding');
    if (!element.contains(hit)) throw new Error(`Obscured drag point: ${element.className}`);
    return { x, y };
  }, offset);
  const start = await point(from, cardPadding);
  const end = await point(to, { x: 160, y: 6 });
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  try {
    await page.mouse.move(end.x, end.y, { steps: 12 });
    await page.mouse.move(end.x + 2, end.y);
    await whileOver?.();
  } finally {
    await page.mouse.up();
  }
}

test('dragging blank space merges complete filtered cards target first, with only a local marker', async () => {
  await accountFilter('baidu').click();
  await expect(card('merged').locator('.card-count')).toContainText('1/2');
  await expect(card('single')).toHaveAttribute('title', /含筛选隐藏的分享/);
  await expect(card('merged')).toHaveCSS('cursor', 'grab');
  await card('merged').click({ position: cardPadding });
  assert.deepEqual(await page.evaluate(() => window.__compactUi.calls), []);
  await page.evaluate(() => {
    document.addEventListener('dragstart', ({ dataTransfer }) => {
      window.__compactUi.dragData = dataTransfer.types.map(type => [type, dataTransfer.getData(type)]);
    }, { once: true });
  });
  await dragFromTo(card('merged'), card('single'), async () => {
    await page.evaluate(() => {
      window.__compactUi.state.cards = JSON.parse(JSON.stringify(window.__compactUi.state.cards));
    });
    await expect(card('merged')).toHaveCSS('cursor', 'grabbing');
    await expect(card('single')).toHaveClass(/drop-target/);
    assert.deepEqual(await calls('mergeCards'), []);
  });
  assert.deepEqual(await page.evaluate(() => window.__compactUi.dragData), [['application/x-library-card', '1']]);
  assert.deepEqual(await page.evaluate(() => window.__compactUi.calls), [{ name: 'mergeCards', args: ['single', 'merged'] }]);
  await expect(page.locator('.dragging, .drop-target')).toHaveCount(0);
});

test('controls, self, outside and OS file drops do not trigger card actions', async () => {
  const source = card('merged');
  const target = card('single');
  await dragFromTo(source, source);
  await dragFromTo(source, page.locator('.view-heading'));
  await expect(page.locator('.dragging, .drop-target')).toHaveCount(0);
  for (const selector of ['.copy-all span', '.card-title input', '.card-title strong', '.share-name strong', '.card-menu summary']) {
    await dragFromTo(source.locator(selector).first(), target);
  }
  const menu = await cardMenu('merged');
  await dragFromTo(menu.getByRole('button', { name: '全部拆分' }), target);
  await target.evaluate(element => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['fixture'], 'fixture.txt'));
    for (const type of ['dragover', 'drop']) {
      element.dispatchEvent(new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true }));
    }
  });
  assert.deepEqual(await page.evaluate(() => window.__compactUi.calls), []);
  await expect(page.locator('.dragging, .drop-target')).toHaveCount(0);
});

test('split actions distinguish an entire group from one member, even while filtered', async () => {
  await expect(card('single').getByText('全部拆分')).toHaveCount(0);
  await expect(member('single-share').getByText('移出为独立卡片')).toHaveCount(0);
  await accountFilter('quark').click();
  const group = await cardMenu('merged');
  await group.getByRole('button', { name: '全部拆分' }).click();
  await expect(group).not.toHaveAttribute('open', '');
  const share = await shareMenu('merged-a');
  await share.getByRole('button', { name: '移出为独立卡片' }).click();
  await expect(share).not.toHaveAttribute('open', '');
  assert.deepEqual((await calls('split')).map(call => call.args), [['merged'], ['merged', ['merged-a']]]);
});

test('merge, split and busy lock both grouping menus, manual merge and in-flight drops', async () => {
  await page.getByRole('checkbox', { name: '全选', exact: true }).check();
  const merge = page.getByRole('button', { name: '合并卡片', exact: true });
  await expect(merge).toBeEnabled();
  await dragFromTo(card('single'), card('merged'), async () => {
    await expect(card('merged')).toHaveClass(/drop-target/);
    await setPending(['split']);
  });
  for (const lock of ['split', 'merge', 'busy']) {
    await setPending(lock === 'busy' ? [] : [lock]);
    if (lock === 'busy') await page.evaluate(() => { window.__compactUi.state.busy = true; });
    await expect(merge).toBeDisabled();
    await expect(card('single')).toHaveAttribute('draggable', 'false');
    await expect((await cardMenu('merged')).getByRole('button', { name: '全部拆分' })).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect((await shareMenu('merged-z')).getByRole('button', { name: '移出为独立卡片' })).toBeDisabled();
    await page.keyboard.press('Escape');
  }
  assert.deepEqual(await calls('mergeCards'), []);
  await expect(page.locator('.dragging, .drop-target')).toHaveCount(0);
});

test('a merged resource stays one card, hides all payloads, and copies original IDs in order', async () => {
  await expect(card('merged').locator('.share-record')).toHaveCount(2);
  await expect(card('merged').getByRole('button', { name: '复制全部', exact: true })).toHaveCount(1);
  await expect(page.locator('.share-payload')).toHaveCount(0);
  const html = await page.locator('.cards-grid').innerHTML();
  assert.doesNotMatch(html, /example\.invalid|SECRET-CODE-|secret-link-/);
  await card('merged').getByRole('button', { name: '复制全部', exact: true }).click();
  assert.deepEqual((await calls('copy')).at(-1).args, [['merged-z', 'merged-a']]);
  await expect(card('merged').getByRole('button', { name: '全部已复制', exact: true })).toBeVisible();
  await member('merged-a').getByRole('button', { name: '已复制', exact: true }).click();
  assert.deepEqual((await calls('copy')).at(-1).args, [['merged-a']]);
  await expect(member('merged-a').locator('.share-status')).toHaveText('已过期');
  await expect(member('merged-z').locator('.share-status')).toHaveAttribute('title', /2035/);
});

const thumbColor = list => list.evaluate(el => getComputedStyle(el, '::-webkit-scrollbar-thumb').backgroundColor);

for (const width of [1320, 960]) {
  test(`${width}px: multi-link wheel, thumb and track keep the header fixed and the last menu clickable`, async () => {
    await page.setViewportSize({ width, height: width === 960 ? 680 : 900 });
    await addScrollableCard();
    const group = card('many');
    const header = group.locator('.card-header');
    const body = page.locator('.library-page .local-body');
    const list = group.locator('.card-shares');
    await card('merged').hover();
    const original = await header.boundingBox();
    const row = await member('part-1').boundingBox();
    await expect(page.locator('.share-scroll')).toHaveCount(0);
    await expect(page.locator('.card-shares.scrollable')).toHaveCount(1);
    assert.equal(await thumbColor(list), 'rgba(0, 0, 0, 0)');
    await expectParts(1, 2);
    await member('part-1').hover();
    assert.equal(await thumbColor(list), 'rgb(255, 255, 255)');
    assert.deepEqual(await member('part-1').boundingBox(), row, 'Revealing the thumb must not shift content');
    const box = await list.boundingBox();
    const gutter = await list.evaluate(el => el.offsetWidth - el.clientWidth);
    assert.equal(gutter, 7);
    assert.ok(box.width - row.width > gutter && box.width - row.width <= 14, 'Slim gutter outside the rows');
    await page.mouse.wheel(0, 110);
    await expectParts(2, 3);
    if (width === 1320 && process.env.PANNEST_SCROLL_SCREENSHOT) {
      const png = await application.evaluate(async ({ BrowserWindow }, { x, y, width, height }) => {
        const image = await BrowserWindow.getAllWindows()[0].webContents.capturePage({
          x: Math.round(x) - 10, y: Math.round(y) - 10, width: Math.ceil(width) + 20, height: Math.ceil(height) + 20,
        });
        return image.toPNG().toString('base64');
      }, await group.boundingBox());
      assert.ok(png, 'Expected a synthetic hover screenshot');
      await fs.mkdir(path.resolve(appRoot, '../tmp'), { recursive: true });
      await fs.writeFile(path.resolve(appRoot, '../tmp/library-scroll.png'), png, 'base64');
    }

    // Halfway through four records, the native thumb is centered on its track.
    const x = box.x + box.width - gutter / 2;
    const bottom = box.y + box.height - 8;
    await group.evaluate(el => el.addEventListener('dragstart', () => window.__compactUi.calls.push({ name: 'dragstart' })));
    await page.mouse.move(x, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(x, bottom, { steps: 3 });
    await page.mouse.up();
    await expectParts(3, 4);
    await header.hover();
    await page.mouse.wheel(0, -110);
    await expectParts(2, 3);
    await group.hover({ position: cardPadding });
    await page.mouse.wheel(0, -110);
    await expectParts(1, 2);
    await page.mouse.move(0, 0);
    await list.focus();
    assert.equal(await thumbColor(list), 'rgb(255, 255, 255)');
    await page.keyboard.press('ArrowDown');
    await expectParts(2, 3);
    await page.mouse.move(x, bottom);
    await page.mouse.down();
    await page.mouse.up();
    await expectParts(3, 4);
    assert.deepEqual(await page.evaluate(() => window.__compactUi.calls), [], 'Scrolling must not drag or activate the card');
    assert.deepEqual(await header.boundingBox(), original, 'Header stays fixed');
    await expect(body).toHaveJSProperty('scrollTop', 0);
    await member('part-4').getByRole('checkbox').check();
    const menu = await shareMenu('part-4');
    await assertNoHorizontalOverflow('.library-page');
    await menu.getByRole('button', { name: '定位' }).click();
    assert.equal((await calls('locate')).at(-1).args[0].id, 'part-4');
    await (await shareMenu('part-4')).getByRole('button', { name: '移出为独立卡片' }).click();
    assert.deepEqual((await calls('split')).at(-1).args, ['many', ['part-4']]);
    await expectParts(3, 4);
    await expect(member('part-4').getByRole('checkbox')).toBeChecked();
    await expect(body).toHaveJSProperty('scrollTop', 0);
    await card('merged').hover();
    await page.mouse.wheel(0, 110);
    await expect.poll(() => body.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    await expectParts(3, 4);
  });
}

test('multi-link keyboard, stats snapshots and filtering retain selection and copy scopes', async () => {
  await addScrollableCard();
  const group = card('many');
  const list = group.locator('.card-shares');
  await page.mouse.move(0, 0);
  await group.locator('.card-menu summary').focus();
  await page.keyboard.press('Tab');
  await expect(list).toBeFocused();
  await page.keyboard.press('PageDown');
  await expectParts(2, 3);
  await page.keyboard.press('PageUp');
  await expectParts(1, 2);
  await page.keyboard.press('ArrowDown');
  await expectParts(2, 3);
  await member('part-3').getByRole('checkbox').check();
  await page.evaluate(() => {
    const { state } = window.__compactUi;
    state.cards = JSON.parse(JSON.stringify(state.cards));
    state.cards[0].shares[2].stats = { downloads: 123456, saves: 12345, views: 1234567 };
  });
  await expect(member('part-3').locator('.share-stats')).toContainText('浏览 1234567');
  await expectParts(2, 3);
  await member('part-3').locator('.copy-action').click();
  assert.deepEqual((await calls('copy')).at(-1).args, [['part-3']]);
  await accountFilter('baidu').click();
  await expectParts(1, 3);
  await expect(list).not.toHaveClass(/scrollable/);
  await expect(member('part-3').getByRole('checkbox')).toBeChecked();
  await group.locator('.card-title input').check();
  await page.getByRole('button', { name: '复制链接 (2)' }).click();
  assert.deepEqual((await calls('copy')).at(-1).args, [['part-3', 'part-1']]);
  await group.locator('.copy-all').click();
  assert.deepEqual((await calls('copy')).at(-1).args, [['part-1', 'part-2', 'part-3', 'part-4']]);
  await page.getByRole('searchbox').fill('第3卷');
  await expectParts(3);
  await expect(list).not.toHaveClass(/scrollable/);
  await page.getByRole('searchbox').fill('');
  await page.getByRole('button', { name: '全部', exact: true }).click();
  await expectParts(1, 2);
  await group.hover();
  await expect(list).toHaveClass(/scrollable/);
  assert.equal(await thumbColor(list), 'rgb(255, 255, 255)');
});

test('single cards keep direct copy and compact rows, with all secondary emits available', async () => {
  await expect(card('single').getByRole('button', { name: '复制全部', exact: true })).toHaveCount(0);
  assert.equal((await card('single').innerText()).split('单个报告.pdf').length - 1, 1, 'Do not repeat the title');
  const bounds = await card('single').boundingBox();
  const rowBounds = await member('single-share').boundingBox();
  assert.ok(bounds.height < 180, `Single card height: ${bounds.height}`);
  assert.ok(rowBounds.height <= 70, `Single member height: ${rowBounds.height}`);
  await page.evaluate(() => { window.__compactUi.state.cards.find(card => card.id === 'single').title = '重命名的报告'; });
  await expect(card('single').locator('.card-title strong')).toHaveText('重命名的报告');
  await expect(card('single').locator('.share-record-heading')).toHaveCount(0);
  await member('single-share').getByRole('button', { name: '复制', exact: true }).click();
  assert.deepEqual((await calls('copy')).at(-1).args, [['single-share']]);
  for (const [label, event] of [['纯链接', 'preview'], ['导出 TXT', 'export'], ['重新分享', 'reshare'], ['定位', 'locate']]) {
    const menu = await shareMenu('single-share');
    await menu.getByRole('button', { name: label, exact: true }).click();
    await expect(menu).not.toHaveAttribute('open', '');
    const argument = (await calls(event)).at(-1).args[0];
    if (event === 'preview' || event === 'export') assert.deepEqual(argument, ['single-share']);
    else assert.equal(argument.id, 'single-share');
  }
  for (const [label, event] of [['重命名卡片', 'rename'], ['删除记录', 'remove']]) {
    const menu = await cardMenu('single');
    await menu.getByRole('button', { name: label, exact: true }).click();
    assert.equal((await calls(event)).at(-1).args[0].id, 'single');
  }
  const orphanMenu = await shareMenu('orphan-share');
  await expect(orphanMenu.getByRole('button', { name: '重新分享', exact: true })).toHaveCount(0);
  await expect(orphanMenu.getByRole('button', { name: '定位', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(orphanMenu).not.toHaveAttribute('open', '');
});

test('share counters distinguish unknown from zero and update in place after a no-argument sync', async () => {
  const stats = member('single-share').locator('.share-stats');
  await expect(page.locator('.share-record .share-stats')).toHaveCount(4);
  await expect(stats).toBeVisible();
  await expect(stats.locator('span')).toHaveText(['下载 —', '转存 —']);
  await expect(stats).not.toHaveAttribute('title', /.+/);
  await card('single').getByRole('checkbox').check();
  const sync = page.getByRole('button', { name: '手动同步统计' });
  await expect(sync).toHaveAttribute('title', '手动同步统计');
  await sync.click();
  assert.deepEqual(await calls('syncStats'), [{ name: 'syncStats', args: [] }]);
  await setPending(['sync-stats']);
  await expect(sync).toBeDisabled();
  await page.evaluate(() => {
    const share = window.__compactUi.state.cards.find(card => card.id === 'single').shares[0];
    share.stats = { downloads: 0, views: 0, syncedAt: '2026-03-01T08:00:00.000Z' };
  });
  await setPending([]);
  await expect(sync).toBeEnabled();
  await expect(stats.locator('span')).toHaveText(['下载 0', '转存 —', '浏览 0']);
  await expect(stats).toHaveAttribute('title', /上次同步 2026.*\d{2}:\d{2}/);
  await page.evaluate(() => {
    const share = window.__compactUi.state.cards.find(card => card.id === 'single').shares[0];
    share.stats = { downloads: 25, saves: 0, syncedAt: '2027-01-02T08:00:00.000Z' };
  });
  await expect(stats.locator('span')).toHaveText(['下载 25', '转存 0']);
  await expect(stats).toHaveAttribute('title', /2027/);
  assert.doesNotMatch(await page.locator('.cards-grid').innerHTML(), /example\.invalid|SECRET-CODE-|secret-link-/);
});

test('library sorting totals visible members, ranks zero above unknown and restores newest first', async () => {
  await page.evaluate(() => {
    const [merged, single, orphan] = window.__compactUi.state.cards;
    single.createdAt = '2026-02-01T08:00:00.000Z';
    orphan.createdAt = '2026-03-01T08:00:00.000Z';
    const syncedAt = '2026-04-01T08:00:00.000Z';
    merged.shares[0].stats = { downloads: 4, saves: 0, syncedAt };
    merged.shares[1].stats = { downloads: 6, syncedAt };
    single.shares[0].stats = { downloads: 8, saves: 2, syncedAt };
  });
  const sort = page.getByRole('combobox', { name: '分享排序' });
  const order = () => page.locator('.share-card').evaluateAll(cards => cards.map(card => card.dataset.cardId));
  assert.deepEqual(await order(), ['orphan', 'single', 'merged']);
  await sort.selectOption({ label: '下载量' });
  assert.deepEqual(await order(), ['merged', 'single', 'orphan']);
  await accountFilter('baidu').click();
  assert.deepEqual(await order(), ['single', 'merged']);
  await page.getByRole('button', { name: '全部', exact: true }).click();
  await sort.selectOption({ label: '转存量' });
  assert.deepEqual(await order(), ['single', 'merged', 'orphan']);
  await sort.selectOption({ label: '最新' });
  assert.deepEqual(await order(), ['orphan', 'single', 'merged']);
});

test('selection, group filtering, CSV, merge, checks and expiry remain compatible', async () => {
  await card('merged').getByRole('checkbox', { name: '选择卡片 项目资源合集', exact: true }).check();
  const header = page.locator('.library-page .view-header');
  for (const [label, event] of [
    ['纯链接', 'preview'], ['合并卡片', 'merge'], ['导出 CSV', 'exportCsv'],
    ['导出 TXT', 'export'], ['检测有效性', 'checkShares'], ['批量补链 (2)', 'batchReshare'],
  ]) {
    await header.getByRole('button', { name: label, exact: true }).click();
    assert.deepEqual((await calls(event)).at(-1).args, [['merged-z', 'merged-a']]);
  }
  await accountFilter('quark').click();
  await expect(card('merged').locator('.share-record')).toHaveCount(1);
  await expect(card('merged').locator('.card-count')).toContainText('1/2');
  await card('merged').getByRole('button', { name: '复制全部', exact: true }).click();
  assert.deepEqual((await calls('copy')).at(-1).args, [['merged-z', 'merged-a']], 'Copy all always refers to the complete resource');
  const menu = await cardMenu('merged');
  await menu.getByRole('button', { name: '重命名卡片', exact: true }).click();
  assert.equal((await calls('rename')).at(-1).args[0].shares.length, 2, 'Card operations receive the original group');
  await page.getByRole('group', { name: '账号筛选', exact: true }).getByRole('button', { name: '全部', exact: true }).click();
  await page.getByRole('button', { name: /仅看失效/ }).click();
  await expect(page.locator('.share-record')).toHaveCount(2);
  await expect(member('merged-a')).toBeVisible();
  await expect(member('orphan-share')).toBeVisible();
  await page.getByRole('button', { name: /仅看失效/ }).click();
  await page.getByRole('searchbox', { name: '搜索分享', exact: true }).fill('单个报告');
  await expect(page.locator('.share-card')).toHaveCount(1);
  await expect(card('single')).toBeVisible();
  await page.getByRole('button', { name: '清空搜索', exact: true }).click();
  await page.getByRole('button', { name: '取消选择', exact: true }).click();
  await page.getByRole('checkbox', { name: '全选', exact: true }).check();
  assert.deepEqual((await calls('selection')).at(-1).args, [['merged-z', 'merged-a', 'single-share', 'orphan-share']]);
});

test('account filters show all five providers with real nicknames and separate account IDs', async () => {
  const filters = page.getByRole('group', { name: '账号筛选', exact: true });
  const options = await page.evaluate(() => {
    const { accounts } = window.__compactUi.state;
    return accounts.map(({ id, name, provider }) => ({ id, name, provider }));
  });
  const platforms = { baidu: '百度网盘', quark: '夸克网盘', uc: 'UC网盘', xunlei: '迅雷云盘', mobile: '中国移动云盘' };
  await expect(filters.getByRole('button')).toHaveCount(options.length + 1);
  for (const account of options) {
    await expect(accountFilter(account.id).locator('.account-filter-name')).toHaveText(account.name);
    await expect(accountFilter(account.id).locator('.account-platform')).toHaveText(platforms[account.provider]);
    await expect(accountFilter(account.id)).toBeVisible();
  }
  await page.evaluate(() => {
    const { state } = window.__compactUi;
    const original = state.cards.find(card => card.id === 'single');
    state.cards.push({ ...original, id: 'work', title: '工作账号报告.pdf', shares: [{
      ...original.shares[0], id: 'work-share', cardId: 'work', accountId: 'baidu-work', name: '工作账号报告.pdf',
    }] });
  });
  const visibleIds = () => page.locator('.share-record').evaluateAll(shares => shares.map(share => share.dataset.shareId));
  const count = page.locator('.view-heading .count-pill');
  await expect(count).toHaveText('5');
  await accountFilter('baidu').click();
  await expect(accountFilter('baidu')).toHaveAttribute('aria-pressed', 'true');
  assert.deepEqual(await visibleIds(), ['merged-z', 'single-share']);
  await expect(card('merged').locator('.card-count')).toHaveText('1/2 项分享');
  await accountFilter('baidu-work').click();
  assert.deepEqual(await visibleIds(), ['work-share']);
  await expect(member('work-share').locator('.share-account')).toHaveText('小林的工作资料');
  for (const id of ['web-uc', 'web-xunlei', 'web-mobile']) {
    await accountFilter(id).click();
    await expect(accountFilter(id)).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.share-card')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: '没有符合条件的分享', exact: true })).toBeVisible();
    await expect(count).toHaveText('5');
  }
  // Identical nicknames still identify separate accounts through their platform tags and IDs.
  await page.evaluate(() => { window.__compactUi.state.accounts.find(account => account.id === 'web-uc').name = window.__compactUi.state.accounts[0].name; });
  await expect(accountFilter('web-uc')).toHaveText(/百度测试账号\s*UC网盘/);
  await expect(accountFilter('baidu')).toHaveText(/百度测试账号\s*百度网盘/);
  await accountFilter('web-uc').click();
  await expect(page.locator('.share-card')).toHaveCount(0);
  await filters.getByRole('button', { name: '全部', exact: true }).click();
  assert.deepEqual(await visibleIds(), ['merged-z', 'merged-a', 'single-share', 'orphan-share', 'work-share']);
  await page.evaluate(() => { window.__compactUi.state.accounts = window.__compactUi.state.accounts.filter(account => !['uc', 'xunlei', 'mobile'].includes(account.provider)); });
  await expect(filters.getByRole('button')).toHaveCount(4);
  await expect(count).toHaveText('5');
  assert.deepEqual(await page.evaluate(() => window.__compactUi.calls), []);
});

test('unified UC, Xunlei and Mobile shares use real nicknames, compact cards and supported actions', async () => {
  await page.evaluate(() => {
    const state = window.__compactUi.state;
    const original = state.cards.find(card => card.id === 'single');
    for (const provider of ['uc', 'xunlei', 'mobile']) {
      const owner = state.accounts.find(account => account.provider === provider);
      state.cards.push({ ...original, id: `card-${provider}`, title: `${provider}分享`, shares: [{
        ...original.shares[0], id: `share-${provider}`, cardId: `card-${provider}`, accountId: owner.id, provider,
      }] });
    }
  });
  const platforms = { uc: 'UC网盘', xunlei: '迅雷云盘', mobile: '中国移动云盘' };
  for (const [provider, platform] of Object.entries(platforms)) {
    await accountFilter(`web-${provider}`).click();
    await expect(page.locator('.share-card')).toHaveCount(1);
    await expect(member(`share-${provider}`).locator('.provider-pill')).toHaveText(platform);
    assert.equal(Math.round((await card(`card-${provider}`).boundingBox()).width), 340);
    const menu = await shareMenu(`share-${provider}`);
    await expect(menu.getByRole('button', { name: '重新分享', exact: true })).toHaveCount(0);
    await expect(menu.getByRole('button', { name: '转存到其他账号', exact: true })).toHaveCount(0);
    await menu.getByRole('button', { name: '定位', exact: true }).click();
    assert.equal((await calls('locate')).at(-1).args[0].accountId, `web-${provider}`);
    await member(`share-${provider}`).getByRole('button', { name: '复制', exact: true }).click();
    assert.deepEqual((await calls('copy')).at(-1).args, [[`share-${provider}`]]);
  }
});

test('library account filtering limits selection and bulk copy to visible shares while explicit copy all keeps the whole card', async () => {
  const header = page.locator('.library-page .view-header');
  await accountFilter('baidu').click();
  await card('merged').getByRole('checkbox', { name: '选择卡片 项目资源合集', exact: true }).check();
  assert.deepEqual((await calls('selection')).at(-1).args, [['merged-z']]);
  await card('single').getByRole('checkbox').check();
  await header.getByRole('button', { name: '复制链接 (2)', exact: true }).click();
  assert.deepEqual((await calls('copy')).at(-1).args, [['merged-z', 'single-share']]);
  await accountFilter('quark').click();
  await expect(header.getByRole('button', { name: '复制链接 (0)', exact: true })).toBeDisabled();
  await card('merged').getByRole('checkbox', { name: '选择卡片 项目资源合集', exact: true }).check();
  await header.getByRole('button', { name: '复制链接 (1)', exact: true }).click();
  assert.deepEqual((await calls('copy')).at(-1).args, [['merged-a']]);
  await card('merged').getByRole('button', { name: '复制全部', exact: true }).click();
  assert.deepEqual((await calls('copy')).at(-1).args, [['merged-z', 'merged-a']]);
  await accountFilter('web-uc').click();
  await expect(header.getByRole('button', { name: '复制链接 (0)', exact: true })).toBeDisabled();
  assert.equal((await calls('copy')).length, 3);
});

test('library transfers only eligible visible IDs in display order from selection, card and share', async () => {
  const transfer = page.getByRole('button', { name: '批量转存', exact: true });
  const menuAction = menu => menu.getByRole('button', { name: '转存到其他账号', exact: true });
  await expect(transfer).toHaveCount(0);
  await card('single').getByRole('checkbox').check();
  await card('merged').getByRole('checkbox', { name: '选择卡片 项目资源合集' }).check();
  await transfer.click();
  assert.deepEqual((await calls('transfer')).at(-1).args, [['merged-z', 'single-share']]);
  await menuAction(await cardMenu('merged')).click();
  assert.deepEqual((await calls('transfer')).at(-1).args, [['merged-z']]);
  await menuAction(await shareMenu('single-share')).click();
  assert.deepEqual((await calls('transfer')).at(-1).args, [['single-share']]);
  await expect(menuAction(await shareMenu('merged-a'))).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(menuAction(await cardMenu('orphan'))).toBeDisabled();
  await page.keyboard.press('Escape');
  await page.getByRole('searchbox').fill('单个报告');
  await transfer.click();
  assert.deepEqual((await calls('transfer')).at(-1).args, [['single-share']]);
  await page.getByRole('searchbox').fill('');
  await page.getByRole('button', { name: /仅看失效/ }).click();
  await expect(transfer).toBeDisabled();
  await expect(menuAction(await cardMenu('merged'))).toBeDisabled();
  assert.deepEqual(await calls('copy'), []);
});

test('library pending and busy states preserve operation guards', async () => {
  await setPending(['copy', 'export', 'check-shares', 'merge', 'export-csv', 'batch-reshare']);
  await expect(card('merged').getByRole('button', { name: '复制全部', exact: true })).toBeDisabled();
  await expect(member('single-share').getByRole('button', { name: '复制', exact: true })).toBeDisabled();
  const menu = await shareMenu('single-share');
  await expect(menu.getByRole('button', { name: '导出 TXT', exact: true })).toBeDisabled();
  await page.evaluate(() => { window.__compactUi.state.busy = true; });
  await expect(menu.getByRole('button', { name: '纯链接', exact: true })).toBeDisabled();
  await expect(menu.getByRole('button', { name: '转存到其他账号', exact: true })).toBeDisabled();
  await expect(menu.getByRole('button', { name: '重新分享', exact: true })).toBeDisabled();
  await expect(menu.getByRole('button', { name: '定位', exact: true })).toBeDisabled();
  const menu2 = await cardMenu('single');
  await expect(menu2.getByRole('button', { name: '重命名卡片', exact: true })).toBeDisabled();
  await expect(menu2.getByRole('button', { name: '删除记录', exact: true })).toBeDisabled();
});

test('job provider filter groups accounts and composes with category and status counts', async () => {
  await jobsView();
  const provider = page.getByRole('combobox', { name: '网盘筛选' });
  const categories = page.getByRole('group', { name: '任务类别' });
  const statuses = page.getByRole('group', { name: '任务筛选' });
  const ids = () => page.locator('.job-row').evaluateAll(rows => rows.map(row => row.dataset.jobId));
  await expect(provider.locator('option')).toHaveText(['全部网盘', '百度网盘', '夸克网盘', 'UC网盘', '迅雷云盘', '中国移动云盘']);
  await provider.hover();
  await statuses.getByRole('button', { name: '异常' }).focus();
  await page.keyboard.press('Tab');
  await expect(provider).toBeFocused();
  for (const [key, expected] of Object.entries({
    uc: ['share-active'], xunlei: ['share-unavailable'], mobile: ['upload-queued'],
    quark: ['transfer-active', 'transfer-cancelled'],
    baidu: ['upload-known', 'upload-unknown', 'upload-failed', 'share-completed', 'share-interrupted'],
  })) {
    await provider.selectOption(key);
    assert.deepEqual(await ids(), expected);
  }
  await expect(row('upload-unknown').locator('.job-account')).toHaveText('小林的工作资料');
  await expect(categories.locator('.category-count')).toHaveText(['5', '3', '0', '2']);
  await expect(statuses.locator('.tab-count')).toHaveText(['2', '1', '2']);
  await categories.getByRole('button', { name: '上传' }).click();
  await statuses.getByRole('button', { name: '异常' }).click();
  assert.deepEqual(await ids(), ['upload-failed']);
  await provider.selectOption('quark');
  await expect(page.getByText('没有符合条件的任务')).toBeVisible();
  await categories.getByRole('button', { name: '转存' }).click();
  assert.deepEqual(await ids(), ['transfer-cancelled']);
  await provider.selectOption('all');
  await categories.getByRole('button', { name: '全部' }).click();
  await expect(page.locator('.job-row')).toHaveCount(3);
});

test('job stop all immediately emits only visible active IDs including queued jobs across kinds', async () => {
  await jobsView();
  const stop = page.getByRole('button', { name: '全部停止', exact: true });
  const statuses = page.getByRole('group', { name: '任务筛选' });
  await expect(stop).toHaveAttribute('title', /当前筛选.*5.*排队/);
  await stop.click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  assert.deepEqual(await calls('stopAll'), [{ name: 'stopAll', args: [[
    'upload-known', 'upload-unknown', 'upload-queued', 'transfer-active', 'share-active',
  ]] }]);
  assert.deepEqual(await calls('cancel'), []);

  await page.evaluate(() => {
    for (const job of window.__compactUi.state.jobs) {
      if (['upload-known', 'upload-queued', 'transfer-active'].includes(job.id)) job.batchId = 'mixed';
    }
  });
  await page.getByRole('combobox', { name: '批次筛选' }).selectOption('mixed');
  await page.getByRole('group', { name: '任务类别' }).getByRole('button', { name: '上传' }).click();
  await statuses.getByRole('button', { name: '进行中' }).click();
  await expect(stop).toHaveAttribute('title', /当前筛选.*2/);
  await stop.click();
  assert.deepEqual((await calls('stopAll')).at(-1).args, [['upload-known', 'upload-queued']]);
  await page.getByRole('combobox', { name: '网盘筛选' }).selectOption('mobile');
  await stop.click();
  assert.deepEqual((await calls('stopAll')).at(-1).args, [['upload-queued']]);
  await statuses.getByRole('button', { name: '已完成' }).click();
  await expect(stop).toBeDisabled();
});

test('job clear confirms a frozen list of ended records, focuses cancel and respects Escape', async () => {
  await jobsView();
  const clear = page.getByRole('button', { name: '清除记录', exact: true });
  const dialog = page.getByRole('dialog', { name: '清除记录' });
  const confirm = dialog.getByRole('button', { name: '确认清除' });
  await expect(clear).toHaveAttribute('title', /当前筛选.*5.*已结束/);
  await clear.click();
  await expect(dialog).toContainText('5 条');
  await expect(dialog).toContainText('不会删除文件或分享');
  await expect(dialog.getByRole('button', { name: '取消' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(clear).toBeFocused();
  assert.deepEqual(await calls('clear'), []);

  await clear.click();
  await page.evaluate(() => {
    window.__compactUi.state.jobs.find(job => job.id === 'upload-known').status = 'completed';
  });
  await expect(dialog).toContainText('5 条');
  assert.deepEqual(await calls('clear'), []);
  await confirm.click();
  await expect(dialog).toHaveCount(0);
  assert.deepEqual(await calls('clear'), [{ name: 'clear', args: [[
    'upload-failed', 'transfer-cancelled', 'share-completed', 'share-interrupted', 'share-unavailable',
  ]] }]);
  await expect(clear).toHaveAttribute('title', /当前筛选.*6/);
});

test('job provider and batch intersection scopes clear, survives empty results and guards batch retry', async () => {
  await showBatch();
  const provider = page.getByRole('combobox', { name: '网盘筛选' });
  const batch = page.getByRole('combobox', { name: '批次筛选' });
  const retry = page.getByRole('button', { name: '重试失败项' });
  const clear = page.getByRole('button', { name: '清除记录' });
  await provider.selectOption('quark');
  await expect(page.locator('.batch-summary')).toHaveText('已完成 1/1 · 失败 0 · 1 个账号');
  await expect(retry).toHaveCount(0);
  await expect(clear).toHaveAttribute('title', /当前筛选.*1/);
  await clear.click();
  await page.getByRole('button', { name: '确认清除' }).click();
  assert.deepEqual((await calls('clear')).at(-1).args, [['new-completed']]);
  await batch.selectOption('batch-old');
  await expect(batch).toHaveValue('batch-old');
  await expect(page.getByText('没有符合条件的任务')).toBeVisible();
  await expect(clear).toBeDisabled();
  await expect(page.locator('.category-count')).toHaveText(['0', '0', '0', '0']);
  await batch.selectOption('batch-retry');
  await provider.selectOption('baidu');
  await expect(page.locator('.batch-summary')).toHaveText('已完成 0/2 · 失败 2 · 1 个账号');
  await expect(retry).toBeEnabled();
  await page.evaluate(() => {
    const interrupted = window.__compactUi.state.jobs.find(job => job.id === 'new-interrupted');
    Object.assign(interrupted, { provider: 'quark', accountId: 'quark' });
  });
  await expect(page.locator('.batch-summary')).toHaveText('已完成 0/1 · 失败 1 · 1 个账号');
  await expect(retry).toBeDisabled();
  await expect(retry).toHaveAttribute('title', /全部网盘/);
  await expect(clear).toBeEnabled();
  await row('new-failed').getByRole('button', { name: '重试' }).click();
  assert.equal((await calls('retry')).at(-1).args[0].id, 'new-failed');
  assert.deepEqual(await calls('retryBatch'), []);
  await provider.selectOption('all');
  await expect(retry).toBeEnabled();
  await expect(clear).toBeEnabled();
  await provider.selectOption('uc');
  await page.evaluate(() => { window.__compactUi.state.focusBatchId = 'batch-old'; });
  await expect(provider).toHaveValue('all');
  await expect(row('old-cancelled')).toBeVisible();
});

test('job clear respects category and status and releases a batch only when its last job disappears', async () => {
  await showBatch();
  const batch = page.getByRole('combobox', { name: '批次筛选' });
  await page.evaluate(() => {
    window.__compactUi.state.jobs.find(job => job.id === 'new-interrupted').kind = 'upload';
  });
  await page.getByRole('group', { name: '任务类别' }).getByRole('button', { name: '转存' }).click();
  await page.getByRole('group', { name: '任务筛选' }).getByRole('button', { name: '异常' }).click();
  await page.getByRole('button', { name: '清除记录' }).click();
  await page.getByRole('button', { name: '确认清除' }).click();
  assert.deepEqual((await calls('clear')).at(-1).args, [['new-failed']]);
  await page.evaluate(() => {
    const { state } = window.__compactUi;
    state.jobs = state.jobs.filter(job => job.id !== 'new-failed');
  });
  await expect(batch).toHaveValue('batch-retry');
  await expect(page.getByRole('button', { name: '清除记录' })).toBeDisabled();
  await page.evaluate(() => {
    const { state } = window.__compactUi;
    state.jobs = state.jobs.filter(job => job.batchId !== 'batch-retry');
  });
  await expect(batch).toHaveValue('');
  await page.evaluate(() => {
    const { state, batchJobs } = window.__compactUi;
    state.jobs.push(batchJobs.find(job => job.id === 'new-failed'));
  });
  await expect(batch).toHaveValue('');
});

test('job rows keep active stages and skips but omit repeated completion messages', async () => {
  await jobsView();
  await page.evaluate(() => {
    const { jobs } = window.__compactUi.state;
    const upload = { ...jobs[0], status: 'completed', progress: 100, transferred: 1024 };
    jobs.unshift(
      { ...upload, id: 'skip', name: '项目资料.zip', stageMessage: '目标目录已有同名项目，已按策略跳过上传' },
      { ...upload, id: 'done', name: '归档.zip', stageMessage: '远端上传已确认；自动分享已关闭' },
      { ...upload, id: 'saved', kind: 'transfer', name: '报告.pdf', stageMessage: '转存完成；自动分享已关闭' },
    );
  });
  await page.getByRole('combobox', { name: '网盘筛选' }).selectOption('baidu');
  for (const id of ['share-completed', 'done', 'saved']) {
    await expect(row(id).locator('.job-status-pill')).toHaveText('已完成');
    await expect(row(id).locator('.job-stage')).toHaveCount(0);
  }
  assert.doesNotMatch(await page.locator('.jobs-list').innerText(), /分享已生成并保存到仓库|自动分享已关闭/);
  await expect(row('skip').locator('.job-stage')).toContainText('跳过上传');
  await expect(row('upload-unknown').locator('.job-stage')).toHaveText('等待网盘报告上传进度');
  await expect(row('done').getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100');
  await expect(row('share-completed').getByRole('button', { name: '复制链接' })).toBeVisible();
  if (process.env.PANNEST_JOBS_SCREENSHOT) {
    await page.screenshot({
      clip: await page.locator('.jobs-page').boundingBox(), timeout: 15000,
      path: path.resolve(appRoot, '../tmp/jobs-compact.png'),
    });
  }
});

test('job category and status filters compose, including failed, interrupted and cancelled labels', async () => {
  await jobsView();
  await expect(page.getByRole('button', { name: '批量转存' })).toHaveCount(0);
  await expect(page.getByRole('combobox', { name: '批次筛选' })).toHaveCount(0);
  const categories = page.getByRole('group', { name: '任务类别', exact: true });
  const statuses = page.getByRole('group', { name: '任务筛选', exact: true });
  await categories.getByRole('button', { name: '上传', exact: true }).click();
  await expect(page.locator('.job-row')).toHaveCount(4);
  await statuses.getByRole('button', { name: '进行中', exact: true }).click();
  await expect(page.locator('.job-row')).toHaveCount(3);
  await statuses.getByRole('button', { name: '异常', exact: true }).click();
  await expect(page.locator('.job-row')).toHaveCount(1);
  await expect(row('upload-failed').locator('.job-status-pill')).toHaveText('失败');
  await categories.getByRole('button', { name: '转存', exact: true }).click();
  await expect(page.locator('.job-row')).toHaveCount(1);
  await expect(row('transfer-cancelled').locator('.job-status-pill')).toHaveText('已取消');
  await categories.getByRole('button', { name: '分享', exact: true }).click();
  await expect(page.locator('.job-row')).toHaveCount(1);
  await expect(row('share-interrupted').locator('.job-status-pill')).toHaveText('已中断');
  await statuses.getByRole('button', { name: '已完成', exact: true }).click();
  await expect(page.locator('.job-row')).toHaveCount(2);
  await categories.getByRole('button', { name: '上传', exact: true }).click();
  await expect(page.getByText('没有符合条件的任务', { exact: true })).toBeVisible();
  await categories.getByRole('button', { name: '全部', exact: true }).click();
  await statuses.getByRole('button', { name: '全部', exact: true }).click();
  await expect(page.locator('.job-row')).toHaveCount(10);
});

test('batch focus, filters, summary and retry follow the selected batch, not subsequent job refreshes', async () => {
  await showBatch();
  const selector = page.getByRole('combobox', { name: '批次筛选' });
  const retry = page.getByRole('button', { name: '重试失败项', exact: true });
  await page.getByRole('button', { name: '批量转存', exact: true }).click();
  assert.deepEqual((await calls('transfer')).at(-1).args, []);
  await expect(selector).toHaveValue('batch-retry');
  await expect(selector.locator('option')).toHaveText(['全部批次', /2026.*\d{2}:\d{2} · 3 项/, /2026.*\d{2}:\d{2} · 1 项/]);
  await expect(page.locator('.batch-summary')).toHaveText('已完成 1/3 · 失败 2 · 2 个账号');
  const categories = page.getByRole('group', { name: '任务类别' });
  await expect(categories.getByRole('button', { name: '转存' })).toContainText('3');
  await categories.getByRole('button', { name: '转存' }).click();
  await page.getByRole('group', { name: '任务筛选' }).getByRole('button', { name: '异常' }).click();
  await expect(page.locator('.job-row')).toHaveCount(2);
  await expect(row('new-failed')).toBeVisible();
  await expect(row('new-interrupted')).toBeVisible();
  await setPending(['retry-batch']);
  await expect(retry).toBeDisabled();
  await setPending([]);
  await retry.click();
  assert.deepEqual((await calls('retryBatch')).at(-1).args, ['batch-retry']);
  await page.evaluate(() => { window.__compactUi.state.focusBatchId = 'batch-old'; });
  await expect(selector).toHaveValue('batch-old');
  await expect(row('old-cancelled')).toBeVisible();
  await expect(page.locator('.batch-summary')).toHaveText('已完成 0/1 · 失败 0 · 1 个账号');
  await expect(retry).toHaveCount(0);
  await page.getByRole('button', { name: '清除批次筛选' }).click();
  await page.evaluate(() => { window.__compactUi.state.jobs = [...window.__compactUi.state.jobs]; });
  await expect(selector).toHaveValue('');
  await expect(page.locator('.job-row')).toHaveCount(14);
  await expect(retry).toHaveCount(0);
  await selector.selectOption('batch-retry');
  await expect(page.locator('.job-row')).toHaveCount(3);
  await retry.click();
  assert.deepEqual((await calls('retryBatch')).map(call => call.args), [['batch-retry'], ['batch-retry']]);
});

test('job errors stay concise until expanded; actions emit exact jobs and existing share IDs', async () => {
  await jobsView();
  const failed = row('upload-failed');
  const error = failed.locator('.job-error');
  await expect(error).not.toHaveAttribute('open', '');
  await expect(error.locator('.job-error-detail')).not.toBeVisible();
  assert.ok((await failed.boundingBox()).height <= 116, 'A long error must not inflate the default row');
  const summary = error.locator('summary');
  await expect(summary).toHaveAttribute('title', /FIXTURE-ERROR-END$/);
  await summary.click();
  await expect(error.locator('.job-error-detail')).toHaveText(await page.evaluate(() => window.__compactUi.longError));
  await summary.click();
  for (const id of ['upload-failed', 'share-interrupted', 'transfer-cancelled']) {
    await row(id).getByRole('button', { name: '重试', exact: true }).click();
    const emitted = (await calls('retry')).at(-1).args[0];
    assert.deepEqual(emitted, await page.evaluate(value => JSON.parse(JSON.stringify(window.__compactUi.state.jobs.find(job => job.id === value))), id));
  }
  await row('upload-known').getByRole('button', { name: '取消', exact: true }).click();
  assert.equal((await calls('cancel')).at(-1).args[0].id, 'upload-known');
  await row('share-completed').getByRole('button', { name: '复制链接', exact: true }).click();
  assert.deepEqual((await calls('copy')).at(-1).args, [['merged-z']]);
  await expect(row('share-unavailable').getByRole('button', { name: '复制链接', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '刷新任务', exact: true }).click();
  assert.deepEqual((await calls('refresh')).at(-1).args, []);
  await expect(row('share-interrupted').locator('.error-summary')).toHaveText('应用重启前任务尚未完成，可点击重试继续核对');
});

test('only known upload percentages are shown; active share and unknown transfer progress is indeterminate', async () => {
  await jobsView();
  await expect(row('upload-known').getByRole('progressbar')).toHaveAttribute('aria-valuenow', '42');
  await expect(row('upload-known').locator('.progress-percent')).toHaveText('42%');
  await expect(row('upload-queued').getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0');
  for (const id of ['upload-unknown', 'share-active', 'transfer-active']) {
    await expect(row(id).getByRole('progressbar')).not.toHaveAttribute('aria-valuenow');
    await expect(row(id).locator('.progress-track')).toHaveClass(/indeterminate/);
    await expect(row(id).locator('.progress-percent')).toHaveCount(0);
  }
  await expect(row('transfer-active').locator('.job-size > span').first()).toHaveText('—');
  await expect(page.getByRole('button', { name: /暂停|恢复/ })).toHaveCount(0);
  assert.doesNotMatch(await page.locator('.jobs-page').innerText(), /剩余.*(?:秒|分钟)|MB\/s/);
});

test('job pending states guard row actions, stop and clear independently', async () => {
  await jobsView();
  const stop = page.getByRole('button', { name: '全部停止', exact: true });
  const clear = page.getByRole('button', { name: '清除记录', exact: true });
  await setPending(['job:upload-known', 'job:upload-failed', 'copy', 'clear-jobs', 'state']);
  await expect(row('upload-known').getByRole('button', { name: '取消', exact: true })).toBeDisabled();
  await expect(row('upload-failed').getByRole('button', { name: '重试', exact: true })).toBeDisabled();
  await expect(row('share-completed').getByRole('button', { name: '复制链接', exact: true })).toBeDisabled();
  await expect(clear).toBeDisabled();
  await expect(stop).toBeEnabled();
  await expect(page.getByRole('button', { name: '刷新任务', exact: true })).toBeDisabled();
  await setPending(['stop-jobs']);
  await expect(stop).toBeDisabled();
  await expect(clear).toBeEnabled();
  await setPending([]);
  await page.evaluate(() => { window.__compactUi.state.jobs = window.__compactUi.state.jobs.filter(job => ['queued', 'uploading', 'confirming', 'transferring', 'sharing'].includes(job.status)); });
  await expect(clear).toBeDisabled();
  await expect(stop).toBeEnabled();
});

async function assertNoHorizontalOverflow(selector) {
  const dimensions = await page.locator(selector).evaluate(element => {
    const boundary = element.getBoundingClientRect();
    const overflowing = [...element.querySelectorAll('.view-header-actions > button, .account-filters, .account-filters > button, .jobs-page .count-pill, .job-category-tabs > button, .job-status-filters > button, .batch-filter > *, .share-card, .share-record, .job-row, .job-actions, .job-error-detail, .secondary-actions')]
      .filter(item => item.checkVisibility())
      .filter(item => { const rect = item.getBoundingClientRect(); return rect.left < boundary.left - 1 || rect.right > boundary.right + 1; })
      .map(item => item.className);
    return {
      page: { client: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth },
      component: { client: element.clientWidth, scroll: element.scrollWidth },
      body: { client: element.querySelector('.local-body').clientWidth, scroll: element.querySelector('.local-body').scrollWidth },
      overflowing,
    };
  });
  assert.ok(dimensions.page.scroll <= dimensions.page.client + 1, JSON.stringify(dimensions));
  assert.ok(dimensions.component.scroll <= dimensions.component.client + 1, JSON.stringify(dimensions));
  assert.ok(dimensions.body.scroll <= dimensions.body.client + 1, JSON.stringify(dimensions));
  assert.deepEqual(dimensions.overflowing, [], JSON.stringify(dimensions));
}

for (const width of [1320, 960]) {
  test(`${width}px: library cards use compact fixed columns and uniform gaps in the real sidebar shell`, async () => {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(() => {
      const share = window.__compactUi.state.cards.find(card => card.id === 'single').shares[0];
      share.stats = { downloads: 123456, saves: 12345, views: 1234567, syncedAt: share.createdAt };
    });
    await expect(member('single-share').locator('.share-stats')).toContainText('浏览 1234567');
    assert.ok((await member('single-share').boundingBox()).height <= 80, 'Large counters wrap into a compact readable row');
    await assertNoHorizontalOverflow('.library-page');
    const mergedBounds = await card('merged').boundingBox();
    const singleBounds = await card('single').boundingBox();
    const orphanBounds = await card('orphan').boundingBox();
    const grid = await page.locator('.cards-grid').evaluate(element => {
      const style = getComputedStyle(element);
      return { columns: style.gridTemplateColumns.split(' ').map(parseFloat), columnGap: parseFloat(style.columnGap),
        rowGap: parseFloat(style.rowGap), justify: style.justifyContent, left: element.getBoundingClientRect().left };
    });
    assert.equal(grid.columns.length, width === 1320 ? 3 : 2, JSON.stringify(grid));
    assert.ok(grid.columns.every(size => size >= 330 && size <= 360), JSON.stringify(grid));
    assert.equal(grid.columnGap, 12);
    assert.equal(grid.rowGap, 12);
    assert.equal(grid.justify, 'start');
    assert.ok(Math.abs(mergedBounds.x - grid.left) < 1, 'Cards start at the left edge of the body');
    assert.ok(Math.abs(singleBounds.x - mergedBounds.x - mergedBounds.width - 12) < 1, 'No fractional column whitespace between cards');
    assert.ok(Math.abs(singleBounds.y - mergedBounds.y) < 1);
    if (width === 1320) {
      assert.ok(Math.abs(orphanBounds.x - singleBounds.x - singleBounds.width - 12) < 1);
      assert.ok(Math.abs(orphanBounds.y - mergedBounds.y) < 1, 'All three cards fit the first row');
    } else {
      assert.ok(Math.abs(orphanBounds.x - mergedBounds.x) < 1);
      assert.ok(Math.abs(orphanBounds.y - Math.max(mergedBounds.y + mergedBounds.height, singleBounds.y + singleBounds.height) - 12) < 1);
    }
    assert.ok(Math.abs(mergedBounds.width - singleBounds.width) < 1, 'Merged resources grow vertically rather than spanning empty columns');
    const shell = await card('merged').evaluate(element => ({ radius: parseFloat(getComputedStyle(element).borderTopLeftRadius), padding: parseFloat(getComputedStyle(element).padding), innerRadius: parseFloat(getComputedStyle(element.querySelector('.share-record')).borderTopLeftRadius) }));
    assert.ok(shell.radius >= 18 && shell.radius <= 22 && shell.innerRadius >= 12 && shell.innerRadius <= 16 && shell.padding === 8, 'A compact soft shell wraps the resource blocks');
    await expect(card('single').locator('.card-title strong')).toHaveCSS('font-size', '13px');
    await expect(member('single-share').locator('.share-record-meta')).toHaveCSS('font-size', '12px');
    await expect(member('single-share').locator('.share-stats')).toHaveCSS('font-size', '12px');
    const copyBounds = await member('single-share').locator('.share-record-actions').boundingBox();
    const infoBounds = await member('single-share').locator('.share-stats').boundingBox();
    assert.ok(copyBounds.x >= infoBounds.x + infoBounds.width && copyBounds.x - infoBounds.x - infoBounds.width <= 9, 'Copy stays adjacent to the share counters in the bottom row');
    assert.ok(singleBounds.height < 180);
    await page.getByRole('checkbox', { name: '全选', exact: true }).check();
    await expect(page.getByRole('button', { name: '批量转存' })).toBeVisible();
    await shareMenu('single-share');
    await assertNoHorizontalOverflow('.library-page');
  });

  test(`${width}px: job rows and menus fit the real sidebar shell without horizontal overflow`, async () => {
    await page.setViewportSize({ width, height: 900 });
    await jobsView();
    const header = page.locator('.jobs-page .view-header');
    await expect(header.locator('.count-pill')).toHaveText('10');
    await expect(header.getByRole('button', { name: '全部停止' })).toBeVisible();
    await expect(header.getByRole('button', { name: '清除记录' })).toBeVisible();
    await assertNoHorizontalOverflow('.jobs-page');
    await row('upload-failed').locator('.job-error summary').click();
    await assertNoHorizontalOverflow('.jobs-page');
    await expect(page.locator('.jobs-table-header')).toHaveCount(0);
    const list = page.locator('.jobs-list');
    assert.doesNotMatch(await list.innerText(), /文件 \/ 目标位置|状态 \/ 进度|创建时间/);
    const first = list.locator('.job-row').first();
    assert.ok((await first.boundingBox()).y - (await list.boundingBox()).y <= 1, 'No blank header space');
    await expect(first.locator('.provider-pill')).toHaveText('百度网盘');
    await expect(first.locator('.job-target')).toHaveAttribute('title', /^\/项目\/.+归档$/);
    await expect(first.locator('.job-time')).toContainText('2026');
    assert.ok((await first.locator('.job-target > span').boundingBox()).width > 20, 'Directory text has space');
    assert.ok((await page.locator('.jobs-filter-bar').boundingBox()).height <= 56, 'Filters fit on one line without batches');
    await showBatch();
    await expect(header.locator('.count-pill')).toHaveText('3/14');
    await expect(header.getByRole('button', { name: '批量转存' })).toBeVisible();
    assert.ok((await header.boundingBox()).height <= 64, 'Count and all actions fit on one line');
    assert.ok((await page.locator('.jobs-filter-bar').boundingBox()).height <= 96, 'Batch controls fit within two lines');
    await expect(page.getByRole('button', { name: '重试失败项' })).toBeVisible();
    await assertNoHorizontalOverflow('.jobs-page');
  });
}
