'use strict';

const assert = require('node:assert/strict');
const { after, afterEach, before, beforeEach, test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright');
const { expect } = require('playwright/test');
const { parseTransferImport } = require('../electron/share-link-parser.cjs');

// Only the dialog, shared CSS and pure parser. No App, preload, stored accounts or providers.
const root = path.resolve(__dirname, '..');
const baidu = 'https://pan.baidu.com/s/1Example';
const quark = 'https://pan.quark.cn/s/Example';
let tmp, server, app, page, origin;
const errors = [];

function fixture({ createApp, h, reactive }, TransferDialog) {
  const accounts = ['a', 'b', 'q', 'expired'].map((id, i) => ({
    id, name: ['林间笔记', '工作归档', '旅行相册', '旧资料'][i], provider: id === 'q' ? 'quark' : 'baidu',
    connection: id === 'expired' ? 'login_required' : 'connected',
  }));
  const own = { id: 'origin', name: '资料.zip', url: 'https://pan.baidu.com/s/1Example', provider: 'baidu', accountId: 'a', code: '' };
  const params = new URLSearchParams(location.search);
  if (params.has('web')) accounts.push(
    { id: 'uc-home', provider: 'uc', name: '山间的云', connection: 'connected', rootDirectory: { id: '0', path: '/', name: '/' }, features: { list: true, upload: true, transfer: true, share: true } },
    { id: 'uc-work', provider: 'uc', name: '工作资料与学习归档'.repeat(6), connection: 'connected', features: { list: true, upload: true, transfer: true, share: true } },
    { id: 'mobile-home', provider: 'mobile', name: '移动备份', connection: 'connected', features: { list: true, upload: true, transfer: true, share: true } },
    { id: 'xunlei-home', provider: 'xunlei', name: '迅雷资料', connection: 'connected', features: { list: true, upload: false, transfer: true, share: true } },
  );
  if (params.has('uc-owner')) {
    accounts.splice(accounts.findIndex(a => a.id === 'uc-work'), 1);
    Object.assign(own, { provider: 'uc', accountId: 'uc-home', url: 'https://drive.uc.cn/s/Owned' });
  }
  const selection = (name, size) => ({ name, paths: [`C:/sandbox/${name}`], size });
  const dropped = new WeakSet();
  window.addEventListener('drop', event => {
    for (const file of event.dataTransfer.files) dropped.add(file);
  }, true);
  const state = reactive({
    accounts, initialShares: params.has('warehouse') ? [own] : [], busy: false, loginBusy: false, mode: '', created: 0,
    open: true, closed: 0, target: { path: '/当前', id: 'here', name: '当前' },
    initialFiles: params.has('initial') ? [selection('清单.txt', 12), selection('报告.pdf', 32), selection('清单.txt', 12)] : [],
    uploads: [], drops: [], picks: [], parses: [],
    submitted: [], previews: [], capabilities: [], listings: [], folders: [],
  });
  window.fixture = state;
  const panel = {
    getDroppedPaths(files) {
      if (!Array.isArray(files) || !files.every(file => file instanceof File && dropped.has(file))) {
        throw new Error('Expected original dropped File objects');
      }
      state.drops.push(files.map(file => file.name));
      if (state.mode === 'missing-path') return [];
      return files.map(file => `C:/sandbox/${file.name}`);
    },
    async selectLocalFiles(kind) {
      state.picks.push(kind);
      return kind === 'files' ? [selection('报告.pdf', 32), selection('表格.csv', 1024)] : [selection('素材', 2048)];
    },
    async parseTransferImport(input) {
      state.parses.push(input.format);
      if (input.text === 'bad') throw new Error('解析失败');
      const result = await window.parseFixture(input);
      if (input.text.includes('slow')) await new Promise(resolve => { window.releaseParser = resolve; });
      return result;
    },
    async previewTransferBatch(input) {
      state.previews.push(structuredClone(input));
      if (state.mode === 'fail') throw new Error('预览失败');
      if (state.mode === 'wait') await new Promise(resolve => { window.release = resolve; });
      const matches = (link, id) => {
        const provider = state.accounts.find(a => a.id === id).provider;
        return input.mode === 'cross' ? link.provider !== provider : link.provider === provider;
      };
      let duplicates = 0, owned = 0;
      const byAccount = input.targets.map(({ accountId }) => ({
        accountId, count: input.links.filter(link => {
          if (!matches(link, accountId)) return false;
          if (link.sourceShareId === own.id && accountId === own.accountId) { owned++; return false; }
          if (link.url.includes('saved') && input.skipSaved) { duplicates++; return false; }
          return true;
        }).length,
      }));
      return {
        byAccount, total: byAccount.reduce((sum, entry) => sum + entry.count, 0), own: owned, duplicates,
        skipped: owned + duplicates,
        unmatched: input.links.filter(link => !input.targets.some(t => matches(link, t.accountId))).length,
      };
    },
    async getCapabilities(id) {
      state.capabilities.push(id);
      if (state.mode === 'wait-settings') await new Promise(resolve => { window.releaseSettings = resolve; });
      if (state.mode === 'fail') throw new Error('设置失败');
      if (state.mode === 'changed-settings') return { passwordModes: ['none'], expireDays: [0] };
      if (id === 'mobile-home') return { passwordModes: ['random'], expireDays: [0, 1, 7] };
      if (id.startsWith('uc-')) return { passwordModes: ['none'], expireDays: [0], source: 'UC fixture' };
      return { passwordModes: ['custom', 'random'], expireDays: [1, 7] };
    },
    async listFiles(id, directory) {
      state.listings.push([id, directory.id]);
      return { complete: true, entries: directory.path === '/' ? state.folders : [] };
    },
    async createFolder(id, directory, name) {
      state.folders.push({ id: `${id}-sub`, name, path: `/${name}`, isDirectory: true });
    },
  };
  createApp({ render: () => state.open && h(TransferDialog, {
    panel, accounts: state.accounts, account: state.accounts[0], target: state.target,
    repositoryShares: params.has('repository') ? [own] : undefined,
    loginBusy: state.loginBusy,
    initialShares: state.initialShares, initialFiles: state.initialFiles, localMode: params.has('local'), busy: state.busy,
    onUpload: payload => state.uploads.push(structuredClone(payload)),
    onCreated: () => { state.created++; }, onSubmit: payload => state.submitted.push(structuredClone(payload)),
    onClose: () => { state.closed++; state.open = false; },
  }) }).mount('#app');
}

before(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'batch-transfer-ui-'));
  const { createServer } = await import('vite');
  server = await createServer({
    root, cacheDir: path.join(tmp, 'cache'), logLevel: 'error', server: { host: '127.0.0.1', hmr: false, port: 0 },
    plugins: [{
      name: 'transfer-fixture',
      resolveId(id) { if (id === '/transfer-fixture.js') return '\0transfer-fixture.js'; },
      load(id) {
        if (id !== '\0transfer-fixture.js') return;
        return `import * as Vue from 'vue';
          import TransferDialog from '/src/components/TransferDialog.vue';
          import '/src/style.css'; (${fixture.toString()})(Vue, TransferDialog);`;
      },
    }],
  });
  await server.listen();
  origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  const main = path.join(tmp, 'fixture.cjs');
  await fs.writeFile(main, `
    const { app, BrowserWindow } = require('electron');
    app.setPath('userData', __dirname);
    app.setPath('sessionData', __dirname);
    app.setAppLogsPath(__dirname);
    app.whenReady().then(() => new BrowserWindow({ width: 960, height: 720, useContentSize: true, show: false, webPreferences: {
      partition: 'transfer-fixture', sandbox: true, contextIsolation: true, backgroundThrottling: false,
    } }).loadURL('about:blank'));
    app.on('window-all-closed', () => app.quit());`);
  const env = { ...process.env, TEMP: tmp, TMP: tmp };
  delete env.ELECTRON_RUN_AS_NODE;
  app = await _electron.launch({ executablePath: require('electron'), args: [main], cwd: root, env, timeout: 20000 });
  page = await app.firstWindow();
  page.setDefaultTimeout(5000);
  page.setDefaultNavigationTimeout(20000);
  page.on('pageerror', error => errors.push(error.message));
  await page.exposeFunction('parseFixture', parseTransferImport);
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) { errors.push(url.origin); return route.abort(); }
    if (url.pathname !== '/') return route.continue();
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><div id="app"></div><script type="module" src="/transfer-fixture.js"></script>' });
  });
}, { timeout: 40000 });

