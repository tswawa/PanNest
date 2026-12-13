const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const archiveBuild = require('./archive.cjs');
const appDir = path.resolve(__dirname, '..');
const release = path.resolve(appDir, '../release');
// Electron 45 fetches its runtime on first require, not during npm ci.
require('electron');
fs.mkdirSync(release, { recursive: true });
const staging = fs.mkdtempSync(path.join(release, '.build-'));
try {
  const cli = require.resolve('electron-builder/out/cli/cli.js');
  const result = spawnSync(process.execPath, [cli, '--win', 'dir', `--config.directories.output=${staging}`], { cwd: appDir, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Windows build failed: ${result.status}`);
  const built = path.join(staging, 'win-unpacked');
  archiveBuild(built);
  if (process.argv.includes('--zip-only')) return;
  const destination = path.join(release, 'win-unpacked');
  // Keep data and sessions out of electron-builder's destructive output cleanup.
  const copy = spawnSync('robocopy.exe', [built, destination, '/E', '/R:0', '/W:0', '/NFL', '/NDL', '/NJH', '/NJS'], { stdio: 'inherit', windowsHide: true });
  if (copy.error) throw copy.error;
  if (copy.status === null || copy.status >= 8) throw new Error(`Application update failed (${copy.status}). Close the desktop application before repackaging.`);
  console.log(`Portable application updated; existing runtime data retained: ${destination}`);
} finally {
  fs.rmSync(staging, { recursive: true, force: true });
}
