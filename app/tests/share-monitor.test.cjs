'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createShareMonitor, INTERVAL_MS} = require('../electron/share-monitor.cjs');

function fixture() {
  const calls = [], saved = [];
  const a = {id:'a', remoteUserId:'owner', connection:'connected'};
  const b = {id:'b', remoteUserId:'another', connection:'connected'};
  const state = {now:0, busy:false, calls, saved, a, b, published:0, accounts:[a,b]};
  const config = {
    store:{
      listAccounts:()=>state.accounts,
      shareStatsTargets:id=>[{remoteShareId:'first',syncedAt:state.syncedAt},{remoteShareId:'second',syncedAt:state.syncedAt}],
      saveShareStats:(id,records)=>{saved.push({id,records});return records.length;},
    },
    now:()=>state.now,
    busy:()=>state.busy,
    read:async(account,ids)=>{
      calls.push([account.id,ids]);
      if (state.error) throw state.error;
      if (state.wait) await state.wait;
      return [{remoteShareId:'first',downloads:0},{remoteShareId:'foreign',saves:5}];
    },
    publish:()=>state.published++,
  };
  return Object.assign(state,createShareMonitor(config));
}

test('batch readings use owner IDs, skip foreign records, and respect 30-minute cadence', async()=>{
  const f=fixture();
  assert.equal(INTERVAL_MS,1800000);
  assert.deepEqual(await f.sync('a'),{updated:1,skipped:0,failed:0});
  assert.deepEqual(f.calls,[['a',['first','second']]]);
  assert.deepEqual(f.saved,[{id:'a',records:[{remoteShareId:'first',downloads:0}]}]);
  f.now+=INTERVAL_MS-1;
  assert.equal((await f.sync('a')).skipped,1);
  f.now++;await f.sync('a');
  assert.equal(f.calls.length,2);
  assert.equal(f.published,2);
});

test('recent persisted statistics, disconnected accounts, and busy queues do not cause background polling',async()=>{
  const f=fixture();f.syncedAt=new Date(0).toISOString();f.b.connection='login_required';
  assert.equal((await f.sync()).skipped,2);
  f.busy=true;f.now=INTERVAL_MS;
  assert.equal((await f.sync()).skipped,2);
  assert.equal(f.calls.length,0);
  f.busy=false;await f.sync(null,true);
  assert.equal((await f.sync(null,true)).skipped,2);
  f.now+=60000;await f.sync(null,true);
  assert.equal(f.calls.length,2);
});

test('a network failure leaves the last good record untouched, with no immediate retry',async()=>{
  const f=fixture();await f.sync('a');f.now=INTERVAL_MS;f.error=new Error('offline');
  assert.equal((await f.sync('a')).failed,1);
  await f.sync('a');assert.equal(f.calls.length,2);assert.equal(f.saved.length,1);
});

test('no overlapping requests or late results after account change or shutdown',async()=>{
  for(const stop of [true,false]){
    const f=fixture();let finish;f.wait=new Promise(resolve=>{finish=resolve;});
    const first=f.sync('a');assert.equal((await f.sync('a',true)).skipped,1);
    if(stop)f.stop();else f.accounts=[{...f.a,remoteUserId:'other'}];
    finish();await first;assert.equal(f.saved.length,0);
  }
});
