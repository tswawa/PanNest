'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { formatShare } = require('./share-format.cjs');

const PROVIDERS = ['baidu', 'quark', 'uc', 'xunlei', 'mobile'];
const CONNECTIONS = ['unknown', 'connected', 'login_required', 'error'];
const JOB_STATUSES = ['queued', 'uploading', 'confirming', 'sharing', 'transferring', 'completed', 'failed', 'cancelled', 'interrupted'];
const ACTIVE_JOB_STATUSES_SQL = "('queued', 'uploading', 'confirming', 'sharing', 'transferring')";
const SHARE_STATUSES = ['active', 'expired', 'revoked', 'unknown'];
const RETIRED_SETTINGS_PREFIX = 'bot:';
const SCHEMA_VERSION = 4;
const ACCOUNT_COLUMNS = `
  id TEXT PRIMARY KEY NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('baidu', 'quark', 'uc', 'xunlei', 'mobile')),
  name TEXT NOT NULL,
  remote_user_id TEXT,
  quota_json TEXT,
  connection TEXT NOT NULL CHECK (connection IN ('unknown', 'connected', 'login_required', 'error')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (id, provider)
`;
const JOB_COLUMNS = `
  id TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  name TEXT NOT NULL,
  local_paths_json TEXT NOT NULL,
  target_json TEXT NOT NULL,
  options_json TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('upload', 'share', 'transfer')),
  status TEXT NOT NULL CHECK (status IN ('queued', 'uploading', 'confirming', 'sharing', 'transferring', 'completed', 'failed', 'cancelled', 'interrupted')),
  progress REAL NOT NULL CHECK (progress >= 0 AND progress <= 100),
  size REAL NOT NULL CHECK (size >= 0),
  transferred REAL NOT NULL CHECK (transferred >= 0),
  stage_message TEXT NOT NULL,
  error TEXT,
  remote_entry_json TEXT,
  share_id TEXT REFERENCES shares(id) ON DELETE SET NULL,
  card_id TEXT REFERENCES cards(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (account_id, provider) REFERENCES accounts(id, provider) ON DELETE CASCADE
`;
const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (${ACCOUNT_COLUMNS});
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  remote_id TEXT NOT NULL CHECK (length(remote_id) > 0),
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  UNIQUE (account_id, provider, remote_id),
  FOREIGN KEY (account_id, provider) REFERENCES accounts(id, provider) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS cards (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS shares (
  id TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  remote_id TEXT NOT NULL,
  remote_share_id TEXT NOT NULL CHECK (length(remote_share_id) > 0),
  task_id TEXT,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  url TEXT NOT NULL,
  code TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  checked_at TEXT,
  stats_json TEXT,
  status TEXT NOT NULL CHECK (status IN ('active', 'expired', 'revoked', 'unknown')),
  card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  UNIQUE (account_id, remote_share_id),
  FOREIGN KEY (account_id, provider, remote_id) REFERENCES files(account_id, provider, remote_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS jobs (${JOB_COLUMNS});
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY NOT NULL,
  value_json TEXT NOT NULL
);
`;
const INDEXES = `
CREATE INDEX IF NOT EXISTS accounts_provider_idx ON accounts(provider);
CREATE INDEX IF NOT EXISTS jobs_account_status_idx ON jobs(account_id, status, created_at);
CREATE INDEX IF NOT EXISTS jobs_status_idx ON jobs(status);
CREATE INDEX IF NOT EXISTS jobs_share_idx ON jobs(share_id);
CREATE INDEX IF NOT EXISTS jobs_card_idx ON jobs(card_id);
CREATE INDEX IF NOT EXISTS shares_card_idx ON shares(card_id, created_at);
CREATE INDEX IF NOT EXISTS shares_file_idx ON shares(account_id, provider, remote_id);
CREATE INDEX IF NOT EXISTS shares_status_expiry_idx ON shares(status, expires_at);
CREATE INDEX IF NOT EXISTS cards_updated_idx ON cards(updated_at);
`;

function text(value, field, allowEmpty = false) {
  if (typeof value !== 'string' || value.includes('\0') || (!allowEmpty && !value.trim())) {
    throw new TypeError(`${field} must be ${allowEmpty ? 'a' : 'a non-empty'} string.`);
  }
  return value;
}

function choice(value, allowed, field) {
  if (!allowed.includes(value)) throw new TypeError(`${field} is invalid.`);
  return value;
}

function timestamp(value, field) {
  text(value, field);
  if (!Number.isFinite(Date.parse(value))) throw new TypeError(`${field} must be a valid date string.`);
  return value;
}

function isoTimestamp(value, field) {
  timestamp(value, field);
  const match = /^((?:\d{4}|[+-]\d{6})-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  const date = match && new Date(`${match[1]}T00:00:00.000Z`);
  if (!date || !Number.isFinite(date.getTime()) || date.toISOString().split('T')[0] !== match[1]) {
    throw new TypeError(`${field} must be a valid ISO timestamp.`);
  }
  return value;
}

function number(value, field, max = Infinity) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) {
    throw new TypeError(`${field} must be a finite number between 0 and ${max}.`);
  }
  return value;
}

function object(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${field} must be an object.`);
  }
  return value;
}

