'use strict';
const path = require('node:path');

function dataRoot(app, runtime) {
  if (runtime.env.DUAL_DRIVE_HOME) return path.resolve(runtime.env.DUAL_DRIVE_HOME);
  if (!app.isPackaged) return path.resolve(__dirname, '../..');
  // A mounted disk image and the signed .app bundle are never writable app storage.
  if (runtime.platform === 'darwin') return path.join(app.getPath('appData'), 'PanNest');
  return path.dirname(runtime.execPath);
}

// Compare canonically equivalent macOS names, keeping the original path for file I/O.
function localName(name, platform = process.platform) {
  return platform === 'darwin' ? name.normalize('NFC') : name;
}

module.exports = { dataRoot, localName };
