'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');
const { createStore } = require('../electron/store.cjs');

const sourcePath = path.resolve(__dirname, '../electron/main.cjs');
fs.mkdirSync(path.resolve(__dirname, '../../tmp'), { recursive: true });
const source = fs.readFileSync(sourcePath, 'utf8');
const localRequire = createRequire(sourcePath);
const target = { id: '0', path: '/', name: '/' };
const options = { passwordMode: 'custom', password: 'a1b2', expireDays: 7, autoShare: true };
const wave6Methods = [
  'mergeCards', 'splitCard', 'selectWebAccount', 'checkWebDrive', 'removeWebDrive', 'syncShareStats',
  'parseTransferImport', 'previewTransferBatch', 'startTransferBatch', 'retryTransferBatch',
  'getQuota', 'searchFiles', 'renameEntry', 'moveEntries', 'deleteEntries', 'startMultiUpload',
  'parseShareLinks', 'startTransfer', 'checkShares', 'batchReshare', 'exportSharesCsv',
];

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function removeTestDirectory(directory) {
  // Recursive rmSync can return without removing fixtures on Windows.
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const child = path.join(directory, entry.name);
    if (entry.isDirectory()) removeTestDirectory(child);
    else fs.unlinkSync(child);
  }
  fs.rmdirSync(directory);
}

async function fixture(t, { provider = 'quark', pacingMs = '0' } = {}) {
  const root = fs.mkdtempSync(path.resolve(__dirname, '../../tmp/task-test-'));
  let store, cleanup = () => {};
  t.after(async () => {
    try { await cleanup(); }
    finally {
      try { store?.close(); }
      finally {
        removeTestDirectory(root);
        assert.equal(fs.existsSync(root), false, 'The task fixture must be removed.');
      }
    }
  });
  store = await createStore({ dbPath: path.join(root, 'data/panel.sqlite') });
  const account = store.addAccount({ provider, name: 'Task test' });
  store.updateAccount(account.id, { remoteUserId: 'owner-42' });
  const file = path.join(root, 'sample.txt');
  fs.writeFileSync(file, 'abc');
  const accountTarget = provider === 'baidu' ? { ...target, id: 'root' } : target;
  const entry = { id: 'remote-42', accountId: account.id, provider, parentId: accountTarget.id, name: 'sample.txt', path: '/sample.txt', isDirectory: false, size: 3 };
  const calls = { native: 0, share: 0, resumed: 0, reauthorized: 0, nativeFiles: [], sharedEntries: [], published: [], timerDelays: [], ensured: [], navigated: [], selected: [], logins: [], platforms: [], dialogs: [], factoryContexts: [], windows: [], ipcHandlers: new Map(), ipcListeners: new Map(), appEvents: new Map(), quits: 0, monitors: [] };
  const hooks = {};
  const clock = { now: Date.now() };
  const observed = { responses: [] };
  const web = { url: provider === 'quark' ? 'https://pan.quark.cn/' : 'https://pan.baidu.com/disk/main#/all?path=%2F', loading: false };
  let listed = false;
  const adapter = {
    capabilities: { passwordModes: provider === 'baidu' ? ['random', 'custom'] : ['none', 'random', 'custom'], expireDays: [0, 1, 7, 30] },
    quota: async () => ({ used: 3, total: 300, updatedAt: new Date().toISOString() }),
    inspect: async () => ({ connection: 'connected', remoteUserId: 'owner-42', directory: accountTarget }),
    currentDirectory: async () => accountTarget,
    list: async () => ({ entries: listed ? [entry] : [], complete: true }),
    uploadInputSelector: () => 'input[type="file"]',
    createShare: async entry => {
      calls.share++; calls.sharedEntries.push(entry);
      return { remoteShareId: `share-${41 + calls.share}`, url: `https://pan.${provider === 'quark' ? 'quark.cn' : 'baidu.com'}/s/taskTest${calls.share}`, code: 'a1b2' };
    },
  };
  const webContents = { accountId: account.id, isDestroyed: () => false, getURL: () => web.url };
  const accountWebContents = new Map([[account.id, webContents]]);
  const sendState = (channel, state) => {
    assert.equal(channel, 'panel:state');
    calls.published.push(state);
  };
  let loginState = { open: false, provider: null, accountId: null };
  const host = {
    ensure: async value => { calls.ensured.push(value); },
    navigate: async (url, id) => { calls.navigated.push({ url, id }); web.url = url; },
    select: async value => { calls.selected.push(value); },
    getState: () => web,
    getLoginState: () => loginState,
    getContext: (id = account.id) => {
      if (!accountWebContents.has(id)) accountWebContents.set(id, { ...webContents, accountId: id });
      return { account: store.listAccounts().find(value => value.id === id) || account, webContents: accountWebContents.get(id), getObserved: () => observed };
    },
    openLoginWindow(config) {
      calls.logins.push(config);
      loginState = { open: true, provider: config.provider, accountId: config.accountId ?? null };
      return { opened: true };
    },
    openPlatformWindow(value, config) { calls.platforms.push({ account: value, ...config }); return { opened: true }; },
  };
  class WorkbenchWindow extends EventEmitter {
    constructor(config) {
      super();
      this.config = config;
      this.webContents = new EventEmitter();
      this.webContents.mainFrame = {};
      this.webContents.setWindowOpenHandler = handler => { this.openHandler = handler; };
      this.webContents.send = sendState;
      calls.windows.push(this);
    }
    isDestroyed() { return false; }
    show() { this.shown = true; }
    async loadFile(file) { this.file = file; }
    async loadURL(url) { this.url = url; }
  }
  const electron = {
    app: { isPackaged: false, setPath() {}, setAppLogsPath() {}, setName() {}, requestSingleInstanceLock: () => true, whenReady: () => new Promise(() => {}), on: (name, listener) => calls.appEvents.set(name, listener), quit: () => { calls.quits++; } },
    BrowserWindow: WorkbenchWindow,
    ipcMain: { handle: (name, handler) => calls.ipcHandlers.set(name, handler), on: (name, listener) => calls.ipcListeners.set(name, listener) },
    dialog: { showMessageBox: async (_window, config) => { calls.dialogs.push(config); if (config.title === '重新授权本地路径') calls.reauthorized++; return { response: 0 }; } },
    clipboard: { writeText() {} },
    shell: { openExternal: async url => { calls.external = [...(calls.external || []), url]; } },
  };
  const queued = [], timers = new Map();
  let timerId = 0;
  const context = vm.createContext({
    require(id) {
      if (id === 'electron') return electron;
      if (id === './account-monitor.cjs') return {
        DEFAULT_INTERVAL_MS: 300000,
        createAccountMonitor: config => {
          const monitor = { config, started: false, stopped: false, checked: [], start() { this.started = true; }, stop() { this.stopped = true; return Promise.resolve(); }, markChecked(id) { this.checked.push(id); } };
          calls.monitors.push(monitor);return monitor;
        },
      };
      if (id === './web-host.cjs') return { createWebHost: () => host };
      if (id === './store.cjs') return { createStore: async () => store };
      if (id === './native-upload.cjs') return {
        startNativeUpload: async input => {
          if (hooks.beforeSubmit) await hooks.beforeSubmit(input);
          await input.onSubmitting();
          calls.native++; calls.nativeFiles.push(input); listed = true;
          if (hooks.native) await hooks.native(input);
        },
        readProgress: async () => hooks.progress?.() ?? null,
        clearProgress: async () => {},
      };
      if (id.startsWith('./providers/')) return { createAdapter: input => { calls.factoryContexts.push(input); return hooks.factory ? hooks.factory(input) : adapter; } };
      return localRequire(id);
    },
    __dirname: path.dirname(sourcePath),
    process: { env: { DUAL_DRIVE_HOME: root, ...(pacingMs === null ? {} : { DUAL_DRIVE_PACING_MS: pacingMs }) }, execPath: process.execPath },
    console,
    URL,
    Date: class extends Date { static now() { return clock.now; } },
    setTimeout: (callback, delay) => {
      const id = ++timerId;
      calls.timerDelays.push(delay);
      timers.set(id, callback);
      if (!hooks.holdTimer?.(delay)) {
        clock.now += delay;
        queueMicrotask(() => { const next = timers.get(id); timers.delete(id); next?.(); });
      }
      return id;
    },
    clearTimeout: id => timers.delete(id),
    setImmediate: callback => { queued.push(callback); },
  });
  vm.runInContext(`${source}\n;globalThis.taskTest = { actions, pump, activeJobs, normalizeOptions, matchesCopyName, inspect, websiteChanged, restoreAccounts, createWindow, init(value, browserHost) { store=value; host=browserHost; }, setWindow(value) { window=value; }, grant(file) { fileGrants.add(path.resolve(file)); }, revokeGrants() { fileGrants.clear(); } };`, context, { filename: sourcePath });
  const api = context.taskTest;
  api.init(store, host);
  cleanup = () => calls.appEvents.get('before-quit')({ preventDefault() {} });
  api.grant(file);
  const job = (patch = {}) => store.saveJob({ id: 'job-42', accountId: account.id, provider, name: 'sample.txt', localPaths: [file], target: accountTarget, options, kind: 'upload', status: 'queued', progress: 0, size: 3, transferred: 0, stageMessage: '', ...patch });
  const captureStates = () => api.setWindow({ isDestroyed: () => false, webContents: { send: sendState } });
  const reopenStore = async () => {
    store.close();
    store = await createStore({ dbPath: path.join(root, 'data/panel.sqlite') });
    api.init(store, host);
    return store;
  };
  return { ...api, root, account, file, entry, calls, store, adapter, host, hooks, web, clock, observed, job, queued, timers, target: accountTarget, captureStates, reopenStore };
}