function json(value, field) {
  let encoded;
  try {
    encoded = JSON.stringify(value, (_key, item) => {
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol' ||
          typeof item === 'bigint' || (typeof item === 'number' && !Number.isFinite(item))) {
        throw new TypeError('Not a JSON value');
      }
      return item;
    });
  } catch {
    throw new TypeError(`${field} must contain only JSON-serializable values.`);
  }
  if (encoded === undefined) throw new TypeError(`${field} must contain a JSON value.`);
  return encoded;
}

function readAccount(row) {
  return {
    id: row.id, provider: row.provider, name: row.name, connection: row.connection,
    createdAt: row.created_at, updatedAt: row.updated_at,
    ...(row.remote_user_id !== null ? { remoteUserId: row.remote_user_id } : {}),
    ...(row.quota_json !== null ? { quota: JSON.parse(row.quota_json) } : {}),
  };
}

function readShare(row) {
  return {
    id: row.id, accountId: row.account_id, provider: row.provider, remoteId: row.remote_id,
    remoteShareId: row.remote_share_id, name: row.name, path: row.path, url: row.url,
    code: row.code, createdAt: row.created_at, status: row.status, cardId: row.card_id,
    ...(row.task_id !== null ? { taskId: row.task_id } : {}),
    ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
    ...(row.checked_at !== null ? { checkedAt: row.checked_at } : {}),
    ...(row.stats_json ? { stats: JSON.parse(row.stats_json) } : {}),
  };
}

function readJob(row) {
  const { batchId, sourceProvider, sourceAccountId, ...options } = JSON.parse(row.options_json);
  return {
    id: row.id, accountId: row.account_id, provider: row.provider, name: row.name,
    localPaths: JSON.parse(row.local_paths_json), target: JSON.parse(row.target_json),
    options, kind: row.kind, status: row.status,
    progress: row.progress, size: row.size, transferred: row.transferred,
    stageMessage: row.stage_message, createdAt: row.created_at, updatedAt: row.updated_at,
    ...(batchId !== undefined ? { batchId } : {}),
    ...(sourceProvider ? {sourceProvider,sourceAccountId} : {}),
    ...(row.error !== null ? { error: row.error } : {}),
    ...(row.remote_entry_json !== null ? { remoteEntry: JSON.parse(row.remote_entry_json) } : {}),
    ...(row.share_id !== null ? { shareId: row.share_id } : {}),
    ...(row.card_id !== null ? { cardId: row.card_id } : {}),
  };
}

