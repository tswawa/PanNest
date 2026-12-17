const path = require('node:path');
const fs = require('node:fs');
const { randomUUID, randomInt } = require('node:crypto');
const { app, BrowserWindow, Menu, ipcMain, dialog, clipboard, shell } = require('electron');
const { dataRoot, localName } = require('./desktop-platform.cjs');

const root = dataRoot(app, process);
const paths = Object.fromEntries(['data','profiles','cache','logs','tmp','exports'].map(name => [name, path.join(root,name)]));
paths.root = root;
for (const directory of Object.values(paths)) fs.mkdirSync(directory, { recursive:true });
process.env.TEMP = paths.tmp;
process.env.TMP = paths.tmp;
if (process.platform === 'darwin') process.env.TMPDIR = paths.tmp;
app.setPath('userData', path.join(paths.data,'electron'));
app.setPath('temp', paths.tmp);
app.setPath('sessionData', path.join(paths.profiles,'system'));
app.setPath('logs', paths.logs);
app.setPath('crashDumps', path.join(paths.logs,'crashes'));
app.setAppLogsPath(paths.logs);
app.setName('PanNest');

const { createStore } = require('./store.cjs');
const { formatShares, formatSharesCsv } = require('./share-format.cjs');
const { parseShareLinks, parseTransferImport, transferKey } = require('./share-link-parser.cjs');
const { planTransfers } = require('./transfer-plan.cjs');
const { createRelayCache } = require('./relay-cache.cjs');
const { relayTransfer, newRelayController } = require('./relay-transfer.cjs');
const relayCache = createRelayCache(paths.tmp);
const { createWebHost } = require('./web-host.cjs');
const { importSiteAccounts } = require('./unified-accounts.cjs');
const { createShareMonitor } = require('./share-monitor.cjs');
const { createAccountMonitor, DEFAULT_INTERVAL_MS: ACCOUNT_CHECK_INTERVAL_MS } = require('./account-monitor.cjs');
const { startNativeUpload, readProgress, clearProgress } = require('./native-upload.cjs');
const providerModules = Object.fromEntries(['baidu','quark','uc','xunlei','mobile'].map(provider=>[provider,require(`./providers/${provider}.cjs`)]));
const factories = Object.fromEntries(Object.entries(providerModules).map(([provider,module])=>[provider,module.createAdapter]));
const providerNames={baidu:'百度网盘',quark:'夸克网盘',uc:'UC网盘',xunlei:'迅雷云盘',mobile:'中国移动云盘'};
const allFeatures=Object.fromEntries(['list','search','createFolder','rename','move','remove','upload','share','transfer','shareStats'].map(feature=>[feature,true]));
function accountFeatures(account){return adapters.get(account.id)?.features||providerModules[account.provider].FEATURES||allFeatures;}
function requireFeature(account,feature){if(accountFeatures(account)[feature]===false)throw new Error(`${providerNames[account.provider]}当前未提供此操作`);}
let window;
let store;
let host;
let accountMonitor;
let shareMonitor;
let selectedAccountId = null;
let activeAccountId = null;
let quitting = false;
let shutdownComplete = false;
let shutdownTask;
let publishTimer;
const fileGrants = new Set();
const adapters = new Map();
const uploadReadiness = new Map();
const accountLoginRevisions = new Map();
const activeJobs = new Map();
const pumps = new Map();
const PACING_MS = process.env.DUAL_DRIVE_PACING_MS !== undefined ? Number(process.env.DUAL_DRIVE_PACING_MS) : 1500;
const accountCadence = new Map();
const pacingWaiters = new Set();
const now = () => new Date().toISOString();
const sleep = ms => new Promise(resolve => setTimeout(resolve,ms));

