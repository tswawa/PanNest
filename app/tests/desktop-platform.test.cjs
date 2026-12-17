'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { dataRoot, localName } = require('../electron/desktop-platform.cjs');

const support = path.resolve('demo', 'Library', 'Application Support');
const app = { isPackaged: true, getPath(name) { assert.equal(name, 'appData'); return support; } };
const runtime = { platform: 'darwin', env: {}, execPath: path.resolve('Volumes', 'PanNest', 'PanNest.app', 'Contents', 'MacOS', 'PanNest') };

test('macOS app data is independent of the signed bundle and the mounted DMG', () => {
  const root = dataRoot(app, runtime);
  assert.equal(root, path.join(support, 'PanNest'));
  assert.equal(dataRoot(app, { ...runtime, execPath: '/Applications/PanNest.app/Contents/MacOS/PanNest' }), root);
  assert.equal(dataRoot(app, { ...runtime, env: { DUAL_DRIVE_HOME: 'isolated' } }), path.resolve('isolated'));
});

test('Windows stays portable and development builds use the checkout', () => {
  const exe = path.resolve('portable', 'PanNest.exe');
  assert.equal(dataRoot(app, { ...runtime, platform: 'win32', execPath: exe }), path.dirname(exe));
  assert.equal(dataRoot({ isPackaged: false }, runtime), path.resolve(__dirname, '../..'));
});

test('macOS upload matching recognizes decomposed text without case folding', () => {
  assert.equal(localName('Cafe\u0301 资料.txt', 'darwin'), 'Café 资料.txt');
  assert.notEqual(localName('ABC.txt', 'darwin'), localName('abc.txt', 'darwin'));
  assert.equal(localName('Cafe\u0301.txt', 'win32'), 'Cafe\u0301.txt');
});
