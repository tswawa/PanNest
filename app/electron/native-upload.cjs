const fs=require('node:fs');

async function installProgressObserver(webContents,jobId){
  await webContents.executeJavaScript(`(() => {
    const root=window;
    root.__dualDriveUpload={id:${JSON.stringify(jobId)},loaded:0,requests:0};
    if(root.__dualDriveUploadHook)return;
    root.__dualDriveUploadHook=true;
    const isUpload=(method,value)=>{
      try{
        const url=new URL(String(value),location.href);
        const storage=/(?:^|\\.)(?:pcs\\.baidu\\.com|baidupcs\\.com|aliyuncs\\.com|myqcloud\\.com|myhuaweicloud\\.com)$/.test(url.hostname);
        const provider=/(?:^|\\.)(?:baidu\\.com|quark\\.cn|uc\\.cn|myquark\\.cn|xunlei\\.com|139\\.com)$/.test(url.hostname);
        const loopback=['localhost','127.0.0.1','[::1]'].includes(url.hostname);
        return /^(POST|PUT)$/i.test(method)&&(storage||((provider||loopback)&&/upload|superfile|complete|part|precreate/i.test(url.pathname)));
      }catch{return false;}
    };
    const open=XMLHttpRequest.prototype.open;
    const send=XMLHttpRequest.prototype.send;
    const urls=new WeakMap();
    XMLHttpRequest.prototype.open=function(method,url,...rest){
      const result=open.call(this,method,url,...rest);
      urls.set(this,isUpload(method,url));return result;
    };
    XMLHttpRequest.prototype.send=function(body){
      const active=root.__dualDriveUpload;
      if(active&&urls.get(this)&&byteLength(body)>0){
        active.requests++;let last=0;
        const progress=event=>{if(root.__dualDriveUpload!==active)return;const delta=Math.max(0,event.loaded-last);last=event.loaded;active.loaded+=delta;};
        this.upload.addEventListener('progress',progress);
        this.addEventListener('loadend',()=>this.upload.removeEventListener('progress',progress),{once:true});
      }
      return send.call(this,body);
    };
    const byteLength=body=>{
      if(body instanceof Blob)return body.size;
      if(body instanceof ArrayBuffer||ArrayBuffer.isView(body))return body.byteLength;
      if(body instanceof FormData){
        let bytes=0;const encoder=new TextEncoder();
        // Count payload bytes without serializing or consuming the request body.
        for(const value of body.values())bytes+=value instanceof Blob?value.size:encoder.encode(value).byteLength;
        return bytes;
      }
      return 0;
    };
    const fetch=root.fetch;
    if(typeof fetch==='function')root.fetch=function(input,init){
      let active,bytes=0;
      try{
        active=root.__dualDriveUpload;
        const request=input instanceof Request;
        if(active&&isUpload(init?.method??(request?input.method:'GET'),request?input.url:input))bytes=byteLength(init?.body);
      }catch{}
      const result=fetch.apply(this,arguments);
      if(active&&bytes>0){
        try{
          active.requests++;
          void result.then(response=>{if(root.__dualDriveUpload===active&&response.ok)active.loaded+=bytes;},()=>{});
        }catch{}
      }
      return result;
    };
  })()`,true);
}
async function readProgress(webContents,jobId){
  try{return await webContents.executeJavaScript(`(() => {const v=window.__dualDriveUpload;return v&&v.id===${JSON.stringify(jobId)}?{loaded:Math.max(0,Number(v.loaded)||0),requests:Number(v.requests)||0}:null;})()`,false);}catch{return null;}
}
async function clearProgress(webContents,jobId){
  if(webContents.isDestroyed())return;
  try{await webContents.executeJavaScript(`if(window.__dualDriveUpload?.id===${JSON.stringify(jobId)})window.__dualDriveUpload=null`,false);}catch{}
}
async function startNativeUpload({webContents,selector,file,files,isDirectory,jobId,onSubmitting}){
  const targetFiles=files===undefined?[file]:Array.isArray(files)?[...files]:[];
  if(!targetFiles.length||!targetFiles.every(value=>typeof value==='string'&&value.length>0&&fs.existsSync(value)))throw new Error('本地文件已不存在，请重新选择');
  const inspector=webContents.debugger;
  if(!inspector.isAttached())throw new Error('网页连接尚未就绪，请刷新官网');
  const selectors=isDirectory?['input[type="file"][webkitdirectory]','input[type="file"][directory]']:[selector?`input[type="file"]:is(${selector}):not([webkitdirectory]):not([directory])`:null,'input[type="file"]:not([webkitdirectory]):not([directory])'];
  const find=async()=>{
    const doc=await inspector.sendCommand('DOM.getDocument',{depth:1});
    for(const candidate of selectors){if(!candidate)continue;try{const value=await inspector.sendCommand('DOM.querySelector',{nodeId:doc.root.nodeId,selector:candidate});if(value.nodeId)return {nodeId:value.nodeId};}catch{}}
    return null;
  };
  const submit=async(target)=>{
    await installProgressObserver(webContents,jobId);
    if(onSubmitting)await onSubmitting();
    await inspector.sendCommand('DOM.setFileInputFiles',{...target,files:targetFiles});
  };
  let target=await find();
  if(target)return submit(target);
  let chooser=null;
  const onMessage=(_event,method,params)=>{
    if(method==='Page.fileChooserOpened'&&params?.backendNodeId&&!chooser)chooser={backendNodeId:params.backendNodeId,mode:params.mode};
  };
  inspector.on('message',onMessage);
  try{
    await inspector.sendCommand('Page.enable').catch(()=>{});
    await inspector.sendCommand('Page.setInterceptFileChooserDialog',{enabled:true});
    await webContents.executeJavaScript(`(async () => {
      const label=${JSON.stringify(isDirectory?'上传文件夹':'上传文件')};
      const click=text=>{
        const item=[...document.querySelectorAll('button,[role="button"],[role="menuitem"],li,a,.ant-dropdown-menu-item,.el-dropdown-menu__item,.u-dropdown-menu__item')].find(element=>element.textContent?.trim()===text&&!element.disabled&&element.getAttribute('aria-disabled')!=='true'&&element.getClientRects().length);
        if(!item)return false;item.click();return true;
      };
      if(click(label))return;
      if(click('上传')){await new Promise(resolve=>setTimeout(resolve,300));click(label);}
    })()`,true).catch(()=>{});
    const deadline=Date.now()+1500;
    while(true){
      if(chooser){target={backendNodeId:chooser.backendNodeId};break;}
      target=await find();
      if(chooser){target={backendNodeId:chooser.backendNodeId};break;}
      if(target||Date.now()>=deadline)break;
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    if(!target)throw new Error(isDirectory?'当前网页尚未提供文件夹上传入口，请先打开“上传文件夹”操作':'未找到官网上传入口，请登录并进入文件目录');
    await submit(target);
  }finally{
    try{await inspector.sendCommand('Page.setInterceptFileChooserDialog',{enabled:false});}
    finally{inspector.removeListener('message',onMessage);}
  }
}
module.exports={startNativeUpload,readProgress,clearProgress};