async function createStore({ dbPath, locateFile } = {}) {
  text(dbPath, 'dbPath');
  if (dbPath === ':memory:') throw new Error('dbPath must point to a persistent SQLite file.');
  if (locateFile !== undefined && typeof locateFile !== 'function') {
    throw new TypeError('locateFile must be a function.');
  }
  const filename = path.resolve(dbPath);
  const initSqlJs = require('sql.js');
  const SQL = await initSqlJs({
    locateFile: locateFile || ((file) => path.join(path.dirname(require.resolve('sql.js/dist/sql-wasm.wasm')), file)),
  });
  let persistedBytes = null;
  try {
    persistedBytes = fs.readFileSync(filename);
    if (persistedBytes.subarray(0, 16).toString('ascii') !== 'SQLite format 3\0') {
      throw new Error('The existing database is not a SQLite database.');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  let db = persistedBytes ? new SQL.Database(persistedBytes) : new SQL.Database();
  let closed = false;

  function assertOpen() {
    if (closed) throw new Error('Store is closed.');
  }

  function query(sql, params = []) {
    assertOpen();
    const statement = db.prepare(sql);
    try {
      statement.bind(params);
      const rows = [];
      while (statement.step()) rows.push(statement.getAsObject());
      return rows;
    } finally {
      statement.free();
    }
  }

  function one(sql, params = []) {
    return query(sql, params)[0] || null;
  }

  function persist() {
    // sql.js export reopens SQLite, so its connection-level pragmas must be restored.
    const bytes = db.export();
    db.run('PRAGMA foreign_keys = ON');
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    const temporary = path.join(path.dirname(filename), `.${path.basename(filename)}.${randomUUID()}.tmp`);
    let descriptor;
    try {
      descriptor = fs.openSync(temporary, 'wx', 0o600);
      fs.writeFileSync(descriptor, Buffer.from(bytes));
      fs.fsyncSync(descriptor);
      fs.closeSync(descriptor);
      descriptor = undefined;
      fs.renameSync(temporary, filename);
      persistedBytes = bytes;
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
      try {
        fs.unlinkSync(temporary);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }

  function mutate(operation) {
    assertOpen();
    db.run('BEGIN IMMEDIATE TRANSACTION');
    let result;
    try {
      result = operation();
      db.run('COMMIT');
    } catch (error) {
      db.run('ROLLBACK');
      throw error;
    }
    try {
      persist();
    } catch (error) {
      // Keep callers from observing a write that failed to reach the injected database path.
      try {
        db.close();
        db = persistedBytes ? new SQL.Database(persistedBytes) : new SQL.Database();
        db.run('PRAGMA foreign_keys = ON');
      } catch {
        closed = true;
      }
      throw new Error(`Unable to persist the SQLite database: ${error.message}`, { cause: error });
    }
    return result;
  }

  function requireAccount(id, provider) {
    text(id, 'accountId');
    const row = one('SELECT * FROM accounts WHERE id = ?', [id]);
    if (!row) throw new Error(`Account not found: ${id}`);
    if (provider !== undefined && row.provider !== provider) {
      throw new Error('Account provider does not match the record provider.');
    }
    return row;
  }

  function requireCard(id) {
    text(id, 'Card id');
    const row = one('SELECT * FROM cards WHERE id = ?', [id]);
    if (!row) throw new Error(`Card not found: ${id}`);
    return row;
  }

  function cleanOrphans() {
    db.run(`DELETE FROM cards WHERE NOT EXISTS (SELECT 1 FROM shares WHERE shares.card_id = cards.id)
      AND NOT EXISTS (
        SELECT 1 FROM jobs WHERE jobs.card_id = cards.id
          AND jobs.status IN ${ACTIVE_JOB_STATUSES_SQL}
      )`);
    db.run(`DELETE FROM files WHERE NOT EXISTS (
      SELECT 1 FROM shares WHERE shares.account_id = files.account_id
        AND shares.provider = files.provider AND shares.remote_id = files.remote_id
    )`);
  }

  function getSetting(key, fallback) {
    text(key, 'Setting key');
    if (key.startsWith(RETIRED_SETTINGS_PREFIX)) {
      assertOpen();
      return fallback;
    }
    const row = one('SELECT value_json FROM settings WHERE key = ?', [key]);
    return row ? JSON.parse(row.value_json) : fallback;
  }

  function writeSetting(key, value) {
    text(key, 'Setting key');
    if (key.startsWith(RETIRED_SETTINGS_PREFIX)) throw new TypeError('Setting key is reserved.');
    const encoded = json(value, 'Setting value');
    db.run(`INSERT INTO settings(key, value_json) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`, [key, encoded]);
  }

  function setSetting(key, value) {
    return mutate(() => writeSetting(key, value));
  }

  function listAccounts() {
    return query('SELECT * FROM accounts ORDER BY created_at, rowid').map(readAccount);
  }

  function addAccount(input) {
    object(input, 'Account');
    const id = input.id == null ? randomUUID() : text(input.id, 'Account id');
    const provider = choice(input.provider, PROVIDERS, 'Account provider');
    const name = text(input.name, 'Account name').trim();
    const now = new Date().toISOString();
    return mutate(() => {
      db.run(`INSERT INTO accounts(id, provider, name, connection, created_at, updated_at)
        VALUES (?, ?, ?, 'unknown', ?, ?)`, [id, provider, name, now, now]);
      return readAccount(requireAccount(id));
    });
  }

  function updateAccount(id, patch) {
    object(patch, 'Account patch');
    return mutate(() => {
      const current = requireAccount(id);
      for (const [key, stored] of [['id', current.id], ['provider', current.provider], ['createdAt', current.created_at]]) {
        if (patch[key] !== undefined && patch[key] !== stored) throw new Error(`Account ${key} cannot be changed.`);
      }
      const name = patch.name === undefined ? current.name : text(patch.name, 'Account name').trim();
      const connection = patch.connection === undefined ? current.connection : choice(patch.connection, CONNECTIONS, 'Account connection');
      let remoteUserId = current.remote_user_id;
      if (Object.hasOwn(patch, 'remoteUserId')) {
        remoteUserId = patch.remoteUserId == null ? null : text(patch.remoteUserId, 'Remote user id');
      }
      let quotaJson = current.quota_json;
      if (Object.hasOwn(patch, 'quota')) {
        quotaJson = null;
        if (patch.quota != null) {
          const quota = object(patch.quota, 'Account quota');
          quotaJson = json({
            used: number(quota.used, 'Account quota used'),
            total: number(quota.total, 'Account quota total'),
            updatedAt: isoTimestamp(quota.updatedAt, 'Account quota updatedAt'),
          }, 'Account quota');
        }
      }
      db.run('UPDATE accounts SET name = ?, connection = ?, remote_user_id = ?, quota_json = ?, updated_at = ? WHERE id = ?',
        [name, connection, remoteUserId, quotaJson, new Date().toISOString(), id]);
      return readAccount(requireAccount(id));
    });
  }

  function deleteJobSettings(where, params = []) {
    db.run(`WITH prefixes(prefix) AS (VALUES
        ('transfer-input:'), ('transfer-attempt:'), ('share-attempt:'), ('upload-attempt:')
      ) DELETE FROM settings WHERE key IN (
        SELECT prefix || id FROM jobs CROSS JOIN prefixes WHERE ${where}
      )`, params);
  }

  function removeAccount(id) {
    return mutate(() => {
      requireAccount(id);
      const cards = query('SELECT DISTINCT card_id FROM shares WHERE account_id = ?', [id]);
      deleteJobSettings('account_id = ?', [id]);
      db.run('DELETE FROM accounts WHERE id = ?', [id]);
      cleanOrphans();
      const now = new Date().toISOString();
      for (const card of cards) db.run('UPDATE cards SET updated_at = ? WHERE id = ?', [now, card.card_id]);
      if (getSetting('selectedAccountId', null) === id) {
        db.run("UPDATE settings SET value_json = 'null' WHERE key = 'selectedAccountId'");
      }
    });
  }

  function getJob(id) {
    text(id, 'Job id');
    const row = one('SELECT * FROM jobs WHERE id = ?', [id]);
    return row ? readJob(row) : null;
  }

  function listJobs() {
    return query('SELECT * FROM jobs ORDER BY created_at DESC, rowid DESC').map(readJob);
  }

  function nextQueuedJob(accountId) {
    text(accountId, 'Job accountId');
    const row = one(`SELECT * FROM jobs WHERE account_id = ? AND status = 'queued'
      ORDER BY created_at ASC, rowid ASC LIMIT 1`, [accountId]);
    return row ? readJob(row) : null;
  }

  function listTransferHistory() {
    return query(`SELECT j.id, j.account_id, j.provider, j.target_json, j.status,
        j.remote_entry_json IS NOT NULL AS has_remote_entry,
        json_extract(input.value_json, '$.url') AS url,
        json_extract(attempt.value_json, '$.phase') AS phase
      FROM jobs j
      JOIN settings input ON input.key = 'transfer-input:' || j.id
      LEFT JOIN settings attempt ON attempt.key = 'transfer-attempt:' || j.id
      WHERE j.kind = 'transfer' AND json_type(input.value_json, '$.url') = 'text'
      ORDER BY j.created_at DESC, j.rowid DESC`).map((row) => ({
      id: row.id, accountId: row.account_id, provider: row.provider,
      target: JSON.parse(row.target_json), status: row.status,
      hasRemoteEntry: Boolean(row.has_remote_entry), url: row.url,
      ...(typeof row.phase === 'string' ? { phase: row.phase } : {}),
    }));
  }

  function selectedJobs(ids) {
    if (!Array.isArray(ids)) throw new TypeError('请选择任务');
    return JSON.stringify([...new Set(ids.map(id => text(id, 'Job id')))]);
  }

  function stopJobs(ids) {
    const selected = selectedJobs(ids);
    return mutate(() => query(`UPDATE jobs SET status='cancelled', updated_at=?, stage_message=CASE
        WHEN status IN ('uploading','confirming','sharing') THEN '已停止后续处理，已提交的操作请在网盘核对'
        ELSE '已停止' END
      WHERE status IN ${ACTIVE_JOB_STATUSES_SQL} AND id IN (SELECT value FROM json_each(?))
      RETURNING id`, [new Date().toISOString(), selected]).map(row => row.id));
  }

  function clearFinishedJobs(ids) {
    const params = ids === undefined ? [] : [selectedJobs(ids)];
    return mutate(() => {
      const finished = ids === undefined ? "status IN ('completed', 'cancelled', 'failed')"
        : `status NOT IN ${ACTIVE_JOB_STATUSES_SQL} AND id IN (SELECT value FROM json_each(?))`;
      deleteJobSettings(finished, params);
      db.run(`DELETE FROM jobs WHERE ${finished}`, params);
      const removed = db.getRowsModified();
      cleanOrphans();
      return { removed };
    });
  }

  function saveJob(input) {
    return mutate(() => writeJob(input));
  }

  function saveJobs(jobs, settings = {}, cards = []) {
    if (!Array.isArray(jobs)) throw new TypeError('Jobs must be an array.');
    const prototype = Object.getPrototypeOf(object(settings, 'Settings'));
    if (prototype !== null && prototype !== Object.prototype) throw new TypeError('Settings must be a plain object.');
    return mutate(() => {
      for (const card of cards) insertCard(card.id, card.title, card.createdAt);
      const saved = Array.from(jobs, writeJob);
      for (const [key, value] of Object.entries(settings)) writeSetting(key, value);
      return saved;
    });
  }

  function writeJob(input) {
    object(input, 'Job');
    const id = input.id == null ? randomUUID() : text(input.id, 'Job id');
    const accountId = text(input.accountId, 'Job accountId');
    const provider = choice(input.provider, PROVIDERS, 'Job provider');
    const name = text(input.name, 'Job name');
    if (!Array.isArray(input.localPaths)) throw new TypeError('Job localPaths must be an array.');
    const localPaths = input.localPaths.map((item) => text(item, 'Local path'));
    const target = object(input.target, 'Job target');
    const savedTarget = { id: text(target.id, 'Directory id'), path: text(target.path, 'Directory path'), name: text(target.name, 'Directory name', true) };
    const options = object(input.options, 'Share options');
    const savedOptions = {
      passwordMode: choice(options.passwordMode, ['none', 'random', 'custom'], 'Password mode'),
      expireDays: number(options.expireDays, 'Share expireDays'),
      autoShare: options.autoShare,
    };
    if (!Number.isInteger(savedOptions.expireDays)) throw new TypeError('Share expireDays must be an integer.');
    if (typeof savedOptions.autoShare !== 'boolean') throw new TypeError('Share autoShare must be a boolean.');
    if (options.password !== undefined) savedOptions.password = text(options.password, 'Share password', true);
    if (options.conflictPolicy !== undefined) {
      savedOptions.conflictPolicy = choice(options.conflictPolicy, ['stop', 'skip', 'keep_both'], 'Job conflictPolicy');
    }
    if (options.batchFolderName !== undefined) {
      const batchFolderName = text(options.batchFolderName, 'Job batchFolderName');
      if (/[/\\\u0000-\u001f\u007f-\u009f]/u.test(batchFolderName)) {
        throw new TypeError('Job batchFolderName must not contain path separators or control characters.');
      }
      savedOptions.batchFolderName = batchFolderName;
    }
    if (savedOptions.passwordMode === 'custom' && !savedOptions.password) throw new Error('Custom password mode requires a password.');
    const kind = choice(input.kind, ['upload', 'share', 'transfer'], 'Job kind');
    if (input.sourceProvider != null) {
      savedOptions.sourceProvider = choice(input.sourceProvider,PROVIDERS,'Job source provider');
      savedOptions.sourceAccountId = text(input.sourceAccountId,'Job source account');
      if (kind!=='transfer' || provider===input.sourceProvider) throw new Error('跨网盘任务必须使用不同的网盘');
    }
    const status = choice(input.status, JOB_STATUSES, 'Job status');
    const progress = number(input.progress, 'Job progress', 100);
    const size = number(input.size, 'Job size');
    const transferred = number(input.transferred, 'Job transferred');
    const stageMessage = text(input.stageMessage, 'Job stageMessage', true);
    const error = input.error == null ? null : text(input.error, 'Job error', true);
    const shareId = input.shareId == null ? null : text(input.shareId, 'Job shareId');
    const cardId = input.cardId == null || input.cardId === '' ? null : text(input.cardId, 'Job cardId');
    let remoteEntryJson = null;
    if (input.remoteEntry != null) {
      const entry = object(input.remoteEntry, 'Remote entry');
      text(entry.id, 'Remote entry id');
      text(entry.parentId, 'Remote entry parentId');
      text(entry.name, 'Remote entry name');
      text(entry.path, 'Remote entry path');
      number(entry.size, 'Remote entry size');
      if (entry.accountId !== accountId || entry.provider !== provider) throw new Error('Remote entry account/provider does not match the job.');
      if (typeof entry.isDirectory !== 'boolean') throw new TypeError('Remote entry isDirectory must be a boolean.');
      const savedEntry = {
        id: entry.id, provider, accountId, parentId: entry.parentId, name: entry.name,
        path: entry.path, isDirectory: entry.isDirectory, size: entry.size,
      };
      if (entry.modifiedAt !== undefined) savedEntry.modifiedAt = timestamp(entry.modifiedAt, 'Remote entry modifiedAt');
      remoteEntryJson = json(savedEntry, 'Remote entry');
    }
    requireAccount(accountId, provider);
    if (cardId !== null) requireCard(cardId);
    const existing = one(`SELECT account_id, provider, kind, created_at, json_extract(options_json, '$.batchId') AS batch_id
      FROM jobs WHERE id = ?`, [id]);
    if (existing && (existing.account_id !== accountId || existing.provider !== provider || existing.kind !== kind)) {
      throw new Error('Job account, provider and kind cannot be changed.');
    }
    const batchId = input.batchId ?? existing?.batch_id;
    if (batchId != null) savedOptions.batchId = text(batchId, 'Job batchId');
    if (shareId) {
      const share = getShare(shareId);
      if (!share) throw new Error(`Share not found: ${shareId}`);
      if (share.accountId !== accountId || share.provider !== provider ||
          (input.remoteEntry && share.remoteId !== input.remoteEntry.id)) {
        throw new Error('Job share does not match its account, provider or remote entry.');
      }
    }
    const now = new Date().toISOString();
    const createdAt = existing ? existing.created_at : timestamp(input.createdAt ?? now, 'Job createdAt');
    const updatedAt = timestamp(input.updatedAt ?? now, 'Job updatedAt');
    db.run(`INSERT INTO jobs(id, account_id, provider, name, local_paths_json, target_json, options_json,
      kind, status, progress, size, transferred, stage_message, error, remote_entry_json, share_id, card_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, local_paths_json = excluded.local_paths_json,
      target_json = excluded.target_json, options_json = excluded.options_json, status = excluded.status,
      progress = excluded.progress, size = excluded.size, transferred = excluded.transferred,
      stage_message = excluded.stage_message, error = excluded.error, remote_entry_json = excluded.remote_entry_json,
      share_id = excluded.share_id, card_id = excluded.card_id, updated_at = excluded.updated_at`,
    [id, accountId, provider, name, json(localPaths, 'Local paths'), json(savedTarget, 'Target'), json(savedOptions, 'Options'),
      kind, status, progress, size, transferred, stageMessage, error, remoteEntryJson, shareId, cardId, createdAt, updatedAt]);
    return getJob(id);
  }

  function getShare(id) {
    text(id, 'Share id');
    const row = one('SELECT * FROM shares WHERE id = ?', [id]);
    return row ? readShare(row) : null;
  }

  function shareStatsTargets(accountId) {
    return query(`SELECT remote_share_id AS remoteShareId, json_extract(stats_json,'$.syncedAt') AS syncedAt
      FROM shares WHERE account_id = ? AND status IN ('active','unknown')`, [accountId]);
  }

  function saveShareStats(accountId, records, syncedAt = new Date().toISOString()) {
    if (!records.length) return 0;
    return mutate(() => {
      let changed = 0;
      // The same link may return only a subset of its counters on a later sync.
      const statement = db.prepare(`UPDATE shares SET stats_json = json_patch(COALESCE(stats_json, '{}'), ?)
        WHERE account_id = ? AND remote_share_id = ?`);
      try {
        for (const record of records) {
          const metrics = {};
          for (const field of ['downloads', 'saves', 'views']) {
            const n = record[field];
            if (Number.isSafeInteger(n) && n >= 0) metrics[field] = n;
          }
          if (!Object.keys(metrics).length) continue;
          statement.run([JSON.stringify({ ...metrics, syncedAt }), accountId, record.remoteShareId]);
          changed += db.getRowsModified();
        }
      } finally { statement.free(); }
      return changed;
    });
  }

  function updateShareStatus(id, status, checkedAt = new Date().toISOString()) {
    text(id, 'Share id');
    choice(status, SHARE_STATUSES, 'Share status');
    timestamp(checkedAt, 'Share checkedAt');
    return mutate(() => {
      if (!getShare(id)) throw new Error(`Share not found: ${id}`);
      db.run('UPDATE shares SET status = ?, checked_at = ? WHERE id = ?', [status, checkedAt, id]);
      return getShare(id);
    });
  }

  function getShares(ids) {
    if (!Array.isArray(ids)) throw new TypeError('Share ids must be an array.');
    assertOpen();
    return Array.from(ids, (id) => {
      const share = getShare(id);
      if (!share) throw new Error(`Share not found: ${id}`);
      return share;
    });
  }

  function saveShare(input) {
    object(input, 'Share');
    const accountId = text(input.accountId, 'Share accountId');
    const provider = choice(input.provider, PROVIDERS, 'Share provider');
    const remoteId = text(input.remoteId, 'Share remoteId');
    const remoteShareId = text(input.remoteShareId, 'Remote share id');
    const name = text(input.name, 'Share name');
    const remotePath = text(input.path, 'Share path');
    const url = text(input.url, 'Share URL');
    const code = input.code == null ? '' : text(input.code, 'Share code', true);
    // Validate destinations even for historical records, which must remain storable.
    formatShare({ provider, url, code });
    const status = choice(input.status ?? 'active', SHARE_STATUSES, 'Share status');
    const expiresAt = input.expiresAt == null ? null : timestamp(input.expiresAt, 'Share expiresAt');
    const taskId = input.taskId == null ? null : text(input.taskId, 'Remote share taskId');
    const requestedId = input.id == null ? null : text(input.id, 'Share id');
    const requestedCardId = input.cardId == null || input.cardId === '' ? null : text(input.cardId, 'Card id');
    return mutate(() => {
      requireAccount(accountId, provider);
      const byId = requestedId ? one('SELECT * FROM shares WHERE id = ?', [requestedId]) : null;
      const byRemote = one('SELECT * FROM shares WHERE account_id = ? AND remote_share_id = ?', [accountId, remoteShareId]);
      if (byId && byRemote && byId.id !== byRemote.id) throw new Error('Share id conflicts with an existing remote share.');
      const existing = byId || byRemote;
      if (existing && (existing.account_id !== accountId || existing.provider !== provider ||
          existing.remote_id !== remoteId || existing.remote_share_id !== remoteShareId)) {
        throw new Error('An existing share cannot be reassigned to another account, provider, file or remote share.');
      }
      const id = existing ? existing.id : requestedId || randomUUID();
      const cardId = requestedCardId || (existing ? existing.card_id : randomUUID());
      const now = new Date().toISOString();
      const createdAt = existing ? existing.created_at : timestamp(input.createdAt ?? now, 'Share createdAt');
      db.run(`INSERT INTO files(id, account_id, provider, remote_id, name, path) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, provider, remote_id) DO UPDATE SET name = excluded.name, path = excluded.path`,
      [randomUUID(), accountId, provider, remoteId, name, remotePath]);
      db.run('INSERT INTO cards(id, title, created_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING',
        [cardId, name, createdAt, now]);
      db.run(`INSERT INTO shares(id, account_id, provider, remote_id, remote_share_id, task_id, name, path,
        url, code, created_at, expires_at, status, card_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET task_id = excluded.task_id, name = excluded.name, path = excluded.path,
        url = excluded.url, code = excluded.code, expires_at = excluded.expires_at,
        status = excluded.status, card_id = excluded.card_id`,
      [id, accountId, provider, remoteId, remoteShareId, taskId, name, remotePath, url, code, createdAt, expiresAt, status, cardId]);
      db.run('UPDATE cards SET updated_at = ? WHERE id = ?', [now, cardId]);
      if (existing && existing.card_id !== cardId) {
        db.run('UPDATE cards SET updated_at = ? WHERE id = ?', [now, existing.card_id]);
        cleanOrphans();
      }
      return getShare(id);
    });
  }

  function insertCard(id, title, now) {
    db.run('INSERT INTO cards(id, title, created_at, updated_at) VALUES (?, ?, ?, ?)', [id, title, now, now]);
    return { id, title, createdAt: now, updatedAt: now, shares: [] };
  }

  function createCard({ id = randomUUID(), title } = {}) {
    text(id, 'Card id');
    const savedTitle = text(title, 'Card title').trim();
    if (savedTitle.length > 120) throw new TypeError('Card title must be at most 120 characters.');
    const now = new Date().toISOString();
    return mutate(() => insertCard(id, savedTitle, now));
  }

  function cardShares(id) {
    return query('SELECT * FROM shares WHERE card_id = ? ORDER BY created_at, rowid', [id]).map(readShare);
  }

  function listCards() {
    const sharesByCard = new Map();
    for (const row of query('SELECT * FROM shares ORDER BY created_at, rowid')) {
      if (!sharesByCard.has(row.card_id)) sharesByCard.set(row.card_id, []);
      sharesByCard.get(row.card_id).push(readShare(row));
    }
    return query('SELECT * FROM cards ORDER BY updated_at DESC, rowid DESC')
      .filter((row) => sharesByCard.has(row.id))
      .map((row) => ({
        id: row.id, title: row.title, createdAt: row.created_at, updatedAt: row.updated_at,
        shares: sharesByCard.get(row.id) || [],
      }));
  }

  function renameCard(id, title) {
    text(id, 'Card id');
    const savedTitle = text(title, 'Card title').trim();
    if (savedTitle.length > 120) throw new TypeError('Card title must be at most 120 characters.');
    return mutate(() => {
      const current = requireCard(id);
      const updatedAt = new Date().toISOString();
      db.run('UPDATE cards SET title = ?, updated_at = ? WHERE id = ?', [savedTitle, updatedAt, id]);
      return {
        id, title: savedTitle, createdAt: current.created_at, updatedAt,
        shares: cardShares(id),
      };
    });
  }

  function requireMovableCard(id) {
    const card = requireCard(id);
    if (one(`SELECT 1 FROM jobs WHERE status IN ${ACTIVE_JOB_STATUSES_SQL}
      AND (card_id = ? OR share_id IN (SELECT id FROM shares WHERE card_id = ?)) LIMIT 1`, [id, id])) {
      throw new Error('\u5361\u7247\u6709\u672a\u5b8c\u6210\u7684\u4efb\u52a1\uff0c\u8bf7\u7a0d\u540e\u91cd\u8bd5\u3002');
    }
    if (!one('SELECT 1 FROM shares WHERE card_id = ? LIMIT 1', [id])) throw new Error('Card has no shares.');
    return card;
  }

  function shareSelection(ids, minimum) {
    if (!Array.isArray(ids) || ids.length < minimum) throw new TypeError(`Select at least ${minimum} shares.`);
    const selected = new Set(Array.from(ids, (id) => text(id, 'Share id')));
    if (selected.size !== ids.length) throw new TypeError('Share ids must be distinct.');
    return selected;
  }

  function moveShare(shareId, cardId) {
    db.run('UPDATE shares SET card_id = ? WHERE id = ?', [cardId, shareId]);
    db.run('UPDATE jobs SET card_id = ? WHERE share_id = ?', [cardId, shareId]);
  }

  function finishSource(id, now, mergedInto) {
    if (one('SELECT 1 FROM shares WHERE card_id = ? LIMIT 1', [id])) {
      db.run('UPDATE cards SET updated_at = ? WHERE id = ?', [now, id]);
      return;
    }
    // A card-only job has a unique successor on merge, but not on a full split.
    if (mergedInto) db.run('UPDATE jobs SET card_id = ? WHERE card_id = ?', [mergedInto, id]);
    db.run('DELETE FROM cards WHERE id = ?', [id]);
  }

  function mergeCards(targetId, sourceId) {
    return mutate(() => {
      if (targetId === sourceId) throw new Error('Cannot merge a card with itself.');
      const target = requireMovableCard(targetId);
      requireMovableCard(sourceId);
      const card = insertCard(randomUUID(), target.title, new Date().toISOString());
      db.run('UPDATE shares SET card_id = ? WHERE card_id IN (?, ?)', [card.id, targetId, sourceId]);
      db.run(`UPDATE jobs SET card_id = ? WHERE card_id IN (?, ?)
        OR share_id IN (SELECT id FROM shares WHERE card_id = ?)`, [card.id, targetId, sourceId, card.id]);
      db.run('DELETE FROM cards WHERE id IN (?, ?)', [targetId, sourceId]);
      return { ...card, shares: cardShares(card.id) };
    });
  }

  function mergeShares(ids) {
    return mutate(() => {
      const shares = getShares([...shareSelection(ids, 2)]);
      const cardIds = new Set(shares.map((share) => share.cardId));
      if (cardIds.size < 2) throw new Error('Shares already belong to the same card.');
      const [target, ...sources] = Array.from(cardIds, requireMovableCard);
      const now = new Date().toISOString();
      for (const share of shares) {
        if (share.cardId !== target.id) moveShare(share.id, target.id);
      }
      for (const source of sources) finishSource(source.id, now, target.id);
      db.run('UPDATE cards SET updated_at = ? WHERE id = ?', [now, target.id]);
      return { id: target.id, title: target.title, createdAt: target.created_at, updatedAt: now, shares: cardShares(target.id) };
    });
  }

  function splitCard(cardId, shareIds) {
    return mutate(() => {
      requireMovableCard(cardId);
      let shares = cardShares(cardId);
      if (shares.length < 2) throw new Error('Card must contain at least two shares to split.');
      if (shareIds !== undefined) {
        const selected = shareSelection(shareIds, 1);
        shares = shares.filter((share) => selected.has(share.id));
        if (shares.length !== selected.size) throw new Error('Share does not belong to this card.');
      }
      const now = new Date().toISOString();
      const cards = shares.map((share) => {
        const card = insertCard(randomUUID(), share.name, now);
        moveShare(share.id, card.id);
        return { ...card, shares: [{ ...share, cardId: card.id }] };
      });
      finishSource(cardId, now);
      return cards;
    });
  }

  function removeCard(id) {
    text(id, 'Card id');
    return mutate(() => {
      requireCard(id);
      db.run('DELETE FROM cards WHERE id = ?', [id]);
      cleanOrphans();
    });
  }

  function close() {
    if (closed) return;
    db.close();
    closed = true;
  }

  try {
    db.run('PRAGMA foreign_keys = ON');
    const version = one('PRAGMA user_version').user_version;
    if (version > SCHEMA_VERSION) throw new Error('Database schema is newer than this application supports.');
    if (one('PRAGMA quick_check').quick_check !== 'ok') throw new Error('SQLite database integrity check failed.');
    // Rebuilding the accounts parent table must not cascade into files, shares or jobs.
    // SQLite only accepts this pragma outside a transaction; persist() restores it after commit.
    if (version < 4) db.run('PRAGMA foreign_keys = OFF');
    mutate(() => {
      const existingAccounts = one("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'accounts'");
      const existingJobs = one("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'jobs'");
      db.run(SCHEMA);
      if (!query('PRAGMA table_info(accounts)').some((column) => column.name === 'quota_json')) {
        db.run('ALTER TABLE accounts ADD COLUMN quota_json TEXT');
      }
      if (!query('PRAGMA table_info(shares)').some((column) => column.name === 'checked_at')) {
        db.run('ALTER TABLE shares ADD COLUMN checked_at TEXT');
      }
      if (!query('PRAGMA table_info(shares)').some((column) => column.name === 'stats_json')) {
        db.run('ALTER TABLE shares ADD COLUMN stats_json TEXT');
      }
      if (!query('PRAGMA table_info(jobs)').some((column) => column.name === 'card_id')) {
        db.run('ALTER TABLE jobs ADD COLUMN card_id TEXT REFERENCES cards(id) ON DELETE SET NULL');
      }
      if (version < 4 && existingAccounts) {
        const indexes = query("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'accounts' AND sql IS NOT NULL");
        db.run(`CREATE TABLE accounts_v4 (${ACCOUNT_COLUMNS})`);
        const columns = 'rowid, id, provider, name, remote_user_id, quota_json, connection, created_at, updated_at';
        db.run(`INSERT INTO accounts_v4 (${columns}) SELECT ${columns} FROM accounts ORDER BY rowid`);
        db.run('DROP TABLE accounts');
        db.run('ALTER TABLE accounts_v4 RENAME TO accounts');
        for (const index of indexes) db.run(index.sql);
      }
      if (version < 3 && existingJobs) {
        // SQLite cannot ALTER CHECK constraints; rebuild within the migration transaction.
        db.run(`CREATE TABLE jobs_v3 (${JOB_COLUMNS})`);
        const columns = `id, account_id, provider, name, local_paths_json, target_json, options_json,
          kind, status, progress, size, transferred, stage_message, error, remote_entry_json,
          share_id, card_id, created_at, updated_at`;
        db.run(`INSERT INTO jobs_v3 (${columns}) SELECT ${columns} FROM jobs ORDER BY rowid`);
        db.run('DROP TABLE jobs');
        db.run('ALTER TABLE jobs_v3 RENAME TO jobs');
      }
      db.run(INDEXES);
      db.run(`UPDATE jobs SET status = 'interrupted', stage_message = ?, error = ?, updated_at = ?
        WHERE status IN ('queued', 'uploading', 'confirming', 'sharing', 'transferring')`,
      ['Interrupted by application restart.', 'The previous run ended before this job completed.', new Date().toISOString()]);
      if (query('PRAGMA foreign_key_check').length) throw new Error('SQLite database has invalid local references.');
      db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    });
  } catch (error) {
    close();
    throw error;
  }

  return {
    listAccounts, addAccount, updateAccount, removeAccount,
    listJobs, saveJob, saveJobs, getJob, nextQueuedJob, listTransferHistory, stopJobs, clearFinishedJobs,
    listCards, createCard, saveShare, getShare, getShares, updateShareStatus, shareStatsTargets, saveShareStats, renameCard, mergeCards, mergeShares, splitCard, removeCard,
    getSetting, setSetting, close,
  };
}

module.exports = { createStore };