beforeEach(async () => {
  errors.length = 0;
  await page.setViewportSize({ width: 960, height: 720 });
  await page.goto(origin);
  await expect(page.locator('.transfer-form')).toBeVisible();
});
afterEach(async () => {
  await page.evaluate(() => {
    for (const key of ['pannest.batchTargets.v1', 'pannest.local.grouped', 'pannest.local.folder']) localStorage.removeItem(key);
  });
  assert.deepEqual(errors, []);
});
after(async () => {
  if (app) await app.close();
  if (server) await server.close();
  if (tmp) await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const target = id => page.locator(`.transfer-target[data-account-id="${id}"]`);
const checkbox = id => target(id).locator('.target-account input');
const allTargets = () => page.getByRole('checkbox', { name: '全选', exact: true });
const autoMerge = () => page.getByLabel('自动合并');
const close = () => page.getByRole('button', { name: '取消', exact: true }).click();
const reopen = async () => {
  await page.evaluate(() => { window.fixture.open = true; });
  await expect(page.locator('.transfer-form')).toBeVisible();
};
const paste = text => page.locator('.transfer-sources textarea').fill(text);
const state = () => page.evaluate(() => window.fixture);
const mode = value => page.evaluate(v => { window.fixture.mode = v; }, value);
const submit = () => page.locator('.transfer-submit');
const total = count => expect(submit()).toContainText(`(${count})`);
const tab = name => page.getByRole('tab', { name });
const linkMode = name => page.getByRole('tabpanel', { name: '分享链接' }).getByRole('radiogroup', { name: '转存模式' })
  .getByRole('radio', { name, exact: true });
const importTxt = links => page.locator('.transfer-sources input[type=file]').setInputFiles({
  name: 'links.txt', mimeType: 'text/plain', buffer: Buffer.from(links.join('\n')),
});
const drag = (selector, names, type = 'drop') => page.locator(selector).evaluate((node, { names, type, url }) => {
  const dataTransfer = new DataTransfer();
  for (const name of names) dataTransfer.items.add(new File([url], name));
  node.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
}, { names, type, url: baidu });

test('mixed accounts, matching, saved jobs, validation and exact preview snapshot', async () => {
  await expect(checkbox('a')).toBeChecked();
  await expect(checkbox('expired')).toBeDisabled();
  await expect(target('a').locator('.transfer-folder')).toHaveText('/当前');
  await paste(`${baidu}?pwd=abcd#folder\n${quark}\n${baidu}saved`);
  await total(1);
  await expect(page.locator('.transfer-summary')).toContainText('未匹配 1');
  await expect(page.locator('.transfer-summary')).toContainText('已转存或处理中 1');
  await checkbox('b').check();
  await checkbox('q').check();
  await total(3);
  await page.getByLabel('跳过已转存').uncheck();
  await total(5);
  await expect(target('b').locator('.target-count')).toHaveText('2 项');
  const previewCount = (await state()).previews.length;
  await page.evaluate(() => {
    window.fixture.accounts = window.fixture.accounts.map(account => ({ ...account, updatedAt: new Date().toISOString() }));
  });
  await page.waitForTimeout(180);
  assert.equal((await state()).previews.length, previewCount, 'Quota refresh does not restart an unchanged preview');
  const code = page.locator('.link-code').first();
  await code.fill('bad');
  await expect(submit()).toBeDisabled();
  await code.fill('a1b2');
  await total(5);
  const layout = await page.locator('.transfer-form').evaluate(form => {
    const left = form.querySelector('.transfer-sources').getBoundingClientRect();
    const right = form.querySelector('.transfer-targets').getBoundingClientRect();
    return left.right <= right.left && right.width > 300 && form.scrollWidth === form.clientWidth
      && form.querySelector('.transfer-submit').getBoundingClientRect().bottom <= innerHeight;
  });
  assert.ok(layout, 'Columns and submit fit at 960 × 720');
  await submit().click();
  const data = await state();
  assert.deepEqual(data.capabilities, []);
  assert.deepEqual(data.listings, []);
  assert.deepEqual(data.submitted, [data.previews.at(-1)]);
  const batch = data.submitted[0];
  assert.ok(!('mode' in batch) && !('sourceAccounts' in batch));
  assert.equal(batch.skipSaved, false);
  assert.equal(batch.links[0].url, `${baidu}?pwd=a1b2#folder`);
  assert.equal(batch.links[0].code, 'a1b2');
  assert.deepEqual(batch.targets.map(t => [t.accountId, t.target.id, t.options.autoShare]),
    [['a', 'here', false], ['b', 'root', false], ['q', '0', false]]);
});

test('cross mode reads a full repository owner and selects only other upload-capable destinations', async () => {
  await page.goto(`${origin}/?web&warehouse&uc-owner`);
  await expect(linkMode('单网盘账号转存')).toBeChecked();
  await expect(target('uc-home')).toContainText('本人分享');
  await expect(checkbox('a')).toBeDisabled();
  await expect(page.getByText('本地中转')).toHaveCount(0);
  await page.evaluate(() => {
    const state = window.fixture;
    state.accounts = state.accounts.filter(a => !['b', 'expired'].includes(a.id));
    for (const id of ['uc-home', 'q']) state.accounts.find(a => a.id === id).quota = { used: 1024, total: 1024 };
    state.accounts.find(a => a.id === 'mobile-home').features.transfer = false;
  });
  await expect(page.locator('.target-group')).toHaveCount(5);
  const bounds = () => page.locator('.target-group, .transfer-sources textarea, .transfer-submit').evaluateAll(
    nodes => nodes.map(node => node.getBoundingClientRect().toJSON()));
  const before = await bounds();
  await linkMode('跨网盘账号转存').check();
  await expect(page.getByText('本地中转')).toHaveAttribute('title', /项目临时目录.*流量.*删除临时文件/);
  await expect(page.getByRole('button', { name: /开始跨盘转存/ })).toBeDisabled();
  await expect(page.locator('.target-account input:checked')).toHaveCount(0);
  await expect(checkbox('a')).toBeEnabled();
  await expect(checkbox('mobile-home')).toBeEnabled();
  await expect(target('q')).toContainText('空间已满');
  await expect(target('xunlei-home')).toContainText('暂不支持上传');
  for (const id of ['uc-home', 'q', 'xunlei-home']) await expect(checkbox(id)).toBeDisabled();
  assert.deepEqual((await state()).previews, []);
  await allTargets().click();
  await total(2);
  assert.deepEqual(await bounds(), before);
  assert.deepEqual((await state()).submitted, []);
  await submit().click();
  const data = await state();
  assert.deepEqual(data.submitted, [data.previews.at(-1)]);
  const batch = data.submitted[0];
  assert.equal(batch.mode, 'cross');
  assert.ok(!('sourceAccounts' in batch));
  assert.equal(batch.links[0].sourceShareId, 'origin');
  assert.deepEqual(batch.targets.map(t => t.accountId), ['a', 'mobile-home']);
});

for (const size of [{ width: 960, height: 720 }, { width: 420, height: 640 }]) {
  test(`mixed cross TXT imports bind only ambiguous sources and preview per link at ${size.width}px`, async () => {
    await page.setViewportSize(size);
    await page.goto(`${origin}/?web&repository`);
    await page.evaluate(() => { window.fixture.accounts.find(a => a.id === 'b').quota = { used: 10, total: 10 }; });
    await linkMode('跨网盘账号转存').check();
    await importTxt(['https://pan.baidu.com/share/init?surl=Example&pwd=xy12']);
    await expect(checkbox('a')).toBeDisabled();
    await expect(target('a')).toContainText('仅限其他网盘链接');
    await expect(page.getByRole('combobox')).toHaveCount(0);
    await checkbox('q').check();
    await total(1);
    assert.ok(!('sourceAccounts' in (await state()).previews.at(-1)), 'Canonical repository owner needs no override');

    await importTxt([`${baidu}2`, quark, 'https://drive.uc.cn/s/Unified', 'https://pan.xunlei.com/s/XLone?pwd=Aa23']);
    await expect(page.locator('.parsed-row')).toHaveCount(5);
    const profile = page.getByRole('combobox', { name: '百度网盘来源账号' });
    const uc = page.getByRole('combobox', { name: 'UC网盘来源账号' });
    await expect(profile.locator('option')).toHaveText(['请选择账号', '林间笔记', '工作归档']);
    await expect(submit()).toBeDisabled();
    await profile.selectOption('b');
    await expect(page.locator('.transfer-summary')).toContainText('请选择UC网盘的来源账号');
    await uc.selectOption('uc-work');
    await total(4);
    await expect(page.locator('.transfer-summary')).toContainText('未匹配 1 条，请为夸克链接选择其他网盘');
    await expect(target('q').locator('.target-count')).toHaveText('4 项');
    await checkbox('a').check();
    await total(7);
    await expect(target('a').locator('.target-count')).toHaveText('3 项');
    assert.ok(await page.locator('.transfer-form, .transfer-workspace, .link-toolbar, .source-profile, .dialog-footer').evaluateAll(
      nodes => nodes.every(node => node.scrollWidth <= node.clientWidth)));
    await expect(submit()).toBeInViewport();
    await submit().click();
    const data = await state();
    assert.deepEqual(data.submitted, [data.previews.at(-1)]);
    const batch = data.submitted[0];
    assert.equal(batch.mode, 'cross');
    assert.deepEqual(batch.sourceAccounts, { baidu: 'b', uc: 'uc-work' });
    assert.deepEqual(batch.targets.map(t => t.accountId), ['a', 'q']);
    assert.deepEqual(batch.links.map(l => l.provider), ['baidu', 'baidu', 'quark', 'uc', 'xunlei']);
    await page.evaluate(() => { window.fixture.accounts.find(a => a.id === 'xunlei-home').connection = 'login_required'; });
    await expect(submit()).toBeDisabled();
    await expect(page.locator('.transfer-summary')).toContainText('登录迅雷云盘的来源账号');
  });
}

test('link mode switches keep drafts, settings and independent target preferences without restoring cross mode', async () => {
  const raw = `${baidu}?pwd=xy12\n${quark}`;
  await paste(raw);
  await total(1);
  await page.locator('.link-code').first().fill('ab34');
  await autoMerge().check();
  await page.getByLabel('跳过已转存').uncheck();
  await total(1);
  const same = (await state()).previews.at(-1);
  await linkMode('跨网盘账号转存').check();
  await expect(checkbox('a')).not.toBeChecked();
  await checkbox('a').check();
  await target('a').locator('.transfer-folder').click();
  await page.getByRole('button', { name: '全部文件', exact: true }).click();
  await page.locator('.picker-create-form input').fill('跨盘目录');
  await page.getByRole('button', { name: '创建文件夹' }).click();
  await page.locator('.picker-folder-row').click();
  await page.getByRole('button', { name: '选择此目录' }).click();
  const share = target('a').getByLabel('自动分享');
  await share.check();
  await total(1);
  const cross = (await state()).previews.at(-1);
  assert.equal(cross.mode, 'cross');
  assert.ok(!('sourceAccounts' in cross), 'Unmatched Baidu links need no source selection');
  assert.equal(cross.targets[0].target.path, '/跨盘目录');
  assert.equal(cross.targets[0].options.autoShare, true);
  assert.deepEqual(cross.links, same.links);
  assert.deepEqual([cross.autoMerge, cross.skipSaved], [true, false]);

  await linkMode('单网盘账号转存').check();
  await expect(target('a').locator('.transfer-folder')).toHaveText('/当前');
  await expect(share).not.toBeChecked();
  await total(1);
  assert.deepEqual((await state()).previews.at(-1), same);
  await linkMode('跨网盘账号转存').check();
  await tab('本机文件').click();
  await expect(page.getByRole('radiogroup', { name: '转存模式' })).toHaveCount(0);
  await expect(page.getByText('本地中转')).toHaveCount(0);
  await expect(target('a').locator('.transfer-folder')).toHaveText('/当前');
  await expect(share).not.toBeChecked();
  await drag('.local-drop', ['本机.txt']);
  await page.getByRole('button', { name: /开始上传/ }).click();
  const upload = (await state()).uploads[0];
  assert.deepEqual(Object.keys(upload).sort(), ['autoMerge', 'paths', 'targets']);
  assert.equal(upload.targets[0].options.conflictPolicy, 'stop');

  await tab('分享链接').click();
  await expect(linkMode('跨网盘账号转存')).toBeChecked();
  await expect(page.locator('.transfer-sources textarea')).toHaveValue(raw);
  await expect(page.locator('.link-code').first()).toHaveValue('ab34');
  await total(1);
  await submit().click();
  assert.deepEqual((await state()).submitted, [cross]);
  await close();
  await reopen();
  await expect(linkMode('单网盘账号转存')).toBeChecked();
  await expect(share).not.toBeChecked();
  await expect(autoMerge()).toBeChecked();
  await expect(page.getByLabel('跳过已转存')).not.toBeChecked();
  await linkMode('跨网盘账号转存').check();
  await expect(checkbox('a')).toBeChecked();
  await expect(target('a').locator('.transfer-folder')).toHaveText('/跨盘目录');
  await expect(share).toBeChecked();
  await checkbox('a').uncheck();
  await close();
  await reopen();
  await linkMode('跨网盘账号转存').check();
  await expect(checkbox('a')).not.toBeChecked();
});

test('select-all only toggles eligible matching targets and preserves the source and code', async () => {
  await paste(`${baidu} 提取码: ab12`);
  await total(1);
  await expect(target('expired')).toContainText('待登录');
  await expect(target('q')).toContainText('仅限夸克链接');
  await expect(target('q').locator('.target-reason')).toHaveAttribute('title', /平台不同/);
  await expect(allTargets()).toHaveJSProperty('indeterminate', true);
  await allTargets().click();
  await expect(allTargets()).toBeChecked();
  await total(2);
  assert.deepEqual((await state()).previews.at(-1).targets.map(t => t.accountId), ['a', 'b']);
  for (const id of ['expired', 'q']) {
    await expect(checkbox(id)).toBeDisabled();
    await expect(checkbox(id)).not.toBeChecked();
  }
  await allTargets().click();
  await expect(submit()).toBeDisabled();
  await expect(page.locator('.target-account input:checked')).toHaveCount(0);
  await expect(page.locator('.transfer-summary')).toContainText('请选择 百度 账号');
  await checkbox('a').check();
  await expect(page.locator('.link-code')).toHaveValue('ab12');
  await expect(checkbox('a')).toBeChecked();
  assert.equal((await state()).submitted.length, 0);
});

test('self, full, disconnected and mismatched targets explain the next step and stay out of both payloads', async () => {
  await page.goto(`${origin}/?web&warehouse&uc-owner`);
  await page.evaluate(() => {
    const account = id => window.fixture.accounts.find(item => item.id === id);
    account('a').quota = { used: 1024, total: 1024 };
    account('q').quota = { used: 2048, total: 1024 };
    account('mobile-home').connection = 'unknown';
  });
  const summary = page.locator('.transfer-summary');
  await expect(summary).toContainText('这是本账号的 UC 分享，请在账号管理登录另一个 UC 账号');
  await expect(target('uc-home')).toContainText('本人分享，请换账号');
  await expect(target('uc-home').locator('.target-reason')).toHaveAttribute('title', /另一个 UC 账号/);
  await expect(target('b')).toContainText('仅限百度链接');
  await expect(target('a').locator('.target-reason')).toHaveText('空间已满');
  await expect(target('q').locator('.target-reason')).toHaveAttribute('title', /已用 2 KB \/ 1 KB/);
  for (const id of ['a', 'q', 'uc-home', 'expired', 'mobile-home']) {
    await expect(checkbox(id)).toBeDisabled();
    await expect(checkbox(id)).not.toBeChecked();
    await expect(target(id).locator('.transfer-folder')).toBeDisabled();
  }
  await expect(allTargets()).toBeDisabled();
  await expect(submit()).toBeDisabled();
  await paste(baidu);
  await expect(checkbox('b')).toBeEnabled();
  await allTargets().click();
  await total(1);
  await expect(summary).toContainText('另一个 UC 账号');
  await submit().click();
  assert.deepEqual((await state()).submitted[0].targets.map(t => t.accountId), ['b']);

  await tab('本机文件').click();
  await drag('.local-drop', ['内容.txt']);
  await expect(target('a')).toContainText('空间已满');
  await expect(checkbox('xunlei-home')).toBeDisabled();
  await allTargets().click();
  await total(2);
  await submit().click();
  assert.deepEqual((await state()).uploads[0].targets.map(t => t.accountId), ['b', 'uc-home']);
  await page.evaluate(() => {
    const accounts = window.fixture.accounts;
    accounts.find(a => a.id === 'a').quota.used = 0;
    accounts.find(a => a.id === 'b').connection = 'error';
  });
  await expect(checkbox('b')).toBeDisabled();
  await page.evaluate(() => { window.fixture.accounts.find(a => a.id === 'b').connection = 'connected'; });
  for (const id of ['a', 'b']) {
    await expect(checkbox(id)).toBeEnabled();
    await expect(checkbox(id)).not.toBeChecked();
  }
  await total(1);
  await tab('分享链接').click();
  await expect(checkbox('b')).not.toBeChecked();
  await expect(submit()).toBeDisabled();
});

test('select-all includes every eligible target across same, cross and local drafts', async () => {
  await page.evaluate(() => {
    const accounts = window.fixture.accounts;
    for (let i = 0; i < 11; i++) accounts.push({ ...accounts[1], id: `extra-${i}` });
  });
  const ids = ['a', 'b', ...Array.from({ length: 11 }, (_, i) => `extra-${i}`)];
  const checked = page.locator('.target-account input:checked');
  for (const url of [baidu, quark]) {
    if (url === quark) await linkMode('跨网盘账号转存').check();
    await paste(url);
    await expect(page.locator('.parsed-url')).toHaveText(url);
    await allTargets().click();
    await total(13);
    await expect(checked).toHaveCount(13);
    await expect(checkbox('expired')).toBeDisabled();
    await expect(checkbox('q')).toBeDisabled();
    await checkbox('extra-10').uncheck();
    await expect(allTargets()).toHaveJSProperty('indeterminate', true);
    await checkbox('extra-10').check();
    await expect(allTargets()).toBeChecked();
    await total(13);
    await submit().click();
    assert.deepEqual((await state()).submitted.at(-1).targets.map(t => t.accountId), ids);
    await allTargets().click();
    await expect(checked).toHaveCount(0);
    await expect(submit()).toBeDisabled();
  }
  await tab('本机文件').click();
  await drag('.local-drop', ['图片.png']);
  await checkbox('q').check();
  await allTargets().click();
  await total(14);
  await expect(checkbox('q')).toBeChecked();
  await submit().click();
  const { targets } = (await state()).uploads[0];
  assert.deepEqual(targets.map(t => t.accountId), [...ids, 'q']);
  assert.ok(targets.every(t => !t.options.autoShare));
  await close();
  await reopen();
  await expect(checked).toHaveCount(0);
  await tab('本机文件').click();
  await expect(checked).toHaveCount(14);
  await expect(allTargets()).toBeChecked();
});

test('both tabs show equal provider rows without repeated headings, login or web actions', async () => {
  await page.goto(`${origin}/?web&local&initial`);
  await expect(page.locator('.target-group')).toHaveCount(5);
  await expect(page.locator('.web-account-group, .web-account-row, .target-web-entries')).toHaveCount(0);
  await expect(page.locator('.transfer-target')).toHaveCount(8);
  for (const [name, action] of [['分享链接', '转存到'], ['本机文件', '上传到']]) {
    await tab(name).click();
    const list = page.locator('.target-list');
    await expect(list.locator('.group-heading, .group-count, .add-target, .empty-target, .web-open')).toHaveCount(0);
    await expect(list).not.toContainText(/添加账号|重新登录|网页版|条链接|已选|个账号/);
    await expect(list.getByText('当前', { exact: true })).toHaveCount(0);
    await expect(list.getByRole('checkbox', { name: new RegExp(`^${action} `) })).toHaveCount(8);
    await expect(list.locator('.transfer-folder')).toHaveCount(8);
    await expect(list.locator('.target-account .provider-pill')).toHaveText(['百度网盘', '百度网盘', '百度网盘', '夸克网盘', 'UC网盘', 'UC网盘', '迅雷云盘', '中国移动云盘']);
    await expect(page.getByTitle('将本批次自动分享成功的链接合并为一张卡片')).toBeVisible();
    await expect(autoMerge()).not.toBeChecked();
  }
  for (const id of ['uc-home', 'uc-work', 'mobile-home']) {
    await expect(checkbox(id)).toBeEnabled();
    await expect(checkbox(id)).not.toBeChecked();
  }
  await expect(checkbox('xunlei-home')).toBeDisabled();
  await expect(target('xunlei-home')).toContainText('暂不支持上传');
  await checkbox('mobile-home').check();
  const mobile=target('mobile-home');
  await expect(mobile.getByLabel('自动分享')).not.toBeChecked();
  await mobile.getByLabel('自动分享').check();
  await expect(mobile.getByRole('group',{name:'提取码模式'}).getByRole('button')).toHaveText(['随机提取码']);
  await expect(mobile.getByRole('group',{name:'分享有效期'}).getByRole('button')).toHaveText(['永久有效','1 天','7 天']);
  await mobile.getByRole('button',{name:'1 天',exact:true}).click();
  await total(4);
  await submit().click();
  const data = await state();
  assert.deepEqual(data.uploads[0].targets.map(target => target.accountId), ['a', 'mobile-home']);
  const [first, second]=data.uploads[0].targets;
  assert.equal(first.options.autoShare,false);
  assert.deepEqual([second.options.autoShare,second.options.passwordMode,second.options.expireDays],[true,'random',1]);
  assert.deepEqual(data.capabilities, ['mobile-home']);
});

test('five equal target cards keep their directory controls stable and submit mixed mobile and Xunlei links to the selected accounts',async()=>{
  await page.goto(`${origin}/?web`);
  await page.evaluate(()=>{window.fixture.accounts=window.fixture.accounts.filter(a=>!['b','expired','uc-work'].includes(a.id));});
  await expect(page.locator('.target-group')).toHaveCount(5);
  const bounds=()=>page.locator('.target-group').evaluateAll(groups=>groups.map(g=>{
    const b=g.getBoundingClientRect();const style=getComputedStyle(g);return {width:Math.round(b.width),height:Math.round(b.height),border:style.borderStyle,radius:style.borderRadius};
  }));
  const initial=await bounds();assert.ok(initial.every(group=>group.border==='solid'&&group.radius==='8px'));
  assert.equal(new Set(initial.map(group=>group.height)).size,1);
  for(const id of ['a','q','uc-home','xunlei-home','mobile-home']){
    await expect(target(id).locator('.transfer-folder')).toBeVisible();await expect(checkbox(id)).toBeEnabled();
  }
  await paste('https://pan.xunlei.com/s/XLone?pwd=Aa23\nhttps://yun.139.com/shareweb/#/w/i/MOBone&Zz42');
  await expect(page.locator('.parsed-row')).toHaveCount(2);
  await checkbox('xunlei-home').check();await checkbox('mobile-home').check();await total(2);
  assert.deepEqual(await bounds(),initial);
  if (process.env.PANNEST_TARGET_SCREENSHOT) {
    const png = await app.evaluate(async ({ BrowserWindow }) => {
      const image = await BrowserWindow.getAllWindows()[0].webContents.capturePage();
      return image.toPNG().toString('base64');
    });
    assert.ok(png, 'Expected a synthetic batch target screenshot');
    await fs.mkdir(path.resolve(root, '../tmp'), { recursive: true });
    await fs.writeFile(path.resolve(root, '../tmp/transfer-targets.png'), png, 'base64');
  }
  await page.locator('.transfer-sources input[type=file]').setInputFiles({name:'extra.csv',mimeType:'text/csv',buffer:Buffer.from('链接,提取码\nhttps://caiyun.139.com/m/i?MOBone,Zz42\nhttps://caiyun.139.com/m/i?MOBtwo,Hi34')});
  await expect(page.locator('.import-counts')).toContainText('重复 1');await total(3);
  await page.locator('.parsed-row[data-provider=mobile] .link-code').first().fill('Kq14');
  await total(3);await submit().click();const batch=(await state()).submitted[0];
  assert.deepEqual(batch.links.map(l=>l.code),['Aa23','Kq14','Hi34']);
  assert.equal(batch.links[1].url,'https://yun.139.com/shareweb/#/w/i/MOBone');
  assert.deepEqual(batch.targets.map(t=>[t.accountId,t.target.id]),[['xunlei-home','root'],['mobile-home','/']]);
});

test('Xunlei accepts pass_code, updates a changed code and blocks an empty code before preview',async()=>{
  await page.goto(`${origin}/?web`);
  await paste('https://pan.xunlei.com/s/XLtest?pass_code=Gf03#');
  const code=page.locator('.parsed-row .link-code');await expect(code).toHaveValue('Gf03');
  await checkbox('xunlei-home').check();await total(1);
  await code.fill('');await expect(submit()).toBeDisabled();
  await expect(page.locator('.transfer-summary')).toContainText('迅雷链接的 4 位提取码');
  await code.fill('Gz41');await total(1);await submit().click();
  assert.deepEqual((await state()).submitted[0].links,[{provider:'xunlei',url:'https://pan.xunlei.com/s/XLtest?pass_code=Gz41#',code:'Gz41'}]);
});

test('provider matching and backend share options preserve both source drafts without web shortcuts', async () => {
  await page.goto(`${origin}/?web&initial`);
  await tab('分享链接').click();
  await paste(`${baidu}?pwd=ab12\nhttps://drive.uc.cn/s/Unified`);
  await checkbox('uc-home').check();
  await target('uc-home').getByLabel('自动分享').check();
  await expect(target('uc-home').getByRole('button', { name: '无需提取码', exact: true })).toBeVisible();
  await expect(target('uc-home').getByRole('button', { name: '随机提取码', exact: true })).toHaveCount(0);
  await total(2);
  const before = await state();
  const draft = before.previews.at(-1);
  assert.deepEqual(draft.targets.map(target => [target.accountId, target.options.autoShare, target.options.passwordMode, target.options.expireDays]),
    [['a', false, 'none', 0], ['uc-home', true, 'none', 0]]);
  await expect(page.locator('.web-open')).toHaveCount(0);
  assert.deepEqual(before.capabilities, ['uc-home']);
  await tab('本机文件').click();
  await expect(page.locator('.local-name')).toHaveText(['清单.txt', '报告.pdf']);
  await expect(checkbox('uc-home')).not.toBeChecked();
  await checkbox('uc-home').check();
  await target('uc-home').getByLabel('自动分享').check();
  await total(4);
  await tab('分享链接').click();
  await expect(page.locator('.link-code').first()).toHaveValue('ab12');
  await total(2);
  assert.deepEqual((await state()).previews.at(-1), draft);
  await submit().click();
  assert.deepEqual((await state()).submitted, [draft]);
});

test('login and busy props lock selection, settings and folder controls', async () => {
  await page.goto(`${origin}/?web`);
  await paste(baidu);
  await total(1);
  const controls = [linkMode('单网盘账号转存'), linkMode('跨网盘账号转存'), allTargets(), autoMerge(), page.getByLabel('跳过已转存'), checkbox('a'),
    target('a').getByLabel('自动分享'), target('a').locator('.transfer-folder'), submit()];
  for (const flag of ['loginBusy', 'busy']) {
    await page.evaluate(flag => { window.fixture.loginBusy = false; window.fixture[flag] = true; }, flag);
    for (const control of controls) await expect(control).toBeDisabled();
  }
  await page.evaluate(() => { window.fixture.busy = false; });
  for (const control of controls) await expect(control).toBeEnabled();
});

test('compact shell caps target scrolling and keeps long account names accessible at 960 and narrow widths', async () => {
  const bounds = await page.locator('.dialog-shell').boundingBox();
  assert.ok(Math.abs(bounds.width - 900) < 1);
  assert.ok(Math.abs(bounds.height - 560) < 1);
  await page.goto(`${origin}/?web`);
  await page.evaluate(() => {
    const state = window.fixture;
    state.accounts = state.accounts.map(account => ({ ...account, name: `${account.name}的个人资料`.repeat(12) }));
    for (let i = 0; i < 12; i++) state.accounts.push({ ...state.accounts[1], id: `extra-${i}` });
  });
  await expect(page.locator('.target-group')).toHaveCount(5);
  await expect(page.locator('.transfer-target')).toHaveCount(20);
  const account = (await state()).accounts[0];
  await expect(target('a').getByRole('checkbox', { name: `转存到 ${account.name}（百度网盘）`, exact: true })).toBeEnabled();
  await expect(target('a').locator('.account-name')).toHaveAttribute('title', account.name);
  for (const size of [{ width: 960, height: 720 }, { width: 960, height: 560 }, { width: 420, height: 640 }, { width: 360, height: 640 }]) {
    await page.setViewportSize(size);
    assert.ok(await page.locator('.transfer-form').evaluate(form => {
      const nodes = [form, form.closest('.dialog-shell'), form.querySelector('.transfer-workspace'),
        form.querySelector('.source-pane'), form.querySelector('.transfer-targets'), form.querySelector('.target-list')];
      const bounds = form.closest('.dialog-shell').getBoundingClientRect();
      const footer = form.querySelector('.dialog-footer').getBoundingClientRect();
      return nodes.every(node => node.scrollWidth <= node.clientWidth) && bounds.left >= 0 && bounds.right <= innerWidth
        && footer.bottom <= innerHeight && footer.top >= 0;
    }), `No horizontal overflow and footer stays visible at ${size.width} × ${size.height}`);
    const list = page.locator('.target-list');
    assert.ok(await list.evaluate(node => node.scrollHeight > node.clientHeight && getComputedStyle(node).overflowY === 'auto'));
    const open = target('xunlei-home').locator('.transfer-folder');
    await open.scrollIntoViewIfNeeded();
    await expect(open).toBeInViewport();
  }
  for (const name of ['本机文件', '分享链接']) {
    await tab(name).click();
    await expect(allTargets()).toBeEnabled();
    assert.ok(await page.locator('.target-heading, .target-account, .target-actions, .transfer-folder').evaluateAll(
      nodes => nodes.every(node => node.scrollWidth <= node.clientWidth)), `Target rows fit at 360px: ${name}`);
  }
});

test('warehouse ownership and per-account folder creation and sharing', async () => {
  await page.goto(`${origin}/?warehouse`);
  await expect(page.locator('[data-share-id="origin"]')).toContainText('资料.zip');
  await expect(checkbox('a')).toBeDisabled();
  await expect(checkbox('a')).not.toBeChecked();
  await checkbox('b').check();
  await total(1);
  await target('b').locator('.transfer-folder').click();
  await page.locator('.picker-create-form input').fill('归档');
  await page.getByRole('button', { name: '创建文件夹' }).click();
  await page.locator('.picker-folder-row').click();
  await page.getByRole('button', { name: '选择此目录' }).click();
  await expect(target('b').locator('.transfer-folder')).toHaveText('/归档');
  await paste(`${baidu}2`);
  await expect(checkbox('a')).toBeEnabled();
  await checkbox('a').check();
  await total(3);
  await expect(page.locator('.transfer-summary')).toContainText('本人 1');
  await mode('fail');
  await target('b').getByLabel('自动分享').check();
  await expect(target('b')).toContainText('设置失败');
  await expect(submit()).toBeDisabled();
  await mode('');
  await target('b').getByLabel('重新获取分享设置').click();
  await target('b').getByRole('button', { name: '指定提取码' }).click();
  await expect(submit()).toBeDisabled();
  await target('b').getByPlaceholder('4 位小写字母或数字').fill('1a2b');
  await total(3);
  await submit().click();
  const data = await state();
  assert.equal(data.created, 1);
  assert.deepEqual(data.capabilities, ['b', 'b']);
  assert.deepEqual(data.listings, [['b', 'root'], ['b', 'root'], ['b', 'b-sub']]);
  const { links, targets } = data.submitted[0];
  assert.equal(links[0].name, '资料.zip');
  assert.equal(links[0].sourceShareId, 'origin');
  assert.equal(targets[0].target.id, 'here');
  assert.equal(targets[0].options.autoShare, false);
  assert.equal(targets[1].target.id, 'b-sub');
  assert.equal(targets[1].options.password, '1a2b');
});

test('separate per-tab choices survive close and reload without persisting sources or grants', async () => {
  await page.evaluate(() => {
    const state = window.fixture;
    state.accounts[0].password = 'site-secret';
    state.target.grant = 'temporary-grant';
    state.folders = ['链接目录', '上传目录'].map(name => ({ id: name, name, path: `/${name}`, isDirectory: true }));
  });
  const choose = async name => {
    await target('a').locator('.transfer-folder').click();
    await page.getByRole('button', { name: '全部文件', exact: true }).click();
    await page.locator('.picker-folder-row').filter({ hasText: name }).click();
    await page.getByRole('button', { name: '选择此目录' }).click();
    await expect(target('a').locator('.transfer-folder')).toHaveText(`/${name}`);
  };
  const share = id => target(id).getByLabel('自动分享');
  await paste(`${baidu}?pwd=xx88`);
  await total(1);
  await page.getByLabel('跳过已转存').uncheck();
  await autoMerge().check();
  await choose('链接目录');
  await share('a').check();
  await target('a').getByRole('button', { name: '指定提取码' }).click();
  await target('a').getByPlaceholder('4 位小写字母或数字').fill('z9a2');
  await target('a').getByRole('button', { name: '1 天', exact: true }).click();
  await total(1);
  await tab('本机文件').click();
  await expect(autoMerge()).toBeChecked();
  await expect(share('a')).not.toBeChecked();
  await drag('.local-drop', ['私有文件.png']);
  await choose('上传目录');
  await checkbox('b').check();
  await share('b').check();
  await total(2);
  await close();
  const stored = await page.evaluate(() => localStorage.getItem('pannest.batchTargets.v1'));
  assert.match(stored, /z9a2/);
  assert.doesNotMatch(stored, /https:|xx88|site-secret|temporary-grant|私有文件|sandbox|林间笔记|conflictPolicy/);
  await page.evaluate(() => { window.fixture.target = { id: 'root', path: '/', name: '/' }; });
  await reopen();
  await expect(target('a').locator('.transfer-folder')).toHaveText('/链接目录');
  await expect(checkbox('b')).not.toBeChecked();
  await expect(share('a')).toBeChecked();
  await expect(target('a').getByPlaceholder('4 位小写字母或数字')).toHaveValue('z9a2');
  await expect(page.getByLabel('跳过已转存')).not.toBeChecked();
  await expect(autoMerge()).toBeChecked();
  await paste(baidu);
  await total(1);
  await submit().click();
  const batch = (await state()).submitted[0];
  assert.equal(batch.autoMerge, true);
  assert.equal(batch.skipSaved, false);
  assert.deepEqual(batch.targets.map(t => [t.accountId, t.target.id, t.options]), [
    ['a', '链接目录', { autoShare: true, passwordMode: 'custom', password: 'z9a2', expireDays: 1 }],
  ]);
  await tab('本机文件').click();
  await expect(share('a')).not.toBeChecked();
  await expect(share('b')).toBeChecked();
  await drag('.local-drop', ['测试.txt']);
  await total(2);
  await submit().click();
  const upload = (await state()).uploads[0];
  assert.equal(upload.autoMerge, true);
  assert.deepEqual(upload.targets.map(t => [t.accountId, t.target.path, t.options.autoShare, t.options.expireDays]),
    [['a', '/上传目录', false, 0], ['b', '/', true, 7]]);
  await page.reload();
  await expect(autoMerge()).toBeChecked();
  await expect(page.getByLabel('跳过已转存')).not.toBeChecked();
  await expect(share('a')).toBeChecked();
  await expect(checkbox('b')).not.toBeChecked();
  await expect(target('a').locator('.transfer-folder')).toHaveText('/链接目录');
  await tab('本机文件').click();
  await expect(share('b')).toBeChecked();
  await expect(target('a').locator('.transfer-folder')).toHaveText('/上传目录');
  assert.deepEqual((await state()).capabilities, ['a', 'b']);
  await close();
  await page.evaluate(() => { window.fixture.target = { id: 'other', path: '/切换', name: '切换' }; });
  await reopen();
  await expect(target('a').locator('.transfer-folder')).toHaveText('/切换');
});

test('restored auto-share requires valid capabilities, never falling back to an unprotected link', async () => {
  const share = target('a').getByLabel('自动分享');
  await share.check();
  await expect(target('a').getByRole('button', { name: '随机提取码' })).toHaveAttribute('aria-pressed', 'true');
  await close();
  await mode('wait-settings');
  await reopen();
  await paste(baidu);
  await expect(page.locator('.parsed-row')).toHaveCount(1);
  await expect(share).not.toBeChecked();
  await expect(submit()).toBeDisabled();
  assert.deepEqual((await state()).previews, []);
  await mode('fail');
  await page.evaluate(() => window.releaseSettings());
  await expect(target('a')).toContainText('设置失败');
  await expect(submit()).toBeDisabled();
  await mode('changed-settings');
  await target('a').getByRole('button', { name: '重试' }).click();
  await expect(target('a')).toContainText('原分享设置已失效');
  await expect(share).not.toBeChecked();
  await total(1);
  assert.equal((await state()).previews.at(-1).targets[0].options.autoShare, false);
});

test('UC imports retain case and require confirmation for conflicting extraction codes', async () => {
  await page.goto(`${origin}/?web`);
  await paste('https://drive.uc.cn/s/Unified?pwd=AB12');
  await checkbox('uc-home').check();
  await total(1);
  await expect(page.locator('.link-code')).toHaveValue('AB12');
  await page.locator('.transfer-sources input[type=file]').setInputFiles({
    name: 'links.txt', mimeType: 'text/plain', buffer: Buffer.from('https://drive.uc.cn/s/Unified?pwd=ab12'),
  });
  await expect(page.locator('.parsed-row')).toHaveCount(1);
  await expect(page.locator('.import-counts')).toContainText('提取码冲突 1');
  await expect(submit()).toBeDisabled();
  await page.getByRole('button', { name: '确认使用当前提取码', exact: true }).click();
  await total(1);
  await submit().click();
  assert.equal((await state()).submitted[0].links[0].code, 'AB12');
});

test('file append, canonical duplicates, conflicting codes and select-all across 200 links', async () => {
  await paste(`${baidu}?pwd=abcd`);
  await total(1);
  const files = page.locator('.transfer-sources input[type=file]');
  await files.setInputFiles([
    { name: 'links.csv', mimeType: 'text/csv', buffer: Buffer.from(`\uFEFF名称,链接,提取码\n资料,https://pan.baidu.com/share/init?surl=Example,9999\n另存,${baidu}2,xy12`) },
    { name: 'links.txt', mimeType: 'text/plain', buffer: Buffer.from(`https://yun.139.com/s/no\nhttps://invalid.example/s/no\n${baidu}3`) },
  ]);
  await expect(page.locator('.parsed-row')).toHaveCount(3);
  for (const label of ['重复 1', '无效 1', '不支持 1', '提取码冲突 1']) {
    await expect(page.locator('.import-counts')).toContainText(label);
  }
  await expect(submit()).toBeDisabled();
  await page.locator('.confirm-code').click();
  await total(3);
  await page.getByLabel('选择 另存').uncheck();
  await total(2);
  await page.getByLabel('移除 另存').click();
  await expect(page.locator('.parsed-row')).toHaveCount(2);
  await files.setInputFiles({ name: 'bad.csv', mimeType: 'text/csv', buffer: Buffer.from('"unfinished') });
  await expect(page.locator('.import-errors')).toContainText('bad.csv');
  await expect(submit()).toBeDisabled();
  await page.getByRole('button', { name: '忽略' }).click();
  await page.locator('.transfer-sources').evaluate((node, url) => {
    const dataTransfer = new DataTransfer();
    const links = Array.from({ length: 201 }, (_, i) => `${url}more${i}`).join('\n');
    dataTransfer.items.add(new File([links], 'more.TXT'));
    node.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer }));
  }, baidu);
  await expect(page.locator('.drop-choice')).toContainText('more.TXT');
  await expect(page.locator('.parsed-row')).toHaveCount(2);
  await page.getByRole('button', { name: '导入链接清单' }).click();
  await expect(page.locator('.parsed-row')).toHaveCount(203);
  assert.deepEqual((await state()).drops, []);
  await expect(page.locator('.source-heading > span')).toHaveText('203 条');
  await expect(page.locator('.import-counts')).not.toContainText('超出上限');
  await total(203);
  await page.getByLabel('全选链接').uncheck();
  await expect(submit()).toBeDisabled();
  await page.getByLabel('全选链接').check();
  await total(203);
  await submit().click();
  assert.equal((await state()).submitted[0].links.at(-1).url, `${baidu}more200`);
});

