'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');

// Use this file as Electron's entry point so PanNest and its accounts never start.
if (process.versions.electron) {
  const { app } = require('electron');
  if (process.platform === 'darwin') app.dock.hide();
  for (const key of ['userData', 'sessionData', 'crashDumps']) {
    const dir = path.join(process.cwd(), key);
    require('node:fs').mkdirSync(dir, { recursive: true });
    app.setPath(key, dir);
  }
  app.setAppLogsPath(path.join(process.cwd(), 'logs'));
  globalThis.runUpload = runUpload;
} else {
  const { test } = require('node:test');
  test('native CDP upload preserves a Unicode TXT name and bytes after pre-submit cancellation',
    { timeout: 45000 }, testUpload);
}

async function runUpload({ origin, file }) {
  const { app, BrowserWindow } = require('electron');
  const { startNativeUpload, readProgress } = require('../electron/native-upload.cjs');
  await app.whenReady();
  const win = new BrowserWindow({
    show: false, skipTaskbar: true, focusable: false,
    webPreferences: { partition: 'native-txt', sandbox: true, contextIsolation: true, backgroundThrottling: false },
  });
  const { webContents } = win;
  webContents.session.webRequest.onBeforeRequest(({ url }, done) => done({ cancel: !url.startsWith(origin + '/') }));
  await win.loadURL(origin);
  webContents.debugger.attach('1.3');
  try {
    const target = { webContents, file, selector: '#txt' };
    const selectionCount = () => webContents.executeJavaScript('document.querySelector("#txt").files.length');
    await assert.rejects(startNativeUpload({ ...target, jobId: 'cancel', onSubmitting: async () => {
      throw new Error('Cancelled before submit');
    } }), /Cancelled before submit/);
    assert.equal(await selectionCount(), 0);

    const before = [];
    const jobId = 'upload';
    await startNativeUpload({ ...target, jobId, onSubmitting: async () => {
      before.push(await selectionCount());
    } });
    const result = await webContents.executeJavaScript('window.uploadResult');
    return { before, result, progress: await readProgress(webContents, jobId) };
  } finally {
    webContents.debugger.detach();
  }
}

async function testUpload(t) {
  const fs = require('node:fs/promises');
  const { once } = require('node:events');
  const { _electron } = require('playwright');
  const tmp = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'native-txt-'));
  const uploads = [];
  const server = require('node:http').createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/upload') {
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        uploads.push(Buffer.concat(chunks));
        res.writeHead(204).end();
      });
      return;
    }
    if (req.method !== 'GET' || req.url !== '/') return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`
      <input id="txt" type="file"><script>
        window.uploadResult = new Promise(resolve => {
          document.querySelector('#txt').onchange = event => {
            const file = event.target.files[0];
            resolve(fetch('/upload', { method: 'POST', body: file })
              .then(response => ({ name: file.name, status: response.status })));
          };
        });
      </script>`);
  });
  let application;
  t.after(async () => {
    try {
      await application?.close();
    } finally {
      server.close();
      server.closeAllConnections();
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  const name = `上传 测试 ${require('node:crypto').randomUUID()}.txt`;
  const file = path.join(tmp, name);
  const bytes = Buffer.from(`PanNest\r\n${name}\r\n`);
  await fs.writeFile(file, bytes, { flag: 'wx' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const env = { ...process.env, TEMP: tmp, TMP: tmp, TMPDIR: tmp, HOME: tmp, APPDATA: tmp, LOCALAPPDATA: tmp };
  delete env.ELECTRON_RUN_AS_NODE;
  application = await _electron.launch({
    executablePath: require('electron'), cwd: tmp, env, timeout: 20000,
    args: [__filename, `--user-data-dir=${path.join(tmp, 'userData')}`, '--no-proxy-server'],
  });
  const actual = await application.evaluate((_, input) => globalThis.runUpload(input), { origin, file });
  assert.deepEqual(actual.before, [0], 'onSubmitting must run once before CDP selects the file');
  assert.deepEqual(actual.result, { name, status: 204 });
  assert.deepEqual(uploads, [bytes]);
  assert.deepEqual(actual.progress, { requests: 1, loaded: bytes.length });
}
