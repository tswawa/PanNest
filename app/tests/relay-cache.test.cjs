'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const path=require('node:path'),fs=require('node:fs'),crypto=require('node:crypto');
const { createRelayCache,manifest }=require('../electron/relay-cache.cjs');
const {fetchDriveFile}=require('../electron/relay-fetch.cjs');
const data=Buffer.from('PanNest 跨盘中转\n');
function setup(t){
  fs.mkdirSync(path.resolve(__dirname,'../../tmp'),{recursive:true});
  const tmp=fs.mkdtempSync(path.resolve(__dirname,'../../tmp/relay-test-'));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true,maxRetries:4}));
  const root=path.join(tmp,'pannest-relay');
  const cache=createRelayCache(tmp);
  const signal=new AbortController().signal;
  const node={id:'123',name:'实测.txt',size:data.length,isDirectory:false,open:async()=>new Response(data)};
  return {cache,tmp,root,signal,node,run:(consume,props={})=>cache.use({signal,key:'demo',resolve:async()=>[node],...props},consume)};
}
test('a real TXT is streamed to an isolated directory, consumed, and deleted immediately',async t=>{
  const {run,root,node}=setup(t);let saved;
  const out=await run(async({entries,total,directory})=>{
    saved=path.join(directory,node.name);
    assert.equal(path.dirname(directory),root);assert.equal(total,data.length);
    assert.equal(entries[0].digest,crypto.createHash('sha256').update(data).digest('hex'));
    assert.equal(entries[0].open,undefined);
    return fs.readFileSync(saved);
  });
  assert.deepEqual(out,data);assert.equal(fs.existsSync(saved),false);assert.deepEqual(fs.readdirSync(root),[]);
});
test('nested files and empty folders stay within one staging root',async t=>{
  const {run,node}=setup(t);
  await run(async({directory})=>{
    assert.deepEqual(fs.readFileSync(path.join(directory,'子目录',node.name)),data);
    assert.deepEqual(fs.readdirSync(path.join(directory,'空目录')),[]);
  },{resolve:async()=>[{name:'子目录',id:'sub',isDirectory:true,children:[node]},{name:'空目录',id:'empty',isDirectory:true,children:[]}]});
});
test('untrusted remote names, duplicates, and ambiguous folders fail before disk writes',async t=>{
  const {node}=setup(t);
  for(const name of ['..','.', '../escape.txt', 'C:stream', 'x\x5cevil','..\x5cescape.txt', 'CON.txt', 'file.','name ','aux','NUL'])assert.throws(()=>manifest([{...node,name}], 'win32'),/文件名/,name);
  assert.throws(()=>manifest([node,{...node,id:'abc',name:'实测.TXT'}]),/同名/);
  assert.throws(()=>manifest([{...node,isDirectory:true}]),/结构/);
});
test('macOS staging keeps Finder names but refuses traversal and normalized collisions', t=>{
  const {node}=setup(t);
  for(const name of ['CON.txt','A?B.txt','摄影 · 夏季.txt'])assert.equal(manifest([{...node,name}], 'darwin').entries[0].name,name);
  for(const name of ['.','..','/abs.txt','../test.txt','..\\test.txt','x\0y'])assert.throws(()=>manifest([{...node,name}],'darwin'),/文件名/);
  assert.throws(()=>manifest([{...node,name:'Café.txt'},{...node,id:'other',name:'Cafe\u0301.txt'}],'darwin'),/同名/);
});
test('failed fetch, partial bytes, oversized data, a login page, and failed upload all destroy staged data',async t=>{
  const {run,root,node}=setup(t);
  for(const open of [async()=>{throw Error('offline')},async()=>new Response('a'),async()=>new Response(Buffer.alloc(data.length+1)),async()=>new Response(data,{headers:{'Content-Type':'text/html'}})]){
    let submitted=false;
    await assert.rejects(run(()=>{submitted=true},{resolve:async()=>[{...node,open}]}));
    assert.equal(submitted,false);assert.deepEqual(fs.readdirSync(root),[]);
  }
  await assert.rejects(run(()=>{throw Error('failed upload')}),/failed upload/);
  assert.deepEqual(fs.readdirSync(root),[]);
});
test('parallel destinations share one read, retain data until the last consumer and isolate cancellation',async t=>{
  const {run,root,node}=setup(t);
  const abort=new AbortController();let count=0,release;
  const waiting=new Promise(done=>{release=done;});
  const resolve=async()=>{count++;await waiting;return [node];};
  const cancelled=run(()=>assert.fail('cancelled consumer'),{signal:abort.signal,resolve});
  const second=run(({directory})=>fs.readFileSync(path.join(directory,node.name)),{resolve});
  abort.abort();await assert.rejects(cancelled,/取消/);release();assert.deepEqual(await second,data);
  assert.equal(count,1);assert.deepEqual(fs.readdirSync(root),[]);
});
test('abort of a pending body closes the partial local file and prevents delivery',async t=>{
  const {run,root,node}=setup(t);const abort=new AbortController();
  const body=new ReadableStream({start(controller){controller.enqueue(new Uint8Array([7]));}});
  await assert.rejects(run(()=>assert.fail('pending'),{signal:abort.signal,resolve:async()=>[{...node,open:async()=>new Response(body)}],progress:e=>{if(e.downloaded)abort.abort()}}));
  assert.deepEqual(fs.readdirSync(root),[]);
});
test('startup cleans only reserved transient folders, keeping user files and unrelated project tmp folders',async t=>{
  const {cache,root}=setup(t);
  const pending=path.join(root,'pn-'+crypto.randomUUID());fs.mkdirSync(pending,{recursive:true});
  fs.writeFileSync(path.join(pending,'partial.txt'),data);fs.mkdirSync(path.join(root,'pn-my-own'));
  fs.writeFileSync(path.join(root,'my-file.txt'),data);
  await cache.cleanStartup();assert.deepEqual(fs.readdirSync(root).sort(),['my-file.txt','pn-my-own']);
});
test('Mobile can read a regional EOS object only on the provider HTTPS origin',async()=>{
  const url='https://files.eos-wuxi-3.cmecloud.cn/example.txt';
  const session={fetch:async address=>{assert.equal(address,url);return new Response('text');}};
  assert.equal(await (await fetchDriveFile({session,provider:'mobile',url})).text(),'text');
  for(const bad of [url.replace('https:', 'http:'),url.replace('.cn/', '.cn.example.org/'),url.replace('eos-', 'other-')]){
    await assert.rejects(fetchDriveFile({session,provider:'mobile',url:bad}),/HTTPS/);
  }
  await assert.rejects(fetchDriveFile({session,provider:'xunlei',url}),/HTTPS/);
});
test('download transport checks every redirect before sending and never logs signed URLs',async()=>{
  let count=0;
  const session={fetch:async(url,opts)=>{
    count++;assert.equal(opts.redirect,'manual');assert.equal(opts.cache,'no-store');
    return new Response(null,{status:302,headers:{location:'https://evil.example/file?secret=private'}});
  }};
  for(const url of ['http://drive.uc.cn/a','https://drive.uc.cn.evil.example/a','https://127.0.0.1/a','file:///foo','https://name:pass@drive.uc.cn/a'])await assert.rejects(fetchDriveFile({provider:'uc',session,url}),/可信/);
  assert.equal(count,0);
  await assert.rejects(fetchDriveFile({provider:'uc',session,url:'https://drive.uc.cn/test'}),e=>!e.message.includes('private'));
  assert.equal(count,1);
});
