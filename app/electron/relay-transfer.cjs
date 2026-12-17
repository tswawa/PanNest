'use strict';

const path = require('node:path');
const { transferKey } = require('./share-link-parser.cjs');
const { localName } = require('./desktop-platform.cjs');

function ownedSource(store, input) {
  const ref=input.relay;
  if(!ref.shareId)return {};
  const share=store.getShare(ref.shareId);
  if(!share || share.provider!==ref.provider || share.accountId!==ref.accountId || share.remoteId!==ref.remoteId ||
      share.remoteShareId!==ref.remoteShareId || transferKey(share.url)!==transferKey(input.url) ||
      ['revoked','expired'].includes(share.status) || Date.parse(share.expiresAt)<=Date.now()) {
    throw Error('来源分享已失效或变更，请重新选择');
  }
  const saved=store.getSetting(`file-location:${ref.accountId}:${ref.remoteId}`,null);
  if(!saved || saved.id!==ref.remoteId || saved.provider!==ref.provider || saved.accountId!==ref.accountId ||
      saved.name!==share.name || saved.path!==share.path || share.status!=='active')return {};
  return {ownedEntry:saved,ownedShare:share};
}

async function relayTransfer(job,token,input,ops){
  const {store,cache,getAccount,getAdapter,inspect,saveJob,checkCapacity,upload,verifyEntry,active,names}=ops;
  const ref=input.relay;
  const from=getAccount(ref.accountId),to=getAccount(job.accountId);
  const key=`transfer-attempt:${job.id}`;
  const attempt=store.getSetting(key,null);
  if(attempt?.entries)return attempt.entries;
  if(attempt?.phase==='submitting'||attempt?.phase==='unknown')throw Error('上次跨盘上传结果未确认，请先核对目标目录，避免重复上传');
  if(from.provider!==ref.provider || from.id!==job.sourceAccountId || from.provider!==job.sourceProvider ||
      from.remoteUserId!==ref.remoteUserId || from.provider===to.provider)throw Error('跨网盘来源账号已变化，请重新选择');
  const signal=token.controller.signal;
  const update=patch=>{active(token);saveJob(job,patch);};
  update({status:'transferring',progress:0,transferred:0,size:0,stageMessage:`核对${names[from.provider]}来源`});
  const sourceInfo=await inspect(from.id,{task:true});active(token);
  if(sourceInfo.connection!=='connected'||sourceInfo.remoteUserId!==ref.remoteUserId)throw Error('来源账号登录已失效，请在账号管理重新登录');
  const adapter=await getAdapter(from.id);
  if(typeof adapter.resolveDownload!=='function')throw Error(`${names[from.provider]}未提供网页下载，请改用本机文件上传`);
  const owner=ownedSource(store,input);
  const dest=await getAdapter(to.id);active(token);
  checkCapacity(to);
  let lastTick=0;
  const stageKey=JSON.stringify([job.batchId||job.id,from.id,transferKey(input.url),input.code]);
  const entries=await cache.use({key:stageKey,signal,
    resolve:abort=>adapter.resolveDownload({url:input.url,code:input.code,...owner,signal:abort}),
    progress:({downloaded,total})=>{
      if(signal.aborted||token.cancelled)return;
      const time=Date.now();
      if(downloaded!==total&&time-lastTick<500)return;
      lastTick=time;
      update({status:'transferring',size:total,transferred:downloaded,progress:total?Math.floor(50*downloaded/total):0,
        stageMessage:`${names[from.provider]} · 下载到本地`});
    },
  },async stage=>{
    active(token);
    const done=new Map((attempt?.confirmed||[]).map(item=>[item.relative,item.entry]));
    if(done.size && attempt.fingerprint!==stage.fingerprint)throw Error('来源内容已改变，已停止续传，请核对已上传的文件');
    const used=[...done.values()].reduce((n,e)=>n+(e.isDirectory?0:e.size),0);
    checkCapacity(getAccount(to.id),Math.max(0,stage.total-used));
    const record=phase=>store.setSetting(key,{phase,fingerprint:stage.fingerprint,
      confirmed:[...done].map(([relative,entry])=>({relative,entry}))});
    const submitting=()=>{active(token);record('submitting');};
    let sent=0;
    update({status:'uploading',size:stage.total,transferred:0,progress:50,stageMessage:`上传至${names[to.provider]}`});
    async function visit(nodes,target,prefix=''){
      const listing=await dest.list(target);active(token);
      if(!listing.complete)throw Error('目标目录未读取完整，请刷新后重试');
      const files=new Map(listing.entries.map(entry=>[localName(entry.name).toLowerCase(),entry]));
      for(const node of nodes){
        const previous=done.get(prefix+node.name),file=files.get(localName(node.name).toLowerCase());
        if(previous){
          if(!file||file.id!==previous.id||file.isDirectory!==node.isDirectory||(!file.isDirectory&&file.size!==node.size))throw Error('上次上传的目标文件已变化，请核对后重新转存');
        }else if(file)throw Error(`目标目录已存在「${node.name}」，请改选目录`);
      }
      const result=[];
      for(const node of nodes){
        active(token);
        const relative=prefix+node.name;
        let entry=done.get(relative);
        if(!entry){
          if(node.isDirectory){
            const info=await inspect(to.id,{task:true});active(token);
            if(info.connection!=='connected')throw Error('目标网盘连接已失效');
            submitting();
            entry=await dest.createFolder(target,node.name);
          }else{
            const file=path.join(stage.directory,relative);
            const unit={...job,target,size:node.size,options:{...job.options,conflictPolicy:'stop',batchFolderName:undefined}};
            entry=await upload(unit,token,{file,onSubmitting:submitting,progress:patch=>{
              const bytes=sent+(patch.transferred||0);
              update({status:patch.status||'uploading',transferred:bytes,
                progress:stage.total?Math.min(99,50+Math.floor(50*bytes/stage.total)):50,
                stageMessage:patch.status==='confirming'?`核对 ${node.name}`:`上传至${names[to.provider]} · ${node.name}`});
            }});
          }
          active(token);entry=verifyEntry(entry,to);
          if(entry.isDirectory!==node.isDirectory||localName(entry.name)!==localName(node.name)||(!entry.isDirectory&&entry.size!==node.size))throw Error('目标网盘返回的文件与来源不一致，请核对目标目录');
          done.set(relative,entry);record('relay');
        }
        if(node.isDirectory)await visit(node.children,{id:entry.id,name:entry.name,path:entry.path},relative+'/');
        else sent+=node.size;
        result.push(entry);
      }
      return result;
    }
    const confirmed=await visit(stage.entries,job.target);
    active(token);
    store.setSetting(key,{phase:'ready',entries:confirmed,at:new Date().toISOString()});
    return confirmed;
  });
  return entries;
}

module.exports={relayTransfer,newRelayController:()=>new AbortController()};