test('cross mode merges 301 TXT files and reads URLs beyond 8 MiB without losing late duplicates', async () => {
  await linkMode('跨网盘账号转存').check();
  await checkbox('a').check();
  await page.locator('.transfer-sources input[type=file]').setInputFiles(Array.from({ length: 301 }, (_, i) => ({
    name: `${i}.txt`, mimeType: 'text/plain', buffer: Buffer.from(`${quark}${i}`),
  })));
  await expect(page.locator('.parsed-row')).toHaveCount(301, { timeout: 15000 });
  await importTxt([' '.repeat(8 * 1024 * 1024), `${quark}300?pwd=xy12`, `${quark}301`]);
  await expect(page.locator('.import-counts')).toContainText('重复 1', { timeout: 15000 });
  await total(302);
  await submit().click();
  const [batch] = (await state()).submitted;
  assert.equal(batch.mode, 'cross');
  assert.equal(batch.links.length, 302);
  assert.equal(batch.links[300].code, 'xy12');
  assert.equal(batch.links[301].url, `${quark}301`);
});

test('local upload keeps 301 dropped TXT files and a picked folder, deduplicating Windows paths', async () => {
  const names = Array.from({ length: 301 }, (_, i) => `item-${i}.txt`);
  await drag('.transfer-sources', [...names, 'ITEM-300.TXT']);
  await page.getByRole('button', { name: '按文件上传' }).click();
  await total(301);
  await page.getByRole('button', { name: '选择文件夹', exact: true }).click();
  await total(302);
  await submit().click();
  const data = await state();
  assert.deepEqual(data.parses, []);
  assert.deepEqual(data.uploads[0].paths, [...names, '素材'].map(name => `C:/sandbox/${name}`));
});

