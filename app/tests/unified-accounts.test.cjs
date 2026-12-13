'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
fs.mkdirSync(path.resolve(__dirname,'../../tmp'),{recursive:true});
const {createStore}=require('../electron/store.cjs');
const {importSiteAccounts}=require('../electron/unified-accounts.cjs');

test('existing logged-in site profiles become native accounts at their original profile IDs, once',async t=>{
  const root=fs.mkdtempSync(path.resolve(__dirname,'../../tmp/unified-accounts-test-'));
  const store=await createStore({dbPath:path.join(root,'data/panel.sqlite')});
  t.after(()=>{store.close();fs.rmSync(root,{recursive:true,force:true});});
  const profiles=path.join(root,'profiles');
  const native=store.addAccount({provider:'baidu',name:'百度实际昵称'});
  const quota={used:123,total:1024,updatedAt:new Date().toISOString()};
  store.setSetting('web-accounts',[{id:'web-uc',provider:'uc',name:'UC实际昵称',connection:'connected',quota}]);
  for(const provider of ['uc','xunlei','mobile'])fs.mkdirSync(path.join(profiles,provider,`web-${provider}`),{recursive:true});
  const imported=importSiteAccounts(store,profiles);
  assert.deepEqual(imported.map(account=>account.id),['web-uc','web-xunlei','web-mobile']);
  const list=store.listAccounts();
  assert.equal(list.length,4);
  assert.deepEqual(store.listAccounts().find(account=>account.id===native.id),native);
  const uc=list.find(account=>account.provider==='uc');
  assert.equal(uc.name,'UC实际昵称');assert.equal(uc.connection,'unknown','Identity must be verified from the official session before claiming connected');
  assert.deepEqual(uc.quota,quota);
  assert.equal(importSiteAccounts(store,profiles).length,0);
  store.removeAccount('web-xunlei');
  importSiteAccounts(store,profiles);
  assert.equal(store.listAccounts().some(account=>account.id==='web-xunlei'),false,'Explicit logout must not be undone by an old profile directory');
});

test('a nonexistent profile never creates a claimed logged-in account',async t=>{
  const root=fs.mkdtempSync(path.resolve(__dirname,'../../tmp/unified-accounts-test-'));
  const store=await createStore({dbPath:path.join(root,'data/panel.sqlite')});
  t.after(()=>{store.close();fs.rmSync(root,{recursive:true,force:true});});
  store.setSetting('web-accounts',[{id:'web-mobile',provider:'mobile',name:'旧摘要',connection:'connected'}]);
  assert.deepEqual(importSiteAccounts(store,path.join(root,'profiles')),[]);
  assert.deepEqual(store.listAccounts(),[]);
});
