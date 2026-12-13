'use strict';

const DEFAULT_INTERVAL_MS=5*60*1000;
function createAccountMonitor({getAccounts,check,canCheck=()=>true,onError=()=>{},intervalMs=DEFAULT_INTERVAL_MS,now=Date.now,random=Math.random,setTimer=setTimeout,clearTimer=clearTimeout}){
  if(typeof getAccounts!=='function'||typeof check!=='function')throw new TypeError('Account monitor needs account and inspection callbacks.');
  if(!Number.isFinite(intervalMs)||intervalMs<60000)throw new RangeError('Account monitoring interval must be at least one minute.');
  const due=new Map();
  let running=false,timer=null,pending=null;
  const nextDelay=()=>Math.round(intervalMs*(0.9+Math.max(0,Math.min(1,random()))*0.2));
  function eligible(){
    const accounts=getAccounts();
    const ids=new Set(accounts.map(account=>account.id));
    for(const id of due.keys())if(!ids.has(id))due.delete(id);
    return accounts.filter(account=>account.remoteUserId&&account.connection!=='login_required');
  }
  function arm(){
    if(!running||pending)return;
    if(timer!==null)clearTimer(timer);
    const accounts=eligible(),time=now();
    for(const account of accounts)if(!due.has(account.id))due.set(account.id,time+nextDelay());
    const next=accounts.length?Math.min(...accounts.map(account=>due.get(account.id))):time+nextDelay();
    timer=setTimer(()=>{timer=null;void tick();},Math.max(1000,next-time));
    timer?.unref?.();
  }
  function markChecked(id){
    due.set(id,now()+nextDelay());
    arm();
  }
  async function tick(){
    if(!running||pending)return pending;
    pending=Promise.resolve().then(async()=>{
      const accounts=eligible();
      for(const account of accounts){
        if(!running)break;
        if((due.get(account.id)??Infinity)>now())continue;
        if(!canCheck(account)){due.set(account.id,now()+Math.min(intervalMs,60000));continue;}
        due.set(account.id,now()+nextDelay());
        try{await check(account);}catch(error){if(running){try{onError(error,account);}catch{}}}
      }
    });
    try{await pending;}finally{pending=null;arm();}
  }
  function start(){if(running)return;running=true;arm();}
  function stop(){running=false;if(timer!==null)clearTimer(timer);timer=null;return pending||Promise.resolve();}
  return {start,stop,markChecked};
}
module.exports={createAccountMonitor,DEFAULT_INTERVAL_MS};