test('mixed drag anywhere previews local mode, preserves the link draft and submits only the active tab', async () => {
  await paste(baidu);
  await page.locator('.link-code').fill('ab12');
  await checkbox('b').check();
  await total(2);
  const names = ['说明.txt', '照片.png'];
  await drag('.dialog-header', names, 'dragover');
  await expect(tab('本机文件')).toHaveAttribute('aria-selected', 'true');
  assert.deepEqual((await state()).drops, []);
  await drag('.transfer-targets', names);
  await expect(page.locator('.local-row')).toHaveCount(2);
  await expect(tab('分享链接').locator('.tab-count')).toHaveText('1');
  await expect(page.locator('.inactive-draft')).toHaveCount(0);
  await expect(page.getByText(/逐项上传|重名时停止|每个账号一个任务/)).toHaveCount(0);
  await expect(checkbox('b')).not.toBeChecked();
  await expect(checkbox('q')).toBeEnabled();
  await checkbox('q').check();
  await total(4);
  await tab('分享链接').click();
  await expect(tab('本机文件').locator('.tab-count')).toHaveText('2');
  await expect(page.locator('.transfer-sources textarea')).toHaveValue(baidu);
  await expect(page.locator('.link-code')).toHaveValue('ab12');
  await expect(checkbox('b')).toBeChecked();
  await total(2);
  await submit().click();
  const data = await state();
  assert.deepEqual(data.drops, [names]);
  assert.deepEqual(data.parses, ['text']);
  assert.deepEqual(data.uploads, []);
  assert.deepEqual(data.submitted, [data.previews.at(-1)]);
});

