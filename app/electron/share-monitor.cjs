'use strict';

const INTERVAL_MS = 30 * 60 * 1000;
const MANUAL_GAP_MS = 60 * 1000;

// The existing idle-account check supplies the clock. Never visit public share URLs.
function createShareMonitor({ store, read, busy, publish, now = Date.now }) {
  const lastAttempt = new Map();
  const running = new Set();
  let stopped = false;

  async function sync(accountId, manual = false) {
    const result = { updated: 0, failed: 0, skipped: 0 };
    const accounts = store.listAccounts().filter(a => !accountId || a.id === accountId);
    for (const account of accounts) {
      if (stopped) break;
      const id = account.id;
      if (running.has(id) || account.connection !== 'connected' || !account.remoteUserId || busy(id)) {
        result.skipped++;
        continue;
      }
      const rows = store.shareStatsTargets(id);
      if (!rows.length) continue;
      const last = lastAttempt.get(id);
      const recent = rows.every(row => row.syncedAt && now() - Date.parse(row.syncedAt) < INTERVAL_MS);
      if ((last !== undefined && now() - last < (manual ? MANUAL_GAP_MS : INTERVAL_MS)) || (!manual && recent)) {
        result.skipped++;
        continue;
      }
      running.add(id);
      lastAttempt.set(id, now());
      try {
        const wanted = new Set(rows.map(row => row.remoteShareId));
        const stats = await read(account, [...wanted], manual);
        if (stopped) break;
        const owner = store.listAccounts().find(a => a.id === id);
        if (owner?.remoteUserId !== account.remoteUserId || owner.connection !== 'connected') {
          result.skipped++;
          continue;
        }
        const updated = store.saveShareStats(id, stats.filter(item => wanted.has(item.remoteShareId)), new Date(now()).toISOString());
        result.updated += updated;
        if (updated) publish();
      } catch (error) {
        result.failed++;
        if (error.rateLimited) break;
      } finally { running.delete(id); }
    }
    return result;
  }
  return { sync, stop() { stopped = true; } };
}

module.exports = { createShareMonitor, INTERVAL_MS };
