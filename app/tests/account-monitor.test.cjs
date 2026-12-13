'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createAccountMonitor,DEFAULT_INTERVAL_MS}=require('../electron/account-monitor.cjs');
const flush=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(patch={}){
 let time=0,id=0;const timers=new Map(),calls=[],errors=[];
 const state={accounts:[{id:'a',remoteUserId:'owner',connection:'connected'}],busy:false};
 const monitor=createAccountMonitor({getAccounts:()=>state.accounts,check:async account=>{calls.push(account.id);},canCheck:()=>!state.busy,onError:error=>errors.push(error),now:()=>time,random:()=>0.5,setTimer:(fn,delay)=>{const key=++id;timers.set(key,{fn,at:time+delay});return key;},clearTimer:key=>timers.delete(key),...patch});
 async function advance(ms){time+=ms;for(const [key,timer]of [...timers])if(timer.at<=time){timers.delete(key);timer.fn();}await flush();}
 return {monitor,state,timers,calls,errors,advance};
}

test('the monitor waits five minutes and does not poll on normal UI state changes',async()=>{
 const f=fixture();f.monitor.start();assert.equal(DEFAULT_INTERVAL_MS,300000);assert.equal(f.calls.length,0);
 await f.advance(299999);assert.equal(f.calls.length,0);
 await f.advance(1);assert.deepEqual(f.calls,['a']);
 await f.advance(299999);assert.equal(f.calls.length,1);
 await f.advance(1);assert.equal(f.calls.length,2);await f.monitor.stop();
});
test('recent explicit inspection postpones a background probe',async()=>{
 const f=fixture();f.monitor.start();await f.advance(240000);f.monitor.markChecked('a');
 await f.advance(60000);assert.equal(f.calls.length,0);
 await f.advance(240000);assert.deepEqual(f.calls,['a']);await f.monitor.stop();
});
test('busy uploads and login windows defer checking without a fast polling loop',async()=>{
 const f=fixture();f.state.busy=true;f.monitor.start();await f.advance(300000);
 assert.equal(f.calls.length,0);assert.equal(f.timers.size,1);
 f.state.busy=false;await f.advance(59999);assert.equal(f.calls.length,0);
 await f.advance(1);assert.deepEqual(f.calls,['a']);await f.monitor.stop();
});
test('expired and never-verified accounts are not repeatedly probed',async()=>{
 const f=fixture();f.state.accounts.push({id:'expired',remoteUserId:'expired-owner',connection:'login_required'},{id:'new',connection:'unknown'});
 f.monitor.start();await f.advance(300000);assert.deepEqual(f.calls,['a']);
 f.state.accounts[0].connection='login_required';await f.advance(600000);assert.deepEqual(f.calls,['a']);await f.monitor.stop();
});
test('background errors remain isolated and the next inspection is low frequency',async()=>{
 const error=new Error('Network offline');const f=fixture({check:async()=>{throw error;}});f.monitor.start();
 await f.advance(300000);assert.deepEqual(f.errors,[error]);assert.equal(f.state.accounts[0].connection,'connected');
 await f.advance(299999);assert.equal(f.errors.length,1);await f.advance(1);assert.equal(f.errors.length,2);await f.monitor.stop();
});
test('stopping waits for an active check and prevents later account or timer work',async()=>{
 let finish;const checked=[];const f=fixture({check:account=>{checked.push(account.id);return new Promise(resolve=>{finish=resolve;});}});
 f.state.accounts.push({id:'b',remoteUserId:'owner-b',connection:'connected'});f.monitor.start();await f.advance(300000);
 assert.deepEqual(checked,['a']);const stopped=f.monitor.stop();finish();await stopped;await f.advance(600000);
 assert.deepEqual(checked,['a']);assert.equal(f.timers.size,0);
});
test('monitor configuration refuses fast intervals',()=>{
 assert.throws(()=>createAccountMonitor({getAccounts:()=>[],check:async()=>{},intervalMs:1000}),/at least one minute/);
});