function localFile(f, name, content) {
  const file = path.join(f.root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  f.grant(file);
  return file;
}

function savedShare(f, patch = {}) {
  return f.store.saveShare({ accountId: f.account.id, provider: f.account.provider, remoteId: f.entry.id, remoteShareId: 'originalShare', name: f.entry.name, path: f.entry.path, url: `https://pan.${f.account.provider === 'quark' ? 'quark.cn' : 'baidu.com'}/s/originalLink`, code: 'a1b2', ...patch });
}

function batchDrive(f) {
  const listings = new Map([[f.target.id, []]]);
  const folders = [], uploads = [], navigations = [];
  let current = f.target;
  function entryFor(parent, name, isDirectory, size = 0) {
    return { ...f.entry, id: `batchItem${folders.length + uploads.length + 1}`, parentId: parent.id, path: path.posix.join(parent.path, name), name, isDirectory, size };
  }
  f.adapter.currentDirectory = async () => current;
  f.adapter.list = async directory => {
    assert.ok(listings.has(directory.id), `Unknown directory: ${directory.id}`);
    return { entries: [...listings.get(directory.id)], complete: true };
  };
  f.adapter.createFolder = async (parent, name) => {
    const siblings = listings.get(parent.id);
    const actualName = siblings.some(entry => entry.name === name) ? `${name}(1)` : name;
    const folder = entryFor(parent, actualName, true);
    folders.push(folder); siblings.push(folder); listings.set(folder.id, []);
    return folder;
  };
  f.host.navigate = async (value, id) => {
    assert.equal(id, f.account.id);
    navigations.push(value);
    const url = new URL(value);
    const found = [f.target, ...folders].find(entry => f.account.provider === 'quark'
      ? url.hash === `#/list/all/${entry.id}${entry.id === '0' ? '' : '-' + encodeURIComponent(entry.name)}`
      : new URLSearchParams(url.hash.split('?')[1]).get('path') === entry.path);
    assert.ok(found, `Unknown navigation: ${value}`);
    current = found; f.web.url = value;
  };
  const hasFiles = file => fs.statSync(file).isFile() || fs.readdirSync(file).some(child => hasFiles(path.join(file, child)));
  function upload(parent, file) {
    const isDirectory = fs.statSync(file).isDirectory();
    const entry = entryFor(parent, path.basename(file), isDirectory, isDirectory ? 0 : fs.statSync(file).size);
    uploads.push(entry); listings.get(parent.id).push(entry);
    if (isDirectory) {
      listings.set(entry.id, []);
      for (const name of fs.readdirSync(file)) if (hasFiles(path.join(file, name))) upload(entry, path.join(file, name));
    }
  }
  f.hooks.native = async ({ file }) => upload(current, file);
  return { listings, folders, uploads, navigations };
}

function dualDrive(f) {
  const other = f.store.addAccount({ provider: f.account.provider === 'quark' ? 'baidu' : 'quark', name: 'Second drive' });
  f.store.updateAccount(other.id, { remoteUserId: 'owner-42' });
  const views = new Map();
  for (const account of [f.account, other]) {
    const target = { id: account.provider === 'quark' ? '0' : 'root', path: '/', name: '/' };
    const entry = { ...f.entry, accountId: account.id, provider: account.provider, parentId: target.id };
    const adapter = {
      ...f.adapter,
      capabilities: { passwordModes: account.provider === 'baidu' ? ['random', 'custom'] : ['none', 'random', 'custom'], expireDays: [0, 1, 7, 30] },
      inspect: async () => ({ connection: 'connected', remoteUserId: 'owner-42', directory: target }),
      createShare: async (entry, options) => {
        f.calls.share++; f.calls.sharedEntries.push(entry);
        return { remoteShareId: `share-${f.calls.share}`, url: `https://pan.${account.provider === 'quark' ? 'quark.cn' : 'baidu.com'}/s/multiShare${f.calls.share}`, code: options.passwordMode === 'none' ? '' : options.password };
      },
    };
    const view = { ...f, account, entry, target, adapter, host: { ...f.host }, hooks: {} };
    views.set(account.id, { ...view, drive: batchDrive(view), hooks: view.hooks });
  }
  f.hooks.factory = context => views.get(context.account.id).adapter;
  f.hooks.native = input => views.get(input.webContents.accountId).hooks.native(input);
  f.host.navigate = (url, id) => views.get(id).host.navigate(url, id);
  return views;
}

const flush = () => new Promise(resolve => setImmediate(resolve));

async function relayFixture(t) {
  const f=await fixture(t);
  const [dest,source]=dualDrive(f).values();
  for(const {account} of [dest,source])f.store.updateAccount(account.id,{connection:'connected'});
  const link={provider:'baidu',url:'https://pan.baidu.com/s/1relayExample',code:'a1b2'};
  const input={mode:'cross',links:[link],autoMerge:true,targets:[{accountId:dest.account.id,target:dest.target,options}]};
  let reads=0;
  const file=(name='sample.txt',content='abc')=>({id:'source-'+name,name,size:Buffer.byteLength(content),isDirectory:false,
    open:async()=>{reads++;return new Response(content);}});
  source.adapter.resolveDownload=async()=>[file()];
  const stage=path.join(f.root,'tmp','pannest-relay');
  return {f,dest,source,input,file,reads:()=>reads,stage,empty:()=>!fs.existsSync(stage)||!fs.readdirSync(stage).length};
}

test('cross-drive TXT uploads from project tmp, cleans before sharing and never reuploads on share retry after restart',async t=>{
  const {f,dest,source,input,reads,stage,empty}=await relayFixture(t);
  const create=dest.adapter.createShare;
  let cleanAtShare=false;
  dest.adapter.createShare=async()=>{cleanAtShare=empty();throw Object.assign(Error('reject'),{code:'QUARK_API_ERROR',remoteCode:500});};
  f.hooks.beforeSubmit=async({file})=>{
    assert.equal(path.dirname(path.dirname(file)),stage);
    assert.equal(fs.readFileSync(file,'utf8'),'abc');
    assert.equal(f.actions.previewTransferBatch({...input,skipSaved:false}).duplicates,1);
  };
  assert.equal(f.actions.previewTransferBatch(input).total,1);assert.equal(reads(),0);
  const {jobs:[job]}=await f.actions.startTransferBatch(input);
  assert.equal(job.sourceProvider,'baidu');assert.equal(job.sourceAccountId,source.account.id);
  assert.deepEqual(job.localPaths,[]);
  await f.pump(dest.account.id);
  assert.equal(f.store.getJob(job.id).status,'failed');assert.ok(cleanAtShare);
  const db=await f.reopenStore();dest.adapter.createShare=create;
  assert.equal(db.getJob(job.id).sourceAccountId,source.account.id);
  await f.actions.retryJob(job.id);await f.pump(dest.account.id);
  assert.equal(db.getJob(job.id).status,'completed');assert.ok(db.getJob(job.id).shareId);
  assert.equal(f.calls.native,1);assert.equal(reads(),1);assert.equal(f.calls.reauthorized,0);
  assert.ok(empty());assert.equal(db.getSetting(`upload-attempt:${job.id}`,null),null);
});

test('cross-drive partial completion checks file contents, resumes only missing files and groups top-level shares',async t=>{
  const {f,dest,source,input,file,empty}=await relayFixture(t);
  let content='abc';
  source.adapter.resolveDownload=async()=>[file('a.txt',content),file('b.txt','def')];
  const {jobs:[job],batchId}=await f.actions.startTransferBatch(input);
  f.hooks.beforeSubmit=async({file})=>{if(path.basename(file)==='b.txt')throw Error('offline');};
  await f.pump(dest.account.id);
  assert.equal(f.store.getJob(job.id).error,'offline');assert.ok(empty());
  assert.equal(f.store.getSetting(`transfer-attempt:${job.id}`).confirmed.length,1);
  content='xyz';delete f.hooks.beforeSubmit;
  await f.actions.retryTransferBatch(batchId);await f.pump(dest.account.id);
  assert.match(f.store.getJob(job.id).error,/来源内容已改变/);assert.ok(empty());
  content='abc';await f.actions.retryTransferBatch(batchId);await f.pump(dest.account.id);
  assert.equal(f.store.getJob(job.id).status,'completed');assert.ok(empty());
  assert.deepEqual(dest.drive.uploads.map(e=>e.name),['a.txt','b.txt']);
  assert.equal(f.store.listCards().length,1);assert.equal(f.store.listCards()[0].shares.length,2);
});

test('cross-drive uncertain delivery blocks batch and manual replay, even with skipSaved off',async t=>{
  const {f,dest,input,reads,empty}=await relayFixture(t);
  f.hooks.native=async()=>{throw Error('lost response');};
  const {jobs:[job],batchId}=await f.actions.startTransferBatch(input);
  await f.pump(dest.account.id);assert.ok(empty());
  assert.equal(f.store.getSetting(`transfer-attempt:${job.id}`).phase,'submitting');
  assert.equal(f.actions.previewTransferBatch({...input,skipSaved:false}).total,0);
  assert.equal((await f.actions.retryTransferBatch(batchId)).queued,0);
  await f.actions.retryJob(job.id);await f.pump(dest.account.id);
  assert.match(f.store.getJob(job.id).error,/上次跨盘上传结果未确认/);
  assert.equal(reads(),1);assert.equal(f.calls.native,1);assert.ok(empty());
});

test('cross-drive planner binds the chosen source, rejects identity drift and never queues a same-provider relay',async t=>{
  const {f,dest,source,input,reads}=await relayFixture(t);
  const other=f.store.addAccount({provider:'baidu',name:'Other'});
  f.store.updateAccount(other.id,{remoteUserId:'second',connection:'connected'});
  assert.throws(()=>f.actions.previewTransferBatch(input),/来源账号/);
  input.sourceAccounts={baidu:source.account.id};
  assert.equal(f.actions.previewTransferBatch({...input,targets:[{accountId:other.id,target:source.target,options}]}).total,0);
  const {jobs:[job]}=await f.actions.startTransferBatch(input);
  f.store.updateAccount(source.account.id,{remoteUserId:'changed'});
  await f.pump(dest.account.id);
  assert.match(f.store.getJob(job.id).error,/来源账号已变化/);assert.equal(reads(),0);assert.equal(f.calls.native,0);
});

test('upload plus native share records the real remote identity in SQLite', async t => {
  const f = await fixture(t);
  f.job();
  await f.pump(f.account.id);
  const saved = f.store.getJob('job-42');
  assert.equal(saved.status, 'completed');
  assert.equal(saved.remoteEntry.id, f.entry.id);
  assert.equal(f.store.getShare(saved.shareId).remoteId, f.entry.id);
  assert.equal(f.calls.native, 1);
  assert.equal(f.calls.share, 1);
});

test('a failed share retries only sharing and keeps the queued extraction code', async t => {
  const f = await fixture(t);
  const create = f.adapter.createShare;
  f.adapter.createShare = async () => { f.calls.share++; throw Object.assign(new Error('Explicit API rejection'), { code: 'QUARK_API_ERROR', remoteCode: 500 }); };
  f.job();
  await f.pump(f.account.id);
  assert.equal(f.store.getJob('job-42').status, 'failed');
  assert.equal(f.store.getJob('job-42').remoteEntry.id, f.entry.id);
  f.adapter.createShare = create;
  await f.actions.retryJob('job-42');
  await f.pump(f.account.id);
  assert.equal(f.store.getJob('job-42').status, 'completed');
  assert.equal(f.store.getJob('job-42').options.password, 'a1b2');
  assert.equal(f.calls.native, 1);
});

test('changed official-page directory is refused before submitting to the wrong target', async t => {
  const f = await fixture(t);
  let checks = 0;
  f.adapter.currentDirectory = async () => ++checks === 1 ? target : { id: 'other', path: '/Other', name: 'Other' };
  f.job();
  await f.pump(f.account.id);
  assert.equal(f.calls.native, 0);
  assert.equal(f.store.getJob('job-42').status, 'failed');
  assert.match(f.store.getJob('job-42').error, /无法打开上传目标目录/);
  assert.equal(f.store.getSetting('upload-attempt:job-42', null), null);
});

test('a transient directory reset before native submission is repaired without asking the user to navigate', async t => {
  for (const provider of ['baidu', 'quark']) await t.test(provider, async t => {
    const f = await fixture(t, { provider });
    let current = f.target, attempts = 0;
    f.adapter.currentDirectory = async () => current;
    f.host.navigate = async (url, id) => { f.calls.navigated.push({ url, id }); current = f.target; };
    f.hooks.beforeSubmit = async () => { if (++attempts === 1) current = { id: 'other', path: '/Other', name: 'Other' }; };
    f.job();
    await f.pump(f.account.id);
    assert.equal(f.store.getJob('job-42').status, 'completed');
    assert.equal(f.calls.native, 1);
    assert.equal(attempts, 2);
    assert.equal(f.calls.navigated.length, 1);
    assert.equal(f.calls.selected.length, 0);
    assert.equal(f.calls.platforms.length, 0);
    if (provider === 'baidu') assert.match(f.calls.navigated[0].url, /#\/index\?category=all&path=%2F$/);
  });
});

test('a full account refuses new uploads and transfers, not other jobs or reconciliation',async t=>{
  const f=await fixture(t);let writes=0;
  f.adapter.quota=async()=>({used:101*1024**3,total:10*1024**3,updatedAt:new Date().toISOString()});
  f.adapter.transferShare=async()=>{writes++;return {entries:[f.entry]}};
  f.job();await f.pump(f.account.id);
  const upload=f.store.getJob('job-42');assert.equal(upload.status,'failed');assert.match(upload.error,/夸克网盘空间已满/);
  assert.equal(f.calls.native,0);assert.equal(f.store.getSetting('upload-attempt:job-42',null),null);
  const [transfer]=await f.actions.startTransfer({accountId:f.account.id,target,links:[{url:'https://pan.quark.cn/s/Example'}],options});
  await f.pump(f.account.id);assert.equal(writes,0);assert.match(f.store.getJob(transfer.id).error,/空间已满/);
  f.store.setSetting('upload-attempt:job-42',{submitted:true,beforeIds:[],isDirectory:false,size:3});
  f.adapter.list=async()=>({entries:[f.entry],complete:true});await f.actions.retryJob('job-42');await f.pump(f.account.id);
  assert.equal(f.store.getJob('job-42').status,'completed');assert.equal(f.calls.native,0);
});

test('an upload rejected by the platform stops immediately with its actual capacity reason',async t=>{
  const f=await fixture(t);
  f.hooks.native=async()=>{f.observed.responses.push({at:f.clock.now,url:'https://drive-pc.quark.cn/1/clouddrive/file/upload/pre',body:{code:413,message:'容量不足'}});};
  f.adapter.list=async()=>({entries:[],complete:true});
  f.job();await f.pump(f.account.id);assert.match(f.store.getJob('job-42').error,/空间不足/);
  assert.equal(f.calls.native,1);assert.equal(f.calls.share,0);
});

test('small file stuck at 99 percent stops waiting and cannot be duplicated on retry',async t=>{
  const f=await fixture(t);f.hooks.progress=()=>({loaded:3,requests:1});
  f.adapter.list=async()=>({entries:[],complete:true});f.job();const start=f.clock.now;
  await f.pump(f.account.id);const job=f.store.getJob('job-42');
  assert.equal(job.status,'failed');assert.match(job.error,/尚未确认/);assert.ok(f.clock.now-start<100000);
  await f.actions.retryJob('job-42');await f.pump(f.account.id);
  assert.equal(f.calls.native,1);assert.equal(f.calls.share,0);
});

test('UC reloading the current folder obtains a fresh website list before native upload',async t=>{
  const f=await fixture(t,{provider:'uc'});
  let reloads=0,seenAt=0;
  f.host.getContext(f.account.id).webContents.reload=()=>{reloads++;seenAt=f.clock.now;};
  f.adapter.navigationSnapshot=async(dir,{since})=>({ready:dir.id===f.target.id&&seenAt>=since});
  f.job({options:{...options,autoShare:false}});
  await f.pump(f.account.id);
  assert.equal(reloads,1);assert.equal(f.calls.navigated.length,0);
  assert.equal(f.calls.native,1);assert.equal(f.store.getJob('job-42').status,'completed');
});

test('Baidu upload waits for a fresh website directory listing instead of trusting an early matching URL', async t => {
  const f = await fixture(t, { provider: 'baidu' });
  let ownListReady = false, samples = 0;
  f.adapter.navigationSnapshot = async (_target, { since }) => {
    assert.ok(Number.isFinite(since));
    samples++;
    if (samples >= 4) ownListReady = true;
    return { directory: f.target, ready: ownListReady };
  };
  f.hooks.beforeSubmit = async () => { assert.equal(ownListReady, true); };
  f.job();
  await f.pump(f.account.id);
  assert.equal(f.store.getJob('job-42').status, 'completed');
  assert.equal(f.calls.native, 1);
  assert.equal(f.calls.navigated.length, 1, 'A fresh page navigation supplies its own observed listing.');
  assert.ok(samples >= 6);
});

test('Baidu upload follows its frozen Chinese target while native tools may browse other directories', async t => {
  const f = await fixture(t, { provider: 'baidu' });
  const destination = { id: 'folder42', path: '/示例/示例目录', name: '示例目录' };
  const entry = { ...f.entry, parentId: destination.id, path: `${destination.path}/sample.txt` };
  const listedPaths = [];
  f.adapter.currentDirectory = async () => {
    const url = new URL(f.web.url), pathname = new URLSearchParams(url.hash.split('?')[1]).get('path') || '/';
    return pathname === destination.path ? destination : f.target;
  };
  f.adapter.list = async dir => { listedPaths.push(dir.path); return { entries: f.calls.native ? [entry] : [], complete: true }; };
  f.job({ target: destination });
  await f.pump(f.account.id);
  const saved = f.store.getJob('job-42');
  assert.equal(saved.status, 'completed');
  assert.equal(saved.target.path, destination.path);
  assert.equal(saved.remoteEntry.path, entry.path);
  assert.ok(listedPaths.every(value => value === destination.path));
  const navigated = new URL(f.calls.navigated[0].url);
  assert.equal(navigated.hash.split('?')[0], '#/index');
  assert.equal(new URLSearchParams(navigated.hash.split('?')[1]).get('path'), destination.path);
});

test('native folder CRUD passes any supplied root or nested directory without navigating the official worker', async t => {
  const f = await fixture(t, { provider: 'baidu' });
  const listings = new Map([['/', []]]);
  f.adapter.createFolder = async (parent, name) => {
    const entry = { ...f.entry, id: `folder${listings.size}`, name, path: path.posix.join(parent.path, name), parentId: parent.id, isDirectory: true, size: 0 };
    listings.get(parent.path).push(entry); listings.set(entry.path, []); return entry;
  };
  f.adapter.list = async dir => ({ entries: [...listings.get(dir.path)], complete: true });
  const a = await f.actions.createFolder(f.account.id, f.target, '资料');
  const b = await f.actions.createFolder(f.account.id, f.target, '另一目录');
  const nested = await f.actions.createFolder(f.account.id, { id: a.id, path: a.path, name: a.name }, '子目录');
  assert.equal((await f.actions.listFiles(f.account.id, f.target)).entries.length, 2);
  assert.equal((await f.actions.listFiles(f.account.id, { id: a.id, path: a.path, name: a.name })).entries[0].id, nested.id);
  assert.equal((await f.actions.listFiles(f.account.id, { id: b.id, path: b.path, name: b.name })).entries.length, 0);
  assert.equal(f.calls.navigated.length, 0);
  assert.equal(f.calls.platforms.length, 0);
});

test('account identity change before native submission blocks upload', async t => {
  const f = await fixture(t);
  let checks = 0;
  f.adapter.inspect = async () => ({ connection: 'connected', remoteUserId: ++checks === 1 ? 'owner-42' : 'different-owner', directory: target });
  f.job();
  await f.pump(f.account.id);
  assert.equal(f.calls.native, 0);
  assert.equal(f.store.getJob('job-42').status, 'failed');
  assert.equal(f.store.listAccounts()[0].remoteUserId, 'owner-42');
});

test('cancellation during account inspection never submits the pending upload', async t => {
  const f = await fixture(t);
  const entered = deferred(), result = deferred();
  f.adapter.inspect = () => { entered.resolve(); return result.promise; };
  f.job();
  const pump = f.pump(f.account.id);
  await entered.promise;
  f.actions.cancelJob('job-42');
  result.resolve({ connection: 'connected', remoteUserId: 'owner-42', directory: target });
  await pump;
  assert.equal(f.calls.native, 0);
  assert.equal(f.store.getJob('job-42').status, 'cancelled');
});

test('cancellation while checking the remote upload cannot be overwritten by its late result', async t => {
  const f = await fixture(t);
  const entered = deferred(), result = deferred();
  let count = 0;
  f.adapter.list = async () => { if (++count === 1) return { entries: [], complete: true }; entered.resolve(); return result.promise; };
  f.job();
  const pump = f.pump(f.account.id);
  await entered.promise;
  f.actions.cancelJob('job-42');
  result.resolve({ entries: [f.entry], complete: true });
  await pump;
  assert.equal(f.store.getJob('job-42').status, 'cancelled');
  assert.equal(f.calls.share, 0);
});

test('cancelled work cannot be retried until its active operation has settled', async t => {
  const f = await fixture(t);
  const entered = deferred(), result = deferred();
  f.adapter.inspect = () => { entered.resolve(); return result.promise; };
  f.job();
  const pump = f.pump(f.account.id);
  await entered.promise;
  f.actions.cancelJob('job-42');
  await assert.rejects(f.actions.retryJob('job-42'), /等待|停止/);
  result.resolve({ connection: 'connected', remoteUserId: 'owner-42', directory: target });
  await pump;
  assert.equal(f.store.getJob('job-42').status, 'cancelled');
});

test('terminal completed tasks cannot be changed to cancelled', async t => {
  const f = await fixture(t);
  f.job({ status: 'completed', remoteEntry: f.entry, progress: 100 });
  assert.throws(() => f.actions.cancelJob('job-42'), /结束|取消/);
  assert.equal(f.store.getJob('job-42').status, 'completed');
});

test('an interrupted submitted upload reconciles its remote id without submitting again', async t => {
  const f = await fixture(t);
  f.adapter.list = async () => ({ entries: [f.entry], complete: true });
  f.job();
  f.store.setSetting('upload-attempt:job-42', { submitted: true, beforeIds: [], isDirectory: false, size: 3 });
  await f.pump(f.account.id);
  assert.equal(f.store.getJob('job-42').status, 'completed');
  assert.equal(f.calls.native, 0);
  assert.equal(f.calls.share, 1);
});

test('a saved provider task is resumed without issuing another share creation', async t => {
  const f = await fixture(t);
  f.adapter.createShare = async () => { f.calls.share++; throw Object.assign(new Error('Task pending'), { code: 'QUARK_TASK_PENDING', taskId: 'task-42' }); };
  f.adapter.resumeShare = async (_entry, savedOptions, checkpoint) => {
    f.calls.resumed++;
    assert.equal(savedOptions.password, 'a1b2');
    assert.equal(checkpoint.taskId, 'task-42');
    return { remoteShareId: 'share-42', taskId: 'task-42', url: 'https://pan.quark.cn/s/taskTest', code: 'a1b2' };
  };
  f.job({ kind: 'share', localPaths: [], remoteEntry: f.entry });
  await f.pump(f.account.id);
  assert.equal(f.store.getSetting('share-attempt:job-42', null).taskId, 'task-42');
  await f.actions.retryJob('job-42');
  await f.pump(f.account.id);
  assert.equal(f.store.getJob('job-42').status, 'completed');
  assert.equal(f.calls.share, 1);
  assert.equal(f.calls.resumed, 1);
  assert.equal(f.calls.native, 0);
});

test('a late share response is retained after cancellation and recovered without recreation', async t => {
  const f = await fixture(t);
  const entered = deferred(), result = deferred();
  f.adapter.createShare = () => { f.calls.share++; entered.resolve(); return result.promise; };
  f.job({ kind: 'share', localPaths: [], remoteEntry: f.entry });
  const pump = f.pump(f.account.id);
  await entered.promise;
  f.actions.cancelJob('job-42');
  result.resolve({ remoteShareId: 'share-42', url: 'https://pan.quark.cn/s/taskTest', code: 'a1b2' });
  await pump;
  assert.equal(f.store.getJob('job-42').status, 'cancelled');
  assert.equal(f.store.listCards().length, 0);
  assert.equal(f.store.getSetting('share-attempt:job-42', null).phase, 'ready');
  await f.actions.retryJob('job-42');
  await f.pump(f.account.id);
  assert.equal(f.store.getJob('job-42').status, 'completed');
  assert.equal(f.calls.share, 1);
});

test('repository actions preserve pure output and explicit cross-provider card grouping', async t => {
  const f = await fixture(t);
  const baidu = f.store.addAccount({ provider: 'baidu', name: 'Other test account' });
  const a = f.store.saveShare({ accountId: f.account.id, provider: 'quark', remoteId: 'file-a', remoteShareId: 'share-a', name: 'First.zip', path: '/First.zip', url: 'https://pan.quark.cn/s/testA', code: '' });
  const b = f.store.saveShare({ accountId: baidu.id, provider: 'baidu', remoteId: '42', remoteShareId: '43', name: 'Second.zip', path: '/Second.zip', url: 'https://pan.baidu.com/s/testB?pwd=a1b2', code: 'a1b2' });
  const expected = `${b.url}\na1b2\n\n${a.url}`;
  assert.equal(f.actions.copyShares([b.id, a.id]), expected);
  const exported = f.actions.exportShares([b.id, a.id]);
  assert.equal(fs.readFileSync(exported, 'utf8'), expected);
  assert.equal(path.dirname(exported), path.join(path.dirname(f.file), 'exports'));
  f.actions.mergeShares([b.id, a.id]);
  assert.equal(f.store.listCards().length, 1);
  assert.equal(f.store.listCards()[0].shares.length, 2);
  f.actions.removeCard(f.store.listCards()[0].id);
  assert.equal(f.store.listCards().length, 0);
  assert.equal(f.calls.share, 0);
  assert.equal(f.calls.native, 0);
});

test('unknown share submission is held for reconciliation instead of duplicated', async t => {
  const f = await fixture(t);
  f.job({ kind: 'share', localPaths: [], remoteEntry: f.entry });
  f.store.setSetting('share-attempt:job-42', { phase: 'submitting' });
  await f.pump(f.account.id);
  assert.equal(f.store.getJob('job-42').status, 'failed');
  assert.equal(f.calls.native, 0);
  assert.equal(f.calls.share, 0);
});

test('preload exposes and forwards the new account and location contract alongside existing IPC', async () => {
  const calls = [];
  let panel;
  vm.runInNewContext(fs.readFileSync(path.join(path.dirname(sourcePath), 'preload.cjs'), 'utf8'), {
    require: () => ({
      contextBridge: { exposeInMainWorld(name, value) { assert.equal(name, 'panel'); panel = value; } },
      ipcRenderer: { invoke: async (...args) => { calls.push(args); return 'result'; } },
    }),
  });
  const input = { shareId: 'share42', options };
  for (const [method, args] of [
    ['renameCard', ['card42', 'New title']], ['clearFinishedJobs', []], ['reshare', [input]],
    ['stopJobs', [['a','b']]], ['clearFinishedJobs', [['b']]],
    ['loginAccount', ['baidu']], ['loginAccount', ['quark', 'account42']], ['openPlatform', ['account42', target]],
    ['openWebDrive', ['uc']], ['checkAccount', ['account42']], ['locateShare', ['share42']],
    ...wave6Methods.map(method => [method, [{ contract: method }]]),
  ]) {
    assert.equal(await panel[method](...args), 'result');
    assert.deepEqual(calls.at(-1), ['panel:call', method, ...args]);
  }
  for (const method of ['getState', 'addAccount', 'renameAccount', 'removeAccount', 'selectAccount', 'setWebBounds', 'webAction', 'inspectAccount', 'getCurrentDirectory', 'listFiles', 'createFolder', 'getSelection', 'getCapabilities', 'selectLocalFiles', 'getDroppedPaths', 'startUpload', 'shareEntries', 'retryJob', 'cancelJob', 'copyShares', 'exportShares', 'mergeShares', 'removeCard']) {
    assert.equal(typeof panel[method], 'function', `Existing IPC method ${method} must remain available.`);
  }
  assert.equal(Object.isFrozen(panel), true);
});

test('renameCard returns and publishes the updated card without losing share history', async t => {
  const f = await fixture(t);
  const share = savedShare(f);
  f.captureStates();
  const card = f.actions.renameCard(share.cardId, '  Renamed resource  ');
  await flush();
  assert.equal(card.id, share.cardId);
  assert.equal(card.title, 'Renamed resource');
  assert.deepEqual(card.shares.map(value => value.id), [share.id]);
  assert.equal(f.calls.published.at(-1).cards[0].title, card.title);
  assert.throws(() => f.actions.renameCard(share.cardId, '  '));
  assert.throws(() => f.actions.renameCard('missing', 'Title'));
  assert.equal(f.store.listCards()[0].title, card.title);
});

test('large TXT imports, account selection and upload queues have no client count caps', async t => {
  const f = await fixture(t);
  f.store.updateAccount(f.account.id,{connection:'connected'});
  const targets=Array.from({length:12},(_,i)=>{
    const a=i?f.store.addAccount({provider:'quark',name:`demo ${i}`}):f.account;
    if(i)f.store.updateAccount(a.id,{connection:'connected',remoteUserId:'demo-'+i});
    return {accountId:a.id,target,options:{autoShare:false}};
  });
  const paths=Array.from({length:305},(_,i)=>localFile(f,`demo-${i}.txt`,'demo'));
  const {jobs:uploads}=await f.actions.startMultiUpload({paths,targets:[targets[0]],asBatch:true});
  assert.equal(uploads.length,305);
  assert.equal((await f.actions.startMultiUpload({paths:[paths[0]],targets,asBatch:true})).jobs.length,12);
  const source=localFile(f,'links.txt',Array.from({length:219},(_,i)=>`https://pan.quark.cn/s/Test${i}`).join('\n'));
  const {links}=f.actions.parseTransferImport({format:'text',text:fs.readFileSync(source,'utf8')});
  assert.equal(links.length,219);
  assert.equal(f.actions.previewTransferBatch({links,targets}).total,219*12);
  const {jobs}=await f.actions.startTransferBatch({links,targets:[targets[0]]});
  assert.equal(jobs.length,219);
  assert.equal(f.actions.stopJobs(jobs.map(j=>j.id)).stopped,219);
  assert.equal(f.actions.clearFinishedJobs([...jobs,...uploads].map(j=>j.id)).removed,219);
  assert.equal(f.store.listJobs().length,317);
  assert.ok(f.store.listJobs().every(j=>j.status==='queued'));
  assert.equal(f.store.getSetting(`transfer-input:${jobs.at(-1).id}`,null),null);
  assert.equal(f.calls.native,0);
});

test('bulk stop cancels active and queued jobs together, never cancels a different selection',async t=>{
  const f=await fixture(t),gate=deferred(),started=deferred();let interrupted=0;
  f.host.getContext(f.account.id).webContents.reload=()=>{interrupted++;};
  f.hooks.native=async()=>{started.resolve();await gate.promise;};
  f.job({id:'started'});f.job({id:'waiting'});f.job({id:'done',status:'completed'});
  const other=f.store.addAccount({provider:'baidu',name:'other'});
  f.job({id:'out-of-scope',provider:'baidu',accountId:other.id});
  const running=f.pump(f.account.id);await started.promise;
  try{
    assert.equal(f.actions.stopJobs(['started','waiting','waiting','done']).stopped,2);
    assert.equal(f.actions.stopJobs(['started','waiting']).stopped,0);
    assert.equal(interrupted,1);
    assert.equal(f.store.getJob('waiting').status,'cancelled');
    assert.equal(f.store.getJob('started').status,'cancelled');
    assert.equal(f.store.getJob('out-of-scope').status,'queued');
    assert.equal(f.store.getJob('done').status,'completed');
    assert.equal(f.actions.clearFinishedJobs(['started','waiting','out-of-scope']).removed,2);
  }finally{gate.resolve();await running;}
  assert.equal(f.store.getJob('started'),null);assert.equal(f.calls.native,1);assert.equal(f.calls.share,0);
  assert.equal(f.store.getSetting('upload-attempt:started',null),null);
});

test('clearing a cancelled share or transfer never restores a late checkpoint', async t=>{
  for(const kind of ['transfer','share'])await t.test(kind,async t=>{
    const f=await fixture(t),gate=deferred(),start=deferred();
    f.job({kind,localPaths:[],...(kind==='share'?{remoteEntry:f.entry}:{})});
    f.store.setSetting('transfer-input:job-42',{url:'https://pan.quark.cn/s/Test',code:''});
    f.adapter.transferShare=async ({onSubmitting})=>{await onSubmitting();start.resolve();await gate.promise;return {entries:[f.entry]};};
    f.adapter.createShare=async()=>{start.resolve();await gate.promise;return {remoteShareId:'demo',url:'https://pan.quark.cn/s/Test'};};
    const pump=f.pump(f.account.id);await start.promise;
    try{assert.equal(f.actions.stopJobs(['job-42']).stopped,1);assert.equal(f.actions.clearFinishedJobs(['job-42']).removed,1);}
    finally{gate.resolve();await pump;}
    assert.equal(f.store.getJob('job-42'),null);assert.equal(f.store.getSetting(`${kind}-attempt:job-42`,null),null);
    assert.deepEqual(f.store.listCards(),[]);
  });
});

test('clearFinishedJobs publishes an exact count and retains pending work and resource cards', async t => {
  const f = await fixture(t);
  const share = savedShare(f);
  const statuses = ['completed', 'cancelled', 'failed', 'queued', 'uploading', 'confirming', 'sharing', 'interrupted'];
  for (const status of statuses) f.job({ id: status, status, shareId: share.id, cardId: share.cardId });
  f.captureStates();
  assert.deepEqual(f.actions.clearFinishedJobs(), { removed: 3 });
  await flush();
  assert.deepEqual(f.store.listJobs().map(job => job.status).sort(), statuses.slice(3).sort());
  assert.equal(f.calls.published.at(-1).jobs.length, 5);
  assert.equal(f.store.getShare(share.id).cardId, share.cardId);
  assert.equal(f.store.listCards().length, 1);
  assert.deepEqual(f.actions.clearFinishedJobs(), { removed: 0 });
  await flush();
});

test('reshare creates a second native share on the same renamed card without re-uploading', async t => {
  const f = await fixture(t);
  f.job();
  await f.pump(f.account.id);
  const original = f.store.getShare(f.store.getJob('job-42').shareId);
  f.actions.renameCard(original.cardId, 'Historical resource');
  const job = f.actions.reshare({ shareId: original.id, options: { ...options, autoShare: false, expireDays: 30 } });
  assert.equal(job.kind, 'share');
  assert.equal(job.status, 'queued');
  assert.equal(job.cardId, original.cardId);
  assert.equal(job.options.autoShare, true);
  assert.equal(job.options.expireDays, 30);
  assert.equal(job.localPaths.length, 0);
  await f.pump(f.account.id);
  const saved = f.store.getJob(job.id);
  assert.equal(saved.status, 'completed');
  assert.notEqual(saved.shareId, original.id);
  assert.equal(f.store.getShare(saved.shareId).remoteId, original.remoteId);
  assert.equal(f.store.getShare(saved.shareId).cardId, original.cardId);
  assert.equal(f.store.listCards().length, 1);
  assert.equal(f.store.listCards()[0].title, 'Historical resource');
  assert.deepEqual(f.store.listCards()[0].shares.map(share => share.id), [original.id, saved.shareId]);
  assert.deepEqual(f.store.getShare(original.id), original);
  assert.equal(f.calls.native, 1);
  assert.equal(f.calls.share, 2);
});

test('reshare restores saved directory metadata rather than treating a batch folder as a file', async t => {
  const f = await fixture(t);
  const entry = { ...f.entry, id: 'folder42', parentId: 'reports42', name: 'Batch', path: '/Reports/Batch', isDirectory: true, size: 0 };
  const share = savedShare(f, { remoteId: entry.id, name: entry.name, path: entry.path });
  f.store.setSetting(`file-location:${f.account.id}:${entry.id}`, entry);
  const job = f.actions.reshare({ shareId: share.id, options });
  assert.deepEqual({ ...job.remoteEntry }, entry);
  assert.equal(job.target.id, 'reports42');
  assert.equal(job.target.path, '/Reports');
  await f.pump(f.account.id);
  assert.equal(f.calls.sharedEntries[0].isDirectory, true);
  assert.equal(f.calls.sharedEntries[0].id, entry.id);
  assert.equal(f.calls.native, 0);
  assert.equal(f.store.listCards()[0].shares.length, 2);
});

test('reshare supplies a valid RemoteEntry when historical location metadata is absent', async t => {
  for (const provider of ['baidu', 'quark']) await t.test(provider, async t => {
    const f = await fixture(t, { provider });
    const share = savedShare(f);
    const job = f.actions.reshare({ shareId: share.id });
    assert.equal(job.remoteEntry.id, share.remoteId);
    assert.equal(job.remoteEntry.parentId, provider === 'baidu' ? 'root' : '0');
    assert.equal(job.remoteEntry.accountId, f.account.id);
    assert.equal(job.remoteEntry.provider, provider);
    assert.equal(job.remoteEntry.isDirectory, false);
    assert.equal(job.remoteEntry.size, 0);
    await f.pump(f.account.id);
    assert.equal(f.store.getJob(job.id).status, 'completed');
    assert.equal(f.calls.native, 0);
    assert.equal(f.store.listCards()[0].shares.length, 2);
  });
});

test('reshare rejects missing shares, mismatched accounts and stale saved remote identities', async t => {
  const f = await fixture(t);
  assert.throws(() => f.actions.reshare({ shareId: 'missing' }), /分享记录不存在/);
  const share = savedShare(f);
  const key = `file-location:${f.account.id}:${share.remoteId}`;
  f.store.setSetting(key, { ...f.entry, id: 'other' });
  assert.throws(() => f.actions.reshare({ shareId: share.id }), /远程文件不对应/);
  f.store.setSetting(key, { ...f.entry, accountId: 'other' });
  assert.throws(() => f.actions.reshare({ shareId: share.id }), /账号不对应/);
  const getShare = f.store.getShare;
  f.store.getShare = () => ({ ...share, provider: 'baidu' });
  assert.throws(() => f.actions.reshare({ shareId: share.id }), /账号不对应/);
  f.store.getShare = () => ({ ...share, accountId: 'missing' });
  assert.throws(() => f.actions.reshare({ shareId: share.id }), /账号不存在/);
  f.store.getShare = getShare;
  assert.equal(f.store.listJobs().length, 0);
  assert.equal(f.calls.share, 0);
});

test('upload options validate conflict policies and trimmed safe batch folder names', async t => {
  const f = await fixture(t);
  assert.equal(f.normalizeOptions().conflictPolicy, 'stop');
  for (const conflictPolicy of ['stop', 'skip', 'keep_both']) assert.equal(f.normalizeOptions({ conflictPolicy }).conflictPolicy, conflictPolicy);
  for (const conflictPolicy of ['', 'replace', null, 1, {}, true]) assert.throws(() => f.normalizeOptions({ conflictPolicy }), /重名处理策略/);
  for (const batchFolderName of [undefined, '', '   ']) assert.equal(Object.hasOwn(f.normalizeOptions({ batchFolderName }), 'batchFolderName'), false);
  assert.equal(f.normalizeOptions({ batchFolderName: '  Batch 01  ' }).batchFolderName, 'Batch 01');
  assert.equal(f.normalizeOptions({ batchFolderName: 'x'.repeat(120) }).batchFolderName.length, 120);
  for (const batchFolderName of ['.', '..', 'a/b', 'a\\b', 'a:b', 'a*b', 'a?b', 'a"b', 'a<b', 'a>b', 'a|b', 'a\0b', 'a\x1fb', 'x'.repeat(121), null, 42, {}]) {
    assert.throws(() => f.normalizeOptions({ batchFolderName }), /批次文件夹名称/);
  }
});

test('normal startUpload retains one job per selected item and persists conflict options', async t => {
  const f = await fixture(t);
  const second = localFile(f, 'second.txt', '12345');
  const jobs = await f.actions.startUpload({ accountId: f.account.id, target, paths: [f.file, second], options: { ...options, conflictPolicy: 'skip', batchFolderName: '  ' } });
  assert.equal(jobs.length, 2);
  assert.deepEqual(Array.from(jobs, job => job.name), ['sample.txt', 'second.txt']);
  assert.deepEqual(Array.from(jobs, job => job.size), [3, 5]);
  for (const job of jobs) {
    assert.equal(job.localPaths.length, 1);
    assert.equal(f.store.getJob(job.id).options.conflictPolicy, 'skip');
    assert.equal(Object.hasOwn(job.options, 'batchFolderName'), false);
  }
  assert.equal(f.calls.native, 0);
});

test('the default stop policy retains the original same-name refusal verbatim', async t => {
  const f = await fixture(t);
  f.adapter.list = async () => ({ entries: [f.entry], complete: true });
  f.job();
  await f.pump(f.account.id);
  assert.equal(f.store.getJob('job-42').error, '目标目录已有同名项目。请在网盘网页明确处理重名或另选目录，避免误覆盖');
  assert.equal(f.calls.native, 0);
  assert.equal(f.calls.share, 0);
});

test('skip avoids native upload and preserves its explanatory completed stage message', async t => {
  const f = await fixture(t);
  f.adapter.list = async () => ({ entries: [{ ...f.entry, size: 99 }], complete: true });
  const [job] = await f.actions.startUpload({ accountId: f.account.id, target, paths: [f.file], options: { ...options, autoShare: false, conflictPolicy: 'skip' } });
  await f.pump(f.account.id);
  const saved = f.store.getJob(job.id);
  assert.equal(saved.status, 'completed');
  assert.equal(saved.remoteEntry.id, f.entry.id);
  assert.equal(saved.progress, 100);
  assert.equal(saved.transferred, 3);
  assert.equal(saved.stageMessage, '目标目录已有同名项目，已按策略跳过上传');
  assert.equal(f.store.getSetting(`upload-attempt:${job.id}`, null), null);
  assert.equal(f.calls.native, 0);
  assert.equal(f.calls.share, 0);
});

test('skip with autoShare creates a native share directly for the existing entry', async t => {
  const f = await fixture(t);
  f.adapter.list = async () => ({ entries: [f.entry], complete: true });
  f.job({ options: { ...options, conflictPolicy: 'skip' } });
  await f.pump(f.account.id);
  const saved = f.store.getJob('job-42');
  assert.equal(saved.status, 'completed');
  assert.equal(f.calls.native, 0);
  assert.equal(f.calls.share, 1);
  assert.equal(f.calls.sharedEntries[0].id, f.entry.id);
  assert.equal(f.store.getShare(saved.shareId).remoteId, f.entry.id);
});

test('skip refuses a same-name entry of a different file type', async t => {
  const f = await fixture(t);
  f.adapter.list = async () => ({ entries: [{ ...f.entry, isDirectory: true }], complete: true });
  f.job({ options: { ...options, conflictPolicy: 'skip' } });
  await f.pump(f.account.id);
  assert.equal(f.store.getJob('job-42').status, 'failed');
  assert.equal(f.store.getJob('job-42').error, '目标目录已有同名但类型不同的项目，无法自动跳过');
  assert.equal(f.calls.native, 0);
  assert.equal(f.calls.share, 0);
});

test('keep_both waits for the new exact-size sample(1).txt and never shares old IDs', async t => {
  const f = await fixture(t);
  const oldCopy = { ...f.entry, id: 'oldCopy', name: 'sample(1).txt', path: '/sample(1).txt' };
  const fresh = { ...oldCopy, id: 'newCopy' };
  let checks = 0;
  f.adapter.list = async () => {
    checks++;
    const entries = [f.entry, oldCopy];
    if (f.calls.native) entries.push({ ...fresh, id: 'wrongSize', size: 2 }, { ...fresh, id: 'wrongType', isDirectory: true });
    if (checks >= 3) entries.push(fresh);
    return { entries, complete: true };
  };
  f.hooks.native = async () => f.observed.responses.push({ at: f.clock.now, url: 'https://drive-pc.quark.cn/file/upload/finish', body: { fid: f.entry.id, other: { fid: oldCopy.id } } });
  f.job({ options: { ...options, conflictPolicy: 'keep_both' } });
  await f.pump(f.account.id);
  const saved = f.store.getJob('job-42');
  assert.equal(saved.status, 'completed');
  assert.equal(saved.remoteEntry.id, fresh.id);
  assert.equal(saved.remoteEntry.name, 'sample(1).txt');
  assert.equal(saved.transferred, 3);
  assert.equal(f.store.getShare(saved.shareId).remoteId, fresh.id);
  assert.equal(f.calls.sharedEntries[0].id, fresh.id);
  assert.equal(f.calls.native, 1);
  assert.equal(f.calls.share, 1);
  assert.equal(checks, 3);
});

test('keep_both ignores late same-size uploads with unrelated names and waits for the actual copy', async t => {
  const f = await fixture(t);
  const late = { ...f.entry, id: 'otherResponse', name: 'private.txt', path: '/private.txt' };
  const fresh = { ...f.entry, id: 'newResponse', name: 'sample (2).txt', path: '/sample (2).txt' };
  let checks=0;
  f.adapter.list = async () => {
    if (!f.calls.native) return { entries: [f.entry], complete: true };
    checks++;
    return { entries: checks === 1 ? [f.entry, late] : [f.entry, late, fresh], complete: checks !== 2 };
  };
  f.hooks.native = async () => f.observed.responses.push({ at: f.clock.now, url: 'https://drive-pc.quark.cn/file/upload/finish', body: { fid: late.id } });
  f.job({ options: { ...options, conflictPolicy: 'keep_both' } });
  await f.pump(f.account.id);
  assert.equal(checks,3);
  assert.equal(f.store.getJob('job-42').remoteEntry.id, fresh.id);
  assert.equal(f.calls.sharedEntries[0].id, fresh.id);
});

test('mixed-account or duplicate selection never leaves the first share queued', async t => {
  const f = await fixture(t);
  for (const second of [f.entry, {...f.entry,id:'foreign',accountId:'other'}]) {
    await assert.rejects(f.actions.shareEntries({accountId:f.account.id, entries:[f.entry,second], options}));
    assert.equal(f.store.listJobs().length,0);
    assert.equal(f.queued.length,0);
  }
  const jobs=await f.actions.shareEntries({accountId:f.account.id,entries:[f.entry],options});
  assert.equal(jobs.length,1);
  assert.equal(jobs[0].target.name,'/');
});

test('manual retry only recreates a Quark share on confirmed terminal failure with no share ID', async t => {
  for (const [status,remoteShareId,allowCreate] of [[3,undefined,true],[3,'existing',false],[999,undefined,false]]) {
    const f=await fixture(t);
    const create=f.adapter.createShare;
    f.adapter.createShare=async()=>{throw Object.assign(new Error('task failed'),{code:'QUARK_TASK_FAILED',taskStatus:status,taskId:'old-task',remoteShareId});};
    f.job({kind:'share',localPaths:[],remoteEntry:f.entry});
    await f.pump(f.account.id);
    assert.equal(f.store.getJob('job-42').status,'failed');
    const marker=f.store.getSetting('share-attempt:job-42');
    assert.equal(marker.phase,allowCreate?'rejected':'pending');
    f.adapter.createShare=create;
    f.adapter.resumeShare=async()=>{f.calls.resumed++;throw new Error('pending');};
    await f.actions.retryJob('job-42');
    await f.pump(f.account.id);
    assert.equal(f.calls.native,0);
    assert.equal(f.calls.share,allowCreate?1:0);
    assert.equal(f.calls.resumed,allowCreate?0:1);
  }
});

test('copy-name matching recognizes native suffixes and requires the original stem and extension', async t => {
  const f = await fixture(t);
  for (const name of ['sample(1).txt', 'sample (1).txt', 'sample_1.txt', 'sample_123456.txt', 'sample - \u526f\u672c.txt']) assert.equal(f.matchesCopyName(name, 'sample.txt', false), true, name);
  for (const name of ['sample(1).bin', 'sample-extra.txt', 'other(1).txt', 'sample.txt', 'sample_abc.txt']) assert.equal(f.matchesCopyName(name, 'sample.txt', false), false, name);
  assert.equal(f.matchesCopyName('Report.v1(2)', 'Report.v1', true), true);
  assert.equal(f.matchesCopyName('Report - \u526f\u672c', 'Report', true), true);
  assert.equal(f.matchesCopyName('ReportElse(1)', 'Report', true), false);
  assert.equal(f.matchesCopyName('report[1](2).txt', 'report[1].txt', false), true);
});

test('keep_both reconciles a submitted renamed copy without another native upload', async t => {
  const f = await fixture(t);
  const fresh = { ...f.entry, id: 'newCopy', name: 'sample_123.txt', path: '/sample_123.txt' };
  f.adapter.list = async () => ({ entries: [f.entry, fresh], complete: true });
  f.job({ options: { ...options, conflictPolicy: 'keep_both' } });
  f.store.setSetting('upload-attempt:job-42', { submitted: true, beforeIds: [f.entry.id], isDirectory: false, size: 3 });
  await f.pump(f.account.id);
  assert.equal(f.store.getJob('job-42').remoteEntry.id, fresh.id);
  assert.equal(f.calls.native, 0);
  assert.equal(f.calls.sharedEntries[0].id, fresh.id);
});

test('keep_both cannot reconcile a pre-existing ID even when an upload response mentions it', async t => {
  const f = await fixture(t);
  f.adapter.list = async () => ({ entries: [f.entry], complete: true });
  f.observed.responses.push({ at: f.clock.now, url: 'https://drive-pc.quark.cn/file/upload/finish', body: { fid: f.entry.id } });
  f.job({ options: { ...options, conflictPolicy: 'keep_both' } });
  f.store.setSetting('upload-attempt:job-42', { submitted: true, beforeIds: [f.entry.id], isDirectory: false, size: 3 });
  await f.pump(f.account.id);
  assert.equal(f.store.getJob('job-42').status, 'failed');
  assert.match(f.store.getJob('job-42').error, /不能确认远程结果/);
  assert.equal(f.calls.native, 0);
  assert.equal(f.calls.share, 0);
});

test('keep_both confirms nested sizes in the new directory copy before sharing', async t => {
  const f = await fixture(t);
  localFile(f, 'Tree.v1/child.txt', 'data');
  const tree = path.join(f.root, 'Tree.v1');
  f.grant(tree);
  const old = { ...f.entry, id: 'oldTree', name: 'Tree.v1', path: '/Tree.v1', isDirectory: true, size: 0 };
  const fresh = { ...old, id: 'newTree', name: 'Tree.v1(1)', path: '/Tree.v1(1)' };
  let childChecks = 0;
  f.adapter.list = async directory => {
    if (directory.id === target.id) return { entries: f.calls.native ? [old, fresh] : [old], complete: true };
    assert.equal(directory.id, fresh.id);
    assert.equal(f.calls.share, 0);
    return { entries: [{ ...f.entry, id: 'newChild', parentId: fresh.id, name: 'child.txt', path: `${fresh.path}/child.txt`, size: ++childChecks === 1 ? 3 : 4 }], complete: true };
  };
  f.job({ name: old.name, localPaths: [tree], options: { ...options, conflictPolicy: 'keep_both' } });
  await f.pump(f.account.id);
  const saved = f.store.getJob('job-42');
  assert.equal(saved.status, 'completed');
  assert.equal(saved.remoteEntry.id, fresh.id);
  assert.equal(saved.transferred, 4);
  assert.equal(childChecks, 2);
  assert.equal(f.calls.native, 1);
  assert.equal(f.calls.sharedEntries[0].id, fresh.id);
});

test('batch upload confirms two exact-size files in one new folder and shares only that folder', async t => {
  const f = await fixture(t);
  const second = localFile(f, 'second.txt', 'wxyz');
  const drive = batchDrive(f);
  drive.listings.get(target.id).push(f.entry, { ...f.entry, id: 'oldSecond', name: 'second.txt', path: '/second.txt', size: 4 });
  const list = f.adapter.list;
  let partialChecks = 0;
  f.adapter.list = async directory => {
    const secondEntry = drive.uploads.find(entry => entry.name === 'second.txt');
    if (secondEntry && directory.id === secondEntry.parentId) {
      assert.equal(f.calls.share, 0);
      secondEntry.size = ++partialChecks < 3 ? 1 : 4;
    }
    return list(directory);
  };
  f.captureStates();
  const [job, extra] = await f.actions.startUpload({ accountId: f.account.id, target, paths: [f.file, second], options: { ...options, batchFolderName: '  Batch 01  ' } });
  assert.equal(extra, undefined);
  assert.equal(job.kind, 'upload');
  assert.equal(job.name, 'Batch 01');
  assert.equal(job.size, 7);
  assert.deepEqual(Array.from(job.localPaths), [f.file, second]);
  await f.pump(f.account.id);
  await flush();
  const saved = f.store.getJob(job.id);
  const batch = drive.folders[0];
  assert.equal(saved.status, 'completed');
  assert.equal(saved.remoteEntry.id, batch.id);
  assert.equal(saved.remoteEntry.isDirectory, true);
  assert.equal(saved.progress, 100);
  assert.equal(saved.transferred, 7);
  assert.equal(drive.folders.length, 1);
  assert.equal(f.calls.native, 2);
  assert.deepEqual(drive.listings.get(batch.id).map(entry => entry.name), ['sample.txt', 'second.txt']);
  assert.equal(f.calls.share, 1);
  assert.equal(f.calls.sharedEntries[0].id, batch.id);
  assert.equal(f.store.getShare(saved.shareId).remoteId, batch.id);
  assert.equal(f.store.listCards()[0].shares.length, 1);
  assert.equal(partialChecks, 3);
  const checkpoint = f.store.getSetting(`upload-attempt:${job.id}`, null);
  assert.equal(checkpoint.batchDir.id, batch.id);
  assert.equal(checkpoint.size, 7);
  assert.equal(checkpoint.items.every(item => item.confirmed), true);
  assert.ok(f.calls.published.some(state => state.jobs.some(value => value.id === job.id && value.transferred === 3 && value.progress > 0 && value.progress < 100)));
});

test('batch folder creation is checkpointed before navigation and reused after an early failure', async t => {
  const f = await fixture(t);
  const drive = batchDrive(f);
  const navigate = f.host.navigate;
  f.host.navigate = async () => {
    assert.equal(f.store.getSetting('upload-attempt:job-42', null).batchDir.id, drive.folders[0].id);
    throw new Error('Navigation not ready');
  };
  f.job({ name: 'Batch', options: { ...options, batchFolderName: 'Batch' } });
  await f.pump(f.account.id);
  assert.equal(f.store.getJob('job-42').status, 'failed');
  assert.equal(f.store.getSetting('upload-attempt:job-42', null).submitted, false);
  assert.equal(drive.folders.length, 1);
  f.host.navigate = navigate;
  await f.actions.retryJob('job-42');
  await f.pump(f.account.id);
  assert.equal(f.store.getJob('job-42').status, 'completed');
  assert.equal(drive.folders.length, 1);
  assert.equal(f.calls.native, 1);
  assert.equal(f.calls.share, 1);
});

test('batch retry reauthorizes paths and reconciles submitted items without duplicate folders or uploads', async t => {
  const f = await fixture(t);
  const second = localFile(f, 'second.txt', 'wxyz');
  const drive = batchDrive(f);
  const native = f.hooks.native;
  f.hooks.native = async input => {
    await native(input);
    if (input.file === second) throw new Error('Native submission response lost');
  };
  f.job({ name: 'Batch', localPaths: [f.file, second], options: { ...options, batchFolderName: 'Batch' } });
  await f.pump(f.account.id);
  assert.equal(f.store.getJob('job-42').status, 'failed');
  const attempt = f.store.getSetting('upload-attempt:job-42', null);
  assert.equal(attempt.items[0].confirmed, true);
  assert.equal(attempt.items[1].submitted, true);
  assert.equal(attempt.items[1].confirmed, undefined);
  const list = f.adapter.list;
  f.adapter.list = async directory => directory.id === target.id ? { entries: [], complete: true } : list(directory);
  f.revokeGrants();
  await f.actions.retryJob('job-42');
  await f.pump(f.account.id);
  const saved = f.store.getJob('job-42');
  assert.equal(saved.status, 'completed');
  assert.equal(saved.remoteEntry.id, attempt.batchDir.id);
  assert.equal(saved.transferred, 7);
  assert.equal(f.calls.reauthorized, 1);
  assert.equal(drive.folders.length, 1);
  assert.equal(f.calls.native, 2);
  assert.equal(f.calls.share, 1);
});

test('submitted batch items wait for remote visibility without being submitted a second time', async t => {
  const f = await fixture(t);
  const drive = batchDrive(f);
  f.hooks.native = async () => { throw new Error('Native submission response lost'); };
  f.job({ name: 'Batch', options: { ...options, batchFolderName: 'Batch' } });
  await f.pump(f.account.id);
  assert.equal(f.store.getJob('job-42').status, 'failed');
  const attempt = f.store.getSetting('upload-attempt:job-42', null);
  assert.equal(attempt.items[0].submitted, true);
  const list = f.adapter.list;
  let checks = 0;
  f.adapter.list = async directory => {
    if (directory.id === attempt.batchDir.id && ++checks === 2) {
      drive.listings.get(directory.id).push({ ...f.entry, id: 'lateResult', parentId: directory.id, path: '/Batch/sample.txt' });
    }
    return list(directory);
  };
  await f.actions.retryJob('job-42');
  await f.pump(f.account.id);
  assert.equal(f.store.getJob('job-42').status, 'completed');
  assert.equal(checks, 2);
  assert.equal(f.calls.native, 1);
  assert.equal(drive.folders.length, 1);
  assert.equal(f.calls.sharedEntries[0].id, attempt.batchDir.id);
});

test('cancellation during batch folder creation retains the directory for retry', async t => {
  const f = await fixture(t);
  const drive = batchDrive(f);
  const createFolder = f.adapter.createFolder;
  f.adapter.createFolder = async (...args) => {
    const entry = await createFolder(...args);
    f.actions.cancelJob('job-42');
    return entry;
  };
  f.job({ name: 'Batch', options: { ...options, batchFolderName: 'Batch' } });
  await f.pump(f.account.id);
  assert.equal(f.store.getJob('job-42').status, 'cancelled');
  assert.equal(f.store.getSetting('upload-attempt:job-42', null).batchDir.id, drive.folders[0].id);
  assert.equal(f.calls.native, 0);
  f.adapter.createFolder = createFolder;
  await f.actions.retryJob('job-42');
  await f.pump(f.account.id);
  assert.equal(f.store.getJob('job-42').status, 'completed');
  assert.equal(drive.folders.length, 1);
});

test('batch conflicts stop explicitly or create an independent new folder under non-stop policies', async t => {
  for (const conflictPolicy of ['stop', 'skip', 'keep_both']) await t.test(conflictPolicy, async t => {
    const f = await fixture(t);
    const drive = batchDrive(f);
    const old = { ...f.entry, id: 'oldBatch', name: 'Batch', path: '/Batch', isDirectory: true, size: 0 };
    drive.listings.get(target.id).push(old); drive.listings.set(old.id, [f.entry]);
    f.job({ name: 'Batch', options: { ...options, batchFolderName: 'Batch', conflictPolicy } });
    await f.pump(f.account.id);
    const saved = f.store.getJob('job-42');
    if (conflictPolicy === 'stop') {
      assert.equal(saved.status, 'failed');
      assert.equal(saved.error, '目标目录已有同名批次文件夹，请修改批次名称或另选目录');
      assert.equal(drive.folders.length, 0);
      assert.equal(f.calls.native, 0);
      assert.equal(f.calls.share, 0);
    } else {
      assert.equal(saved.status, 'completed');
      assert.notEqual(saved.remoteEntry.id, old.id);
      assert.equal(drive.folders.length, 1);
      assert.equal(f.calls.native, 1);
      assert.equal(f.calls.sharedEntries[0].id, drive.folders[0].id);
    }
  });
});

test('batch upload refuses a createFolder response that reuses a pre-existing target entry', async t => {
  const f = await fixture(t);
  const drive = batchDrive(f);
  const old = { ...f.entry, id: 'oldBatch', name: 'Batch', path: '/Batch', isDirectory: true };
  drive.listings.get(target.id).push(old);
  f.adapter.createFolder = async () => old;
  f.job({ name: 'Batch', options: { ...options, batchFolderName: 'Batch', conflictPolicy: 'keep_both' } });
  await f.pump(f.account.id);
  assert.equal(f.store.getJob('job-42').status, 'failed');
  assert.match(f.store.getJob('job-42').error, /独立新文件夹/);
  assert.equal(f.calls.native, 0);
  assert.equal(f.calls.share, 0);
});

test('batch directories confirm nested file sizes and recreate native-omitted empty folders', async t => {
  for (const provider of ['quark', 'baidu']) await t.test(provider, async t => {
    const f = await fixture(t, { provider });
    const tree = path.join(f.root, 'Tree');
    localFile(f, 'Tree/nested/child.txt', 'child');
    fs.mkdirSync(path.join(tree, 'empty/leaf'), { recursive: true });
    const empty = path.join(f.root, 'Empty');
    fs.mkdirSync(path.join(empty, 'nested/leaf'), { recursive: true });
    f.grant(tree); f.grant(empty);
    const drive = batchDrive(f);
    const [job] = await f.actions.startUpload({ accountId: f.account.id, target: f.target, paths: [tree, empty], options: { ...options, batchFolderName: 'Batch' } });
    await f.pump(f.account.id);
    const saved = f.store.getJob(job.id);
    assert.equal(saved.status, 'completed');
    assert.equal(saved.transferred, 5);
    assert.equal(f.calls.native, 1);
    assert.equal(f.calls.nativeFiles[0].isDirectory, true);
    assert.equal(f.calls.share, 1);
    assert.equal(f.calls.sharedEntries[0].id, drive.folders[0].id);
    const all = [...drive.listings.values()].flat();
    for (const remotePath of ['/Batch/Tree/nested/child.txt', '/Batch/Tree/empty/leaf', '/Batch/Empty/nested/leaf']) assert.ok(all.some(entry => entry.path === remotePath), remotePath);
  });
});

test('batch submission checks directory, identity and cancellation immediately before native upload', async t => {
  for (const change of ['directory', 'identity', 'cancel']) await t.test(change, async t => {
    const f = await fixture(t);
    const drive = batchDrive(f);
    f.hooks.beforeSubmit = async () => {
      if (change === 'directory') f.adapter.currentDirectory = async () => target;
      if (change === 'identity') f.adapter.inspect = async () => ({ connection: 'connected', remoteUserId: 'different-owner' });
      if (change === 'cancel') f.actions.cancelJob('job-42');
    };
    f.job({ name: 'Batch', options: { ...options, batchFolderName: 'Batch' } });
    await f.pump(f.account.id);
    const saved = f.store.getJob('job-42');
    assert.equal(saved.status, change === 'cancel' ? 'cancelled' : 'failed');
    if (change === 'directory') assert.match(saved.error, /无法打开上传目标目录/);
    if (change === 'identity') assert.match(saved.error, /账号不一致/);
    assert.equal(drive.folders.length, 1);
    assert.equal(f.store.getSetting('upload-attempt:job-42', null).submitted, false);
    assert.equal(f.calls.native, 0);
    assert.equal(f.calls.share, 0);
  });
});

test('batch rejects ambiguous duplicate local basenames before creating a remote folder', async t => {
  const f = await fixture(t);
  const duplicate = localFile(f, 'other/sample.txt', 'abc');
  const drive = batchDrive(f);
  f.job({ name: 'Batch', localPaths: [f.file, duplicate], options: { ...options, batchFolderName: 'Batch' } });
  await f.pump(f.account.id);
  assert.equal(f.store.getJob('job-42').status, 'failed');
  assert.match(f.store.getJob('job-42').error, /批次内存在同名项目/);
  assert.equal(drive.folders.length, 0);
  assert.equal(f.calls.native, 0);
});

test('passive inspect preserves unconnected status for transient page and timeout errors', async t => {
  for (const connection of ['unknown', 'login_required']) for (const code of ['BAIDU_PAGE_REQUIRED', 'QUARK_DIRECTORY_UNAVAILABLE', 'ETIMEDOUT']) await t.test(`${connection} ${code}`, async t => {
    const f = await fixture(t, { provider: code === 'BAIDU_PAGE_REQUIRED' ? 'baidu' : 'quark' });
    f.store.updateAccount(f.account.id, { connection });
    f.adapter.inspect = async () => { throw Object.assign(new Error('Page not ready'), { code }); };
    await assert.rejects(f.inspect(f.account.id, { passive: true }), { code });
    assert.equal(f.store.listAccounts()[0].connection, connection);
    assert.equal(f.store.listAccounts()[0].remoteUserId, 'owner-42');
  });
});

test('explicit inspect and already-connected passive inspect keep strict failure reporting', async t => {
  for (const [connection, passive] of [['unknown', false], ['login_required', false], ['connected', true]]) await t.test(`${connection} passive=${passive}`, async t => {
    const f = await fixture(t);
    f.store.updateAccount(f.account.id, { connection });
    f.adapter.inspect = async () => { throw Object.assign(new Error('Not a personal file page'), { code: 'BAIDU_PAGE_REQUIRED' }); };
    await assert.rejects(f.actions.inspectAccount(f.account.id, { passive }), { code: 'BAIDU_PAGE_REQUIRED' });
    assert.equal(f.store.listAccounts()[0].connection, 'error');
  });
});

test('passive inspect never suppresses genuine API or bound-account identity errors', async t => {
  const f = await fixture(t);
  f.adapter.inspect = async () => { throw Object.assign(new Error('API rejected'), { code: 'QUARK_API_ERROR' }); };
  await assert.rejects(f.inspect(f.account.id, { passive: true }), /API rejected/);
  assert.equal(f.store.listAccounts()[0].connection, 'error');
  f.store.updateAccount(f.account.id, { connection: 'unknown' });
  f.adapter.inspect = async () => ({ connection: 'connected', remoteUserId: 'different-owner' });
  await assert.rejects(f.inspect(f.account.id, { passive: true }), /账号不一致/);
  assert.equal(f.store.listAccounts()[0].connection, 'error');
  assert.equal(f.store.listAccounts()[0].remoteUserId, 'owner-42');
});

test('scheduled login-expiry checks update only explicit authentication failures and preserve identity and quota', async t => {
  for (const code of ['BAIDU_LOGIN_REQUIRED', 'QUARK_LOGIN_REQUIRED']) await t.test(code, async t => {
    const f = await fixture(t, { provider: code.startsWith('BAIDU') ? 'baidu' : 'quark' });
    const quota = { used: 32, total: 100, updatedAt: new Date().toISOString() };
    f.store.updateAccount(f.account.id, { connection: 'connected', quota });
    f.adapter.inspect = async () => { throw Object.assign(new Error('Login required'), { code }); };
    await assert.rejects(f.inspect(f.account.id, { passive: true, background: true }), { code });
    const saved = f.store.listAccounts()[0];
    assert.equal(saved.connection, 'login_required');
    assert.equal(saved.remoteUserId, 'owner-42');
    assert.deepEqual(saved.quota, quota);
  });
});

test('background checks do not misclassify offline, timeout, rate limiting or missing page identity as logout', async t => {
  for (const code of ['ETIMEDOUT', 'QUARK_RATE_LIMITED', 'BAIDU_HTTP_ERROR', 'BAIDU_PAGE_REQUIRED']) await t.test(code, async t => {
    const f = await fixture(t);
    f.store.updateAccount(f.account.id, { connection: 'connected' });
    f.adapter.inspect = async () => { throw Object.assign(new Error('Request unavailable'), { code }); };
    await assert.rejects(f.inspect(f.account.id, { passive: true, background: true }), { code });
    assert.equal(f.store.listAccounts()[0].connection, 'connected');
  });
});

test('a stale background expiry response cannot overwrite an account once re-login has started', async t => {
  for (const rejected of [false, true]) await t.test(`rejected=${rejected}`, async t => {
    const f = await fixture(t);
    f.store.updateAccount(f.account.id, { connection: 'connected' });
    const entered = deferred(), result = deferred();
    f.adapter.inspect = async () => { entered.resolve(); const value = await result.promise; if (rejected) throw Object.assign(new Error('Old login expired'), { code: 'QUARK_LOGIN_REQUIRED' }); return value; };
    const inspection = f.inspect(f.account.id, { passive: true, background: true });
    await entered.promise;
    await f.actions.loginAccount('quark', f.account.id);
    result.resolve({ connection: 'login_required', directory: f.target });
    if (rejected) await assert.rejects(inspection, { code: 'QUARK_LOGIN_REQUIRED' });
    else await inspection;
    assert.equal(f.store.listAccounts()[0].connection, 'connected');
    assert.equal(f.calls.logins.length, 1);
  });
});

test('periodic monitor starts with the desktop, skips active accounts and login windows, and stops on shutdown', async t => {
  const f = await fixture(t);
  await f.createWindow(); await flush();
  const monitor = f.calls.monitors[0];
  assert.equal(monitor.started, true);
  const account = f.store.listAccounts()[0];
  assert.equal(monitor.config.canCheck(account), true);
  f.activeJobs.set('fake-active', { accountId: account.id });
  assert.equal(monitor.config.canCheck(account), false);
  f.activeJobs.delete('fake-active');
  f.host.openLoginWindow({ provider: account.provider, accountId: account.id });
  assert.equal(monitor.config.canCheck(account), false);
  await f.calls.appEvents.get('before-quit')({ preventDefault() {} });
  assert.equal(monitor.stopped, true);
  assert.equal(monitor.config.getAccounts().length, 0);
});

test('websiteChanged retries transient Baidu boot failures after five seconds, then uses low-frequency checks for a connected account', async t => {
  const f = await fixture(t, { provider: 'baidu' });
  let checks = 0;
  f.adapter.inspect = async () => {
    if (++checks === 1) throw Object.assign(new Error('Page is booting'), { code: 'BAIDU_PAGE_REQUIRED' });
    return { connection: 'connected', remoteUserId: 'owner-42', directory: f.target };
  };
  await f.actions.selectAccount(f.account.id);
  f.websiteChanged(); f.websiteChanged();
  await flush();
  assert.equal(checks, 1);
  assert.equal(f.store.listAccounts()[0].connection, 'unknown');
  f.clock.now += 4999; f.websiteChanged(); await flush();
  assert.equal(checks, 1);
  f.clock.now++; f.websiteChanged(); await flush();
  assert.equal(checks, 2);
  assert.equal(f.store.listAccounts()[0].connection, 'connected');
  f.clock.now += 5000; f.websiteChanged(); await flush();
  assert.equal(checks, 2);
  f.clock.now += 295000; f.websiteChanged(); await flush();
  assert.equal(checks, 3);
});

test('websiteChanged detects a fresh Quark QR login on the hashless official root', async t => {
  const f = await fixture(t);
  f.store.updateAccount(f.account.id, { connection: 'login_required' });
  let checks = 0;
  const inspect = f.adapter.inspect;
  f.adapter.inspect = async () => {
    if (++checks === 1) throw Object.assign(new Error('Page inspection timed out.'), { name: 'TimeoutError' });
    return inspect();
  };
  await f.actions.selectAccount(f.account.id);
  f.websiteChanged(); await flush();
  assert.equal(checks, 1);
  assert.equal(f.store.listAccounts()[0].connection, 'login_required');
  f.clock.now += 5000; f.websiteChanged(); await flush();
  assert.equal(checks, 2);
  assert.equal(f.store.listAccounts()[0].connection, 'connected');
  f.clock.now += 20000; f.websiteChanged(); await flush();
  assert.equal(checks, 2, 'Connected accounts do not need hashless-root probes.');
});

test('websiteChanged ignores loading, foreign and non-directory pages and Baidu on a Quark root', async t => {
  const f = await fixture(t);
  let checks = 0;
  f.adapter.inspect = async () => { checks++; return { connection: 'connected', remoteUserId: 'owner-42' }; };
  await f.actions.selectAccount(f.account.id);
  for (const web of [
    { url: 'https://pan.quark.cn/', loading: true },
    { url: 'https://pan.quark.cn.attacker.invalid/', loading: false },
    { url: 'http://pan.quark.cn/', loading: false },
    { url: 'https://pan.quark.cn/#/list/recent', loading: false },
  ]) {
    Object.assign(f.web, web); f.websiteChanged(); await flush();
  }
  assert.equal(checks, 0);
  const baidu = f.store.addAccount({ provider: 'baidu', name: 'Baidu' });
  await f.actions.selectAccount(baidu.id);
  Object.assign(f.web, { url: 'https://pan.quark.cn/', loading: false });
  f.websiteChanged(); await flush();
  assert.equal(checks, 0);
});

test('loginAccount creates and selects a real-named account only after official identity confirmation', async t => {
  for (const provider of ['baidu', 'quark']) await t.test(provider, async t => {
    const f = await fixture(t, { provider });
    f.captureStates();
    const directory = provider === 'baidu' ? { id: '/Reports', path: '/Reports', name: 'Reports' } : { id: 'reports42', path: '/Reports', name: 'Reports' };
    const identity = { connection: 'connected', remoteUserId: 'new-owner-43', name: '  Official account name  ', directory };
    f.adapter.inspect = async () => identity;
    assert.deepEqual({ ...await f.actions.loginAccount(provider) }, { opened: true });
    await flush();
    assert.equal(f.store.listAccounts().length, 1, 'Opening the login window must not save a placeholder account.');
    const login = f.calls.logins[0];
    assert.equal(login.provider, provider);
    assert.equal(login.accountId, undefined);
    assert.deepEqual({ ...f.actions.getState().loginWindow }, { open: true, provider, accountId: null });
    const session = {}, webContents = { getURL: () => provider === 'baidu' ? 'https://pan.baidu.com/' : 'https://pan.quark.cn/' };
    assert.equal(await login.onInspect({ id: 'fresh-login-43', provider, session, webContents }), identity);
    const context = f.calls.factoryContexts[0];
    assert.deepEqual({ ...context.account }, { id: 'fresh-login-43', provider, name: '' });
    assert.equal(context.session, session);
    assert.equal(context.webContents, webContents);
    assert.deepEqual(JSON.parse(JSON.stringify(context.getObserved())), { url: webContents.getURL(), responses: [] });
    assert.equal(typeof context.log, 'function');
    assert.equal(f.store.listAccounts().length, 1);
    assert.deepEqual({ ...await login.onSuccess({ id: 'fresh-login-43', provider, ...identity }) }, { discardSession: false });
    await flush();
    const saved = f.store.listAccounts().find(account => account.id === 'fresh-login-43');
    assert.equal(saved.provider, provider);
    assert.equal(saved.name, 'Official account name');
    assert.equal(saved.remoteUserId, identity.remoteUserId);
    assert.equal(saved.connection, 'connected');
    assert.equal(f.store.getSetting('selectedAccountId', null), saved.id);
    assert.equal(f.actions.getState().selectedAccountId, saved.id);
    assert.equal(f.calls.published.at(-1).selectedAccountId, saved.id);
    assert.equal(f.calls.ensured.at(-1).id, saved.id);
    assert.equal(f.calls.navigated.length, 0, 'A new account only needs its initial background load.');
    assert.equal(f.calls.selected.length, 0, 'Login must not attach an embedded official page.');
  });
});

test('pending Quark login closes before the last probe, verifies through the original session and survives a database reopen',async t=>{
  const f=await fixture(t);const session={};let ready=false;
  f.host.quarkSession=id=>{assert.equal(id,f.calls.logins[0].pendingId);return session;};
  f.host.getLoginState=()=>({open:false});
  f.hooks.factory=context=>context.account.id===f.account.id?f.adapter:{
    inspectIdentity:async()=>ready?{connection:'connected',name:'官方昵称',remoteUserId:'owner-new'}:{connection:'login_required'},
    quota:async()=>({used:32,total:100,updatedAt:new Date().toISOString()})
  };
  await f.actions.loginAccount('quark');
  const first=f.calls.logins[0];assert.ok(first.pendingId);
  await first.onClosed({completed:false});
  assert.equal(f.store.listAccounts().length,1,'Unverified pending login is not an account');
  await f.actions.loginAccount('quark');
  assert.equal(f.calls.logins[1].pendingId,first.pendingId);
  ready=true;await f.calls.logins[1].onClosed({completed:false});
  const store=await f.reopenStore();
  assert.equal(store.getSetting('pending-quark-login'),null);
  const saved=store.listAccounts().find(account=>account.id===first.pendingId);
  assert.equal(saved.name,'官方昵称');assert.equal(saved.connection,'connected');assert.equal(saved.quota.used,32);
  assert.equal(saved.remoteUserId,'owner-new');assert.equal(store.getSetting('selectedAccountId'),first.pendingId);
  assert.equal(f.calls.factoryContexts.some(ctx=>ctx.session===session),true);
});

test('startup restores a verified Quark login pending at shutdown without switching away from the existing selection',async t=>{
  const f=await fixture(t);
  f.store.setSetting('pending-quark-login','unconfirmed-qr');
  f.host.quarkSession=()=>({});
  f.hooks.factory=ctx=>ctx.account.id===f.account.id?f.adapter:{inspectIdentity:async()=>({connection:'connected',name:'工作账号',remoteUserId:'real-quark-id'})};
  await f.createWindow();await flush();
  assert.equal(f.store.getSetting('pending-quark-login'),null);
  assert.equal(f.actions.getState().selectedAccountId,f.account.id);
  assert.equal(f.store.listAccounts().find(item=>item.id==='unconfirmed-qr').remoteUserId,'real-quark-id');
  assert.equal(f.calls.logins.length,0);
});

test('fresh login names are trimmed and bounded and fall back to the provider name without user input', async t => {
  for (const [provider, name, expected] of [['baidu', undefined, '百度网盘'], ['quark', '   ', '夸克网盘'], ['quark', 'x'.repeat(70), 'x'.repeat(50)]]) await t.test(`${provider} ${expected.length}`, async t => {
    const f = await fixture(t, { provider });
    await f.actions.loginAccount(provider);
    f.calls.logins[0].onSuccess({ id: 'fresh', provider, remoteUserId: 'different-owner', name });
    assert.equal(f.store.listAccounts().find(account => account.id === 'fresh').name, expected);
  });
});

test('connected duplicate logins select the original stable account and request disposal of the temporary profile', async t => {
  const f = await fixture(t);
  f.store.updateAccount(f.account.id, { connection: 'connected', name: '夸克网盘' });
  const share = savedShare(f);
  const job = f.job({ status: 'completed', shareId: share.id });
  const other = f.store.addAccount({ provider: 'baidu', name: 'Other provider' });
  await f.actions.selectAccount(other.id);
  await f.actions.loginAccount('quark');
  const result = f.calls.logins[0].onSuccess({ id: 'duplicate-temp', provider: 'quark', remoteUserId: 'owner-42', name: 'Official name' });
  assert.deepEqual({ ...result }, { discardSession: true });
  assert.equal(f.store.listAccounts().length, 2);
  const existing = f.store.listAccounts().find(account => account.id === f.account.id);
  assert.equal(existing.name, 'Official name');
  assert.equal(existing.connection, 'connected');
  assert.equal(existing.remoteUserId, 'owner-42');
  assert.equal(f.actions.getState().selectedAccountId, f.account.id);
  assert.equal(f.store.getSetting('selectedAccountId', null), f.account.id);
  assert.deepEqual(f.store.getShare(share.id), share);
  assert.equal(f.store.getJob(job.id).accountId, f.account.id);
  assert.equal(f.store.getJob(job.id).shareId, share.id);
  assert.equal(f.calls.ensured.at(-1).id, f.account.id);
  assert.equal(f.calls.ensured.some(account => account.id === 'duplicate-temp'), false);
  assert.equal(f.calls.dialogs.at(-1).message, '该账号已存在，已自动切换到原账号');
});

test('expired duplicate logins never fake a connected original session or replace its referenced account id', async t => {
  for (const connection of ['unknown', 'login_required', 'error']) await t.test(connection, async t => {
    const f = await fixture(t);
    const share = savedShare(f);
    f.job({ status: 'completed', shareId: share.id });
    f.store.updateAccount(f.account.id, { connection });
    await f.actions.selectAccount(f.account.id);
    await f.actions.loginAccount('quark');
    const login = f.calls.logins[0];
    let mismatch;
    try { login.onSuccess({ id: 'duplicate-temp', provider: 'quark', remoteUserId: 'owner-42', name: 'Duplicate' }); }
    catch (error) { mismatch = error; }
    assert.equal(mismatch?.message, '该账号已存在，请在账号管理中对该账号点击「重新登录」');
    await login.onMismatch(mismatch);
    assert.equal(f.calls.dialogs.at(-1).message, mismatch.message);
    assert.equal(f.store.listAccounts().length, 1);
    assert.equal(f.store.listAccounts()[0].id, f.account.id);
    assert.equal(f.store.listAccounts()[0].connection, connection);
    assert.equal(f.store.listAccounts()[0].name, 'Task test');
    assert.deepEqual(f.store.getShare(share.id), share);
    assert.equal(f.store.getJob('job-42').accountId, f.account.id);
    assert.equal(f.actions.getState().selectedAccountId, f.account.id);
  });
});

test('remote user ids are deduplicated within a provider, never across different providers', async t => {
  const f = await fixture(t);
  f.store.updateAccount(f.account.id, { connection: 'connected' });
  await f.actions.loginAccount('baidu');
  f.calls.logins[0].onSuccess({ id: 'baidu-owner', provider: 'baidu', remoteUserId: 'owner-42', name: 'Baidu owner' });
  assert.equal(f.store.listAccounts().length, 2);
  assert.equal(f.actions.getState().selectedAccountId, 'baidu-owner');
  assert.equal(f.store.listAccounts().find(account => account.id === 'baidu-owner').provider, 'baidu');
  assert.equal(f.calls.dialogs.length, 0);
});

test('former site accounts use the same native selection without opening the official website', async t=>{
  const f=await fixture(t);
  f.store.setSetting('web-accounts',[{id:'web-uc',provider:'uc',name:'UC真实昵称',connection:'connected',updatedAt:new Date().toISOString()}]);
  fs.mkdirSync(path.join(f.root,'profiles/uc/web-uc'),{recursive:true});
  await f.createWindow();await flush();
  await f.actions.selectWebAccount('uc');
  assert.equal(f.actions.getState().activeAccountId,'web-uc');
  assert.equal(f.actions.getState().selectedAccountId,'web-uc');
  assert.equal(f.calls.platforms.length,0);
  assert.equal(f.calls.logins.length,0);
  assert.equal(f.store.getSetting('activeAccountId'), 'web-uc');
  assert.equal(f.actions.getState().accounts.find(account=>account.id==='web-uc').provider,'uc');
  await f.actions.selectAccount(f.account.id);
  assert.equal(f.actions.getState().activeAccountId,f.account.id);
  assert.equal(f.actions.getState().webAccounts.length,0,'No duplicate website-only account model in the UI state');
});

test('verified native inspection replaces a local alias with the actual provider nickname',async t=>{
  const f=await fixture(t);
  f.store.updateAccount(f.account.id,{name:'主号'});
  f.adapter.inspect=async()=>({connection:'connected',remoteUserId:'owner-42',name:'实际昵称',directory:f.target});
  await f.inspect(f.account.id);
  assert.equal(f.store.listAccounts()[0].name,'实际昵称');
});

test('re-login retains account identity and history while using the platform nickname', async t => {
  for (const provider of ['baidu', 'quark']) for (const custom of [false, true]) await t.test(`${provider} custom=${custom}`, async t => {
    const f = await fixture(t, { provider });
    const oldName = custom ? 'My label' : provider === 'baidu' ? '百度网盘' : '夸克网盘';
    f.store.updateAccount(f.account.id, { name: oldName, connection: 'login_required' });
    const share = savedShare(f);
    f.job({ status: 'completed', shareId: share.id });
    await f.actions.loginAccount(provider, f.account.id);
    const login = f.calls.logins[0];
    assert.equal(login.accountId, f.account.id);
    login.onSuccess({ id: f.account.id, provider, remoteUserId: 'owner-42', name: 'Official name' });
    const saved = f.store.listAccounts()[0];
    assert.equal(saved.id, f.account.id);
    assert.equal(saved.remoteUserId, 'owner-42');
    assert.equal(saved.name, 'Official name');
    assert.equal(saved.connection, 'connected');
    assert.equal(f.actions.getState().selectedAccountId, f.account.id);
    assert.equal(f.store.getSetting('selectedAccountId', null), f.account.id);
    assert.deepEqual(f.store.getShare(share.id), share);
    assert.equal(f.store.getJob('job-42').accountId, f.account.id);
    assert.equal(f.store.listAccounts().length, 1);
  });
});

test('re-login and duplicate login refresh an alive background page at its authenticated root after ensure resolves', async t => {
  for (const provider of ['baidu', 'quark']) for (const duplicate of [false, true]) await t.test(`${provider} duplicate=${duplicate}`, async t => {
    const f = await fixture(t, { provider });
    f.store.updateAccount(f.account.id, { connection: duplicate ? 'connected' : 'login_required' });
    f.web.url = provider === 'baidu' ? 'https://pan.baidu.com/' : 'https://pan.quark.cn/';
    await f.actions.selectAccount(f.account.id);
    const page = f.host.getContext(f.account.id);
    assert.equal(page.webContents.isDestroyed(), false);
    const pending = deferred();
    f.host.ensure = async account => { f.calls.ensured.push(account); return pending.promise; };
    await f.actions.loginAccount(provider, duplicate ? undefined : f.account.id);
    const result = f.calls.logins[0].onSuccess({ id: duplicate ? 'duplicate-temp' : f.account.id, remoteUserId: 'owner-42' });
    assert.deepEqual({ ...result }, { discardSession: duplicate });
    await flush();
    assert.equal(f.calls.ensured.at(-1).id, f.account.id);
    assert.equal(f.calls.ensured.at(-1).connection, 'connected');
    assert.equal(f.calls.navigated.length, 0, 'Navigation must wait for background prewarming.');
    pending.resolve(page);
    await flush();
    const url = provider === 'baidu' ? 'https://pan.baidu.com/disk/main#/index?category=all&path=%2F' : 'https://pan.quark.cn/#/list/all/0';
    assert.deepEqual(f.calls.navigated, [{ url, id: f.account.id }]);
    assert.equal(page.webContents.getURL(), url);
    assert.equal(f.actions.getState().selectedAccountId, f.account.id);
    assert.equal(f.calls.selected.length, 0);
    assert.equal(f.calls.platforms.length, 0);
  });
});

test('background re-login refresh tolerates ensure and navigation failures', async t => {
  for (const failure of ['ensure', 'navigate']) await t.test(failure, async t => {
    const f = await fixture(t, { provider: 'baidu' });
    f.store.updateAccount(f.account.id, { connection: 'login_required' });
    f.host[failure] = async (...args) => {
      if (failure === 'ensure') f.calls.ensured.push(args[0]);
      else f.calls.navigated.push({ url: args[0], id: args[1] });
      throw new Error('Background page unavailable');
    };
    await f.actions.loginAccount('baidu', f.account.id);
    assert.deepEqual({ ...f.calls.logins[0].onSuccess({ id: f.account.id, remoteUserId: 'owner-42' }) }, { discardSession: false });
    await flush();
    assert.equal(f.store.listAccounts()[0].connection, 'connected');
    assert.equal(f.calls.ensured.length, 1);
    assert.equal(f.calls.navigated.length, failure === 'navigate' ? 1 : 0);
  });
});

test('background re-login refresh skips navigation when shutdown starts before ensure resolves', async t => {
  const f = await fixture(t, { provider: 'baidu' });
  const pending = deferred();
  f.host.ensure = async account => { f.calls.ensured.push(account); return pending.promise; };
  f.host.destroy = async () => {};
  await f.actions.loginAccount('baidu', f.account.id);
  const login = f.calls.logins[0];
  login.onSuccess({ id: f.account.id, remoteUserId: 'owner-42' });
  const stopping = f.calls.appEvents.get('before-quit')({ preventDefault() {} });
  pending.resolve();
  await stopping;
  await flush();
  assert.equal(f.calls.ensured.length, 1);
  assert.equal(f.calls.navigated.length, 0);
  assert.equal(f.calls.quits, 1);
  assert.throws(() => login.onSuccess({ id: f.account.id, remoteUserId: 'owner-42' }), /正在关闭/);
});

test('re-login rejects a mismatched identity without rebinding shares or accepting an unverified user', async t => {
  const f = await fixture(t);
  const share = savedShare(f);
  f.store.updateAccount(f.account.id, { connection: 'login_required' });
  await f.actions.loginAccount('quark', f.account.id);
  const login = f.calls.logins[0];
  let mismatch;
  try { login.onSuccess({ id: f.account.id, provider: 'quark', remoteUserId: 'wrong-owner', name: 'Wrong owner' }); }
  catch (error) { mismatch = error; }
  assert.equal(mismatch?.message, '当前登录的账号与已绑定账号不一致，请登录原账号或新增账号');
  await login.onMismatch(mismatch);
  assert.equal(f.calls.dialogs.at(-1).message, mismatch.message);
  assert.equal(f.store.listAccounts()[0].connection, 'error');
  assert.equal(f.store.listAccounts()[0].remoteUserId, 'owner-42');
  assert.equal(f.store.listAccounts()[0].name, 'Task test');
  assert.deepEqual(f.store.getShare(share.id), share);
  assert.equal(f.store.getSetting('selectedAccountId', null), null);
  assert.throws(() => login.onSuccess({ id: f.account.id, provider: 'quark', remoteUserId: '', name: 'Unknown' }), /确认账号身份/);
});

test('re-login can bind a previously unconfirmed account and refuses a success callback after account removal', async t => {
  const f = await fixture(t);
  f.store.updateAccount(f.account.id, { remoteUserId: null });
  await f.actions.loginAccount('quark', f.account.id);
  const login = f.calls.logins[0];
  login.onSuccess({ id: f.account.id, provider: 'quark', remoteUserId: 'confirmed-owner' });
  assert.equal(f.store.listAccounts()[0].remoteUserId, 'confirmed-owner');
  f.store.removeAccount(f.account.id);
  assert.throws(() => login.onSuccess({ id: f.account.id, provider: 'quark', remoteUserId: 'confirmed-owner' }), /账号不存在/);
  assert.equal(f.store.listAccounts().length, 0);
});

test('loginAccount rejects invalid providers and foreign or missing account ids before opening a window', async t => {
  const f = await fixture(t);
  for (const provider of ['other', '__proto__', 'constructor', '', null, ['quark'], {}]) await assert.rejects(f.actions.loginAccount(provider), /不支持的网盘/);
  await assert.rejects(f.actions.loginAccount('baidu', f.account.id), /网盘不对应/);
  for (const id of ['missing', '../escape', '', 42]) await assert.rejects(f.actions.loginAccount('quark', id), /账号不存在/);
  assert.equal(f.calls.logins.length, 0);
  assert.equal(f.store.listAccounts().length, 1);
});

test('openPlatform passes provider directory URLs and a passive status refresh without selecting an embedded page', async t => {
  for (const provider of ['baidu', 'quark']) await t.test(provider, async t => {
    const f = await fixture(t, { provider });
    assert.deepEqual({ ...await f.actions.openPlatform(f.account.id) }, { opened: true });
    assert.equal(f.calls.platforms[0].account.id, f.account.id);
    assert.equal(f.calls.platforms[0].url, undefined);
    assert.equal(f.calls.selected.length, 0);
    const directory = { id: 'reports42', path: '/Reports 2026', name: 'Reports 2026' };
    await f.actions.openPlatform(f.account.id, directory);
    assert.equal(f.calls.platforms[1].url, provider === 'baidu'
      ? 'https://pan.baidu.com/disk/main#/index?category=all&path=%2FReports%202026'
      : 'https://pan.quark.cn/#/list/all/reports42-Reports%202026');
    await f.actions.openPlatform(f.account.id, f.target);
    if (provider === 'quark') assert.equal(f.calls.platforms[2].url, 'https://pan.quark.cn/#/list/all/0');
    f.calls.platforms[1].onRefresh();
    await flush();
    assert.equal(f.store.listAccounts()[0].connection, 'connected');
    assert.equal(f.calls.factoryContexts.length, 1);
    assert.throws(() => f.actions.openPlatform('missing'), /账号不存在/);
    assert.throws(() => f.actions.openPlatform(f.account.id, { id: 'x', path: 'relative' }), /上传目标目录/);
    assert.equal(f.calls.platforms.length, 3);
    assert.equal(f.calls.navigated.length, 0, 'Opening the platform window must not navigate the background page.');
  });
});

test('checkAccount delegates to strict inspection and preserves identity mismatch errors', async t => {
  const f = await fixture(t);
  const result = { connection: 'connected', remoteUserId: 'owner-42', name: 'Verified', directory: f.target };
  f.adapter.inspect = async () => result;
  assert.equal(await f.actions.checkAccount(f.account.id), result);
  assert.equal(f.store.listAccounts()[0].connection, 'connected');
  f.adapter.inspect = async () => ({ ...result, remoteUserId: 'other-owner' });
  await assert.rejects(f.actions.checkAccount(f.account.id), /账号不一致/);
  assert.equal(f.store.listAccounts()[0].remoteUserId, 'owner-42');
  assert.equal(f.store.listAccounts()[0].connection, 'error');
  await assert.rejects(f.actions.checkAccount('missing'), /账号不存在/);
});

test('selectAccount prewarms its background page without selecting or exposing an embedded view', async t => {
  const f = await fixture(t);
  await f.actions.selectAccount(f.account.id);
  assert.equal(f.calls.ensured.length, 1);
  assert.equal(f.calls.ensured[0].id, f.account.id);
  assert.equal(f.calls.navigated.length, 0, 'Selecting an account must preserve its background directory.');
  assert.equal(f.calls.selected.length, 0);
  assert.equal(f.actions.getState().selectedAccountId, f.account.id);
  assert.equal(f.store.getSetting('selectedAccountId', null), f.account.id);
  delete f.host.getLoginState;
  assert.deepEqual({ ...f.actions.getState().loginWindow }, { open: false, provider: null, accountId: null });
  const commands = [];
  f.host.action = async command => commands.push(command);
  await f.actions.webAction('reload');
  assert.deepEqual(commands, ['reload']);
  assert.equal(f.calls.selected.at(-1).id, f.account.id, 'Legacy web actions still receive their selected account context.');
});

test('locateShare returns exact native file-manager locations, selects the account and never opens the official page', async t => {
  const cases = [
    { label: 'Baidu saved parent id', provider: 'baidu', saved: { parentId: 'parent42' }, directory: { id: 'parent42', path: '/Reports', name: 'Reports' } },
    { label: 'Baidu saved parent path', provider: 'baidu', saved: { parentId: '' }, directory: { id: '/Reports', path: '/Reports', name: 'Reports' } },
    { label: 'Baidu shared folder parent', provider: 'baidu', saved: { parentId: 'parent42', isDirectory: true }, directory: { id: 'parent42', path: '/Reports', name: 'Reports' } },
    { label: 'Baidu historical parent', provider: 'baidu', directory: { id: '/Reports', path: '/Reports', name: 'Reports' } },
    { label: 'Baidu historical root', provider: 'baidu', path: '/sample.txt', directory: { id: '/', path: '/', name: '/' } },
    { label: 'Quark saved parent id', provider: 'quark', saved: { parentId: 'parent42' }, directory: { id: 'parent42', path: '/Reports', name: 'Reports' } },
    { label: 'Quark missing parent id', provider: 'quark', saved: { parentId: '' }, directory: { id: '0', path: '/', name: '/' } },
    { label: 'Quark search result with unknown parent path', provider: 'quark', saved: { parentId: 'parent42' }, path: '/sample.txt', directory: { id: 'parent42', path: '/所在目录', name: '所在目录' } },
    { label: 'Quark shared folder parent', provider: 'quark', saved: { parentId: 'parent42', isDirectory: true }, directory: { id: 'parent42', path: '/Reports', name: 'Reports' } },
    { label: 'Quark shared folder at root', provider: 'quark', saved: { parentId: '0', isDirectory: true }, path: '/sample.txt', directory: { id: '0', path: '/', name: '/' } },
    { label: 'Quark shared folder without parent id', provider: 'quark', saved: { parentId: '', isDirectory: true }, directory: { id: 'remote-42', path: '/Reports/sample.txt', name: 'sample.txt' } },
    { label: 'Quark shared folder with null parent id', provider: 'quark', saved: { parentId: null, isDirectory: true }, directory: { id: 'remote-42', path: '/Reports/sample.txt', name: 'sample.txt' } },
    { label: 'Quark historical fallback', provider: 'quark', directory: { id: '0', path: '/', name: '/' } },
  ];
  for (const value of cases) await t.test(value.label, async t => {
    const f = await fixture(t, { provider: value.provider });
    const remotePath = value.path || '/Reports/sample.txt';
    const share = savedShare(f, { path: remotePath });
    if (value.saved) f.store.setSetting(`file-location:${f.account.id}:${share.remoteId}`, { ...f.entry, path: remotePath, ...value.saved });
    f.host.navigate = async () => { assert.fail('locateShare must not navigate an official browser.'); };
    f.adapter.locate = async () => { assert.fail('locateShare must not delegate to the browser locator.'); };
    f.captureStates();
    const location = await f.actions.locateShare(share.id);
    await flush();
    assert.deepEqual(JSON.parse(JSON.stringify(location)), { accountId: f.account.id, provider: value.provider, directory: value.directory, remoteId: share.remoteId, name: share.name, path: remotePath });
    assert.equal(f.actions.getState().selectedAccountId, f.account.id);
    assert.equal(f.store.getSetting('selectedAccountId', null), f.account.id);
    if (value.provider === 'quark') assert.equal(location.directory.id === '0', location.directory.path === '/', 'Quark root id and path must agree.');
    assert.equal(f.calls.published.at(-1).selectedAccountId, f.account.id);
    assert.equal(f.calls.platforms.length, 0);
    assert.equal(f.calls.logins.length, 0);
    assert.equal(f.calls.selected.length, 0);
    assert.equal(f.calls.factoryContexts.length, 0);
    assert.deepEqual(f.store.getShare(share.id), share);
    await assert.rejects(f.actions.locateShare('missing'), /分享不存在/);
  });
});

test('startup auto-selects a valid first account and restores real statuses without blocking the workbench load', async t => {
  const f = await fixture(t);
  f.store.updateAccount(f.account.id, { connection: 'connected' });
  const next = f.store.addAccount({ provider: 'baidu', name: 'Second account' });
  f.store.updateAccount(next.id, { remoteUserId: 'baidu-owner', connection: 'connected' });
  f.store.setSetting('selectedAccountId', 'deleted-account');
  const pending = deferred();
  const checked = [];
  f.hooks.factory = context => ({
    inspect: async () => {
      checked.push(context.account.id);
      if (context.account.id === f.account.id) return pending.promise;
      return { connection: 'login_required', directory: { id: 'root', path: '/', name: '/' } };
    },
  });
  await f.createWindow();
  await flush();
  assert.equal(f.calls.windows.length, 1);
  assert.match(f.calls.windows[0].file, /dist[/\\]index\.html$/);
  assert.equal(f.actions.getState().selectedAccountId, f.account.id);
  assert.equal(f.store.getSetting('selectedAccountId', null), f.account.id);
  assert.deepEqual(checked, [f.account.id,next.id],'A slow provider must not prevent the other accounts from restoring');
  assert.equal(f.calls.selected.length, 0);
  pending.resolve({ connection: 'connected', remoteUserId: 'owner-42', directory: f.target });
  await flush();
  assert.deepEqual(checked, [f.account.id, next.id]);
  assert.equal(f.store.listAccounts().find(account => account.id === f.account.id).connection, 'connected');
  assert.equal(f.store.listAccounts().find(account => account.id === next.id).connection, 'login_required');
  assert.equal(f.calls.platforms.length, 0);
  assert.equal(f.calls.logins.length, 0);
});

test('the local manual opens the project and download pages in the default browser', async t => {
  const f = await fixture(t);
  await f.createWindow();
  const project = 'https://github.com/tswawa/PanNest';
  for (const url of [project, project+'/releases/latest', project+'/issues', project+'-other', 'https://example.org/']) {
    assert.equal(f.calls.windows[0].openHandler({url}).action, 'deny');
  }
  assert.deepEqual(f.calls.external, [project, project+'/releases/latest', project+'/issues']);
});

test('startup keeps a saved valid selection and defaults to the first account when selection is absent', async t => {
  for (const saved of [false, true]) await t.test(`saved=${saved}`, async t => {
    const f = await fixture(t);
    const next = f.store.addAccount({ provider: 'baidu', name: 'Other' });
    if (saved) f.store.setSetting('selectedAccountId', next.id);
    await f.createWindow();
    await flush();
    const expected = saved ? next.id : f.account.id;
    assert.equal(f.actions.getState().selectedAccountId, expected);
    assert.equal(f.store.getSetting('selectedAccountId', null), expected);
    assert.equal(f.calls.ensured[0].id, expected);
    assert.equal(f.calls.selected.length, 0);
  });
});

test('background restoration continues past transient page failures and leaves user selection unchanged', async t => {
  const f = await fixture(t);
  const next = f.store.addAccount({ provider: 'baidu', name: 'Other' });
  await f.actions.selectAccount(next.id);
  const checked = [];
  f.hooks.factory = context => ({
    inspect: async () => {
      checked.push(context.account.id);
      if (context.account.id === f.account.id) throw Object.assign(new Error('Page still starting'), { code: 'QUARK_DIRECTORY_UNAVAILABLE' });
      return { connection: 'connected', remoteUserId: 'baidu-owner', directory: { id: 'root', path: '/', name: '/' } };
    },
  });
  await f.restoreAccounts();
  assert.deepEqual(checked, [f.account.id, next.id]);
  assert.equal(f.store.listAccounts().find(account => account.id === f.account.id).connection, 'unknown');
  assert.equal(f.store.listAccounts().find(account => account.id === next.id).connection, 'connected');
  assert.equal(f.actions.getState().selectedAccountId, next.id);
  assert.equal(f.store.getSetting('selectedAccountId', null), next.id);
});

test('new IPC methods remain inaccessible to official pages or untrusted renderer frames', async t => {
  const f = await fixture(t);
  await f.createWindow();
  await flush();
  const handler = f.calls.ipcHandlers.get('panel:call');
  const workbench = f.calls.windows[0].webContents;
  for (const method of ['loginAccount', 'openPlatform', 'openWebDrive', 'checkAccount', 'locateShare', ...wave6Methods]) {
    await assert.rejects(handler({ sender: {}, senderFrame: {} }, method, 'quark'), /Untrusted IPC caller/);
    await assert.rejects(handler({ sender: workbench, senderFrame: {} }, method, 'quark'), /Untrusted IPC caller/);
  }
  const state = await handler({ sender: workbench, senderFrame: workbench.mainFrame }, 'getState');
  assert.equal(state.selectedAccountId, f.account.id);
  assert.equal(f.calls.logins.length, 0);
  assert.equal(f.calls.platforms.length, 0);
});

test('startup does not wait for background prewarming and tolerates a provider page connection failure', async t => {
  for (const fail of [false, true]) await t.test(`failure=${fail}`, async t => {
    const f = await fixture(t);
    const pending = deferred();
    f.host.ensure = async account => {
      f.calls.ensured.push(account);
      if (fail) throw new Error('Provider page unavailable');
      return pending.promise;
    };
    await f.createWindow();
    assert.equal(f.calls.windows.length, 1);
    assert.equal(f.actions.getState().selectedAccountId, f.account.id);
    assert.equal(f.store.getSetting('selectedAccountId', null), f.account.id);
    pending.resolve();
    await flush();
    assert.equal(f.store.listAccounts()[0].connection, fail ? 'error' : 'connected');
  });
});

test('restoration allows a background page to finish its initial layout before checking a connected account', async t => {
  const f = await fixture(t);
  let loading = 2, probes = 0;
  f.store.updateAccount(f.account.id, { connection: 'connected' });
  f.host.ensure = async () => ({ webContents: { isLoadingMainFrame: () => loading-- > 0 } });
  f.adapter.inspect = async () => {
    probes++;
    assert.ok(loading <= 0);
    return { connection: 'connected', remoteUserId: 'owner-42', directory: f.target };
  };
  const before = f.clock.now;
  await f.restoreAccounts();
  assert.equal(probes, 1);
  assert.ok(f.clock.now - before >= 500);
  assert.equal(f.store.listAccounts()[0].connection, 'connected');
});

test('shutdown waits for browser session cleanup before closing SQLite and permits only the final quit', async t => {
  const f = await fixture(t);
  const pending = deferred();
  let destroys = 0;
  f.host.destroy = async () => { destroys++; await pending.promise; };
  const token = { cancelled: false };
  f.activeJobs.set('active-job', token);
  const shutdown = f.calls.appEvents.get('before-quit');
  const quitEvent = { prevented: false, preventDefault() { this.prevented = true; } };
  const stopping = shutdown(quitEvent);
  await flush();
  assert.equal(quitEvent.prevented, true);
  assert.equal(token.cancelled, true);
  assert.equal(f.calls.quits, 0);
  assert.equal(destroys, 1);
  assert.equal(f.store.listAccounts().length, 1, 'SQLite stays open until window callbacks and cleanup settle.');
  assert.equal(shutdown(quitEvent), stopping);
  pending.resolve();
  await stopping;
  assert.equal(f.calls.quits, 1);
  assert.throws(() => f.store.listAccounts(), /Store is closed/);
  quitEvent.prevented = false;
  shutdown(quitEvent);
  assert.equal(quitEvent.prevented, false);
  assert.equal(destroys, 1);
});

test('preload subscriptions unsubscribe independently and dropped-file grants retain their contract', async () => {
  const ipcRenderer = new EventEmitter();
  const granted = [], values = [];
  ipcRenderer.sendSync = (channel, paths) => { assert.equal(channel, 'panel:grant-drop'); granted.push(...paths); return paths; };
  ipcRenderer.invoke = async (...args) => args;
  let panel;
  vm.runInNewContext(fs.readFileSync(path.join(path.dirname(sourcePath), 'preload.cjs'), 'utf8'), {
    require: () => ({
      contextBridge: { exposeInMainWorld(_name, value) { panel = value; } }, ipcRenderer,
      webUtils: { getPathForFile(file) { if (file.invalid) throw new Error('Not a file'); return file.path; } },
    }),
  });
  const offState = panel.onState(value => values.push(['state', value]));
  assert.equal(Object.keys(panel).some(key=>/Bot/.test(key)),false);
  const offSecond=panel.onState(value=>values.push(['second',value]));
  ipcRenderer.emit('panel:state', {}, { jobs: [] });
  offSecond();
  ipcRenderer.emit('panel:state', {}, { jobs: ['new'] });
  offState();
  assert.deepEqual(values, [['state', { jobs: [] }], ['second', { jobs: [] }], ['state', { jobs: ['new'] }]]);
  assert.equal(ipcRenderer.listenerCount('panel:state'), 0);
  const file = path.resolve(__dirname, 'tasks.test.cjs');
  assert.deepEqual(Array.from(panel.getDroppedPaths([{ path: file }, { invalid: true }, {}])), [file]);
  assert.deepEqual(Array.from(panel.getDroppedPaths([])), []);
  assert.deepEqual(granted, [file]);
  assert.equal(Object.isFrozen(panel), true);
});

test('multi-upload runs Baidu and Quark in parallel and saves both shares on exactly one card', async t => {
  const f = await fixture(t), views = dualDrive(f), entered = new Set(), both = deferred();
  const native = f.hooks.native;
  f.hooks.native = async input => {
    entered.add(input.webContents.accountId);
    if (entered.size === 2) both.resolve();
    await both.promise;
    return native(input);
  };
  const targets = [...views.values()].map(view => ({ accountId: view.account.id, target: view.target, options }));
  const result = await f.actions.startMultiUpload({ targets, paths: [f.file] });
  assert.equal(result.jobs.length, 2);
  assert.ok(result.cardId);
  assert.ok(result.jobs.every(job => job.cardId === result.cardId));
  assert.equal(f.store.listCards().length, 0, 'Empty reserved cards are not repository results.');
  await Promise.all([...views.keys()].map(id => f.pump(id)));
  assert.equal(entered.size, 2, 'Both accounts must submit before either upload is allowed to finish.');
  assert.equal(f.calls.native, 2);
  assert.equal(f.calls.share, 2);
  const [card] = f.store.listCards();
  assert.equal(f.store.listCards().length, 1);
  assert.equal(card.id, result.cardId);
  assert.equal(card.title, 'sample.txt');
  assert.deepEqual(card.shares.map(share => share.provider).sort(), ['baidu', 'quark']);
  for (const job of result.jobs) {
    const saved = f.store.getJob(job.id);
    assert.equal(saved.status, 'completed');
    assert.equal(saved.cardId, result.cardId);
    assert.equal(f.store.getShare(saved.shareId).cardId, result.cardId);
  }
});

test('multi-upload groups each non-batch file separately and an entire batch under one shared card', async t => {
  for (const batch of [false, true]) await t.test(`batch=${batch}`, async t => {
    const f = await fixture(t), views = dualDrive(f);
    const second = localFile(f, 'second.txt', '12345');
    const targets = [...views.values()].map(view => ({ accountId: view.account.id, target: view.target, options: { ...options, ...(batch ? { batchFolderName: 'Shared batch' } : {}) } }));
    const result = await f.actions.startMultiUpload({ targets, paths: [f.file, second, f.file] });
    assert.equal(result.jobs.length, batch ? 2 : 4);
    assert.equal(new Set(result.jobs.map(job => job.cardId)).size, batch ? 1 : 2);
    for (const name of new Set(result.jobs.map(job => job.name))) {
      const group = result.jobs.filter(job => job.name === name);
      assert.equal(group.length, 2);
      assert.equal(group[0].cardId, group[1].cardId);
      assert.equal(group[0].size, batch ? 8 : name === 'sample.txt' ? 3 : 5);
    }
    await Promise.all([...views.keys()].map(id => f.pump(id)));
    assert.equal(f.store.listCards().length, batch ? 1 : 2);
    assert.ok(f.store.listCards().every(card => card.shares.length === 2));
    assert.ok(f.store.listJobs().every(job => job.status === 'completed'));
    assert.equal(f.calls.native, 4);
    assert.equal(f.calls.share, batch ? 2 : 4);
  });
});

test('automatic merge is per batch and includes only successful auto-shares, independent of folder grouping',async t=>{
  for(const merge of [true,false])await t.test(String(merge),async t=>{
    const f=await fixture(t),views=dualDrive(f);
    const second=localFile(f,'more.txt','two');
    const targets=[...views.values()].map(view=>{
      f.store.updateAccount(view.account.id,{connection:'connected'});
      return {accountId:view.account.id,target:view.target,options:{...options}};
    });
    const {jobs}=await f.actions.startMultiUpload({targets,paths:[f.file,second],asBatch:true,autoMerge:merge});
    assert.deepEqual(f.store.listCards(),[]);
    assert.equal(jobs.filter(job=>!!job.cardId).length,merge?4:0);
    await Promise.all([...views.keys()].map(id=>f.pump(id)));
    const cards=f.store.listCards();assert.equal(cards.length,merge?1:4);
    assert.equal(cards.flatMap(c=>c.shares).length,4);assert.equal(f.calls.native,4);
    assert.equal((await f.reopenStore()).listCards().length,cards.length);
  });
});

test('whole-batch transfer merging retains children and failed sharing in one group on retry',async t=>{
  const f=await fixture(t);f.store.updateAccount(f.account.id,{connection:'connected'});
  const links=['one','two'].map(id=>({provider:'quark',url:`https://pan.quark.cn/s/${id}`,code:''}));
  let writes=0,fail=true;
  const create=f.adapter.createShare;
  f.adapter.transferShare=async({onSubmitting})=>{await onSubmitting();writes++;return {entries:[1,2].map(i=>({...f.entry,id:`saved${writes}-${i}`,name:`Test${i}.txt`}))};};
  f.adapter.createShare=async entry=>{if(fail&&entry.id==='saved1-2'){fail=false;throw Object.assign(Error('暂不可用'),{code:'QUARK_API_ERROR',remoteCode:500});}return create(entry);};
  const {batchId}=await f.actions.startTransferBatch({links,targets:[{accountId:f.account.id,target,options}],autoMerge:true});
  await f.pump(f.account.id);
  assert.equal(f.store.listCards().length,1);assert.equal(f.store.listCards()[0].shares.length,3);
  await f.actions.retryTransferBatch(batchId);await f.pump(f.account.id);
  const cards=f.store.listCards();assert.equal(cards.length,1);assert.equal(cards[0].shares.length,4);
  assert.equal(writes,2);assert.ok(f.store.listJobs().every(job=>job.cardId===cards[0].id));
});

test('multi-upload validates all accounts, options, targets and local grants before enqueueing', async t => {
  const f = await fixture(t), views = dualDrive(f);
  const selected = [...views.values()].map(view => ({ accountId: view.account.id, target: view.target, options }));
  const ungranted = path.join(f.root, 'ungranted.txt');
  fs.writeFileSync(ungranted, 'private');
  for (const input of [
    { targets: [] }, { targets: 'bad' }, { targets: Array(11).fill(selected[0]) },
    { targets: [selected[0], selected[0]] }, { targets: [selected[0], { ...selected[1], accountId: 'missing' }] },
    { targets: [selected[0], { ...selected[1], target: { id: 'x', path: 'relative' } }] },
    { targets: [selected[0], { ...selected[1], options: { expireDays: -1 } }] },
    { targets: [selected[0], { ...selected[1], options: null }] },
    { targets: selected, paths: [ungranted] }, { targets: selected, paths: [] },
  ]) await assert.rejects(f.actions.startMultiUpload({ targets: selected, paths: [f.file], ...input }));
  assert.equal(f.store.listJobs().length, 0);
  assert.equal(f.store.listCards().length, 0);
  assert.equal(f.calls.native, 0);
  const result = await f.actions.startMultiUpload({ targets: [selected[0]], paths: [f.file] });
  assert.equal(result.jobs.length, 1);
  assert.equal(result.cardId, null);
  await f.pump(f.account.id);
  assert.equal(f.store.listCards().length, 1);
});

test('explicit multi-file batch uses granted local paths, retains batch id and retries only failed uploads',async t=>{
  const f=await fixture(t);
  f.store.updateAccount(f.account.id,{connection:'connected'});
  const second=localFile(f,'files/another.txt','another');
  const targets=[{accountId:f.account.id,target,options:{...options,autoShare:false}}];
  const {batchId,jobs}=await f.actions.startMultiUpload({paths:[f.file,second,second],targets,asBatch:true});
  assert.ok(batchId);
  assert.equal(jobs.length,2);
  assert.ok(jobs.every(job=>job.batchId===batchId && job.kind==='upload' && !job.options.autoShare));
  assert.equal(f.store.listCards().length,0);
  assert.equal(f.queued.length,1);
  f.store.saveJobs(jobs.map((job,i)=>({...job,status:i?'failed':'completed'})));
  f.revokeGrants();
  assert.deepEqual({...await f.actions.retryTransferBatch(batchId)},{queued:1,skipped:0});
  assert.equal(f.calls.reauthorized,1);
  assert.equal(f.store.getJob(jobs[0].id).status,'completed');
  assert.equal(f.store.getJob(jobs[1].id).status,'queued');
  assert.equal(f.store.getJob(jobs[1].id).stageMessage,'等待核对上传状态');
  assert.equal(f.calls.native,0);
});

test('batch preview uses the same provider and destination rules as the actual queue', async t => {
  const f=await fixture(t,{provider:'baidu'});
  const accounts=[f.account, f.store.addAccount({provider:'baidu',name:'第二个百度'}), f.store.addAccount({provider:'quark',name:'夸克'})];
  accounts.forEach((a,i)=>f.store.updateAccount(a.id,{remoteUserId:`owner-${i}`,connection:'connected'}));
  const links=f.actions.parseTransferImport({format:'text',text:'https://pan.baidu.com/s/1One\nhttps://pan.quark.cn/s/QuarkTwo\nhttps://pan.baidu.com/s/1Three?pwd=abcd'}).links;
  const targets=accounts.map((account,i)=>({ accountId:account.id, target:i===2?target:{id:`folder${i}`,path:`/目录${i}`,name:`目录${i}`}, options:{...options, autoShare:false} }));
  const input={links,targets,skipSaved:true};
  const preview=f.actions.previewTransferBatch(input);
  assert.equal(preview.total,5);
  assert.deepEqual(Array.from(preview.byAccount,a=>a.count),[2,2,1]);
  assert.equal(f.store.listJobs().length,0);
  assert.equal(f.calls.ensured.length,0);
  assert.equal(f.queued.length,0);
  const {batchId,jobs}=await f.actions.startTransferBatch(input);
  assert.equal(jobs.length,5);
  assert.equal(f.queued.length,3);
  assert.ok(jobs.every(job=>job.batchId===batchId&&!job.name.includes('pwd=')&&!job.options.autoShare));
  for(const job of jobs){
    const link=f.store.getSetting(`transfer-input:${job.id}`);
    assert.ok(link.url.includes(job.provider==='baidu'?'pan.baidu.com':'pan.quark.cn'));
    assert.equal(job.target.path,targets.find(value=>value.accountId===job.accountId).target.path);
  }
  assert.equal(f.actions.previewTransferBatch({...input,skipSaved:false}).total,0,'never duplicate in-flight work');
  await assert.rejects(f.actions.startTransferBatch(input),/没有可提交/);
  assert.equal(f.store.listJobs().length,5);
  f.store.saveJobs(jobs.map(job=>({...job,status:'completed'})));
  assert.equal(f.actions.previewTransferBatch(input).duplicates,5);
  assert.equal(f.actions.previewTransferBatch({...input,skipSaved:false}).total,5);
  targets[0].target={id:'another',path:'/另存',name:'另存'};
  assert.equal(f.actions.previewTransferBatch(input).total,2,'another directory is a distinct destination');
  const unmatched=f.actions.previewTransferBatch({...input,targets:targets.slice(0,1)});
  assert.equal(unmatched.unmatched,1);
  assert.equal(unmatched.total,2);
  f.store=await f.reopenStore();
  assert.ok(f.store.listJobs().every(job=>job.batchId===batchId));
});

test('warehouse selection excludes the owner even for equivalent URLs and transfers only to a matching account', async t => {
  const f=await fixture(t,{provider:'baidu'});
  const other=f.store.addAccount({provider:'baidu',name:'第二个百度'});
  for(const a of [f.account,other])f.store.updateAccount(a.id,{connection:'connected',remoteUserId:a.id});
  const share=savedShare(f,{url:'https://pan.baidu.com/s/1Mine',code:'a1b2'});
  const links=[{provider:'baidu',url:'https://pan.baidu.com/share/init?surl=Mine',code:'a1b2',sourceShareId:share.id}];
  const targets=[f.account,other].map(a=>({accountId:a.id,target:f.target,options:{...options,autoShare:false}}));
  const preview=f.actions.previewTransferBatch({links,targets});
  assert.equal(preview.total,1);assert.equal(preview.own,1);
  await assert.rejects(f.actions.startTransferBatch({links:[{...links[0],sourceShareId:'missing'}],targets}),/来源分享/);
  await assert.rejects(f.actions.startTransferBatch({links,targets:[targets[1],targets[1]]}),/同一账号/);
  await assert.rejects(f.actions.startTransferBatch({links,targets:[targets[1],{accountId:'missing',target}]}),/未连接/);
  assert.equal(f.store.listJobs().length,0);
  const {jobs}=await f.actions.startTransferBatch({links,targets});
  assert.equal(jobs.length,1);assert.equal(jobs[0].accountId,other.id);
  assert.equal(jobs[0].name,share.name);
});

test('a batch can recover a pre-submit failure and retry sharing only, without duplicating any successful transfers',async t=>{
  const f=await fixture(t);
  f.store.updateAccount(f.account.id,{connection:'connected'});
  const links=['ok1','failOnce','unknown1','retryShare'].map(key=>({provider:'quark',url:`https://pan.quark.cn/s/${key}`,code:''}));
  const targets=[{accountId:f.account.id,target,options}];
  const writes=[],calls=[];
  f.adapter.transferShare=async ({url,onSubmitting})=>{
    const id=url.split('/').at(-1);
    calls.push(id);
    if(id==='failOnce'&&calls.filter(key=>key===id).length===1)throw new Error('暂时无法读取来源');
    await onSubmitting();writes.push(id);
    if(id==='unknown1')throw new Error('保存请求结果未知');
    return {entries:[{...f.entry,id,name:id,path:`/${id}`}]};
  };
  let first=true;
  const create=f.adapter.createShare;
  f.adapter.createShare=async entry=>{
    if(entry.id==='retryShare'&&first){first=false;throw Object.assign(new Error('分享被拒绝'),{code:'QUARK_API_ERROR',remoteCode:500});}
    return create(entry);
  };
  const {batchId}=await f.actions.startTransferBatch({links,targets,skipSaved:true});
  await f.pump(f.account.id);
  assert.equal(f.store.listJobs().filter(job=>job.status==='completed').length,1);
  assert.deepEqual({...await f.actions.retryTransferBatch(batchId)},{queued:2,skipped:1});
  await f.pump(f.account.id);
  assert.equal(f.store.listJobs().filter(job=>job.status==='completed').length,3);
  assert.deepEqual(writes,['ok1','unknown1','retryShare','failOnce']);
  assert.equal(f.actions.previewTransferBatch({targets,links,skipSaved:false}).total,3,'unknown outcome remains excluded');
  assert.equal(f.store.listCards().length,3);
});

test('a batch groups follow-on share jobs under the same id; cancellation during source lookup prevents the write',async t=>{
  const f=await fixture(t);
  f.store.updateAccount(f.account.id,{connection:'connected'});
  const targets=[{accountId:f.account.id,target,options}];
  const links=['multi','cancelled'].map(id=>({provider:'quark',url:`https://pan.quark.cn/s/${id}`,code:''}));
  const {batchId,jobs}=await f.actions.startTransferBatch({links,targets});
  let writes=0;
  f.adapter.transferShare=async({url,onSubmitting})=>{
    if(url.endsWith('/cancelled'))f.actions.cancelJob(jobs[1].id);
    await onSubmitting();writes++;
    return {entries:[f.entry,{...f.entry,id:'other',name:'other',path:'/other'}]};
  };
  await f.pump(f.account.id);
  assert.equal(writes,1);
  assert.equal(f.store.listJobs().length,3);
  assert.equal(f.store.getJob(jobs[1].id).status,'cancelled');
  assert.ok(f.store.listJobs().every(job=>job.batchId===batchId));
  assert.equal(f.calls.share,2);
});

test('transfers persist their inputs across restart and auto-share every confirmed remote entry', async t => {
  for (const provider of ['baidu', 'quark']) await t.test(provider, async t => {
    const f = await fixture(t, { provider });
    const domain = provider === 'baidu' ? 'baidu.com' : 'quark.cn';
    const links = f.actions.parseShareLinks(`链接：https://pan.${domain}/s/external42?pwd=A1B2`);
    assert.equal(links.length, 1);
    assert.equal(links[0].provider, provider);
    let transfers = 0;
    const entries = [f.entry, { ...f.entry, id: 'folder43', name: 'Folder', path: '/Folder', isDirectory: true, size: 0 }, { ...f.entry, id: 'file44', name: 'other.txt', path: '/other.txt' }];
    f.adapter.transferShare = async input => {
      transfers++;
      assert.deepEqual(JSON.parse(JSON.stringify(input)), { url: links[0].url, code: 'a1b2', target: f.target });
      const running = f.store.getJob(job.id);
      assert.equal(running.status, 'transferring');
      assert.equal(running.stageMessage, '正在转存外部链接');
      assert.equal(f.store.getSetting(`transfer-attempt:${job.id}`, null), null);
      await input.onSubmitting();
      assert.equal(f.store.getSetting(`transfer-attempt:${job.id}`, null).phase, 'submitting');
      return { entries };
    };
    const [job] = await f.actions.startTransfer({ accountId: f.account.id, target: f.target, links, options });
    assert.equal(job.kind, 'transfer');
    assert.equal(job.status, 'queued');
    assert.equal(job.localPaths.length, 0);
    f.store = await f.reopenStore();
    assert.equal(f.store.getJob(job.id).status, 'interrupted');
    assert.deepEqual(f.store.getSetting(`transfer-input:${job.id}`, null), { url: links[0].url, code: 'a1b2' });
    f.revokeGrants();
    await f.actions.retryJob(job.id);
    await f.pump(f.account.id);
    const saved = f.store.getJob(job.id);
    assert.equal(saved.status, 'completed');
    assert.equal(saved.progress, 100);
    assert.equal(saved.remoteEntry.id, entries[0].id);
    assert.equal(f.store.getShare(saved.shareId).remoteId, entries[0].id);
    assert.equal(f.store.listJobs().length, 3);
    assert.ok(f.store.listJobs().every(job => job.status === 'completed'));
    assert.deepEqual(f.store.listCards().flatMap(card => card.shares).map(share => share.remoteId).sort(), entries.map(entry => entry.id).sort());
    assert.ok(f.store.listJobs().every(job => job.options.password === options.password));
    assert.equal(transfers, 1);
    assert.equal(f.calls.share, 3);
    assert.equal(f.calls.native, 0);
    assert.equal(f.calls.reauthorized, 0);
  });
});

test('transfer with auto-share disabled completes without creating any share jobs', async t => {
  const f = await fixture(t);
  f.adapter.transferShare = async () => ({ entries: [f.entry, { ...f.entry, id: 'extra' }] });
  const [job] = await f.actions.startTransfer({ accountId: f.account.id, target, links: [{ url: 'https://pan.quark.cn/s/external42', code: '' }], options: { ...options, autoShare: false } });
  await f.pump(f.account.id);
  assert.equal(f.store.getJob(job.id).status, 'completed');
  assert.equal(f.store.getJob(job.id).stageMessage, '转存完成；自动分享已关闭');
  assert.equal(f.store.listJobs().length, 1);
  assert.equal(f.store.listCards().length, 0);
  assert.equal(f.calls.share, 0);
});

test('transfer rejects forged, foreign and unsafe URLs and invalid codes before persisting jobs', async t => {
  const f = await fixture(t);
  const valid = { url: 'https://pan.quark.cn/s/external42', code: 'a1b2' };
  const invalidLinks = [
    { url: 'http://pan.quark.cn/s/external42' }, { url: 'https://pan.quark.cn.attacker.invalid/s/external42' },
    { url: 'https://user@pan.quark.cn/s/external42' }, { url: 'https://pan.quark.cn:8443/s/external42' },
    { url: 'https://pan.quark.cn/s/external42%0a' }, { url: 'https://pan.quark.cn/' },
    { url: 'https://pan.quark.cn\\@attacker.invalid/s/external42' }, { url: 'https://pan.quark.cn/s/external42\nhttps://attacker.invalid/' },
    { url: 'https://pan.baidu.com/s/external42', provider: 'quark' }, { ...valid, provider: 'baidu' },
    { ...valid, code: 'bad' }, { ...valid, code: null }, { ...valid, code: 'a1b2\n' },
    { ...valid, url: `${valid.url}?pwd=c3d4` }, null, 'https://pan.quark.cn/s/external42',
  ];
  for (const link of invalidLinks) await assert.rejects(f.actions.startTransfer({ accountId: f.account.id, target, links: [valid, link], options }));
  for (const links of [[], 'bad', null]) await assert.rejects(f.actions.startTransfer({ accountId: f.account.id, target, links, options }));
  await assert.rejects(f.actions.startTransfer({ accountId: 'missing', target, links: [valid] }), /账号不存在/);
  await assert.rejects(f.actions.startTransfer({ accountId: f.account.id, target: { id: 0, path: '/' }, links: [valid] }), /目标目录/);
  assert.equal(f.store.listJobs().length, 0);
  assert.equal(f.store.getSetting('transfer-input:undefined', null), null);
  assert.throws(() => f.actions.parseShareLinks({ text: valid.url }));
});

test('transfer checks bound identity, login and cancellation before submitting the remote write', async t => {
  for (const change of ['identity', 'login', 'cancel']) await t.test(change, async t => {
    const f = await fixture(t);
    let submitted = 0;
    f.adapter.transferShare = async () => { submitted++; return { entries: [f.entry] }; };
    const [job] = await f.actions.startTransfer({ accountId: f.account.id, target, links: [{ url: 'https://pan.quark.cn/s/external42' }] });
    f.adapter.inspect = async () => {
      if (change === 'cancel') f.actions.cancelJob(job.id);
      return { connection: change === 'login' ? 'login_required' : 'connected', remoteUserId: change === 'identity' ? 'wrong-owner' : 'owner-42' };
    };
    await f.pump(f.account.id);
    assert.equal(f.store.getJob(job.id).status, change === 'cancel' ? 'cancelled' : 'failed');
    assert.equal(submitted, 0);
    assert.equal(f.calls.share, 0);
    assert.equal(f.store.getSetting(`transfer-attempt:${job.id}`, null), null);
  });
});

test('a cancelled late transfer result is checkpointed and reused without transferring twice', async t => {
  const f = await fixture(t), entered = deferred(), result = deferred();
  let transfers = 0;
  f.adapter.transferShare = () => { transfers++; entered.resolve(); return result.promise; };
  const [job] = await f.actions.startTransfer({ accountId: f.account.id, target, links: [{ url: 'https://pan.quark.cn/s/external42' }], options });
  const pumping = f.pump(f.account.id);
  await entered.promise;
  await assert.rejects(f.actions.removeAccount(f.account.id), /先停止/);
  f.actions.cancelJob(job.id);
  await assert.rejects(f.actions.retryJob(job.id), /等待|停止/);
  result.resolve({ entries: [f.entry, { ...f.entry, id: 'extra', name: 'extra.txt', path: '/extra.txt' }] });
  await pumping;
  assert.equal(f.store.getJob(job.id).status, 'cancelled');
  assert.equal(f.store.getSetting(`transfer-attempt:${job.id}`, null).phase, 'ready');
  assert.equal(f.calls.share, 0);
  await f.actions.retryJob(job.id);
  await f.pump(f.account.id);
  assert.equal(f.store.getJob(job.id).status, 'completed');
  assert.equal(f.store.listJobs().length, 2);
  assert.equal(f.calls.share, 2);
  assert.equal(transfers, 1);
});

test('uncertain transfer outcomes are never automatically submitted again on retry', async t => {
  const f = await fixture(t);
  let transfers = 0;
  f.adapter.transferShare = async () => { transfers++; throw Object.assign(new Error('Transfer response lost'), { uncertain: true, taskId: 'pending-transfer' }); };
  const [job] = await f.actions.startTransfer({ accountId: f.account.id, target, links: [{ url: 'https://pan.quark.cn/s/external42' }], options });
  await f.pump(f.account.id);
  assert.equal(f.store.getJob(job.id).status, 'failed');
  assert.equal(f.store.getSetting(`transfer-attempt:${job.id}`, null).taskId, 'pending-transfer');
  await f.actions.retryJob(job.id);
  await f.pump(f.account.id);
  assert.match(f.store.getJob(job.id).error, /结果尚未确认|重复转存/);
  assert.equal(transfers, 1);
  assert.equal(f.calls.share, 0);
});

test('a transfer whose share failed retries only sharing its saved remote entry', async t => {
  const f = await fixture(t);
  let transfers = 0;
  f.adapter.transferShare = async () => { transfers++; return { entries: [f.entry] }; };
  const share = f.adapter.createShare;
  f.adapter.createShare = async () => { throw Object.assign(new Error('Share rejected'), { code: 'QUARK_API_ERROR', remoteCode: 500 }); };
  const [job] = await f.actions.startTransfer({ accountId: f.account.id, target, links: [{ url: 'https://pan.quark.cn/s/external42' }], options });
  await f.pump(f.account.id);
  assert.equal(f.store.getJob(job.id).status, 'failed');
  assert.equal(f.store.getJob(job.id).remoteEntry.id, f.entry.id);
  f.adapter.createShare = share;
  await f.actions.retryJob(job.id);
  await f.pump(f.account.id);
  assert.equal(f.store.getJob(job.id).status, 'completed');
  assert.equal(transfers, 1);
  assert.equal(f.calls.share, 1);
});

test('rate limiting fails the active job and pauses only the remaining jobs of that account', async t => {
  const f = await fixture(t), views = dualDrive(f);
  const current = views.get(f.account.id), other = [...views.values()].find(view => view.account.id !== f.account.id);
  const createShare = current.adapter.createShare;
  current.adapter.createShare = async () => { throw Object.assign(new Error('Remote captcha / HTTP 429'), { rateLimited: true }); };
  for (const [index, id] of ['limited', 'paused-1', 'paused-2'].entries()) f.job({ id, kind: 'share', remoteEntry: f.entry, localPaths: [], createdAt: `2026-01-01T00:00:0${index}.000Z` });
  f.job({ id: 'other-account', kind: 'share', accountId: other.account.id, provider: other.account.provider, remoteEntry: other.entry, localPaths: [], target: other.target });
  await Promise.all([...views.keys()].map(id => f.pump(id)));
  const failed = f.store.getJob('limited');
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /频率限制|风控验证/);
  assert.match(failed.stageMessage, /频率限制/);
  for (const id of ['paused-1', 'paused-2']) {
    const job = f.store.getJob(id);
    assert.equal(job.status, 'interrupted');
    assert.equal(job.stageMessage, '触发网盘频率限制，已自动暂停队列');
    assert.equal(job.error, '该账号触发频率限制或风控验证，请稍后或去官网确认后再重试');
    assert.equal(f.store.getSetting(`share-attempt:${id}`, null), null);
  }
  assert.equal(f.store.getJob('other-account').status, 'completed');
  assert.equal(f.calls.share, 1);
  assert.equal(f.calls.native, 0);
  current.adapter.createShare = createShare;
  await f.actions.retryJob('limited');
  await f.pump(f.account.id);
  assert.equal(f.store.getJob('limited').status, 'completed');
  assert.equal(f.store.getJob('paused-1').status, 'interrupted', 'Retrying one job must not silently resume the account queue.');
});

test('an ordinary job failure does not pause unrelated queued work', async t => {
  const f = await fixture(t);
  const createShare = f.adapter.createShare;
  let requests = 0;
  f.adapter.createShare = async (...args) => {
    if (++requests === 1) throw Object.assign(new Error('Explicit rejection'), { code: 'QUARK_API_ERROR', remoteCode: 500 });
    return createShare(...args);
  };
  for (let index = 0; index < 3; index++) f.job({ id: `ordinary-${index}`, kind: 'share', remoteEntry: f.entry, localPaths: [], createdAt: `2026-01-01T00:00:0${index}.000Z` });
  await f.pump(f.account.id);
  assert.equal(f.store.getJob('ordinary-0').status, 'failed');
  assert.equal(f.store.getJob('ordinary-1').status, 'completed');
  assert.equal(f.store.getJob('ordinary-2').status, 'completed');
  assert.equal(requests, 3);
});

test('per-account queue pacing uses the default or configured jitter only between pending jobs', async t => {
  for (const pacingMs of [null, '1000', '0', '-1']) await t.test(`pacing=${pacingMs ?? 'default'}`, async t => {
    const f = await fixture(t, { pacingMs }), times = [];
    const createShare = f.adapter.createShare;
    f.adapter.createShare = async (...args) => { times.push(f.clock.now); return createShare(...args); };
    for (let index = 0; index < 3; index++) f.job({ id: `paced-${index}`, kind: 'share', localPaths: [], remoteEntry: f.entry, createdAt: `2026-01-01T00:00:0${index}.000Z` });
    await f.pump(f.account.id);
    assert.ok(f.store.listJobs().every(job => job.status === 'completed'));
    const base = pacingMs === null ? 1500 : Number(pacingMs);
    assert.equal(f.calls.timerDelays.length, base > 0 ? 2 : 0, 'Do not sleep after the final job.');
    for (const delay of f.calls.timerDelays) assert.ok(delay >= base * 0.7 && delay <= base * 1.3, `Unexpected pacing interval ${delay}`);
    if (base > 0) for (let index = 1; index < times.length; index++) assert.equal(times[index] - times[index - 1], f.calls.timerDelays[index - 1]);
    assert.equal(f.timers.size, 0);
  });
});

test('pacing one account never blocks another and shutdown wakes an outstanding pacing timer', async t => {
  const f = await fixture(t, { pacingMs: '1000' }), views = dualDrive(f);
  const other = [...views.values()].find(view => view.account.id !== f.account.id);
  f.hooks.holdTimer = () => true;
  for (let index = 0; index < 2; index++) f.job({ id: `waiting-${index}`, kind: 'share', localPaths: [], remoteEntry: f.entry, createdAt: `2026-01-01T00:00:0${index}.000Z` });
  const first = f.pump(f.account.id);
  await flush();
  assert.equal(f.store.getJob('waiting-0').status, 'completed');
  assert.equal(f.store.getJob('waiting-1').status, 'queued');
  assert.equal(f.timers.size, 1);
  f.job({ id: 'independent', accountId: other.account.id, provider: other.account.provider, target: other.target, kind: 'share', localPaths: [], remoteEntry: other.entry });
  await f.pump(other.account.id);
  assert.equal(f.store.getJob('independent').status, 'completed');
  assert.equal(f.calls.timerDelays.length, 1);
  const close = f.store.close;
  let pendingStatus;
  f.store.close = () => { pendingStatus = f.store.getJob('waiting-1').status; close(); };
  const stopping = f.calls.appEvents.get('before-quit')({ preventDefault() {} });
  await Promise.all([stopping, first]);
  f.store.close = close;
  assert.equal(pendingStatus, 'queued');
  assert.equal(f.calls.share, 2);
  assert.equal(f.timers.size, 0, 'Shutdown must cancel the actual timer, not just ignore its result.');
  assert.equal(f.calls.quits, 1);
});

test('live checks persist SQLite status and reshares retain their original card while CSV includes a UTF-8 BOM', async t => {
  const f = await fixture(t);
  const original = savedShare(f, { name: '=Report.txt' }), shares = [original];
  for (let index = 1; index < 4; index++) shares.push(savedShare(f, { remoteId: `remote-${index}`, remoteShareId: `original-${index}`, cardId: original.cardId, name: `Report${index}.txt` }));
  f.actions.renameCard(original.cardId, 'Reports, "2026"');
  const checkedAt = new Date().toISOString(), statuses = ['active', 'expired', 'revoked', 'unknown'];
  f.adapter.checkShare = async share => ({ status: statuses[shares.findIndex(value => value.id === share.id)], checkedAt });
  f.captureStates();
  const summary = await f.actions.checkShares(shares.map(share => share.id));
  assert.deepEqual(JSON.parse(JSON.stringify(summary)), { checked: 4, active: 1, expired: 1, revoked: 1, unknown: 1, errors: [] });
  await flush();
  assert.ok(f.calls.published.at(-1).cards[0].shares.every(share => share.checkedAt === checkedAt));
  f.store = await f.reopenStore();
  for (const [index, share] of shares.entries()) {
    assert.equal(f.store.getShare(share.id).status, statuses[index]);
    assert.equal(f.store.getShare(share.id).checkedAt, checkedAt);
  }
  const file = f.actions.exportSharesCsv(shares.map(share => share.id));
  assert.equal(path.dirname(file), path.join(f.root, 'exports'));
  assert.match(path.basename(file), /^shares-\d+\.csv$/);
  const bytes = fs.readFileSync(file), csv = bytes.toString('utf8');
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.ok(csv.includes('"Reports, ""2026"""'));
  assert.ok(csv.includes("'=Report.txt"));
  assert.ok(csv.includes('已过期'));
  assert.ok(csv.includes('已撤销'));
  assert.ok(csv.includes('待核验'));
  assert.ok(csv.includes(original.url));
  assert.throws(() => f.actions.exportSharesCsv([]), /有效分享记录/);
  assert.throws(() => f.actions.exportSharesCsv(['missing']));
  const jobs = await f.actions.batchReshare({ shareIds: [...shares.map(share => share.id), original.id], options });
  assert.equal(jobs.length, 4);
  assert.ok(jobs.every(job => job.cardId === original.cardId && job.kind === 'share'));
  await f.pump(f.account.id);
  assert.equal(f.store.listCards().length, 1);
  assert.equal(f.store.listCards()[0].title, 'Reports, "2026"');
  assert.equal(f.store.listCards()[0].shares.length, 8);
  assert.equal(f.calls.native, 0);
  assert.equal(f.calls.share, 4);
  for (const [index, share] of shares.entries()) assert.equal(f.store.getShare(share.id).status, statuses[index]);
});

test('batch reshare uses provider defaults and adapts only generic password-free options for Baidu', async t => {
  for (const mode of ['default', 'generic', 'provider']) await t.test(mode, async t => {
    const f = await fixture(t), views = dualDrive(f), shares = [];
    for (const view of views.values()) shares.push(savedShare(f, { accountId: view.account.id, provider: view.account.provider, remoteId: view.entry.id, url: `https://pan.${view.account.provider === 'baidu' ? 'baidu.com' : 'quark.cn'}/s/original42` }));
    const extra = mode === 'default' ? {} : mode === 'generic' ? { options: { passwordMode: 'none', expireDays: 30 } }
      : { optionsByProvider: { baidu: options, quark: { passwordMode: 'none', expireDays: 1 } } };
    const jobs = await f.actions.batchReshare({ shareIds: shares.map(share => share.id), ...extra });
    for (const job of jobs) {
      const baidu = job.provider === 'baidu';
      assert.equal(job.options.passwordMode, baidu ? mode === 'provider' ? 'custom' : 'random' : 'none');
      assert.equal(job.options.expireDays, mode === 'generic' ? 30 : mode === 'provider' ? baidu ? 7 : 1 : 7);
      assert.equal(job.options.autoShare, true);
      assert.equal(job.cardId, shares.find(share => share.accountId === job.accountId).cardId);
      if (baidu) assert.match(job.options.password, /^[a-z0-9]{4}$/);
    }
    await Promise.all([...views.keys()].map(id => f.pump(id)));
    assert.ok(f.store.listJobs().every(job => job.status === 'completed'));
  });
});

test('batch reshare rejects explicit unsupported provider options and invalid selections before enqueueing', async t => {
  const f = await fixture(t), views = dualDrive(f);
  const baidu = [...views.values()].find(view => view.account.provider === 'baidu');
  const share = savedShare(f, { accountId: baidu.account.id, provider: 'baidu', url: 'https://pan.baidu.com/s/original42' });
  for (const input of [
    { shareIds: [] }, { shareIds: 'bad' }, { shareIds: ['missing'] },
    { shareIds: Array.from({ length: 201 }, (_, index) => `share-${index}`) },
    { optionsByProvider: { baidu: { passwordMode: 'none' } } },
    { options: { expireDays: 31 } }, { optionsByProvider: null },
  ]) await assert.rejects(f.actions.batchReshare({ shareIds: [share.id], ...input }));
  assert.equal(f.store.listJobs().length, 0);
});

test('share checks pace repeated accounts and stop only the rate-limited account', async t => {
  const f = await fixture(t, { pacingMs: '1000' }), views = dualDrive(f);
  const current = views.get(f.account.id), other = [...views.values()].find(view => view.account.id !== f.account.id);
  const shares = [0, 1, 2].map(index => savedShare(f, { remoteShareId: `check-${index}` }));
  const otherShare = savedShare(f, { accountId: other.account.id, provider: other.account.provider, url: `https://pan.${other.account.provider === 'baidu' ? 'baidu.com' : 'quark.cn'}/s/check42` });
  let checks = 0;
  current.adapter.checkShare = async () => {
    if (++checks === 2) throw Object.assign(new Error('HTTP 429'), { rateLimited: true });
    return { status: 'active', checkedAt: new Date().toISOString() };
  };
  other.adapter.checkShare = async () => ({ status: 'active', checkedAt: new Date().toISOString() });
  const summary = await f.actions.checkShares([...shares.map(share => share.id), otherShare.id]);
  assert.equal(summary.checked, 2);
  assert.equal(summary.active, 2);
  assert.equal(summary.errors.length, 1);
  assert.equal(summary.errors[0].shareId, shares[1].id);
  assert.match(summary.errors[0].message, /频率限制/);
  assert.equal(checks, 2);
  assert.equal(f.calls.timerDelays.length, 1);
  assert.ok(f.calls.timerDelays[0] >= 700 && f.calls.timerDelays[0] <= 1300);
  assert.ok(f.store.getShare(shares[0].id).checkedAt);
  assert.equal(f.store.getShare(shares[1].id).checkedAt, undefined);
  assert.equal(f.store.getShare(shares[2].id).checkedAt, undefined);
  assert.ok(f.store.getShare(otherShare.id).checkedAt);
  await assert.rejects(f.actions.checkShares('bad'));
});

test('global search is concurrent, labels results and isolates failures across connected accounts', async t => {
  const f = await fixture(t), views = dualDrive(f), entered = new Set(), both = deferred();
  for (const view of views.values()) {
    f.store.updateAccount(view.account.id, { connection: 'connected' });
    view.adapter.search = async query => {
      assert.equal(query, 'report');
      entered.add(view.account.id);
      if (entered.size === 2) both.resolve();
      await both.promise;
      return { entries: [view.entry], complete: true };
    };
  }
  const result = await f.actions.searchFiles({ query: ' report ' });
  assert.equal(result.results.length, 2);
  assert.equal(result.errors.length, 0);
  assert.equal(entered.size, 2);
  for (const entry of result.results) {
    const account = f.store.listAccounts().find(account => account.id === entry.accountId);
    assert.equal(entry.accountName, account.name);
    assert.equal(entry.provider, account.provider);
  }
  const current = views.get(f.account.id), other = [...views.values()].find(view => view.account.id !== f.account.id);
  other.adapter.search = async () => { throw new Error('Second drive offline'); };
  const partial = await f.actions.searchFiles({ query: 'report' });
  assert.equal(partial.results.length, 1);
  assert.equal(partial.results[0].accountId, current.account.id);
  assert.deepEqual(JSON.parse(JSON.stringify(partial.errors)), [{ accountId: other.account.id, accountName: other.account.name, message: 'Second drive offline' }]);
  let disconnectedChecks = 0;
  other.adapter.search = async () => { disconnectedChecks++; return { entries: [other.entry], complete: true }; };
  f.store.updateAccount(other.account.id, { connection: 'login_required' });
  assert.equal((await f.actions.searchFiles({ query: 'report' })).results.length, 1);
  assert.equal(disconnectedChecks, 0);
  assert.equal((await f.actions.searchFiles({ query: 'report', accountId: other.account.id })).results[0].accountId, other.account.id);
  assert.equal(disconnectedChecks, 1);
  f.store.updateAccount(current.account.id, { connection: 'unknown' });
  assert.equal((await f.actions.searchFiles({ query: 'report' })).results.length, 2, 'With no connected markers yet, probe all saved accounts.');
  for (const query of ['', ' ', 'x'.repeat(201), null, 42, 'bad\0query']) await assert.rejects(f.actions.searchFiles({ query }), /关键词/);
  await assert.rejects(f.actions.searchFiles({ query: 'report', accountId: 'missing' }), /账号不存在/);
  current.adapter.search = async () => ({ entries: [other.entry], complete: true });
  const foreign = await f.actions.searchFiles({ query: 'report', accountId: current.account.id });
  assert.equal(foreign.results.length, 0);
  assert.match(foreign.errors[0].message, /账号不对应/);
});

test('remote CRUD delegates validated owned entries and quota reads update SQLite and publish state', async t => {
  const f = await fixture(t), views = dualDrive(f), operations = [];
  f.captureStates();
  for (const view of views.values()) {
    view.adapter.rename = async (entry, name) => { operations.push(['rename', entry, name]); return { ...entry, name, path: `/${name}` }; };
    view.adapter.move = async (entries, directory) => { operations.push(['move', entries, directory]); return { moved: entries.length }; };
    view.adapter.remove = async entries => { operations.push(['remove', entries]); return { removed: entries.length }; };
    const renamed = await f.actions.renameEntry({ accountId: view.account.id, entry: view.entry, newName: ' renamed.txt ' });
    assert.equal(renamed.name, 'renamed.txt');
    assert.equal(renamed.accountId, view.account.id);
    const directory = { id: 'archive42', path: '/Archive', name: 'Archive' };
    assert.equal((await f.actions.moveEntries({ accountId: view.account.id, entries: [renamed], target: directory })).moved, 1);
    assert.equal((await f.actions.deleteEntries({ accountId: view.account.id, entries: [renamed] })).removed, 1);
    const quota = { used: 42, total: 1024, updatedAt: new Date().toISOString() };
    view.adapter.quota = async () => quota;
    assert.equal(await f.actions.getQuota(view.account.id), quota);
    await flush();
    assert.deepEqual(f.store.listAccounts().find(account => account.id === view.account.id).quota, quota);
    assert.deepEqual(f.calls.published.at(-1).accounts.find(account => account.id === view.account.id).quota, quota);
    assert.equal(operations.at(-3)[1].accountId, view.account.id);
    assert.equal(operations.at(-2)[2].id, directory.id);
  }
  assert.equal(operations.length, 6);
  assert.equal(f.calls.native, 0);
  assert.equal(f.calls.share, 0);
});

test('remote CRUD rejects foreign ownership and invalid names, selections and directories before calling adapters', async t => {
  const f = await fixture(t);
  let writes = 0;
  f.adapter.rename = f.adapter.move = f.adapter.remove = async () => { writes++; };
  for (const entry of [{ ...f.entry, accountId: 'other' }, { ...f.entry, provider: 'baidu' }, null]) {
    await assert.rejects(f.actions.renameEntry({ accountId: f.account.id, entry, newName: 'new.txt' }), /账号不对应/);
    await assert.rejects(f.actions.moveEntries({ accountId: f.account.id, entries: [entry], target }), /账号不对应/);
    await assert.rejects(f.actions.deleteEntries({ accountId: f.account.id, entries: [entry] }), /账号不对应/);
  }
  for (const newName of ['', ' ', '.', '..', '../private', 'bad\\name', 'bad\0name', 'x'.repeat(256), null]) await assert.rejects(f.actions.renameEntry({ accountId: f.account.id, entry: f.entry, newName }), /文件名称/);
  for (const entries of [[], [f.entry, f.entry], Array(201).fill(f.entry), null, 'bad']) {
    await assert.rejects(f.actions.deleteEntries({ accountId: f.account.id, entries }));
    await assert.rejects(f.actions.moveEntries({ accountId: f.account.id, entries, target }));
  }
  await assert.rejects(f.actions.moveEntries({ accountId: f.account.id, entries: [f.entry], target: { id: 'x', path: 'relative' } }), /目标目录/);
  await assert.rejects(f.actions.getQuota('missing'), /账号不存在/);
  assert.equal(writes, 0);
  assert.equal(f.calls.factoryContexts.length, 0);
});

test('connected inspections refresh valid quota and never fail because a quota request is unavailable or malformed', async t => {
  const f = await fixture(t);
  const quota = { used: 17, total: 100, updatedAt: new Date().toISOString() };
  f.adapter.quota = async () => quota;
  await f.inspect(f.account.id);
  assert.deepEqual(f.store.listAccounts()[0].quota, quota);
  const failures = [
    () => { throw Object.assign(new Error('Quota rate limit'), { rateLimited: true }); },
    async () => { throw new Error('Quota network failure'); },
    async () => null, async () => ({ used: -1, total: 100, updatedAt: quota.updatedAt }),
    async () => Object.assign([], quota),
    async () => ({ get used() { throw new Error('Malformed quota accessor'); }, total: 100, updatedAt: quota.updatedAt }),
    async () => ({ used: 1, total: Infinity, updatedAt: quota.updatedAt }),
    async () => ({ used: 1, total: 100, updatedAt: 'not a date' }),
    async () => ({ used: 1, total: 100, updatedAt: '2026-02-30T00:00:00.000Z' }),
  ];
  for (const fetchQuota of failures) {
    f.adapter.quota = fetchQuota;
    assert.equal((await f.inspect(f.account.id)).connection, 'connected');
    assert.equal(f.store.listAccounts()[0].connection, 'connected');
    assert.deepEqual(f.store.listAccounts()[0].quota, quota);
  }
  delete f.adapter.quota;
  assert.equal((await f.inspect(f.account.id)).connection, 'connected');
  let reads = 0;
  f.adapter.quota = async () => { reads++; return quota; };
  f.adapter.inspect = async () => ({ connection: 'login_required' });
  await f.inspect(f.account.id);
  assert.equal(reads, 0);
  f.adapter.quota = async () => { throw new Error('Explicit quota failure'); };
  await assert.rejects(f.actions.getQuota(f.account.id), /Explicit quota failure/);
  assert.deepEqual(f.store.listAccounts()[0].quota, quota);
});

test('inspection accepts every supported ISO quota timestamp without rewriting its stored value', async t => {
  const f = await fixture(t);
  for (const updatedAt of ['2026-01-01T00:00:00Z', '2026-01-01T12:30:00+08:00', '2026-01-01T12:30:00.123456Z', '+010000-01-01T00:00:00Z']) {
    const quota = { used: 1, total: 100, updatedAt };
    f.adapter.quota = async () => quota;
    assert.equal((await f.inspect(f.account.id)).connection, 'connected');
    assert.deepEqual(f.store.listAccounts()[0].quota, quota);
  }
});

test('retired assistant commands cannot be invoked and untrusted pages cannot grant paths', async t=>{
  const f=await fixture(t);await f.createWindow();await flush();
  const handler=f.calls.ipcHandlers.get('panel:call'), sender=f.calls.windows[0].webContents;
  for(const method of ['getBotState','sendBotMessage','confirmBotAction','saveBotSettings']){
    await assert.rejects(handler({sender,senderFrame:sender.mainFrame},method,{}),/Unknown method/);
  }
  const event={sender:{},senderFrame:{}};
  f.calls.ipcListeners.get('panel:grant-drop')(event,[f.file]);
  assert.equal(event.returnValue.length,0);
});

test('rate-limited transfer fails safely and can be retried once limits clear, while logs redact API secrets', async t => {
  const f = await fixture(t);
  let attempts = 0;
  f.adapter.transferShare = async () => {
    if (++attempts === 1) throw Object.assign(new Error('HTTP 429 Authorization: Bearer test-redaction-marker'), { rateLimited: true });
    return { entries: [f.entry] };
  };
  const [job] = await f.actions.startTransfer({ accountId: f.account.id, target, links: [{ url: 'https://pan.quark.cn/s/external42' }], options });
  await f.pump(f.account.id);
  assert.equal(f.store.getJob(job.id).status, 'failed');
  assert.equal(f.store.getSetting(`transfer-attempt:${job.id}`, null).phase, 'rejected');
  const logText = fs.readFileSync(path.join(f.root, 'logs/panel.log'), 'utf8');
  assert.equal(logText.includes('test-redaction-marker'), false, 'panel.log must redact Bearer API tokens');
  await f.actions.retryJob(job.id);
  await f.pump(f.account.id);
  assert.equal(f.store.getJob(job.id).status, 'completed');
  assert.equal(attempts, 2);
});

test('new providers use ordinary account-bound upload queues without requiring share support',async t=>{
  for(const provider of ['uc','xunlei','mobile'])await t.test(provider,async t=>{
    const f=await fixture(t,{provider});
    f.adapter.features={list:true,upload:true,share:false};
    const [job]=await f.actions.startUpload({accountId:f.account.id,target:f.target,paths:[f.file],options:{...options,autoShare:false}});
    await f.pump(f.account.id);
    assert.equal(f.store.getJob(job.id).status,'completed');
    assert.equal(f.store.getJob(job.id).provider,provider);
    assert.equal(f.calls.native,1);assert.equal(f.calls.share,0);
    await assert.rejects(f.actions.shareEntries({accountId:f.account.id,entries:[f.entry],options}),/未提供/);
    assert.equal(f.store.listJobs().length,1,'An unsupported share must not create a doomed queue item');
  });
});

test('an adapter with an official navigation method prepares upload through that method before file delivery',async t=>{
  const f=await fixture(t,{provider:'mobile'});
  let prepared=0;
  f.adapter.navigateDirectory=async directory=>{assert.equal(directory.id,f.target.id);prepared++;};
  f.adapter.navigationSnapshot=async()=>({ready:prepared>0});
  const [job]=await f.actions.startUpload({accountId:f.account.id,target:f.target,paths:[f.file],options:{...options,autoShare:false}});
  await f.pump(f.account.id);
  assert.equal(f.store.getJob(job.id).status,'completed');
  assert.equal(prepared,1);assert.equal(f.calls.navigated.length,0);assert.equal(f.calls.native,1);
});

test('UC case-sensitive transfer codes survive planning and the single-submit checkpoint',async t=>{
  const f=await fixture(t,{provider:'uc'});
  f.store.updateAccount(f.account.id,{connection:'connected'});
  let submittedCode;
  f.adapter.transferShare=async({code,onSubmitting})=>{submittedCode=code;await onSubmitting();return{entries:[f.entry]};};
  const [job]=await f.actions.startTransfer({accountId:f.account.id,target:f.target,links:[{provider:'uc',url:'https://drive.uc.cn/s/UCSource?pwd=A1b2',code:'A1b2'}],options:{...options,autoShare:false}});
  await f.pump(f.account.id);
  assert.equal(submittedCode,'A1b2');assert.equal(f.store.getJob(job.id).status,'completed');
  assert.equal(f.store.getSetting(`transfer-attempt:${job.id}`).phase,'ready');
});
