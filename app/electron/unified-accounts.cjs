'use strict';
const fs=require('node:fs');
const path=require('node:path');
const NAMES={uc:'UC网盘',xunlei:'迅雷云盘',mobile:'中国移动云盘'};

// Keep the original IDs: Chromium opens exactly the same profile and no session is copied.
function importSiteAccounts(store,profilesDir){
  const imported=new Set(store.getSetting('unified-site-profiles',[]));
  const summaries=store.getSetting('web-accounts',[]);
  const existing=new Set(store.listAccounts().map(account=>account.id));
  const added=[];
  for(const [provider,label] of Object.entries(NAMES)){
    const id=`web-${provider}`;
    if(imported.has(provider)||!fs.existsSync(path.join(profilesDir,provider,id)))continue;
    if(!existing.has(id)){
      const summary=summaries.find(item=>item.provider===provider);
      const account=store.addAccount({id,provider,name:summary?.name||label});
      if(summary?.quota)store.updateAccount(id,{quota:summary.quota});
      added.push(account);
    }
    imported.add(provider);
  }
  store.setSetting('unified-site-profiles',[...imported]);
  return added;
}
module.exports={importSiteAccounts};
