'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { inspectWebProfile, createWebAccounts } = require('../electron/web-accounts.cjs');
const { cleanName, parseQuota } = require('../electron/providers/profile-utils.cjs');

function site(url, fields) {
  return {getURL:()=>url, executeJavaScript:async source=>vm.runInNewContext(source, {
    location:new URL(url), getComputedStyle:()=>({visibility:'visible'}),
    document:{querySelectorAll:selector=>Object.entries(fields).filter(([key])=>selector.includes(key)).map(([,text])=>({innerText:text,getClientRects:()=>[{}]}))},
  })};
}

test('read only visible profile widgets on the correct website; title or capacity alone is not a login',async()=>{
  for(const [provider,origin,username,avatar,quota,login] of [
    ['uc','https://drive.uc.cn/','.header-user-info .name','.header-user-info .avatar','ant-layout-sider','.login-container'],
    ['mobile','https://yun.139.com/w/','.user-name','.user-avatar','.space-info','.login-box'],
    ['xunlei','https://pan.xunlei.com/','.user-name','.user-avatar','.user-space','.login-panel'],
  ]){
    const fields={[username]:'资料号',[avatar]:'',[quota]:'1.5M/30G'};
    assert.deepEqual(await inspectWebProfile(provider,site(origin,fields)),{connection:'connected',name:'资料号',quota:{used:1.5*1024**2,total:30*1024**3}});
    assert.equal((await inspectWebProfile(provider,site('https://example.org/',fields))).connection,'unknown');
    assert.equal((await inspectWebProfile(provider,site(origin,{[quota]:'1M/30G'}))).connection,'unknown');
    assert.equal((await inspectWebProfile(provider,site(origin,{[login]:'登录'}))).connection,'login_required');
    assert.equal((await inspectWebProfile(provider,site(origin,{[username]:'立即登录',[avatar]:''}))).connection,'unknown');
  }
});

test('website profiles persist once per change; never assume a missing quota, keep per-site identity separate from native jobs',()=>{
  let data=[],published=0;
  const store={getSetting:()=>structuredClone(data),setSetting:(key,value)=>{assert.equal(key,'web-accounts');data=structuredClone(value);}};
  const start=()=>createWebAccounts({store,publish:()=>published++});
  let repo=start();
  repo.update('uc',{connection:'login_required'});
  repo.update('uc',{connection:'unknown'});
  assert.equal(repo.list().length,0);
  const profile={connection:'connected',name:'资料号',quota:{used:42,total:100}};
  repo.update('uc',profile);repo.update('uc',profile);
  assert.equal(published,1);
  repo=start();assert.equal(repo.get('uc').name,profile.name);
  repo.update('uc',{connection:'unknown'});
  assert.equal(repo.get('uc').connection,'connected');
  repo.update('uc',{connection:'login_required'});
  assert.equal(repo.get('uc').connection,'login_required');
  repo.update('uc',{connection:'connected',name:'新账号'});
  assert.equal(repo.get('uc').quota,undefined);
  repo.update('mobile',profile);
  assert.equal(repo.list().length,2);
  repo.remove('uc');repo=start();assert.equal(repo.get('uc'),null);assert.equal(repo.get('mobile').quota.used,42);
});

test('normalize short units, zero usage and mask phone numbers',()=>{
  assert.deepEqual(parseQuota('已用 128.5 GB / 3 TB'),{used:Math.round(128.5*1024**3),total:3*1024**4});
  assert.deepEqual(parseQuota('0 B / 1,024 GB'),{used:0,total:1024**4});
  assert.equal(parseQuota('剩余容量'),undefined);
  assert.equal(cleanName('130' + '0'.repeat(8)),'130****0000');
});
