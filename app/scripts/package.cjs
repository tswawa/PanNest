'use strict';

const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { version, build } = require('../package.json');
const { verifyApp } = require('./verify-app.cjs');

const appDir = path.resolve(__dirname, '..');
const release = path.resolve(appDir, '../release');
const mac = process.platform === 'darwin';
if (!mac && process.platform !== 'win32') throw Error('Build on macOS or Windows.');
if (mac && !['arm64', 'x64'].includes(process.arch)) throw Error('Use Apple Silicon or Intel Node.js.');
const run = (command, args) => execFileSync(command, args, { cwd: appDir, stdio: 'inherit', windowsHide: true });

// Electron 45 installs the native runtime on first require. Use the host architecture.
require('electron');
fs.mkdirSync(release, { recursive: true });
const staging = fs.mkdtempSync(path.join(release, '.build-'));
try {
  const cli = require.resolve('electron-builder/out/cli/cli.js');
  run(process.execPath, [cli, mac ? '--mac' : '--win', 'dir', '--publish', 'never', `--config.directories.output=${staging}`]);
  if (mac) {
    const folder = process.arch === 'arm64' ? 'mac-arm64' : 'mac';
    const source = path.join(staging, folder);
    const app = path.join(source, `${build.productName}.app`);
    verifyApp(app, 'darwin');
    run('codesign', ['--verify', '--deep', '--strict', app]);
    run('lipo', ['-verify_arch', process.arch === 'arm64' ? 'arm64' : 'x86_64', path.join(app, 'Contents/MacOS/PanNest')]);
    fs.symlinkSync('/Applications', path.join(source, 'Applications'));
    const name = `${build.productName}-${version}-mac-${process.arch}.dmg`;
    const image = path.join(staging, name);
    run('hdiutil', ['create', '-fs', 'HFS+', '-volname', build.productName, '-srcfolder', source, '-format', 'UDZO', image]);
    run('hdiutil', ['verify', image]);
    const sha = createHash('sha256').update(fs.readFileSync(image)).digest('hex');
    fs.renameSync(image, path.join(release, name));
    fs.writeFileSync(path.join(release, name + '.sha256'), `${sha}  ${name}\n`);
    console.log(`SHA256 ${name} ${sha}`);
  } else {
    const built = path.join(staging, 'win-unpacked');
    verifyApp(built, 'win32');
    require('./archive.cjs')(built);
    if (!process.argv.includes('--zip-only')) {
      const destination = path.join(release, 'win-unpacked');
      const copy = require('node:child_process').spawnSync('robocopy.exe', [built, destination, '/E', '/R:0', '/W:0', '/NFL', '/NDL', '/NJH', '/NJS'], { stdio: 'inherit', windowsHide: true });
      if (copy.error) throw copy.error;
      if (copy.status === null || copy.status >= 8) throw new Error(`Application update failed (${copy.status}). Close the desktop application before repackaging.`);
      console.log(`Portable application updated; existing runtime data retained: ${destination}`);
    }
  }
} finally {
  fs.rmSync(staging, { recursive: true, force: true });
}
