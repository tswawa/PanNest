const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const appDir = path.resolve(__dirname, '..');
const release = path.resolve(appDir, '../release');
const { version, build } = require(path.join(appDir, 'package.json'));
const archive = path.join(release, `${build.executableName}-${version}-win-x64.zip`);
const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');

module.exports = function archiveBuild(source) {
  // Never package the contents of the user's live portable folder.
  const result = spawnSync(tar, ['-a', '-cf', archive, '.'], { cwd: source, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`ZIP creation failed: ${result.status}`);
  const hash = createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  fs.writeFileSync(`${archive}.sha256`, `${hash}  ${path.basename(archive)}\n`, 'ascii');
  console.log(`Portable ZIP: ${archive}`);
  console.log(`SHA256: ${hash}`);
};
