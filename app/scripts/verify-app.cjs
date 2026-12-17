'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const asar = require('@electron/asar');
const { version } = require('../package.json');
const project = path.resolve(__dirname, '..');
const privatePath = /(^|\/)(?:profiles|data|tmp|exports|cache|logs|research|\.git|\.env(?:\..*)?|\.npmrc)(?:\/|$)|\.(?:sqlite(?:-[a-z]+)?|db|log|p12|pfx|key|pem|mobileprovision)$/i;
const posix = name => name.split(path.sep).join('/');
const hash = data => createHash('sha256').update(data).digest('hex');

function verifyApp(location, platform = process.platform) {
  const mac = platform === 'darwin';
  const resources = path.join(location, mac ? 'Contents/Resources' : 'resources');
  const archive = path.join(resources, 'app.asar');
  const list = asar.listPackage(archive).map(name => posix(name).replace(/^\//, ''));
  const bundled = fs.readdirSync(location, { recursive: true, withFileTypes: true });
  for (const item of bundled) {
    const relative = posix(path.relative(location, path.join(item.parentPath, item.name)));
    assert.ok(!privatePath.test(relative) && !relative.includes('docs/support/'), 'Unexpected runtime file in application');
  }
  for (const entry of list) assert.ok(!privatePath.test(entry), 'Unexpected runtime file in ASAR');
  const appFiles = list.filter(f => f !== 'node_modules' && !f.startsWith('node_modules/') && !asar.statFile(archive, path.normalize(f)).files);
  const expected = ['electron', 'dist'].flatMap(dir => fs.readdirSync(path.join(project, dir), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => posix(path.relative(project, path.join(entry.parentPath, entry.name)))));
  assert.deepEqual(appFiles.sort(), [...expected, 'package.json'].sort());
  const modules = {};
  for (const file of expected.sort()) {
    const bytes = asar.extractFile(archive, path.normalize(file));
    assert.ok(bytes.equals(fs.readFileSync(path.join(project, file))), `Stale file ${file}`);
    assert.ok(!bytes.includes(Buffer.from('docs/support/')), 'Website-only content in desktop build');
    if (/\.(?:js|css|cjs|html|md)$/.test(file)) {
      assert.ok(!/(?:[A-Za-z]:[\\/]Users[\\/]|\/Users\/[^/\s]+\/|github_pat_|gh[pousr]_[a-zA-Z0-9]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/.test(bytes.toString('utf8')), `Check ${file} for private data`);
    }
    if (file.startsWith('electron/')) modules[file] = hash(bytes);
  }
  const pkg = JSON.parse(asar.extractFile(archive, 'package.json'));
  assert.equal(pkg.version, version);
  assert.equal(pkg.license, 'MIT');
  assert.ok(fs.readFileSync(path.join(mac ? resources : location, 'LICENSE')).equals(fs.readFileSync(path.resolve(project, '../LICENSE'))));
  assert.ok(fs.existsSync(path.join(resources, 'app.asar.unpacked/node_modules/sql.js/dist/sql-wasm.wasm')));
  console.log(`Verified ${expected.length} application files. Shared Electron source SHA256 ${hash(JSON.stringify(modules))}`);
}
module.exports = { verifyApp };