test('text drops wait for an explicit choice, then local TXT and CSV remain raw', async () => {
  const names = ['清单.TXT', '表格.csv'];
  await drag('.transfer-sources textarea', names);
  await expect(page.getByRole('button', { name: '导入链接清单' })).toBeVisible();
  await expect(submit()).toBeDisabled();
  const pending = await state();
  assert.deepEqual([pending.drops, pending.parses, pending.uploads], [[], [], []]);
  await page.getByRole('button', { name: '按文件上传' }).click();
  await total(2);
  await drag('.transfer-form', ['清单.TXT', '其他.csv']);
  await total(3);
  await expect(page.locator('.drop-choice')).toHaveCount(0);
  await expect(page.locator('.local-row')).toHaveCount(3);
  await submit().click();
  const data = await state();
  assert.deepEqual(data.parses, []);
  assert.deepEqual(data.previews, []);
  assert.deepEqual(data.drops, [names, ['清单.TXT', '其他.csv']]);
  assert.equal(data.uploads.length, 1);
  assert.deepEqual(data.uploads[0].paths, ['C:/sandbox/清单.TXT', 'C:/sandbox/表格.csv', 'C:/sandbox/其他.csv']);
  assert.deepEqual(data.uploads[0].targets[0].options, { autoShare: false, passwordMode: 'none', expireDays: 0, conflictPolicy: 'stop' });
});