function recordCadence(accountId) {
  if(Number.isFinite(PACING_MS)&&PACING_MS>0)accountCadence.set(accountId,Date.now()+Math.round(PACING_MS*(0.7+randomInt(601)/1000)));
}
function waitForCadence(accountId) {
  const delay=(accountCadence.get(accountId)||0)-Date.now();
  if(quitting||!Number.isFinite(PACING_MS)||PACING_MS<=0||delay<=0)return Promise.resolve();
  return new Promise(resolve=>{
    const wake=()=>{clearTimeout(timer);pacingWaiters.delete(wake);resolve();};
    const timer=setTimeout(wake,delay);
    pacingWaiters.add(wake);
  });
}
function validQuota(quota) {
  if(!quota||typeof quota!=='object'||Array.isArray(quota)||![quota.used,quota.total].every(value=>typeof value==='number'&&Number.isFinite(value)&&value>=0)||typeof quota.updatedAt!=='string')return false;
  const match=/^((?:\d{4}|[+-]\d{6})-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(quota.updatedAt);
  const date=match&&new Date(`${match[1]}T00:00:00.000Z`);
  return !!date&&Number.isFinite(date.getTime())&&date.toISOString().split('T')[0]===match[1]&&Number.isFinite(Date.parse(quota.updatedAt));
}

function log(message,details) {
  const safe = details ? JSON.stringify(details, (key,value) => {
    if (/cookie|token|authorization|password|bduss|stoken|api[_-]?key|secret/i.test(key)) return '[redacted]';
    if (typeof value === 'string') return value.replace(/(Bearer\s+|x-api-key[:=]\s*)\S+/gi, '$1[redacted]');
    return value;
  }) : '';
  fs.appendFileSync(path.join(paths.logs,'panel.log'),`${now()} ${message} ${safe}\n`);
}
function snapshot() {
  return { accounts:store.listAccounts().map(account=>({...account,features:accountFeatures(account)})), webAccounts:[], jobs:store.listJobs(), cards:store.listCards(), selectedAccountId, activeAccountId:activeAccountId||selectedAccountId, loginWindow:host?.getLoginState ? host.getLoginState() : {open:false,provider:null,accountId:null}, web:host?.getState() || {url:'',title:'',loading:false,error:null,visible:false}, paths:{root,data:paths.data,exports:paths.exports} };
}
function publish() {
  if (quitting || !window || window.isDestroyed() || !store) return;
  if (publishTimer) return;
  publishTimer = setTimeout(() => { publishTimer=null; if(window&&!window.isDestroyed())window.webContents.send('panel:state',snapshot()); },70);
}
function getAccount(id) {
  const account = store.listAccounts().find(a=>a.id===id);
  if (!account) throw new Error('账号不存在');
  return account;
}
async function getAdapter(id) {
  const account=getAccount(id);
  await host.ensure(account);
  if (!adapters.has(id)){adapters.set(id,factories[account.provider](host.getContext(id)));publish();}
  return adapters.get(id);
}
function assertTaskActive(token){
  if(quitting||token?.cancelled)throw new Error('任务已停止');
}
function saveJob(job,patch={}) {
  if(quitting||(activeJobs.get(job.id)?.cancelled&&patch.status!=='cancelled'))return job;
  Object.assign(job,patch,{updatedAt:now()});store.saveJob(job);publish();return job;
}
function normalizeOptions(value={}) {
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('无效的任务选项');
  const mode=value.passwordMode||'random';if(!['none','random','custom'].includes(mode))throw new Error('无效的提取码模式');
  const expire=Number(value.expireDays??7);if(!Number.isInteger(expire)||expire<0||expire>365)throw new Error('无效的有效期');
  const password=String(value.password||'');if(mode==='custom'&&!/^[a-z0-9]{4}$/.test(password))throw new Error('指定提取码为4位小写字母或数字');
  const conflictPolicy=value.conflictPolicy===undefined?'stop':value.conflictPolicy;
  if(!['stop','skip','keep_both'].includes(conflictPolicy))throw new Error('无效的重名处理策略');
  let batchFolderName;
  if(value.batchFolderName!==undefined){
    if(typeof value.batchFolderName!=='string')throw new Error('无效的批次文件夹名称');
    batchFolderName=value.batchFolderName.trim();
    if(batchFolderName&&(batchFolderName==='.'||batchFolderName==='..'||/[\\/:*?"<>|\x00-\x1f]/.test(batchFolderName)||batchFolderName.length>120))throw new Error('批次文件夹名称不能包含路径、非法字符或超过120个字符');
  }
  return {passwordMode:mode,password:mode==='custom'?password:mode==='random'?Array.from({length:4},()=>'0123456789abcdefghijklmnopqrstuvwxyz'[randomInt(36)]).join(''):'',expireDays:expire,autoShare:value.autoShare!==false,conflictPolicy,...(batchFolderName?{batchFolderName}:{})};
}
function assertEntry(entry,account) {
  if(!entry||entry.provider!==account.provider||entry.accountId!==account.id||!entry.id||!entry.name)throw new Error('文件与当前网盘账号不对应，请重新读取选择');
  return {...entry,id:String(entry.id),parentId:String(entry.parentId||''),size:Number(entry.size)||0};
}
function assertEntries(entries,account) {
  if(!Array.isArray(entries)||!entries.length)throw new Error('请选择远程文件或文件夹');
  const checked=Array.from(entries,entry=>assertEntry(entry,account));
  if(new Set(checked.map(entry=>entry.id)).size!==checked.length)throw new Error('不能重复选择同一个远程文件');
  return checked;
}
function assertDirectory(target) {
  if(!target||typeof target.id!=='string'||typeof target.path!=='string'||!target.path.startsWith('/'))throw new Error('请先选择上传目标目录');
  return {id:target.id,path:target.path,name:String(target.name||'/')};
}
function hasGrant(file) {
  const resolved=path.resolve(file);
  if(fileGrants.has(resolved))return true;
  for(let dir=path.dirname(resolved);;dir=path.dirname(dir)){
    if(fileGrants.has(dir)&&fs.existsSync(dir)&&fs.statSync(dir).isDirectory())return true;
    if(path.dirname(dir)===dir)return false;
  }
}
function allowedLocalPaths(input) {
  if(!Array.isArray(input)||!input.length)throw new Error('请先选择需要上传的文件或文件夹');
  const identities=new Set();
  return [...new Set(input.map(p=>path.resolve(String(p))))].filter(p=>{
    if(!hasGrant(p)||!fs.existsSync(p))throw new Error('文件没有选择授权或已被移走，请重新选择');
    const stat=fs.lstatSync(p,{bigint:true});if(stat.isSymbolicLink()||(!stat.isFile()&&!stat.isDirectory()))throw new Error('不支持该文件类型');
    if(process.platform==='darwin' && stat.ino){
      const key=`${stat.dev}:${stat.ino}:${localName(path.basename(p)).toLowerCase()}`;
      if(identities.has(key))return false;
      identities.add(key);
    }
    return true;
  });
}
async function calculateSize(file) {
  const stat=await fs.promises.lstat(file);if(stat.isSymbolicLink())throw new Error('文件夹内含符号链接，请先处理');
  if(stat.isFile())return stat.size;
  let size=0;for(const child of await fs.promises.readdir(file))size+=await calculateSize(path.join(file,child));return size;
}
function authenticationExpired(error){
  return error?.loginRequired===true||['BAIDU_LOGIN_REQUIRED','QUARK_LOGIN_REQUIRED','UC_LOGIN_REQUIRED','XUNLEI_LOGIN_REQUIRED','MOBILE_LOGIN_REQUIRED'].includes(error?.code);
}
async function inspect(id,{passive=false,background=false,task=false}={}) {
  const account=getAccount(id);
  const loginRevision=accountLoginRevisions.get(id)||0;
  const stale=()=>background&&(accountLoginRevisions.get(id)||0)!==loginRevision;
  try{
    const adapter=await getAdapter(id);
    const result=await (adapter.inspectIdentity?adapter.inspectIdentity():adapter.inspect());
    if(quitting||stale())return result;
    if(!store.listAccounts().some(value=>value.id===id))throw new Error('账号已移除');
    if(result.connection==='connected'&&!result.remoteUserId)throw new Error('已登录，但尚未确认账号身份，请刷新文件页后重新连接');
    if(account.remoteUserId&&result.remoteUserId&&account.remoteUserId!==result.remoteUserId){store.updateAccount(id,{connection:'error'});throw Object.assign(new Error('当前网页登录的账号与已绑定账号不一致，请新增账号连接，避免分享记录串用'),{code:'ACCOUNT_IDENTITY_MISMATCH'});}
    if(background&&result.connection==='unknown')return result;
    // A task needs a fresh identity, not a quota read and a database flush for every link.
    if(task && result.connection==='connected' && account.connection==='connected' && account.remoteUserId===result.remoteUserId)return result;
    if(result.name&&(!account.remoteUserId||result.remoteUserId!==account.remoteUserId))log('account identity inspected',{id,hasRemoteIdentity:!!result.remoteUserId});
    const quota=result.connection==='connected'?await Promise.resolve().then(()=>adapter.quota()).then(value=>validQuota(value)?{used:value.used,total:value.total,updatedAt:value.updatedAt}:null).catch(()=>null):null;
    if(quitting||stale())return result;
    if(!store.listAccounts().some(value=>value.id===id))throw new Error('账号已移除');
    passiveRetryDelay.delete(id);
    const name=typeof result.name==='string'?result.name.trim().slice(0,60):'';
    store.updateAccount(id,{connection:result.connection,...(name?{name}:{}),...(result.remoteUserId?{remoteUserId:result.remoteUserId}:{}),...(quota?{quota}:{}),updatedAt:now()});
    accountMonitor?.markChecked(id);publish();return result;
  }catch(error){
    const current=!quitting&&!stale()&&store.listAccounts().find(value=>value.id===id);
    const transient=['BAIDU_PAGE_REQUIRED','QUARK_DIRECTORY_UNAVAILABLE'].includes(error.code)||/timeout|timed[\s_-]*out|超时/i.test(`${error.name} ${error.code} ${error.message}`);
    if(current&&authenticationExpired(error)){
      passiveRetryDelay.delete(id);
      store.updateAccount(id,{connection:'login_required',updatedAt:now()});accountMonitor?.markChecked(id);publish();
    }else if(current&&background){
      if(error.code==='ACCOUNT_IDENTITY_MISMATCH')publish();
    }else if(current&&passive&&current.connection!=='connected'&&transient){
      inspectedAt.set(id,Date.now());passiveRetryDelay.set(id,5000);
    }else if(current){
      passiveRetryDelay.delete(id);
      store.updateAccount(id,{connection:'error',updatedAt:now()});publish();
    }
    throw error;
  }
}
const pendingQuarkKey='pending-quark-login';

function addVerifiedAccount({id,provider,name,remoteUserId}) {
  store.addAccount({id,provider,name:name?.trim().slice(0,50)||providerNames[provider]});
  store.updateAccount(id,{connection:'connected',remoteUserId,updatedAt:now()});
}

async function resumeQuarkLogin(select=false){
  const id=store.getSetting(pendingQuarkKey,null);
  if(!id||quitting||host.getLoginState().open)return;
  if(store.listAccounts().some(account=>account.id===id)){store.setSetting(pendingQuarkKey,null);return;}
  try{
    const adapter=factories.quark({account:{id,provider:'quark'},session:host.quarkSession(id)});
    const info=await adapter.inspectIdentity();
    if(quitting||store.getSetting(pendingQuarkKey,null)!==id||host.getLoginState().open)return;
    if(info.connection!=='connected'||!info.remoteUserId)return;
    const existing=store.listAccounts().find(account=>account.provider==='quark'&&account.remoteUserId===info.remoteUserId);
    if(existing){
      if(existing.connection==='connected')store.setSetting(pendingQuarkKey,null);
      return;
    }
    addVerifiedAccount({...info,id,provider:'quark'});
    store.setSetting(pendingQuarkKey,null);
    if(select||!selectedAccountId)await actions.selectAccount(id);
    publish();
    await inspect(id,{passive:true,background:true});
  }catch(error){if(!quitting)log('quark login pending',{code:error.code||'UNAVAILABLE'});}
}

async function loginAccount(provider,accountId) {
  if(typeof provider!=='string'||!Object.hasOwn(factories,provider))throw new Error('不支持的网盘');
  if(accountId!=null&&getAccount(accountId).provider!==provider)throw new Error('账号与当前网盘不对应');
  if(quitting)throw new Error('工作台正在关闭');
  if(accountId!=null)accountLoginRevisions.set(accountId,(accountLoginRevisions.get(accountId)||0)+1);
  let pendingId;
  if(provider==='quark'&&accountId==null){
    pendingId=store.getSetting(pendingQuarkKey,null);
    if(!pendingId||store.listAccounts().some(account=>account.id===pendingId)){
      pendingId=randomUUID();store.setSetting(pendingQuarkKey,pendingId);
    }
  }
  const result=host.openLoginWindow({
    provider,accountId,pendingId,
    onInspect({id,session,webContents}){
      const adapter=factories[provider]({account:{id,provider,name:''},session,webContents,getObserved:()=>({url:webContents.getURL(),responses:[]}),log});
      return adapter.inspectIdentity?adapter.inspectIdentity():adapter.inspect();
    },
    onSuccess({id,remoteUserId,name}){
      if(quitting)throw new Error('工作台正在关闭');
      if(typeof remoteUserId!=='string'||!remoteUserId.trim())throw new Error('尚未确认账号身份，请重新登录');
      const realName=typeof name==='string'?name.trim().slice(0,50):'';
      const namePatch=()=>realName?{name:realName}:{};
      let selectedId=id;
      let discardSession=false;
      let refreshBackground=accountId!=null;
      if(accountId!=null){
        const existing=getAccount(accountId);
        if(existing.remoteUserId&&existing.remoteUserId!==remoteUserId)throw new Error('当前登录的账号与已绑定账号不一致，请登录原账号或新增账号');
        store.updateAccount(accountId,{connection:'connected',remoteUserId,...namePatch(existing),updatedAt:now()});
        adapters.delete(accountId);
        selectedId=accountId;
      }else{
        const existing=store.listAccounts().find(value=>value.provider===provider&&value.remoteUserId===remoteUserId);
        if(existing){
          if(existing.connection!=='connected')throw new Error('该账号已存在，请在账号管理中对该账号点击「重新登录」');
          store.updateAccount(existing.id,{connection:'connected',...namePatch(existing),updatedAt:now()});
          selectedId=existing.id;
          refreshBackground=true;
          discardSession=existing.id!==id;
          void dialog.showMessageBox(window,{type:'info',title:'账号已存在',message:'该账号已存在，已自动切换到原账号',buttons:['确定']}).catch(()=>{});
        }else{
          addVerifiedAccount({id,provider,name:realName,remoteUserId});
        }
      }
      if(pendingId)store.setSetting(pendingQuarkKey,null);
      selectedAccountId=selectedId;
      activeAccountId=selectedId;
      store.setSetting('selectedAccountId',selectedId);
      store.setSetting('activeAccountId',selectedId);
      const account=getAccount(selectedId);
      accountMonitor?.markChecked(selectedId);
      void host.ensure(account).then(async()=>{
        if(quitting)return;
        if(refreshBackground){const adapter=adapters.get(selectedId);await host.navigate(adapter?.directoryUrl?adapter.directoryUrl(adapter.rootDirectory):directoryUrl(account.provider,{id:account.provider==='baidu'?'/':account.provider==='xunlei'?'root':account.provider==='mobile'?'/':'0',path:'/',name:'/'}),selectedId);}
        if(!quitting)await inspect(selectedId,{passive:true,background:true});
      }).catch(()=>{});
      publish();
      return {discardSession};
    },
    onMismatch(error){
      if(quitting)return;
      if(accountId!=null&&store.listAccounts().some(value=>value.id===accountId))store.updateAccount(accountId,{connection:'error',updatedAt:now()});
      publish();
      return dialog.showMessageBox(window,{type:'error',title:'登录未完成',message:error.message,buttons:['确定']});
    },
    onClosed({completed}={}){
      publish();
      if(!quitting&&pendingId&&!completed)return resumeQuarkLogin(true);
    },
  });
  publish();
  return result;
}
function openPlatform(accountId,directory) {
  const account=getAccount(accountId);
  return host.openPlatformWindow(account,{
    url:directory===undefined?undefined:(adapters.get(accountId)?.directoryUrl?.(assertDirectory(directory))||directoryUrl(account.provider,assertDirectory(directory))),
    onRefresh:()=>{if(!quitting&&store.listAccounts().some(value=>value.id===account.id))void inspect(account.id,{passive:true}).catch(()=>{});},
  });
}
async function restoreAccounts() {
  await Promise.all(store.listAccounts().map(async account=>{
    if(quitting||inspecting.has(account.id))return;
    inspectedAt.set(account.id,Date.now());inspecting.add(account.id);
    try{
      const page=await host.ensure(account).catch(()=>null);
      for(let attempt=0;!quitting&&attempt<40&&page?.webContents?.isLoadingMainFrame?.();attempt++)await sleep(250);
      if(quitting)return;
      const info=await inspect(account.id,{passive:true});
      if(!quitting&&info.connection==='connected')void shareMonitor?.sync(account.id);
    }
    catch{if(!quitting)log('account restore check unavailable',{accountId:account.id});}
    finally{inspecting.delete(account.id);}
  }));
}
function directoryUrl(provider,target) {
  if(providerModules[provider].directoryUrl)return providerModules[provider].directoryUrl(target);
  if(provider==='uc')return target.id==='0'?'https://drive.uc.cn/list#/list/all':`https://drive.uc.cn/list#/list/all/${encodeURIComponent(target.id)}-${encodeURIComponent(target.name)}`;
  if(provider==='xunlei'){const url=new URL('https://pan.xunlei.com/');url.searchParams.set('filter','done');if(target.id==='root')url.searchParams.set('path','/');else url.searchParams.set('search',JSON.stringify({id:target.id,name:target.name}));return url.href;}
  if(provider==='mobile')return target.id==='/'?'https://yun.139.com/w/#/index':`https://yun.139.com/w/#/main/${encodeURIComponent(target.id)}`;
  return provider==='quark' ? `https://pan.quark.cn/#/list/all/${encodeURIComponent(target.id)}${target.id==='0'?'':'-'+encodeURIComponent(target.name)}` : `https://pan.baidu.com/disk/main#/index?category=all&path=${encodeURIComponent(target.path)}`;
}
function sameDirectory(account,current,target) {
  return !!current&&(account.provider==='baidu'?current.path===target.path:String(current.id)===String(target.id));
}
function directoryChanged() {
  return Object.assign(new Error('上传目录正在切换，正在重新定位任务目标'),{code:'UPLOAD_DIRECTORY_CHANGED'});
}
async function executionDirectoryReady(account,adapter,target,current) {
  if(!sameDirectory(account,current,target))return false;
  if(typeof adapter.navigationSnapshot!=='function')return true;
  const prepared=uploadReadiness.get(account.id);
  if(!prepared||prepared.path!==target.path||String(prepared.id)!==String(target.id))return false;
  try{return (await adapter.navigationSnapshot(target,{since:prepared.since})).ready===true;}
  catch{return false;}
}
async function goToTarget(account,target,token) {
  const adapter=await getAdapter(account.id);
  const context=host.getContext(account.id);
  for(let navigation=0;navigation<3;navigation++){
    assertTaskActive(token);
    const current=await adapter.currentDirectory().catch(()=>null);
    assertTaskActive(token);
    const since=Date.now();
    if(navigation>0||typeof adapter.navigationSnapshot==='function'||!sameDirectory(account,current,target)){
      // UC ignores a repeat navigation to the current hash, so it would never
      // emit the fresh file list required by navigationSnapshot.
      if(account.provider==='uc'&&sameDirectory(account,current,target)&&typeof context.webContents.reload==='function')context.webContents.reload();
      else if(adapter.navigateDirectory)await adapter.navigateDirectory(target);
      else await host.navigate(adapter.directoryUrl?adapter.directoryUrl(target):directoryUrl(account.provider,target),account.id);
    }
    uploadReadiness.set(account.id,{...target,since});
    let stable=0;
    for(let sample=0;sample<30;sample++){
      assertTaskActive(token);
      if(context.webContents.isDestroyed())throw new Error('网盘页面已关闭');
      const current=await adapter.currentDirectory().catch(()=>null);
      assertTaskActive(token);
      const loading=context.webContents.isLoadingMainFrame?.()===true;
      const ready=await executionDirectoryReady(account,adapter,target,current);
      assertTaskActive(token);
      stable=ready&&!loading?stable+1:0;
      if(stable>=3)return;
      await sleep(150);
    }
  }
  throw new Error(`无法打开上传目标目录：${providerNames[account.provider]} ${target.path}，请重新选择目录`);
}
async function setNativeFileInput(context,adapter,file,isDirectory,jobId,onSubmitting,account,target,token) {
  const submit=async()=>{
    await onSubmitting();
    assertTaskActive(token);
    token.uploadPage=context.webContents;
  };
  for(let attempt=0;attempt<3;attempt++){
    if(attempt>0)await goToTarget(account,target,token);
    assertTaskActive(token);
    try{return await startNativeUpload({webContents:context.webContents,selector:adapter.uploadInputSelector(),file,isDirectory,jobId,onSubmitting:submit});}
    catch(error){if(error.code!=='UPLOAD_DIRECTORY_CHANGED'||attempt===2)throw error;}
  }
}
function observedIds(context,since) {
  const ids=new Set();
  function collect(value,depth=0){if(!value||typeof value!=='object'||depth>6)return;if(Array.isArray(value)){for(const v of value.slice(0,100))collect(v,depth+1);return;}if(value.fs_id!=null)ids.add(String(value.fs_id));if(value.fid!=null)ids.add(String(value.fid));if(value.fileId!=null)ids.add(String(value.fileId));if(value.id!=null)ids.add(String(value.id));for(const [key,v]of Object.entries(value))if(!/token|cookie|auth/i.test(key))collect(v,depth+1);}
  for(const response of context.getObserved().responses){if(response.at<since||!/upload|create|complete|finish|precreate/.test(response.url))continue;collect(response.body);}
  return ids;
}
function matchesCopyName(name,baseName,isDirectory) {
  const extension=isDirectory?'':path.extname(baseName);
  if(extension&&path.extname(name)!==extension)return false;
  const stem=extension?baseName.slice(0,-extension.length):baseName;
  const copyStem=extension?name.slice(0,-extension.length):name;
  return copyStem.startsWith(stem)&&/^(?: ?\(\d+\)|_\d+| - 副本(?: ?\(\d+\))?)$/.test(copyStem.slice(stem.length));
}
function uploadedEntry(entries,baseName,isDirectory,size,oldIds,responseIds,conflictPolicy) {
  // Responses are account-wide: a previous upload may finish after cancellation.
  baseName = localName(baseName);
  const candidates=entries.filter(e=>!oldIds.has(String(e.id))&&e.isDirectory===isDirectory&&
    (isDirectory||e.size===size)&&(localName(e.name)===baseName||
      (conflictPolicy==='keep_both'&&matchesCopyName(localName(e.name),baseName,isDirectory))));
  if(candidates.length<=1)return candidates[0];
  const observed=candidates.filter(e=>responseIds.has(String(e.id)));
  return observed.length===1?observed[0]:undefined;
}
function uploadDeadline(size) {
  return Date.now()+Math.min(24*60*60*1000,Math.max(90000,Math.ceil(size/65536)*1000+60000));
}

function checkCapacity(account,bytes=0) {
  const {quota}=account;
  if(!quota?.total)return;
  const free=quota.total-quota.used;
  if(free>0&&bytes<=free)return;
  const gb=n=>`${Number((n/1073741824).toFixed(2))} GB`;
  const reason=free<=0?'空间已满':'剩余空间不足';
  throw Object.assign(new Error(`${providerNames[account.provider]}${reason}（已用 ${gb(quota.used)} / ${gb(quota.total)}），请清理空间或更换账号`),{code:'INSUFFICIENT_QUOTA'});
}

function checkUploadResponse(context,since,account){
  const failed=context.getObserved().responses.find(({url,body,at})=>at>=since&&/\/file\/(?:form)?upload\/(pre|finish)(?:\?|$)/.test(url)&&body?.code!=null&&Number(body.code)!==0);
  if(!failed)return;
  const {code,message,msg}=failed.body;
  const text=String(message||msg||'');
  const reason=/容量|空间|quota|storage.?full|space.?limit/i.test(text)?'空间不足':/大小|size/i.test(text)?'文件过大':/验证|验证码|频繁/.test(text)?'请先在官网完成验证':'官网拒绝了上传';
  throw new Error(`${providerNames[account.provider]}：${reason}（${Number(code)||'上传失败'}）`);
}
async function runBatchUpload(job,token,account,adapter,initial,uploadKey,attempt) {
  const files=allowedLocalPaths(job.localPaths);
  const localItems=[];
  for(const file of files){
    localItems.push({file,name:localName(path.basename(file)),isDirectory:fs.statSync(file).isDirectory(),size:await calculateSize(file)});
    assertTaskActive(token);
  }
  if(new Set(localItems.map(item=>item.name)).size!==localItems.length)throw new Error('批次内存在同名项目，请先调整本地名称');
  const expectedSize=localItems.reduce((sum,item)=>sum+item.size,0);
  const items=localItems.map(item=>{
    const previous=attempt?.items?.find(value=>value.file===item.file);
    if(previous&&(previous.size!==item.size||previous.isDirectory!==item.isDirectory))throw new Error('批次本地项目已变化，请重新创建上传任务');
    return {...previous,...item};
  });
  let batchDirEntry;
  if(attempt?.batchDir){
    const batchDir=assertDirectory(attempt.batchDir);
    batchDirEntry=initial.entries.find(e=>String(e.id)===batchDir.id);
    if(batchDirEntry){
      if(!batchDirEntry.isDirectory||batchDirEntry.path!==batchDir.path)throw new Error('上次批次目录已变化，请在官网确认后重试');
    }else{
      const listing=await adapter.list(batchDir);assertTaskActive(token);
      if(!listing.complete)throw new Error('上次批次目录尚未读取完整，请刷新后重试');
      batchDirEntry={...batchDir,provider:account.provider,accountId:account.id,parentId:job.target.id,isDirectory:true,size:0};
    }
  }else{
    if(attempt?.submitted)throw new Error('上次批次目录尚未确认，暂不重复创建');
    checkCapacity(getAccount(account.id),expectedSize);
    const existing=initial.entries.find(e=>localName(e.name)===localName(job.options.batchFolderName));
    if(existing&&(job.options.conflictPolicy||'stop')==='stop')throw new Error('目标目录已有同名批次文件夹，请修改批次名称或另选目录');
    batchDirEntry=assertEntry(await adapter.createFolder(job.target,job.options.batchFolderName),account);
    if(!batchDirEntry.isDirectory||initial.entries.some(e=>String(e.id)===batchDirEntry.id))throw new Error('批次目录未创建为独立新文件夹，请在官网确认后重试');
  }
  const batchDir={id:batchDirEntry.id,path:batchDirEntry.path,name:batchDirEntry.name};
  const checkpoint={submitted:attempt?.submitted||false,batchDir,beforeIds:attempt?.beforeIds||initial.entries.map(e=>String(e.id)),items,size:expectedSize,since:attempt?.since||Date.now()};
  // Retain the created directory even if cancellation arrives during createFolder.
  if(!quitting&&!token.cleared)store.setSetting(uploadKey,checkpoint);
  assertTaskActive(token);
  await goToTarget(account,batchDir,token);assertTaskActive(token);
  const context=host.getContext(account.id);
  let completedSize=0;
  for(const [index,item] of items.entries()){
    assertTaskActive(token);
    const initialBatch=await adapter.list(batchDir);assertTaskActive(token);
    if(!initialBatch.complete)throw new Error('批次目录尚未读取完整，请刷新后重试');
    const findEntry=entries=>item.remoteEntry
      ? entries.find(e=>String(e.id)===item.remoteEntry.id&&e.isDirectory===item.isDirectory&&(item.isDirectory||e.size===item.size))
      : item.submitted
        ? uploadedEntry(entries,item.name,item.isDirectory,item.size,new Set(item.beforeIds||[]),observedIds(context,item.since||checkpoint.since),job.options.conflictPolicy||'stop')
        : entries.find(e=>localName(e.name)===item.name&&e.isDirectory===item.isDirectory&&(item.isDirectory||e.size===item.size));
    let entry=findEntry(initialBatch.entries);
    let confirmed=!!entry&&(!item.isDirectory||await confirmFolder(adapter,entry,item.file,token));
    assertTaskActive(token);
    if(!confirmed&&!item.submitted){
      if(initialBatch.entries.some(e=>localName(e.name)===item.name))throw new Error('批次目录已有同名但内容未确认的项目，请在官网检查后重试');
      item.beforeIds=initialBatch.entries.map(e=>String(e.id));item.since=Date.now();
      store.setSetting(uploadKey,checkpoint);
      const markSubmitted=async()=>{
        assertTaskActive(token);
        const identity=await inspect(account.id);assertTaskActive(token);
        if(identity.connection!=='connected')throw new Error('账号连接已变化，暂不提交上传');
        checkCapacity(getAccount(account.id),item.size);
        const current=await adapter.currentDirectory();assertTaskActive(token);
        if(!await executionDirectoryReady(account,adapter,batchDir,current))throw directoryChanged();
        assertTaskActive(token);
        item.submitted=true;checkpoint.submitted=true;store.setSetting(uploadKey,checkpoint);
      };
      saveJob(job,{status:'uploading',size:expectedSize,stageMessage:`正在上传批次项目：${item.name}`});
      if(item.isDirectory&&!await containsAnyFiles(item.file)){
        await markSubmitted();
        const folder=await adapter.createFolder(batchDir,item.name);
        if(!quitting&&!token.cleared){item.remoteEntry=assertEntry(folder,account);store.setSetting(uploadKey,checkpoint);}
        assertTaskActive(token);await createEmptyChildren(adapter,folder,item.file,token);
      }else{
        await setNativeFileInput(context,adapter,item.file,item.isDirectory,job.id,markSubmitted,account,batchDir,token);
      }
      assertTaskActive(token);
    }
    let deadline=uploadDeadline(item.size);
    while(!confirmed&&Date.now()<deadline){
      await sleep(2200);assertTaskActive(token);
      const native=await readProgress(context.webContents,job.id);assertTaskActive(token);
      checkUploadResponse(context,item.since,account);
      const transferred=completedSize+Math.min(item.size,native?.loaded||0);
      if(!item.isDirectory&&item.size&&native?.loaded>=item.size)deadline=Math.min(deadline,Date.now()+60000);
      saveJob(job,{transferred,progress:expectedSize?Math.min(99,Math.round(transferred/expectedSize*100)):0});
      const listing=await adapter.list(batchDir);assertTaskActive(token);
      entry=listing.complete?findEntry(listing.entries):null;
      confirmed=!!entry&&(!item.isDirectory||await confirmFolder(adapter,entry,item.file,token));
      assertTaskActive(token);
      if(!confirmed)saveJob(job,{status:'confirming',stageMessage:`正在核对：${item.name}`});
    }
    if(!confirmed)throw new Error('尚未确认批次项目上传完成，请在原网页检查；已提交项目不会重复上传');
    item.remoteEntry=assertEntry(entry,account);item.confirmed=true;
    store.setSetting(uploadKey,checkpoint);
    completedSize+=item.size;
    saveJob(job,{status:'confirming',size:expectedSize,transferred:completedSize,progress:Math.min(99,expectedSize?Math.round(completedSize/expectedSize*100):Math.round((index+1)/items.length*100)),stageMessage:`批次项目已确认：${item.name}`});
  }
  saveJob(job,{status:'confirming',remoteEntry:assertEntry(batchDirEntry,account),progress:100,transferred:expectedSize,size:expectedSize,stageMessage:'批次目录全部文件已确认'});
}
async function runUpload(job,token,relay) {
  assertTaskActive(token);
  const account=getAccount(job.accountId);const adapter=await getAdapter(account.id);
  assertTaskActive(token);
  const info=await inspect(account.id);assertTaskActive(token);if(info.connection!=='connected')throw new Error('请先在网盘页面登录，再重新连接账号');
  const file=relay?relay.file:job.localPaths[0];
  const save=patch=>relay?relay.progress(patch):saveJob(job,patch);
  const uploadKey=`upload-attempt:${job.id}`,attempt=relay?null:store.getSetting(uploadKey,null);
  if(!attempt?.submitted&&job.options.conflictPolicy!=='skip')checkCapacity(getAccount(account.id),job.size);
  await goToTarget(account,job.target,token);
  assertTaskActive(token);
  const initial=await adapter.list(job.target);assertTaskActive(token);if(!initial.complete)throw new Error('目标目录尚未读取完整，请刷新后重试');
  if(!relay&&job.options.batchFolderName)return runBatchUpload(job,token,account,adapter,initial,uploadKey,attempt);
  const conflictPolicy=job.options.conflictPolicy||'stop';
  const context=host.getContext(account.id);
  const baseName=localName(path.basename(file));
  if(attempt?.submitted){
    const priorIds=new Set(attempt.beforeIds);
    const found=uploadedEntry(initial.entries,baseName,attempt.isDirectory,attempt.size,priorIds,observedIds(context,attempt.since||0),conflictPolicy);
    if(found&&(!found.isDirectory||(hasGrant(file)&&fs.existsSync(file)&&await confirmFolder(adapter,found,file,token)))){
      assertTaskActive(token);
      saveJob(job,{status:'confirming',remoteEntry:assertEntry(found,account),progress:100,transferred:attempt.size,size:attempt.size,stageMessage:'已核对上次上传的远程文件，不会重新上传'});return;
    }
    throw new Error('上次上传已提交，但还不能确认远程结果。请先检查官网任务与目标目录，暂不重复上传');
  }
  if(!fs.existsSync(file)||(!relay&&!hasGrant(file)))throw new Error('请重新选择本地文件再开始，不能自动读取未经选择授权的路径');
  const oldIds=new Set(initial.entries.map(e=>String(e.id)));
  const isDirectory=fs.statSync(file).isDirectory();const expectedSize=await calculateSize(file);
  assertTaskActive(token);
  const existing=initial.entries.find(e=>localName(e.name)===baseName);
  if(existing&&conflictPolicy==='stop')throw new Error('目标目录已有同名项目。请在网盘网页明确处理重名或另选目录，避免误覆盖');
  if(existing&&conflictPolicy==='skip'){
    if(existing.isDirectory!==isDirectory)throw new Error('目标目录已有同名但类型不同的项目，无法自动跳过');
    saveJob(job,{status:'confirming',remoteEntry:assertEntry(existing,account),progress:100,transferred:expectedSize,size:expectedSize,stageMessage:job.options.autoShare?'目标目录已有同名项目，已跳过上传并准备分享':'目标目录已有同名项目，已按策略跳过上传'});return;
  }
  const since=Date.now();
  const checkpoint={submitted:false,beforeIds:[...oldIds],size:expectedSize,isDirectory,since};
  if(!relay)store.setSetting(uploadKey,checkpoint);
  const markSubmitted=async()=>{
    assertTaskActive(token);
    const identity=await inspect(account.id);assertTaskActive(token);
    if(identity.connection!=='connected')throw new Error('账号连接已变化，暂不提交上传');
    checkCapacity(getAccount(account.id),expectedSize);
    const current=await adapter.currentDirectory();assertTaskActive(token);
    if(!await executionDirectoryReady(account,adapter,job.target,current))throw directoryChanged();
    assertTaskActive(token);
    if(relay)relay.onSubmitting();
    else store.setSetting(uploadKey,{...checkpoint,submitted:true});
  };
  save({status:'uploading',progress:0,size:expectedSize,stageMessage:'正在上传'});
  if(isDirectory&&!await containsAnyFiles(file)){
    await markSubmitted();
    const entry=await adapter.createFolder(job.target,baseName);assertTaskActive(token);await createEmptyChildren(adapter,entry,file,token);
    assertTaskActive(token);
    saveJob(job,{status:'confirming',remoteEntry:assertEntry(entry,account),progress:100,transferred:expectedSize,stageMessage:'空目录结构已创建'});return;
  }
  await setNativeFileInput(context,adapter,file,isDirectory,job.id,markSubmitted,account,job.target,token);
  let timeout=uploadDeadline(expectedSize);
  while(Date.now()<timeout){
    if(token.cancelled)return;
    await sleep(2200);
    if(token.cancelled)return;
    const native=await readProgress(context.webContents,job.id);
    assertTaskActive(token);
    checkUploadResponse(context,since,account);
    if(!isDirectory&&expectedSize&&native?.loaded>=expectedSize)timeout=Math.min(timeout,Date.now()+60000);
    if(native?.loaded){const transferred=Math.min(expectedSize,native.loaded);save({transferred,progress:expectedSize?Math.min(99,Math.round(transferred/expectedSize*100)):0});}
    const listing=await adapter.list(job.target);
    assertTaskActive(token);
    const entry=listing.complete&&uploadedEntry(listing.entries,baseName,isDirectory,expectedSize,oldIds,observedIds(context,since),conflictPolicy);
    if(entry){
      if(isDirectory){
        const complete=await confirmFolder(adapter,entry,file,token);
        assertTaskActive(token);
        if(!complete){saveJob(job,{status:'confirming',stageMessage:'目录已创建，正在等待子文件全部上传'});continue;}
      }
      if(relay)return assertEntry(entry,account);
      saveJob(job,{status:'confirming',remoteEntry:assertEntry(entry,account),progress:100,transferred:expectedSize,stageMessage:'远端文件已确认'});
      return;
    }
    const current=await adapter.currentDirectory().catch(()=>null);
    const confirming=expectedSize>0&&native?.loaded>=expectedSize;
    save({status:confirming?'confirming':'uploading',stageMessage:current?(confirming?'正在核对远端文件':'正在上传'):'等待网盘连接恢复'});
  }
  throw new Error('尚未确认远端上传完成，请在原网页检查；已传文件不会自动删除');
}
async function containsAnyFiles(directory){
  for(const child of await fs.promises.readdir(directory,{withFileTypes:true})){if(child.isFile())return true;if(child.isDirectory()&&await containsAnyFiles(path.join(directory,child.name)))return true;}
  return false;
}
async function createEmptyChildren(adapter,entry,localPath,token){
  assertTaskActive(token);
  for(const child of await fs.promises.readdir(localPath,{withFileTypes:true})){
    assertTaskActive(token);if(!child.isDirectory())continue;
    const folder=await adapter.createFolder({id:entry.id,path:entry.path,name:entry.name},child.name);
    assertTaskActive(token);await createEmptyChildren(adapter,folder,path.join(localPath,child.name),token);
  }
}
async function confirmFolder(adapter,entry,localPath,token) {
  assertTaskActive(token);
  const remote=await adapter.list({id:entry.id,path:entry.path,name:entry.name});assertTaskActive(token);if(!remote.complete)return false;
  const children=await fs.promises.readdir(localPath,{withFileTypes:true});
  for(const child of children){
    assertTaskActive(token);
    const p=path.join(localPath,child.name);
    const matches=remote.entries.filter(e=>localName(e.name)===localName(child.name)&&e.isDirectory===child.isDirectory());
    if(matches.length>1)return false;
    let match=matches[0];
    if(!match&&child.isDirectory()&&!await containsAnyFiles(p)){assertTaskActive(token);match=await adapter.createFolder({id:entry.id,path:entry.path,name:entry.name},child.name);assertTaskActive(token);await createEmptyChildren(adapter,match,p,token);}
    if(!match)return false;
    if(child.isDirectory()){if(!await confirmFolder(adapter,match,p,token))return false;}
    else if((await fs.promises.stat(p)).size!==match.size)return false;
  }
  return true;
}
function transferInput(link,account) {
  if(!link||typeof link!=='object'||Array.isArray(link)||typeof link.url!=='string'||link.url.length>4096||/[\s\\\x00-\x1f\x7f]/.test(link.url))throw new Error('转存链接必须是网盘官方 HTTPS 分享链接');
  const parsed=parseShareLinks(link.url);
  let url;try{url=new URL(link.url).href;}catch{}
  if(parsed.length!==1||parsed[0].url!==url||parsed[0].provider!==account.provider||(link.provider!==undefined&&link.provider!==account.provider))throw new Error('转存链接与目标网盘不对应或不是有效的官方分享链接');
  if(link.code!==undefined&&(typeof link.code!=='string'||(link.code!==''&&!/^[a-z0-9]{4}$/i.test(link.code))))throw new Error('提取码必须为空或4位字母和数字');
  const submitted=link.code||parsed[0].code;
  const code=['baidu','quark'].includes(account.provider)?submitted.toLowerCase():submitted;
  if(account.provider==='xunlei'&&!code)throw new Error('请填写迅雷链接的 4 位提取码');
  if(parsed[0].code&&code!==parsed[0].code)throw new Error('链接中的提取码与输入不一致');
  return {url:parsed[0].url,code};
}
async function runTransfer(job,token) {
  assertTaskActive(token);
  const account=getAccount(job.accountId),adapter=await getAdapter(account.id);
  assertTaskActive(token);
  const identity=await inspect(account.id,{task:true});assertTaskActive(token);
  if(identity.connection!=='connected')throw new Error('请先登录此任务绑定的账号，再重试转存');
  const savedInput=store.getSetting(`transfer-input:${job.id}`,null);
  const input=transferInput(savedInput,job.sourceProvider?{provider:job.sourceProvider}:account);
  if(job.sourceProvider){
    if(savedInput.relay?.provider!==job.sourceProvider||savedInput.relay.accountId!==job.sourceAccountId)throw Error('中转来源已变化，请重新选择');
    input.relay=savedInput.relay;
  }
  const key=`transfer-attempt:${job.id}`,checkpoint=store.getSetting(key,null);
  let entries=checkpoint?.entries;
  if(!entries&&job.sourceProvider){
    entries=await relayTransfer(job,token,input,{store,cache:relayCache,getAccount,getAdapter,inspect,saveJob,checkCapacity,
      upload:runUpload,verifyEntry:assertEntry,active:assertTaskActive,names:providerNames});
  }
  if(!entries){
    if(checkpoint&&['submitting','unknown'].includes(checkpoint.phase))throw new Error('上次转存请求结果尚未确认，请先在官网检查目标目录，避免重复转存');
    checkCapacity(getAccount(account.id));
    saveJob(job,{status:'transferring',stageMessage:'正在转存外部链接'});
    let submitted=false;
    const onSubmitting=()=>{
      assertTaskActive(token);
      store.setSetting(key,{phase:'submitting',at:now()});
      submitted=true;
    };
    try{
      const result=await adapter.transferShare({...input,target:job.target,onSubmitting});
      if(quitting||token.cleared)return;
      if(!Array.isArray(result?.entries)||!result.entries.length)throw new Error('网盘未返回已确认的转存文件');
      entries=Array.from(result.entries,entry=>assertEntry(entry,account));
      if(new Set(entries.map(entry=>entry.id)).size!==entries.length)throw new Error('网盘返回了重复的转存文件');
      store.setSetting(key,{phase:'ready',entries,at:now()});
    }catch(error){
      const rejected=!error.taskId&&!error.uncertain&&(!submitted||error.rateLimited===true||error.loginRequired||['BAIDU_LOGIN_REQUIRED','BAIDU_TOKEN_REQUIRED','QUARK_LOGIN_REQUIRED'].includes(error.code));
      if(!quitting&&!token.cleared)store.setSetting(key,{phase:rejected?'rejected':'unknown',...(error.taskId?{taskId:error.taskId}:{}),at:now()});
      throw error;
    }
  }
  assertTaskActive(token);
  if(job.options.autoShare)for(const [index,raw] of entries.slice(1).entries()){
    const id=`${job.id}:share:${index+1}`;
    if(store.getJob(id))continue;
    const entry=assertEntry(raw,account);
    begin({id,batchId:job.batchId,cardId:job.cardId,accountId:account.id,provider:account.provider,name:entry.name,localPaths:[],target:job.target,options:{...job.options},kind:'share',status:'queued',progress:100,size:entry.size,transferred:entry.size,stageMessage:'等待分享转存文件',remoteEntry:entry,createdAt:now(),updatedAt:now()});
  }
  const entry=assertEntry(entries[0],account);
  const size=job.sourceProvider?job.size:entry.size;
  saveJob(job,{name:entries.length>1&&job.sourceProvider?`${entry.name} 等 ${entries.length} 项`:entry.name,remoteEntry:entry,status:'confirming',size,transferred:size,progress:100,stageMessage:'转存文件已确认'});
}
async function runShare(job,token) {
  if(token.cancelled)return;
  const account=getAccount(job.accountId);const adapter=await getAdapter(account.id);
  assertTaskActive(token);
  const identity=await inspect(account.id,{task:true});assertTaskActive(token);if(identity.connection!=='connected')throw new Error('请先登录此任务绑定的账号，再重试分享');
  const entry=assertEntry(job.remoteEntry,account);
  const caps=adapter.capabilities;
  if(!caps.passwordModes.includes(job.options.passwordMode))throw new Error('该网盘当前不支持所选提取码模式');
  if(!caps.expireDays.includes(job.options.expireDays))throw new Error('该网盘当前不支持所选有效期');
  saveJob(job,{status:'sharing',stageMessage:'正在生成网盘原生分享链接'});
  const key=`share-attempt:${job.id}`;
  const checkpoint=store.getSetting(key,null);
  let result=checkpoint?.result;
  try{
    if(!result){
      if(checkpoint&&['submitting','unknown'].includes(checkpoint.phase)&&!checkpoint.taskId)throw new Error('上次分享请求结果尚未确认，请先在官网查看已有分享，避免重复创建');
      if(checkpoint?.taskId){
        if(typeof adapter.resumeShare!=='function')throw new Error('已有分享任务待确认，请先在官网查看结果');
        result=await adapter.resumeShare(entry,job.options,checkpoint);
      }else{
        store.setSetting(key,{phase:'submitting',at:now()});
        result=await adapter.createShare(entry,job.options);
      }
      if(quitting||token.cleared)return;
      store.setSetting(key,{phase:'ready',result,at:now()});
    }
  }catch(error){
    if(quitting||token.cleared)throw error;
    const taskId=error.taskId||checkpoint?.taskId;
    const remoteShareId=error.remoteShareId||checkpoint?.remoteShareId;
    if(error.code==='QUARK_TASK_FAILED'&&error.taskStatus===3&&!remoteShareId){
      store.setSetting(key,{phase:'rejected',failedTaskId:taskId,at:now()});
      throw error;
    }
    const rejected=error.rateLimited===true||error.loginRequired||['BAIDU_LOGIN_REQUIRED','BAIDU_TOKEN_REQUIRED','BAIDU_API_ERROR'].includes(error.code)||(error.code==='QUARK_API_ERROR'&&error.remoteCode!==undefined&&String(error.remoteCode)!=='0');
    const marker={phase:taskId?'pending':rejected?'rejected':'unknown',at:now()};
    if(taskId)marker.taskId=taskId;if(remoteShareId)marker.remoteShareId=remoteShareId;
    store.setSetting(key,marker);throw error;
  }
  if(token.cancelled||quitting)return;
  store.setSetting(`file-location:${account.id}:${entry.id}`,entry);
  const share=store.saveShare({id:randomUUID(),accountId:account.id,provider:account.provider,remoteId:String(entry.id),remoteShareId:String(result.remoteShareId),taskId:result.taskId,name:entry.name,path:entry.path,url:result.url,code:result.code||'',createdAt:now(),expiresAt:result.expiresAt,status:'active',cardId:job.cardId||undefined});
  store.setSetting(key,{phase:'saved',result,shareId:share.id,at:now()});
  saveJob(job,{shareId:share.id,status:'completed',progress:100,stageMessage:'分享已生成并保存到仓库'});
}
async function pump(accountId) {
  if(pumps.has(accountId))return pumps.get(accountId);
  const promise=Promise.resolve().then(async()=>{
    for(;;){
      if(quitting)return;
      let job=store.nextQueuedJob(accountId);
      if(!job)return;
      await waitForCadence(accountId);
      if(quitting)return;
      job=store.getJob(job.id);
      if(!job||job.status!=='queued')continue;
      const token={cancelled:false,accountId,controller:job.sourceProvider?newRelayController():undefined};activeJobs.set(job.id,token);
      let rateLimited=false;
      try{
        if(job.kind==='upload'&&!job.remoteEntry)await runUpload(job,token);
        if(job.kind==='transfer'&&!job.remoteEntry)await runTransfer(job,token);
        token.uploadPage=null;
        if(token.cancelled||quitting)continue;
        if(job.options.autoShare)await runShare(job,token);
        else saveJob(job,{status:'completed',progress:100,stageMessage:job.kind==='transfer'?'转存完成；自动分享已关闭':job.stageMessage.includes('跳过上传')?job.stageMessage:'远端上传已确认；自动分享已关闭'});
      }catch(error){
        if(!quitting){
          rateLimited=error.rateLimited===true;
          if(!token.cancelled)saveJob(job,{status:'failed',error:rateLimited?'该账号触发频率限制或风控验证，请稍后或去官网确认后再重试':error.message,stageMessage:rateLimited?'触发网盘频率限制，任务已停止':job.remoteEntry?'远端文件已确认，分享未完成':'任务未完成'});
          if(rateLimited){
            const paused=store.listJobs().filter(value=>value.accountId===accountId&&value.status==='queued')
              .map(value=>({...value,status:'interrupted',stageMessage:'触发网盘频率限制，已自动暂停队列',error:'该账号触发频率限制或风控验证，请稍后或去官网确认后再重试',updatedAt:now()}));
            if(paused.length){store.saveJobs(paused);publish();}
          }
          log('job failed',{id:job.id,message:error.message,rateLimited});
        }
      }finally{
        activeJobs.delete(job.id);
        recordCadence(accountId);
        try{await clearProgress(host.getContext(job.accountId).webContents,job.id);}catch{}
      }
      if(rateLimited)return;
    }
  });
  pumps.set(accountId,promise);
  try{await promise;}finally{pumps.delete(accountId);}
}
function stopJobs(ids){
  const stopped=store.stopJobs(ids);
  for(const id of stopped){
    const token=activeJobs.get(id);
    if(!token)continue;
    token.cancelled=true;
    token.controller?.abort();
    // Interrupt the account's task-only uploader, never its separate user-facing window.
    const page=token.uploadPage;
    if(page&&!page.isDestroyed()){
      try{page.reload();}catch{log('upload page already closed');}
    }
  }
  if(stopped.length)publish();
  return {stopped:stopped.length};
}

function begin(job){store.saveJob(job);publish();setImmediate(()=>pump(job.accountId).catch(e=>log('queue failed',{message:e.message})));return job;}

function enqueueBatch(jobs,settings,cards){
  const saved=store.saveJobs(jobs,settings,cards);
  publish();
  for(const id of new Set(saved.map(job=>job.accountId))){
    setImmediate(()=>pump(id).catch(error=>log('queue failed',{message:error.message})));
  }
  return saved;
}

// Store the group with the frozen jobs. Empty reservations are invisible to listCards.
function groupBatchLinks(jobs,title){
  const sharing=jobs.filter(job=>job.options.autoShare);
  if(!sharing.length)return [];
  const card={id:randomUUID(),title:(title||sharing[0].name).slice(0,120),createdAt:now()};
  for(const job of sharing)job.cardId=card.id;
  return [card];
}

function queueTransfers(items,batchId,autoMerge=false){
  const settings=Object.create(null);
  const jobs=items.map(({account,target,options,input,name})=>{
    const id=randomUUID();
    settings[`transfer-input:${id}`]=input;
    return {id,batchId,accountId:account.id,provider:account.provider,
      ...(input.relay?{sourceProvider:input.relay.provider,sourceAccountId:input.relay.accountId}:{}),
      name:name?.trim()||`分享 · ${transferKey(input.url).split(':').at(-1)}`,
      localPaths:[],target,options,kind:'transfer',status:'queued',progress:0,size:0,transferred:0,
      stageMessage:input.relay?'等待跨网盘转存':'等待转存',createdAt:now(),updatedAt:now()};
  });
  const cards=autoMerge?groupBatchLinks(jobs,items.find(item=>item.options.autoShare&&item.name)?.name||'批量转存'):[];
  return enqueueBatch(jobs,settings,cards);
}

function getTransferPlan(input){
  const result=planTransfers(store,input,{assertDirectory,transferInput});
  for(const item of result.items){requireFeature(item.account,item.input.relay?'upload':'transfer');if(item.options?.autoShare)requireFeature(item.account,'share');}
  return result;
}

async function startTransferBatch(input){
  const plan=getTransferPlan(input);
  const enabled=new Map();
  for(const {account,options} of plan.items){
    if(options?.autoShare && !enabled.has(account.id))enabled.set(account.id,normalizeOptions(options));
  }
  for(const [id,options] of enabled){
    const caps=(await getAdapter(id)).capabilities;
    if(!caps.passwordModes.includes(options.passwordMode)||!caps.expireDays.includes(options.expireDays)){
      throw new Error(`${getAccount(id).name} 不支持所选分享设置`);
    }
  }
  // Recompute after any asynchronous lookups, then commit synchronously in one transaction.
  const {items,preview}=enabled.size?getTransferPlan(input):plan;
  if(!items.length)throw new Error('没有可提交的任务，请检查目标账号及重复项');
  const batchId=randomUUID();
  const privateOptions=normalizeOptions({autoShare:false});
  const jobs=queueTransfers(items.map(item=>({...item,options:enabled.get(item.account.id)||privateOptions})),batchId,input.autoMerge===true);
  return {batchId,jobs,skipped:preview.skipped};
}

async function retryTransferBatch(batchId){
  if(!batchId)throw new Error('请选择批次');
  const accounts=new Set(store.listAccounts().filter(a=>a.connection==='connected').map(a=>a.id));
  const failed=store.listJobs().filter(job=>job.batchId===batchId&&['failed','interrupted'].includes(job.status));
  const ungranted=[...new Set(failed.filter(job=>job.kind==='upload'&&!job.remoteEntry&&accounts.has(job.accountId))
    .flatMap(job=>job.localPaths).filter(file=>!hasGrant(file)&&fs.existsSync(file)))];
  if(ungranted.length){
    const {response}=await dialog.showMessageBox(window,{type:'question',title:'重新授权本地路径',
      message:`允许此批次重新读取 ${ungranted.length} 个本机项目？`,detail:ungranted.join('\n'),
      buttons:['允许并继续','取消'],defaultId:1,cancelId:1});
    if(response!==0)throw new Error('已取消授权，任务保持原状');
    for(const file of ungranted)fileGrants.add(path.resolve(file));
  }
  const jobs=[];
  for(const saved of failed.reverse()){
    const job=store.getJob(saved.id);
    if(!job||!['failed','interrupted'].includes(job.status))continue;
    if(!accounts.has(job.accountId)||activeJobs.has(job.id))continue;
    const upload=job.kind==='upload'&&!job.remoteEntry;
    if(upload&&!job.localPaths.every(file=>hasGrant(file)&&fs.existsSync(file)))continue;
    const attempt=store.getSetting(`${job.remoteEntry?'share':job.kind}-attempt:${job.id}`,null);
    if(['unknown','submitting'].includes(attempt?.phase))continue;
    jobs.push({...job,status:'queued',error:undefined,stageMessage:job.remoteEntry?'等待补分享':upload?'等待核对上传状态':'等待转存',updatedAt:now()});
  }
  if(jobs.length)enqueueBatch(jobs);
  return {queued:jobs.length,skipped:failed.length-jobs.length};
}

const actions={
  getState:()=>snapshot(),
  syncShareStats:()=>shareMonitor.sync(null,true),
  loginAccount,
  openPlatform,
  openWebDrive:provider=>{const account=store.listAccounts().find(account=>account.provider===provider);return account?openPlatform(account.id):loginAccount(provider);},
  checkWebDrive:provider=>{const account=store.listAccounts().find(account=>account.provider===provider);if(!account)throw new Error('请先登录此网盘');return inspect(account.id);},
  removeWebDrive:provider=>{const account=store.listAccounts().find(account=>account.provider===provider);if(!account)throw new Error('账号不存在');return actions.removeAccount(account.id);},
  selectWebAccount:provider=>{const account=store.listAccounts().find(account=>account.provider===provider);if(!account)throw new Error('请先登录此网盘');return actions.selectAccount(account.id);},
  checkAccount:id=>inspect(id),
  async addAccount(provider,name){if(!factories[provider])throw new Error('不支持的网盘');const account=store.addAccount({id:randomUUID(),provider,name:String(name||'').trim().slice(0,50)||providerNames[provider]});await actions.selectAccount(account.id);return account;},
  renameAccount(id,name){getAccount(id);if(!String(name).trim())throw new Error('名称不能为空');store.updateAccount(id,{name:String(name).trim().slice(0,50),updatedAt:now()});publish();},
  async removeAccount(id){
    getAccount(id);
    if(store.listJobs().some(j=>(j.accountId===id||j.sourceAccountId===id)&&(['uploading','sharing','confirming','transferring','queued'].includes(j.status)||activeJobs.has(j.id))))throw new Error('请先停止这个账号的任务');
    await host.remove(id);adapters.delete(id);store.removeAccount(id);
    if(selectedAccountId===id){selectedAccountId=store.listAccounts()[0]?.id||null;store.setSetting('selectedAccountId',selectedAccountId);}
    if(activeAccountId===id){activeAccountId=selectedAccountId;store.setSetting('activeAccountId',activeAccountId);}
    publish();
  },
  async selectAccount(id){const account=getAccount(id);selectedAccountId=id;activeAccountId=id;store.setSetting('selectedAccountId',id);store.setSetting('activeAccountId',id);await host.ensure(account);publish();},
  setWebBounds(bounds){if(!bounds||!['x','y','width','height'].every(k=>Number.isFinite(bounds[k])))throw new Error('Invalid view bounds');host.setBounds({...bounds,visible:!!bounds.visible});},
  async webAction(action){if(!['reload','back','forward','login','devtools'].includes(action))throw new Error('Invalid web action');if(selectedAccountId)await host.select(getAccount(selectedAccountId));await host.action(action);publish();},
  inspectAccount:inspect,
  async getCurrentDirectory(id){const adapter=await getAdapter(id);return adapter.currentDirectory();},
  async listFiles(id,directory){return (await getAdapter(id)).list(assertDirectory(directory));},
  async createFolder(id,directory,name){requireFeature(getAccount(id),'createFolder');if(!String(name).trim()||/[\\/\u0000]/.test(name))throw new Error('无效的文件夹名称');return (await getAdapter(id)).createFolder(assertDirectory(directory),String(name).trim());},
  async getSelection(id){return (await getAdapter(id)).selection();},
  async getCapabilities(id){return (await getAdapter(id)).capabilities;},
  async getQuota(accountId){const quota=await (await getAdapter(accountId)).quota();store.updateAccount(accountId,{quota});publish();return quota;},
  async searchFiles({query,accountId}={}){
    if(typeof query!=='string'||!query.trim()||query.length>200||query.includes('\0'))throw new Error('搜索关键词应为1至200个字符');
    const accounts=store.listAccounts(),connected=accounts.filter(account=>account.connection==='connected');
    const selected=accountId===undefined||accountId===null?(connected.length?connected:accounts):[getAccount(accountId)];
    const settled=await Promise.allSettled(selected.map(async account=>{
      requireFeature(account,'search');
      const result=await (await getAdapter(account.id)).search(query.trim());
      return Array.from(result.entries,entry=>({...assertEntry(entry,account),accountName:account.name}));
    }));
    const results=[],errors=[];
    for(const [index,result] of settled.entries()){
      const account=selected[index];
      if(result.status==='fulfilled')results.push(...result.value);
      else errors.push({accountId:account.id,accountName:account.name,message:result.reason?.message||'搜索失败'});
    }
    return {results,errors};
  },
  async renameEntry({accountId,entry,newName}={}){
    const account=getAccount(accountId),checked=assertEntry(entry,account);
    requireFeature(account,'rename');
    if(typeof newName!=='string'||!newName.trim()||['.','..'].includes(newName.trim())||newName.trim().length>255||/[\\/:*?"<>|\x00-\x1f]/.test(newName))throw new Error('无效的文件名称');
    return (await getAdapter(accountId)).rename(checked,newName.trim());
  },
  async moveEntries({accountId,entries,target}={}){const account=getAccount(accountId),checked=assertEntries(entries,account),directory=assertDirectory(target);requireFeature(account,'move');return (await getAdapter(accountId)).move(checked,directory);},
  async deleteEntries({accountId,entries}={}){const account=getAccount(accountId),checked=assertEntries(entries,account);requireFeature(account,'remove');return (await getAdapter(accountId)).remove(checked);},
  async selectLocalFiles(kind){const result=await dialog.showOpenDialog(window,{title:kind==='folder'?'选择上传文件夹':'选择上传文件',properties:kind==='folder'?['openDirectory']:['openFile','multiSelections'],...(process.platform==='darwin'?{}:{defaultPath:root,dontAddToRecent:true})});if(result.canceled)return[];return Promise.all(result.filePaths.map(async p=>{fileGrants.add(path.resolve(p));return {paths:[p],name:path.basename(p),size:await calculateSize(p)};}));},
  async startUpload(input){
    const {accountId,target,options,paths}=input;
    const result=await actions.startMultiUpload({targets:[{accountId,target,options}],paths});
    return result.jobs;
  },
  async startMultiUpload({targets,paths:inputPaths,asBatch=false,autoMerge}={}){
    if(!Array.isArray(targets)||!targets.length)throw new Error('请选择上传账号');
    const selected=Array.from(targets,value=>{
      if(!value||typeof value!=='object')throw new Error('无效的上传目标');
      const account=getAccount(value.accountId),options=normalizeOptions(value.options);requireFeature(account,'upload');if(options.autoShare)requireFeature(account,'share');
      return {account,target:assertDirectory(value.target),options};
    });
    if(new Set(selected.map(value=>value.account.id)).size!==selected.length)throw new Error('上传账号不能重复');
    if(asBatch&&selected.some(({account})=>account.connection!=='connected'))throw new Error('目标账号连接已变化，请重新选择');
    const files=allowedLocalPaths(inputPaths);
    const sizes=new Map(await Promise.all(files.map(async file=>[file,await calculateSize(file)])));
    const batchId=asBatch?randomUUID():undefined;
    const sharedCards=new Map(),jobs=[];
    const groupShares=autoMerge===undefined&&!asBatch&&selected.filter(item=>item.options.autoShare).length>1;
    for(const {account,target,options} of selected){
      const groups=options.batchFolderName?[files]:files.map(file=>[file]);
      for(const localPaths of groups){
        const name=options.batchFolderName||path.basename(localPaths[0]),key=JSON.stringify(localPaths);
        if(groupShares&&options.autoShare&&!sharedCards.has(key))sharedCards.set(key,{id:randomUUID(),title:name.slice(0,120),createdAt:now()});
        const cardId=options.autoShare?sharedCards.get(key)?.id:undefined;
        const size=localPaths.reduce((sum,file)=>sum+sizes.get(file),0);
        jobs.push({id:randomUUID(),batchId,accountId:account.id,provider:account.provider,...(cardId?{cardId}:{}),name,localPaths,target,options:{...options},kind:'upload',status:'queued',progress:0,size,transferred:0,stageMessage:'等待上传',createdAt:now(),updatedAt:now()});
      }
    }
    const cards=autoMerge===true?groupBatchLinks(jobs):[...sharedCards.values()];
    return {cardId:cards[0]?.id||null,batchId,jobs:enqueueBatch(jobs,undefined,cards)};
  },
  parseShareLinks:text=>parseShareLinks(text),
  parseTransferImport,
  previewTransferBatch:input=>getTransferPlan(input).preview,
  startTransferBatch,
  retryTransferBatch,
  async startTransfer({accountId,target,links,options}={}){
    const account=getAccount(accountId),directory=assertDirectory(target),normalized=normalizeOptions(options);
    requireFeature(account,'transfer');if(normalized.autoShare)requireFeature(account,'share');
    if(!Array.isArray(links)||!links.length)throw new Error('请选择有效的转存链接');
    const items=Array.from(links,link=>({account,target:directory,options:normalized,input:transferInput(link,account)}));
    return queueTransfers(items);
  },
  async shareEntries(input){
    const account=getAccount(input.accountId);
    requireFeature(account,'share');
    const entries=assertEntries(input.entries,account);
    const options=normalizeOptions({...input.options,autoShare:true});
    const jobs=entries.map(entry=>{
      const parent=path.posix.dirname(entry.path);
      return {id:randomUUID(),accountId:account.id,provider:account.provider,name:entry.name,localPaths:[],
        target:{id:entry.parentId,path:parent,name:path.posix.basename(parent)||'/'},options:{...options},
        kind:'share',status:'queued',progress:100,size:entry.size,transferred:entry.size,
        stageMessage:'等待生成分享',remoteEntry:entry,createdAt:now(),updatedAt:now()};
    });
    return enqueueBatch(jobs);
  },
  reshare(input){
    const share=store.getShare(input.shareId);if(!share)throw new Error('分享记录不存在');
    const account=getAccount(share.accountId);if(account.provider!==share.provider)throw new Error('分享记录与当前网盘账号不对应');
    const options=normalizeOptions({...input.options,autoShare:true});
    const saved=store.getSetting(`file-location:${share.accountId}:${share.remoteId}`,null);
    if(saved&&saved.id!==share.remoteId)throw new Error('分享记录与保存的远程文件不对应');
    const entry=assertEntry(saved||{id:String(share.remoteId),provider:share.provider,accountId:share.accountId,parentId:share.provider==='baidu'?'root':'0',name:share.name,path:share.path,isDirectory:false,size:0},account);
    const parentPath=path.posix.dirname(entry.path);
    return begin({id:randomUUID(),accountId:account.id,provider:account.provider,cardId:share.cardId,name:entry.name,localPaths:[],target:{id:entry.parentId,path:parentPath,name:path.posix.basename(parentPath)||'/'},options,kind:'share',status:'queued',progress:100,size:entry.size,transferred:entry.size,stageMessage:'等待重新生成分享',remoteEntry:entry,createdAt:now(),updatedAt:now()});
  },
  async retryJob(id){
    const job=store.getJob(id);if(!job)throw new Error('任务不存在');
    if(activeJobs.has(id))throw new Error('任务正在停止，请等待当前操作结束后重试');
    if(!['failed','interrupted','cancelled'].includes(job.status))throw new Error('任务当前不能重试');
    const attempt=store.getSetting(`upload-attempt:${id}`,null);
    if(job.localPaths?.length&&!job.remoteEntry&&(!attempt?.submitted||attempt?.isDirectory||job.options.batchFolderName)&&!job.localPaths.every(hasGrant)){
      const choice=await dialog.showMessageBox(window,{type:'question',title:'重新授权本地路径',message:'允许此任务重新读取原本地文件或文件夹？',detail:job.localPaths.join('\n'),buttons:['允许并继续','取消'],defaultId:1,cancelId:1});
      if(choice.response!==0)throw new Error('已取消授权，任务保持原状');
      for(const file of job.localPaths){if(!fs.existsSync(file))throw new Error('原本地路径已不存在，请重新选择文件');fileGrants.add(path.resolve(file));}
    }
    saveJob(job,{status:'queued',error:undefined,stageMessage:job.remoteEntry?job.kind==='transfer'?'仅重试分享，不会重新转存':'仅重试分享，不会重新上传':job.kind==='transfer'?'等待核对上次转存状态':'等待核对上次上传状态'});
    setImmediate(()=>pump(job.accountId).catch(e=>log('retry failed',{message:e.message})));
  },
  stopJobs,
  cancelJob(id){
    const job=store.getJob(id);if(!job)throw new Error('任务不存在');
    if(!stopJobs([id]).stopped)throw new Error('任务已结束，不能取消');
  },
  copyShares(ids){const shares=store.getShares(ids);if(shares.length!==ids.length)throw new Error('部分分享记录已不存在');const text=formatShares(shares);clipboard.writeText(text);return text;},
  exportShares(ids){const shares=store.getShares(ids);if(shares.length!==ids.length||!shares.length)throw new Error('请选择有效分享记录');const text=formatShares(shares);const file=path.join(paths.exports,`shares-${Date.now()}.txt`);fs.writeFileSync(file,text,'utf8');return file;},
  async checkShares(ids){
    if(ids!=null&&!Array.isArray(ids))throw new Error('请选择有效分享记录');
    const shares=ids?.length?store.getShares([...new Set(ids)]):store.listCards().flatMap(card=>card.shares);
    const summary={checked:0,active:0,expired:0,revoked:0,unknown:0,errors:[]},limited=new Set();
    for(const share of shares){
      if(quitting)break;
      if(limited.has(share.accountId))continue;
      await waitForCadence(share.accountId);
      if(quitting)break;
      try{
        const result=await (await getAdapter(share.accountId)).checkShare(share);
        if(quitting)break;
        store.updateShareStatus(share.id,result.status,result.checkedAt);
        summary.checked++;summary[result.status]++;publish();
      }catch(error){
        summary.errors.push({shareId:share.id,accountId:share.accountId,message:error.rateLimited===true?'该账号触发频率限制，已停止检测该账号的剩余链接':error.message});
        if(error.rateLimited===true)limited.add(share.accountId);
      }finally{recordCadence(share.accountId);}
    }
    publish();return summary;
  },
  async batchReshare({shareIds,optionsByProvider,options}={}){
    if(!Array.isArray(shareIds)||!shareIds.length)throw new Error('请选择需要重新分享的记录');
    const ids=[...new Set(shareIds)];
    if(optionsByProvider!==undefined&&(!optionsByProvider||typeof optionsByProvider!=='object'||Array.isArray(optionsByProvider)))throw new Error('无效的分网盘分享选项');
    const shares=store.getShares(ids);
    const plans=await Promise.all(shares.map(async share=>{
      const account=getAccount(share.accountId);if(account.provider!==share.provider)throw new Error('分享记录与当前网盘账号不对应');
      const adapter=await getAdapter(account.id),caps=adapter.capabilities;
      const specific=optionsByProvider&&Object.hasOwn(optionsByProvider,share.provider)&&optionsByProvider[share.provider]!==undefined;
      const chosen=normalizeOptions(specific?optionsByProvider[share.provider]:options===undefined?{passwordMode:share.provider==='baidu'?'random':'none',expireDays:7,autoShare:true}:options);
      if(!specific&&chosen.passwordMode==='none'&&!caps.passwordModes.includes('none')&&caps.passwordModes.includes('random'))Object.assign(chosen,normalizeOptions({...chosen,passwordMode:'random'}));
      if(!caps.passwordModes.includes(chosen.passwordMode))throw new Error('该网盘当前不支持所选提取码模式');
      if(!caps.expireDays.includes(chosen.expireDays))throw new Error('该网盘当前不支持所选有效期');
      return {share,options:chosen};
    }));
    return plans.map(({share,options})=>actions.reshare({shareId:share.id,options}));
  },
  exportSharesCsv(ids){const shares=store.getShares(ids);if(!shares.length)throw new Error('请选择有效分享记录');const text=formatSharesCsv(shares,{cards:store.listCards(),accounts:store.listAccounts()});const file=path.join(paths.exports,`shares-${Date.now()}.csv`);fs.writeFileSync(file,text,'utf8');return file;},
  async locateShare(id){
    const share=store.getShare(id);if(!share)throw new Error('分享不存在');
    const account=getAccount(share.accountId);if(account.provider!==share.provider)throw new Error('分享记录与当前网盘账号不对应');
    await actions.selectAccount(share.accountId);
    const savedEntry=store.getSetting(`file-location:${share.accountId}:${share.remoteId}`,null);
    let directory;
    if(savedEntry){
      const parentPath=path.posix.dirname(savedEntry.path);
      directory=share.provider==='baidu'
        ? {id:savedEntry.parentId||parentPath,path:parentPath,name:path.posix.basename(parentPath)||'/'}
        : savedEntry.isDirectory&&!savedEntry.parentId
          ? {id:savedEntry.id,path:savedEntry.path,name:savedEntry.name}
          : {id:savedEntry.parentId||'0',path:parentPath||'/',name:path.posix.basename(parentPath)||'/'};
    }else if(share.provider==='baidu'){
      const parentPath=path.posix.dirname(share.path);
      directory={id:parentPath,path:parentPath,name:path.posix.basename(parentPath)||'/'};
    }else directory={id:'0',path:'/',name:'/'};
    if(share.provider==='quark'){
      if(directory.id==='0')directory={id:'0',path:'/',name:'/'};
      else if(directory.path==='/')directory={...directory,path:'/所在目录',name:'所在目录'};
    }
    publish();
    return {accountId:share.accountId,provider:share.provider,directory,remoteId:share.remoteId,name:share.name,path:share.path};
  },
  mergeShares(ids){store.mergeShares(ids);publish();},
  mergeCards(targetId,sourceId){const card=store.mergeCards(targetId,sourceId);publish();return card;},
  splitCard(cardId,shareIds){const cards=store.splitCard(cardId,shareIds);publish();return cards;},
  renameCard(id,title){const card=store.renameCard(id,title);publish();return card;},
  clearFinishedJobs(ids){
    const result=store.clearFinishedJobs(ids);
    const selected=ids===undefined?null:new Set(ids);
    for(const [id,token] of activeJobs)if(token.cancelled&&(!selected||selected.has(id)))token.cleared=true;
    publish();return result;
  },
  removeCard(id){store.removeCard(id);publish();},
};

function trusted(event){if(!window||event.sender!==window.webContents||event.senderFrame!==window.webContents.mainFrame)throw new Error('Untrusted IPC caller');}
const inspectedAt=new Map(),inspecting=new Set(),passiveRetryDelay=new Map();
function websiteChanged(){
  publish();
  const id=selectedAccountId;if(quitting||!host||!id||inspecting.has(id))return;
  const account=store.listAccounts().find(value=>value.id===id);if(!account)return;
  if(pumps.has(id)||host.getLoginState?.().open)return;
  const interval=account.connection==='connected'?ACCOUNT_CHECK_INTERVAL_MS:(passiveRetryDelay.get(id)||20000);
  if(Date.now()-(inspectedAt.get(id)||0)<interval)return;
  const web=host.getState();if(web.loading)return;
  let quarkRoot=false;
  if(account.provider==='quark'&&account.connection!=='connected'){
    try{const url=new URL(web.url);quarkRoot=url.origin==='https://pan.quark.cn'&&!url.username&&!url.password&&url.pathname==='/'&&!url.hash;}catch{}
  }
  if(!quarkRoot&&!/(?:\/disk\/|#\/list\/all)/.test(web.url))return;
  inspectedAt.set(id,Date.now());inspecting.add(id);
  void inspect(id,{passive:true,background:account.connection==='connected'}).catch(error=>{if(!quitting)log('account check',{accountId:id,message:error.message});}).finally(()=>inspecting.delete(id));
}
function shutdown(event){
  if(shutdownComplete)return;
  event.preventDefault();
  if(shutdownTask)return shutdownTask;
  quitting=true;
  shareMonitor?.stop();
  const monitoringStopped=accountMonitor?.stop();
  for(const wake of pacingWaiters)wake();
  for(const token of activeJobs.values()){token.cancelled=true;token.controller?.abort();}
  clearTimeout(publishTimer);
  shutdownTask=Promise.resolve().then(()=>host?.destroy())
    .catch(()=>log('browser cleanup unavailable'))
    .then(()=>Promise.allSettled([...pumps.values(),monitoringStopped]))
    .then(()=>{
      try{store?.close();}catch{log('database close unavailable');}
      shutdownComplete=true;
      app.quit();
    });
  return shutdownTask;
}
async function createWindow(){
  if (process.platform === 'darwin') {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { role: 'appMenu' },
      { label: '文件', submenu: [
        { label: '打开导出文件夹', click: () => shell.openPath(paths.exports) },
        { label: '打开数据文件夹', click: () => shell.openPath(root) },
        { type: 'separator' }, { role: 'close' },
      ] },
      { role: 'editMenu' },
      { label: '显示', submenu: [{ role: 'togglefullscreen' }] },
      { role: 'windowMenu' },
    ]));
  }
  await relayCache.cleanStartup().catch(()=>log('relay cleanup pending'));
  store=await createStore({dbPath:path.join(paths.data,'panel.sqlite')});
  importSiteAccounts(store,paths.profiles);
  const accounts=store.listAccounts();
  selectedAccountId=store.getSetting('selectedAccountId',null);
  if(!accounts.some(account=>account.id===selectedAccountId))selectedAccountId=accounts[0]?.id||null;
  store.setSetting('selectedAccountId',selectedAccountId);
  window=new BrowserWindow({width:1320,height:900,minWidth:950,minHeight:680,title:'PanNest',icon:path.join(__dirname,'../dist/pannest.png'),backgroundColor:'#f5f6f7',autoHideMenuBar:true,show:false,webPreferences:{preload:path.join(__dirname,'preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true}});
  const active=store.getSetting('activeAccountId',null);
  activeAccountId=accounts.some(account=>account.id===active)?active:selectedAccountId;
  if(activeAccountId!==selectedAccountId){selectedAccountId=activeAccountId;store.setSetting('selectedAccountId',selectedAccountId);}
  host=createWebHost({window,root,profilesDir:paths.profiles,cacheDir:paths.cache,tmpDir:paths.tmp,log,onChange:websiteChanged});
  shareMonitor=createShareMonitor({store,publish,
    busy:id=>quitting||pumps.has(id)||!!host.getLoginState?.().open,
    read:async(account,ids,manual)=>{
      if(manual){
        const info=await inspect(account.id,{background:true,task:true});
        if(info.connection!=='connected'||info.remoteUserId!==account.remoteUserId)throw new Error('请核对登录账号');
      }
      if(!accountFeatures(account).shareStats)return [];
      return (await getAdapter(account.id)).shareStats(ids);
    },
  });
  accountMonitor=createAccountMonitor({
    getAccounts:()=>quitting?[]:store.listAccounts(),
    canCheck:account=>!quitting&&!inspecting.has(account.id)&&!pumps.has(account.id)&&![...activeJobs.values()].some(token=>token.accountId===account.id)&&!(host.getLoginState?.().open),
    check:async account=>{
      if(quitting)return;
      inspectedAt.set(account.id,Date.now());inspecting.add(account.id);
      try{
        const info=await inspect(account.id,{passive:true,background:true});
        if(!quitting&&info.connection==='connected')await shareMonitor.sync(account.id);
      }finally{inspecting.delete(account.id);}
    },
    onError:(error,account)=>{if(!quitting)log('scheduled account check unavailable',{accountId:account.id,code:error.code||'UNAVAILABLE'});},
  });
  accountMonitor.start();
  ipcMain.handle('panel:call',async(event,method,...args)=>{trusted(event);if(quitting)throw new Error('工作台正在关闭');if(!Object.prototype.hasOwnProperty.call(actions,method))throw new Error('Unknown method');try{return await actions[method](...args);}catch(error){log('operation failed',{method,message:error.message});throw new Error(error.message);}});
  ipcMain.on('panel:grant-drop',(event,values)=>{try{trusted(event);if(!Array.isArray(values))throw new Error('Invalid drop');const allowed=values.filter(p=>typeof p==='string'&&path.isAbsolute(p)&&fs.existsSync(p));for(const p of allowed)fileGrants.add(path.resolve(p));event.returnValue=allowed;}catch{event.returnValue=[];}});
  const project = 'https://github.com/tswawa/PanNest';
  window.webContents.setWindowOpenHandler(({url})=>{
    if(url===project || url===`${project}/releases/latest` || url===`${project}/issues` || url==='https://support.apple.com/zh-cn/102445'){
      void shell.openExternal(url).catch(()=>log('unable to open project link'));
    }
    return {action:'deny'};
  });
  window.webContents.on('will-navigate',event=>event.preventDefault());
  window.once('ready-to-show',()=>window.show());
  window.on('closed',()=>{host?.destroy();window=null;});
  const dev=process.env.PANEL_DEV_URL;
  if(dev&&/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(dev))await window.loadURL(dev);
  else await window.loadFile(path.join(__dirname,'../dist/index.html'));
  if(selectedAccountId)void host.ensure(getAccount(selectedAccountId)).catch(()=>{if(!quitting)log('selected account prewarm unavailable');});
  publish();
  void resumeQuarkLogin();
  void restoreAccounts().catch(()=>{if(!quitting)log('account restoration unavailable');});
}
if(!app.requestSingleInstanceLock())app.quit();
else{
  app.on('second-instance',()=>{if(window){if(window.isMinimized())window.restore();window.focus();}});
  app.whenReady().then(createWindow).catch(error=>{log('startup error',{message:error.message,stack:error.stack});dialog.showErrorBox('PanNest 启动失败',error.message);app.quit();});
  app.on('window-all-closed',()=>app.quit());
  app.on('before-quit',shutdown);
}
