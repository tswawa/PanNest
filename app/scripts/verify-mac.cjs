'use strict';
// Run against a mounted read-only disk image on a clean macOS runner.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright');
const { expect } = require('playwright/test');
const { verifyApp } = require('./verify-app.cjs');
const { version } = require('../package.json');

async function run() {
  assert.equal(process.platform, 'darwin');
  const bundle = path.resolve(process.argv[2]);
  verifyApp(bundle);
  const env = { ...process.env };
  for (const key of ['DUAL_DRIVE_HOME', 'PANEL_DEV_URL', 'ELECTRON_RUN_AS_NODE']) delete env[key];
  const expected = path.join(os.homedir(), 'Library/Application Support/PanNest');
  assert.ok(!fs.existsSync(expected), 'Use a clean test account only');
  const errors = [];
  const application = await _electron.launch({
    executablePath: path.join(bundle, 'Contents/MacOS/PanNest'),
    args: ['--use-mock-keychain'], env, timeout: 45000,
  });
  try {
    const page = await application.firstWindow();
    page.on('pageerror', err => errors.push(err.name));
    const info = await application.evaluate(({ app }) => ({ packaged: app.isPackaged, arch: process.arch, version: app.getVersion() }));
    assert.deepEqual(info, { packaged: true, arch: process.arch, version });
    await expect(page.locator('.connect-view .provider-login')).toHaveCount(5, { timeout: 20000 });
    const data = await page.evaluate(() => window.panel.getState());
    assert.equal(data.paths.root, expected);
    assert.equal(data.accounts.length + data.cards.length + data.jobs.length, 0);
    assert.ok(fs.existsSync(path.join(expected, 'data/panel.sqlite')));
    const item = path.join(expected, 'tmp', 'PanNest 测试 Café.txt');
    const input = Buffer.from('https://pan.quark.cn/s/PanNestDemo\n\nhttps://drive.uc.cn/s/PanNestDemo\n');
    fs.writeFileSync(item, input, { flag: 'wx' });
    await page.evaluate(() => { const el = document.createElement('input'); el.type = 'file'; el.id = 'txt-fixture'; document.body.appendChild(el); });
    const el = page.locator('#txt-fixture');
    await el.setInputFiles(item);
    const result = await el.evaluate(async node => {
      const file = node.files[0];
      const [selected] = window.panel.getDroppedPaths([file]);
      const parsed = await window.panel.parseTransferImport({ text: await file.text(), format: 'text' });
      return { selected, providers: parsed.links.map(link => link.provider) };
    });
    assert.ok(fs.readFileSync(result.selected).equals(input));
    assert.deepEqual(result.providers, ['quark','uc']);
    fs.unlinkSync(item);
    await page.getByRole('button', {name:'使用说明'}).click();
    await expect(page.locator('article .guide-image img')).toHaveCount(5);
    await expect.poll(() => page.locator('article img').evaluateAll(nodes => nodes.every(node => node.complete && node.naturalWidth > 0 && node.src.startsWith('file:')))).toBe(true);
    await page.keyboard.press('Escape');
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    assert.deepEqual(errors, []);
    console.log(`PanNest ${info.version} ${info.arch}: fresh SQLite, 5 providers, TXT import, file grants and offline guide passed.`);
  } finally {
    await application.close();
  }
  verifyApp(bundle);
}
run().catch(error => { console.error(error); process.exitCode = 1; });
