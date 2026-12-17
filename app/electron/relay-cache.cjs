'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

function manifest(nodes, platform = process.platform) {
  let total = 0;
  const seen = new Set();
  function walk(items, level) {
    if (!Array.isArray(items) || level > 64) throw Error('分享目录结构不完整或层级过深');
    const names = new Set();
    return items.map(node => {
      const { id, name, size, isDirectory } = node;
      if (typeof name !== 'string' || !name || name === '.' || name === '..' || /[\x5c/\x00-\x1f]/.test(name)) {
        throw Error('分享中含有无效的文件名');
      }
      if (platform === 'darwin') {
        if (Buffer.byteLength(name.normalize('NFC')) > 255) throw Error('分享中的文件名过长');
      } else if (name.length > 255 || /[:*?"<>|]|[. ]$/.test(name) ||
          /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)) throw Error('分享中含有 Windows 不支持的文件名');
      const normalized = name.normalize().toLowerCase();
      if (names.has(normalized)) throw Error('分享中有同名项目，请分开转存');
      names.add(normalized);
      if (!id || seen.has(id) || typeof isDirectory !== 'boolean') throw Error('分享包含重复或缺失的文件标识');
      seen.add(id);
      if (isDirectory) return { id, name, isDirectory, children: walk(node.children, level + 1) };
      if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(total + size) || typeof node.open !== 'function') {
        throw Error('来源网盘未提供完整的文件大小或下载权限');
      }
      total += size;
      return { id, name, size, isDirectory, open: node.open };
    }).sort((a,b)=>a.name.localeCompare(b.name,'zh-CN'));
  }
  const entries=walk(nodes,0);
  if (!entries.length) throw Error('分享中没有可下载的文件');
  return {entries,total};
}

async function download(node, file, signal, onBytes) {
  const idle = new AbortController();
  const request = AbortSignal.any([signal,idle.signal]);
  let timer, bytes=0;
  function reset() {
    clearTimeout(timer);
    timer=setTimeout(()=>idle.abort(),90000);
    timer.unref?.();
  }
  reset();
  try {
    const response=await node.open(request);
    const length=response?.headers?.get('content-length');
    const type=response?.headers?.get('content-type')||'';
    if(response?.status!==200 || !response.body || (/^text\/html/i.test(type) && !/\.html?$/i.test(node.name)) ||
        (length!=null && !response.headers.get('content-encoding') && Number(length)!==node.size)) {
      await response?.body?.cancel().catch(()=>{});
      throw Error('来源网盘未返回完整原文件，请检查分享和下载权限');
    }
    const hash=createHash('sha256');
    const meter=new Transform({transform(chunk,_,done){
      bytes+=chunk.length;
      if(bytes>node.size)return done(Error('下载大小超过来源文件记录，已停止中转'));
      reset();hash.update(chunk);onBytes(chunk.length);done(null,chunk);
    }});
    await pipeline(Readable.fromWeb(response.body),meter,fs.createWriteStream(file,{flags:'wx',mode:0o600}),{signal:request});
    if(bytes!==node.size)throw Error('下载中断，文件大小不符，未提交上传');
    node.digest=hash.digest('hex');
  } catch(error) {
    if (idle.signal.aborted) throw Error('来源网盘下载超时，已停止中转');
    if (error.code==='ENOSPC') throw Error('项目所在磁盘空间不足');
    if (error.code==='ERR_STREAM_PREMATURE_CLOSE' || error instanceof TypeError) throw Error('下载中断，请检查来源链接和网络');
    throw error;
  } finally { clearTimeout(timer); }
}

async function materialize(directory, resolved, signal, notify) {
  const {entries,total}=manifest(resolved);
  const disk=await fsp.statfs(directory,{bigint:true});
  if(BigInt(total)>disk.bavail*disk.bsize)throw Error('项目所在磁盘没有足够空间中转这条分享');
  let downloaded=0;
  const tick=delta=>{downloaded+=delta;notify({downloaded,total});};
  tick(0);
  async function visit(nodes,folder){
    for(const node of nodes){
      signal.throwIfAborted();
      const file=path.join(folder,node.name);
      if(node.isDirectory){await fsp.mkdir(file);await visit(node.children,file);}
      else await download(node,file,signal,tick);
      delete node.open;
    }
  }
  await visit(entries,directory);
  const fingerprint=createHash('sha256').update(JSON.stringify(entries)).digest('hex');
  return {directory,entries,total,fingerprint};
}

const ownedFolder=/^pn-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
async function removeStage(dir){
  try { await fsp.rm(dir,{recursive:true,force:true,maxRetries:6,retryDelay:150}); }
  catch { throw Error('本地中转文件被占用，清理失败，重启后将再次清理'); }
}

function createRelayCache(tmp){
  const root=path.join(tmp,'pannest-relay');
  const running=new Map();
  async function ensureRoot(){
    await fsp.mkdir(root,{recursive:true,mode:0o700});
    if((await fsp.lstat(root)).isSymbolicLink() || (await fsp.lstat(tmp)).isSymbolicLink())throw Error('中转目录不能是链接');
  }
  async function cleanStartup(){
    if(!fs.existsSync(root))return;
    await ensureRoot();
    for(const item of await fsp.readdir(root,{withFileTypes:true})){
      if(item.isDirectory()&&ownedFolder.test(item.name))await removeStage(path.join(root,item.name));
    }
  }

  // Only concurrent consumers of the same frozen batch input share a download.
  // Cancelling one target must not remove a file still used by a second target.
  async function use({key,resolve,signal,progress},consume){
    signal.throwIfAborted();
    let stage=running.get(key);
    if(!stage){
      const controller=new AbortController();
      const directory=path.join(root,`pn-${randomUUID()}`);
      const listeners=new Set();
      stage={controller,listeners,directory};
      running.set(key,stage);
      stage.ready=(async()=>{
        await ensureRoot();
        await fsp.mkdir(directory,{mode:0o700});
        stage.created=true;
        const nodes=await resolve(controller.signal);
        controller.signal.throwIfAborted();
        return materialize(directory,nodes,controller.signal,state=>{
          for(const listener of listeners) listener(state);
        });
      })();
    }
    const report=data=>progress?.(data);
    stage.listeners.add(report);
    let rejectStop;
    const stop=new Promise((_,reject)=>{rejectStop=()=>reject(Error('跨网盘转存已取消'));});
    signal.addEventListener('abort',rejectStop,{once:true});
    try{
      const data=await Promise.race([stage.ready,stop]);
      signal.throwIfAborted();
      return await consume(data);
    }finally{
      signal.removeEventListener('abort',rejectStop);
      stage.listeners.delete(report);
      if(!stage.listeners.size){
        running.delete(key);
        stage.controller.abort();
        await stage.ready.catch(()=>{});
        if(stage.created)await removeStage(stage.directory);
      }
    }
  }
  return {use,cleanStartup};
}

module.exports={createRelayCache,manifest};