test('file and folder picks, per-account directories and sharing emit one combined upload', async () => {
  await tab('本机文件').click();
  await expect(submit()).toBeDisabled();
  await page.getByRole('button', { name: '选择文件', exact: true }).click();
  await page.getByRole('button', { name: '选择文件夹', exact: true }).click();
  await drag('.local-drop', ['报告.pdf', '移除.png']);
  await expect(page.locator('.local-row')).toHaveCount(4);
  await page.getByLabel('移除 移除.png').click();
  await expect(page.locator('.local-summary')).toContainText('3 项');
  await expect(page.locator('.local-row').filter({ hasText: '素材' })).toContainText('2 KB');
  await expect(checkbox('expired')).toBeDisabled();
  await checkbox('a').uncheck();
  await expect(submit()).toBeDisabled();
  for (const id of ['a', 'b', 'q']) {
    await checkbox(id).check();
    await expect(target(id).getByLabel('自动分享')).not.toBeChecked();
  }
  await total(9);
  const before = await state();
  assert.deepEqual(before.picks, ['files', 'folder']);
  assert.deepEqual([before.previews, before.capabilities, before.listings, before.uploads], [[], [], [], []]);
  await target('q').locator('.transfer-folder').click();
  await page.locator('.picker-create-form input').fill('归档');
  await page.getByRole('button', { name: '创建文件夹' }).click();
  await page.locator('.picker-folder-row').click();
  await page.getByRole('button', { name: '选择此目录' }).click();
  await target('b').getByLabel('自动分享').check();
  await page.getByLabel('合并到一个批次文件夹').check();
  await expect(submit()).toBeDisabled();
  const name = page.getByLabel('批次文件夹名称');
  await name.fill('../无效');
  await expect(submit()).toBeDisabled();
  await name.fill('  第一期  ');
  await total(3);
  await expect(target('q').locator('.target-count')).toHaveText('1 个任务');
  await expect(page.locator('.transfer-summary')).toContainText('3 项 · 3 个账号 · 3 个上传任务');
  await submit().click();
  const data = await state();
  assert.equal(data.created, 1);
  assert.deepEqual(data.capabilities, ['b']);
  assert.deepEqual(data.listings, [['q', '0'], ['q', '0'], ['q', 'q-sub']]);
  assert.deepEqual([data.submitted, data.parses, data.previews], [[], [], []]);
  assert.equal(data.uploads.length, 1);
  const { paths, targets } = data.uploads[0];
  assert.deepEqual(paths, ['C:/sandbox/报告.pdf', 'C:/sandbox/表格.csv', 'C:/sandbox/素材']);
  assert.deepEqual(targets.map(t => [t.accountId, t.target.id, t.options.autoShare]),
    [['a', 'here', false], ['b', 'root', true], ['q', 'q-sub', false]]);
  assert.ok(targets.every(t => t.options.batchFolderName === '第一期' && t.options.conflictPolicy === 'stop'));
});

