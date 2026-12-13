const { contextBridge, ipcRenderer, webUtils } = require('electron');

const invoke = (method, ...args) => ipcRenderer.invoke('panel:call', method, ...args);
const methods = ['getState','loginAccount','openPlatform','openWebDrive','checkAccount','addAccount','renameAccount','removeAccount','selectAccount','setWebBounds','webAction','inspectAccount','getCurrentDirectory','listFiles','createFolder','getSelection','getCapabilities','getQuota','searchFiles','renameEntry','moveEntries','deleteEntries','selectLocalFiles','startUpload','startMultiUpload','parseShareLinks','startTransfer','shareEntries','reshare','retryJob','cancelJob','clearFinishedJobs','copyShares','exportShares','checkShares','batchReshare','exportSharesCsv','locateShare','mergeShares','renameCard','removeCard'];
methods.push('selectWebAccount','checkWebDrive','removeWebDrive','parseTransferImport','previewTransferBatch','startTransferBatch','retryTransferBatch','mergeCards','splitCard','syncShareStats','stopJobs');
const api = Object.fromEntries(methods.map(method => [method, (...args) => invoke(method, ...args)]));
api.onState = callback => {
  const listener = (_, value) => callback(value);
  ipcRenderer.on('panel:state', listener);
  return () => ipcRenderer.removeListener('panel:state', listener);
};
api.getDroppedPaths = files => {
  const paths = Array.from(files).map(file => { try { return webUtils.getPathForFile(file); } catch { return ''; } }).filter(Boolean);
  return paths.length ? ipcRenderer.sendSync('panel:grant-drop', paths) : [];
};
contextBridge.exposeInMainWorld('panel', Object.freeze(api));
