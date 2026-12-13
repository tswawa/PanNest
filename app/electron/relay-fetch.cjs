'use strict';

const { Readable } = require('node:stream');

// Short-lived download addresses are used only inside the authenticated session.
const cdns = {
  baidu: ['pan.baidu.com','yun.baidu.com','pcs.baidu.com','baidupcs.com','baidubce.com'],
  quark: ['quark.cn','myquark.cn','uc.cn','ucweb.com','aliyuncs.com'],
  uc: ['uc.cn','ucweb.com','aliyuncs.com','quark.cn'],
  xunlei: ['xunlei.com','sandai.net','xunleipan.com','xlpan.com','myqcloud.com','xbase.cloud','aliyuncs.com'],
  mobile: ['139.com','10086.cn','mcloud.139.com','aliyunccp.com'],
};

function official(provider, value, base) {
  let address;
  try { address = new URL(value, base); } catch {}
  const mobileStorage = provider === 'mobile' && /(?:^|\.)eos-[a-z0-9-]+\.cmecloud\.cn$/.test(address?.hostname);
  if (!address || address.protocol !== 'https:' || address.port || address.username || address.password ||
      !(mobileStorage || cdns[provider]?.some(suffix => address.hostname === suffix || address.hostname.endsWith('.' + suffix)))) {
    throw new Error('来源网盘没有返回可信的 HTTPS 下载地址');
  }
  return address.href;
}

// Electron session.fetch cancels redirects in manual mode instead of returning
// a 302. ClientRequest lets us approve each official redirect synchronously.
function desktopStream(session,provider,url,headers,signal){
  const {net}=require('electron');
  return new Promise((resolve,reject)=>{
    const req=net.request({url,session,headers,redirect:'manual',credentials:'include'});
    const abort=()=>{reject(Error('下载已停止'));req.abort();};
    const failed=()=>reject(Error('来源网盘下载连接中断'));
    signal?.addEventListener('abort',abort,{once:true});
    req.once('close',()=>signal?.removeEventListener('abort',abort));
    req.on('error',failed);
    let hops=0;
    req.on('redirect',(_status,_method,next)=>{
      try{
        if(++hops>5)throw Error('来源网盘下载跳转次数过多');
        official(provider,next);
        req.followRedirect();
      }catch(e){reject(e);req.abort();}
    });
    req.once('response',incoming=>{
      if(incoming.statusCode!==200){
        resolve({status:incoming.statusCode,headers:new Headers()});req.abort();return;
      }
      const fields={};
      for(const name of ['content-length','content-type','content-disposition','content-encoding']){
        const value=incoming.headers[name];if(value)fields[name]=Array.isArray(value)?value[0]:value;
      }
      try { resolve(new Response(Readable.toWeb(incoming),{status:200,headers:fields})); }
      catch { reject(Error('无法读取来源网盘的下载响应'));req.abort(); }
    });
    req.end();
  });
}

async function fetchDriveFile({ session, provider, url, referer, signal }) {
  let href = official(provider, url);
  const headers = { 'Accept-Encoding':'identity', 'Cache-Control':'no-store, no-cache' };
  if (referer) headers.Referer = official(provider,referer);
  for (let hop=0; hop<=5; hop++) {
    signal?.throwIfAborted();
    let response;
    if(process.versions.electron)response=await desktopStream(session,provider,href,headers,signal);
    else try {
      response=await session.fetch(href,{headers,redirect:'manual',credentials:'include',cache:'no-store',signal});
    } catch {
      signal?.throwIfAborted();
      throw new Error('下载连接失败，请检查网络或在来源网盘确认下载权限');
    }
    if (response.status === 200) return response;
    await response.body?.cancel().catch(()=>{});
    if ([301,302,303,307,308].includes(response.status)) {
      const next=response.headers.get('location');
      if (!next) break;
      href=official(provider,next,href);
      continue;
    }
    if (response.status === 429) throw Object.assign(new Error('来源网盘下载频率受限，请稍后重试'),{rateLimited:true});
    if ([401,403].includes(response.status)) throw new Error('来源网盘未授权下载，请在官网核对登录或下载权限');
    throw new Error(`来源网盘下载失败（HTTP ${response.status}）`);
  }
  throw new Error('来源网盘下载跳转异常，请重新获取分享链接');
}

module.exports={fetchDriveFile};
