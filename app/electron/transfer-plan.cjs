'use strict';

const { transferKey } = require('./share-link-parser.cjs');

function destinationKey(accountId, provider, target, key) {
  // Baidu lists by path (including root aliases), Quark by directory fid.
  return JSON.stringify([accountId, provider === 'baidu' ? target.path : target.id, key]);
}

function isOutstanding(row) {
  return ['queued','transferring','uploading','confirming','sharing','interrupted'].includes(row.status) ||
    ['submitting','unknown'].includes(row.phase);
}

// Both dry-run and submit read the same current local history. No provider calls here.
function planTransfers(store, { links, targets, skipSaved = true, mode='same', sourceAccounts={} }, { assertDirectory, transferInput }) {
  if (!['same','cross'].includes(mode)) throw new Error('请选择单网盘或跨网盘转存');
  const cross = mode === 'cross';
  if (!Array.isArray(links) || links.length > 200) throw new Error('每批最多 200 条链接');
  if (!Array.isArray(targets) || targets.length > 10) throw new Error('每批最多选择 10 个目标账号');
  const accounts = new Map(store.listAccounts().map(account => [account.id, account]));
  const selected = new Map();
  for (const item of targets) {
    const account = accounts.get(item.accountId);
    if (!account || account.connection !== 'connected') throw new Error(`${account?.name || '目标账号'} 未连接，请先登录`);
    if (cross && !account.remoteUserId) throw new Error('目标账号身份未核实，请检查账号状态');
    if (cross && account.quota?.total>0 && account.quota.used>=account.quota.total) throw new Error(`${account.name} 空间已满，请更换目标账号`);
    if (selected.has(account.id)) throw new Error('同一账号只能指定一个目标目录');
    const target = assertDirectory(item.target);
    if (!target.id) throw new Error('请选择目标目录');
    selected.set(account.id, { account, target, options: item.options, count: 0 });
  }

  const history = new Set();
  for (const row of store.listTransferHistory()) {
    if (!selected.has(row.accountId)) continue;
    if (isOutstanding(row) || (skipSaved && (row.hasRemoteEntry || row.status === 'completed' || row.phase === 'ready'))) {
      history.add(destinationKey(row.accountId, row.provider, row.target, transferKey(row.url)));
    }
  }
  const sources = new Map();
  const byLink = new Map();
  const owned = new Set();
  for (const card of store.listCards()) {
    for (const share of card.shares) {
      const key = transferKey(share.url);
      sources.set(share.id, { share, key });
      if (key) byLink.set(key,share);
      owned.add(`${share.accountId}:${key}`);
    }
  }

  const items = [];
  let unmatched = 0, own = 0, duplicates = 0;
  for (const link of links) {
    const input = transferInput(link, { provider: link?.provider });
    const key = transferKey(input.url);
    if (!key) throw new Error('请检查分享链接');
    const source = sources.get(link.sourceShareId);
    if (link.sourceShareId && (!source || source.key !== key)) throw new Error('来源分享已变更，请重新选择');
    const ownShare=source?.share || (cross ? byLink.get(key) : null);
    if (ownShare && (['revoked','expired'].includes(ownShare.status) || Date.parse(ownShare.expiresAt) <= Date.now())) {
      throw new Error('来源分享已失效，请先重新分享');
    }
    if (cross) {
      const sourceId=ownShare?.accountId || sourceAccounts?.[link.provider];
      const choices=[...accounts.values()].filter(a=>a.provider===link.provider&&a.connection==='connected'&&a.remoteUserId);
      if (!sourceId && choices.length>1) throw new Error('请选择下载使用的来源账号');
      const from=sourceId?choices.find(a=>a.id===sourceId):choices[0];
      if (!from) { unmatched++;continue; }
      if (ownShare && input.code && ownShare.code && input.code!==ownShare.code) throw new Error('提取码与来源分享不一致');
      if (ownShare?.code) input.code=ownShare.code;
      input.relay={provider:from.provider,accountId:from.id,remoteUserId:from.remoteUserId,
        ...(ownShare?{shareId:ownShare.id,remoteId:ownShare.remoteId,remoteShareId:ownShare.remoteShareId}:{})};
    }
    let matched = false;
    for (const dest of selected.values()) {
      const { account, target } = dest;
      if (cross ? account.provider === link.provider : account.provider !== link.provider) continue;
      matched = true;
      if (owned.has(`${account.id}:${key}`)) { own++; continue; }
      const id = destinationKey(account.id, account.provider, target, key);
      if (history.has(id)) { duplicates++; continue; }
      history.add(id);
      dest.count++;
      items.push({ ...dest, input, name: ownShare?.name || link.name });
    }
    if (!matched) unmatched++;
  }
  const byAccount = [...selected].map(([accountId, dest]) => ({ accountId, count: dest.count }));
  return { items, preview: { total: items.length, skipped: own + duplicates, unmatched, own, duplicates, byAccount } };
}

module.exports = { planTransfers };