test('Jobs-page selections mount immediately, stay local and survive a missing drop grant', async () => {
  await page.setViewportSize({ width: 420, height: 640 });
  await page.goto(`${origin}/?local&initial&warehouse`);
  await expect(tab('本机文件')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.local-name')).toHaveText(['清单.txt', '报告.pdf']);
  await expect(checkbox('a')).toBeChecked();
  await total(2);
  await expect(submit()).toBeEnabled();
  assert.ok(await page.locator('.transfer-workspace').evaluate(node => node.scrollWidth === node.clientWidth));
  assert.deepEqual((await state()).drops, []);
  await mode('missing-path');
  await drag('.transfer-form', ['未授权.pdf']);
  await expect(page.locator('.local-sources [role=alert]')).toContainText('无法读取');
  await expect(submit()).toBeDisabled();
  await page.getByLabel('关闭文件错误').click();
  await submit().click();
  const data = await state();
  assert.deepEqual([data.picks, data.parses, data.previews, data.submitted], [[], [], [], []]);
  assert.deepEqual(data.uploads[0].paths, ['C:/sandbox/清单.txt', 'C:/sandbox/报告.pdf']);
});

test('late parses and dry runs, failures, retries and disconnected accounts invalidate submission', async () => {
  await paste(`${baidu}slow`);
  await page.waitForFunction(() => !!window.releaseParser);
  await paste(baidu);
  await total(1);
  await page.evaluate(() => window.releaseParser());
  await mode('wait');
  await checkbox('b').check();
  await page.waitForFunction(() => !!window.release);
  await expect(submit()).toBeDisabled();
  await mode('fail');
  await checkbox('b').uncheck();
  await expect(page.locator('.transfer-summary')).toContainText('预览失败');
  await page.evaluate(() => window.release());
  await expect(submit()).toBeDisabled();
  await mode('');
  await page.getByRole('button', { name: '重试' }).click();
  await total(1);
  assert.equal((await state()).previews.at(-1).links[0].url, baidu);
  await paste('bad');
  await expect(page.locator('.import-errors')).toContainText('解析失败');
  await expect(submit()).toBeDisabled();
  await paste(baidu);
  await total(1);
  await page.evaluate(() => { window.fixture.accounts[0].connection = 'login_required'; });
  await expect(checkbox('a')).toBeDisabled();
  await expect(submit()).toBeDisabled();
  await checkbox('b').check();
  await total(1);
  await page.evaluate(() => { window.fixture.busy = true; });
  await expect(submit()).toBeDisabled();
  await expect(page.locator('.link-code')).toBeDisabled();
  assert.deepEqual((await state()).submitted, []);
});
