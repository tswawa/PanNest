'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const initSqlJs = require('sql.js');
const { createStore } = require('../electron/store.cjs');
const { formatShare } = require('../electron/share-format.cjs');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE = '2025-01-01T00:00:00.000Z';

function removeTestDirectory(directory) {
  // Explicit unlink/rmdir avoids recursive rm leaving fixtures behind on Windows.
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const child = path.join(directory, entry.name);
    if (entry.isDirectory()) removeTestDirectory(child);
    else fs.unlinkSync(child);
  }
  fs.rmdirSync(directory);
}

async function fixture(t, prepare) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), '.store-test-'));
  const dbPath = path.join(directory, 'nested', 'workbench.sqlite');
  let store;
  t.after(() => {
    try {
      store?.close();
    } finally {
      removeTestDirectory(directory);
      assert.equal(fs.existsSync(directory), false, 'The test fixture must be removed after the test.');
    }
  });
  if (prepare) await prepare(dbPath);
  store = await createStore({ dbPath });
  return {
    dbPath,
    get store() { return store; },
    async reopen() {
      store.close();
      store = await createStore({ dbPath });
      return store;
    },
  };
}

function account(store, provider = 'baidu') {
  return store.addAccount({ provider, name: `Unit test ${provider}` });
}

function shareInput(owner, patch = {}) {
  return {
    accountId: owner.id, provider: owner.provider, remoteId: '900719925474099312345',
    remoteShareId: 'test-remote-share', name: 'unit-test-resource.zip', path: '/unit-test-resource.zip',
    url: owner.provider === 'baidu' ? 'https://pan.baidu.com/s/1UnitTest?pwd=a1b2#list/path=%2F' : 'https://pan.quark.cn/s/abcdef123456?pwd=a1b2#list',
    code: 'a1b2', createdAt: DATE, status: 'active', ...patch,
  };
}

function jobInput(owner, patch = {}) {
  return {
    id: randomUUID(), accountId: owner.id, provider: owner.provider, name: 'unit-test-resource.zip',
    localPaths: ['F:/unit-tests/not-a-real-upload.zip'],
    target: { id: owner.provider === 'baidu' ? 'root' : '0', path: '/', name: '/' },
    options: { passwordMode: 'random', expireDays: 7, autoShare: true },
    kind: 'upload', status: 'queued', progress: 23, size: 100, transferred: 23,
    stageMessage: 'Unit test queued', createdAt: DATE, updatedAt: DATE, ...patch,
  };
}

async function inspectDatabase(dbPath) {
  const SQL = await initSqlJs({ locateFile: (file) => path.join(path.dirname(require.resolve('sql.js/dist/sql-wasm.wasm')), file) });
  return new SQL.Database(fs.readFileSync(dbPath));
}

function scalar(db, sql) {
  return db.exec(sql)[0]?.values[0]?.[0];
}

function assertNoChatSchema(db) {
  assert.deepEqual(db.exec("SELECT name FROM sqlite_master WHERE name GLOB 'bot_*'"), []);
}

function databaseRows(db, sql) {
  const result = db.exec(sql)[0];
  return result ? result.values.map((values) => Object.fromEntries(result.columns.map((column, i) => [column, values[i]]))) : [];
}

function databaseSnapshot(db) {
  const tables = ['accounts', 'files', 'shares', 'jobs', 'cards', 'settings', 'bot_sessions', 'bot_messages'];
  return {
    rows: Object.fromEntries(tables.map((table) => [table, databaseRows(db, `SELECT rowid AS stored_rowid, * FROM ${table} ORDER BY rowid`)])),
    foreignKeys: Object.fromEntries(tables.map((table) => [table, databaseRows(db, `PRAGMA foreign_key_list(${table})`)])),
    indexes: databaseRows(db, "SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' ORDER BY name"),
  };
}

async function createLegacyDatabase(dbPath, version = 1) {
  const SQL = await initSqlJs({ locateFile: (file) => path.join(path.dirname(require.resolve('sql.js/dist/sql-wasm.wasm')), file) });
  const db = new SQL.Database();
  const owner = {
    id: 'legacy-account', provider: 'baidu', name: 'Legacy account', connection: 'connected',
    remoteUserId: '12345678901234567890', createdAt: DATE, updatedAt: DATE,
  };
  const share = {
    ...shareInput(owner, { taskId: 'legacy-task', expiresAt: '2999-01-01T00:00:00.000Z' }),
    id: 'legacy-share', cardId: 'legacy-card',
  };
  const card = { id: share.cardId, title: 'Legacy resource', createdAt: DATE, updatedAt: DATE, shares: [share] };
  const remoteEntry = {
    id: share.remoteId, provider: owner.provider, accountId: owner.id, parentId: 'root',
    name: share.name, path: share.path, isDirectory: false, size: 100, modifiedAt: DATE,
  };
  const jobs = [
    jobInput(owner, {
      id: 'legacy-finished', kind: 'share', status: 'completed', progress: 100, transferred: 100,
      remoteEntry, shareId: share.id,
      options: { passwordMode: 'custom', password: 'a1b2', expireDays: 0, autoShare: true },
    }),
    jobInput(owner, { id: 'legacy-uploading', status: 'uploading', error: 'Legacy retry detail' }),
  ];
  const preferences = { enabled: true, nested: ['legacy', null, 42] };
  try {
    // An independent v1 schema ensures the migration never relies on v2 table creation.
    db.run(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE accounts (
        id TEXT PRIMARY KEY NOT NULL,
        provider TEXT NOT NULL CHECK (provider IN ('baidu', 'quark')),
        name TEXT NOT NULL, remote_user_id TEXT,
        connection TEXT NOT NULL CHECK (connection IN ('unknown', 'connected', 'login_required', 'error')),
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        UNIQUE (id, provider)
      );
      CREATE TABLE files (
        id TEXT PRIMARY KEY NOT NULL, account_id TEXT NOT NULL, provider TEXT NOT NULL,
        remote_id TEXT NOT NULL CHECK (length(remote_id) > 0), name TEXT NOT NULL, path TEXT NOT NULL,
        UNIQUE (account_id, provider, remote_id),
        FOREIGN KEY (account_id, provider) REFERENCES accounts(id, provider) ON DELETE CASCADE
      );
      CREATE TABLE cards (
        id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE shares (
        id TEXT PRIMARY KEY NOT NULL, account_id TEXT NOT NULL, provider TEXT NOT NULL, remote_id TEXT NOT NULL,
        remote_share_id TEXT NOT NULL CHECK (length(remote_share_id) > 0), task_id TEXT,
        name TEXT NOT NULL, path TEXT NOT NULL, url TEXT NOT NULL, code TEXT NOT NULL,
        created_at TEXT NOT NULL, expires_at TEXT,
        status TEXT NOT NULL CHECK (status IN ('active', 'expired', 'revoked', 'unknown')),
        card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        UNIQUE (account_id, remote_share_id),
        FOREIGN KEY (account_id, provider, remote_id) REFERENCES files(account_id, provider, remote_id) ON DELETE CASCADE
      );
      CREATE TABLE jobs (
        id TEXT PRIMARY KEY NOT NULL, account_id TEXT NOT NULL, provider TEXT NOT NULL, name TEXT NOT NULL,
        local_paths_json TEXT NOT NULL, target_json TEXT NOT NULL, options_json TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('upload', 'share'${version >= 3 ? ", 'transfer'" : ''})),
        status TEXT NOT NULL CHECK (status IN ('queued', 'uploading', 'confirming', 'sharing'${version >= 3 ? ", 'transferring'" : ''}, 'completed', 'failed', 'cancelled', 'interrupted')),
        progress REAL NOT NULL CHECK (progress >= 0 AND progress <= 100),
        size REAL NOT NULL CHECK (size >= 0), transferred REAL NOT NULL CHECK (transferred >= 0),
        stage_message TEXT NOT NULL, error TEXT, remote_entry_json TEXT,
        share_id TEXT REFERENCES shares(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        FOREIGN KEY (account_id, provider) REFERENCES accounts(id, provider) ON DELETE CASCADE
      );
      CREATE TABLE settings (key TEXT PRIMARY KEY NOT NULL, value_json TEXT NOT NULL);
      CREATE INDEX accounts_provider_idx ON accounts(provider);
      CREATE INDEX jobs_account_status_idx ON jobs(account_id, status, created_at);
      CREATE INDEX jobs_status_idx ON jobs(status);
      CREATE INDEX jobs_share_idx ON jobs(share_id);
      CREATE INDEX shares_card_idx ON shares(card_id, created_at);
      CREATE INDEX shares_file_idx ON shares(account_id, provider, remote_id);
      CREATE INDEX shares_status_expiry_idx ON shares(status, expires_at);
      CREATE INDEX cards_updated_idx ON cards(updated_at);
      PRAGMA user_version = 1;
    `);
    db.run('INSERT INTO accounts VALUES (?, ?, ?, ?, ?, ?, ?)',
      [owner.id, owner.provider, owner.name, owner.remoteUserId, owner.connection, owner.createdAt, owner.updatedAt]);
    db.run('INSERT INTO files VALUES (?, ?, ?, ?, ?, ?)',
      ['legacy-file', owner.id, owner.provider, share.remoteId, share.name, share.path]);
    db.run('INSERT INTO cards VALUES (?, ?, ?, ?)', [card.id, card.title, card.createdAt, card.updatedAt]);
    db.run('INSERT INTO shares VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [share.id, share.accountId, share.provider, share.remoteId, share.remoteShareId, share.taskId,
        share.name, share.path, share.url, share.code, share.createdAt, share.expiresAt, share.status, share.cardId]);
    for (const job of jobs) {
      db.run('INSERT INTO jobs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [job.id, job.accountId, job.provider, job.name, JSON.stringify(job.localPaths), JSON.stringify(job.target),
          JSON.stringify(job.options), job.kind, job.status, job.progress, job.size, job.transferred, job.stageMessage,
          job.error ?? null, job.remoteEntry ? JSON.stringify(job.remoteEntry) : null, job.shareId ?? null,
          job.createdAt, job.updatedAt]);
    }
    db.run('INSERT INTO settings VALUES (?, ?)', ['preferences', JSON.stringify(preferences)]);
    db.run('INSERT INTO settings VALUES (?, ?)', ['selectedAccountId', JSON.stringify(owner.id)]);
    assert.equal(scalar(db, 'PRAGMA user_version'), 1);
    assert.equal(scalar(db, "SELECT count(*) FROM pragma_table_info('jobs') WHERE name = 'card_id'"), 0);
    if (version >= 2) {
      db.run('ALTER TABLE jobs ADD COLUMN card_id TEXT REFERENCES cards(id) ON DELETE SET NULL');
      db.run('CREATE INDEX jobs_card_idx ON jobs(card_id)');
      db.run('UPDATE jobs SET card_id = ?', [card.id]);
      db.run('PRAGMA user_version = 2');
      for (const job of jobs) job.cardId = card.id;
    }
    if (version === 3) {
      // Define the released v3 additions independently of the production schema.
      db.run(`
        ALTER TABLE accounts ADD COLUMN quota_json TEXT;
        ALTER TABLE shares ADD COLUMN checked_at TEXT;
        ALTER TABLE shares ADD COLUMN stats_json TEXT;
        CREATE TABLE bot_sessions (
          id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE bot_messages (
          id TEXT PRIMARY KEY NOT NULL,
          session_id TEXT NOT NULL REFERENCES bot_sessions(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
          text TEXT NOT NULL, reasoning TEXT, activity_json TEXT, card_json TEXT, error TEXT,
          state TEXT NOT NULL CHECK (state IN ('done', 'streaming', 'error', 'stopped')),
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE INDEX bot_messages_session_created_idx ON bot_messages(session_id, created_at);
        PRAGMA user_version = 3;
      `);
    }
    assert.equal(scalar(db, 'PRAGMA user_version'), version);
    assert.deepEqual(db.exec('PRAGMA foreign_key_check'), []);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.writeFileSync(dbPath, Buffer.from(db.export()));
  } finally {
    db.close();
  }
  return { owner, share, card, jobs, preferences };
}

test('migrates a populated v1 SQLite database atomically to v4 without losing legacy data', async (t) => {
  let legacy;
  const state = await fixture(t, async (dbPath) => {
    legacy = await createLegacyDatabase(dbPath);
    const bytes = fs.readFileSync(dbPath);
    const rename = fs.renameSync;
    fs.renameSync = () => { throw Object.assign(new Error('Unit test migration write denied'), { code: 'EACCES' }); };
    try {
      await assert.rejects(createStore({ dbPath }), /Unable to persist.*migration write denied/);
    } finally {
      fs.renameSync = rename;
    }
    assert.deepEqual(fs.readFileSync(dbPath), bytes);
    assert.deepEqual(fs.readdirSync(path.dirname(dbPath)), ['workbench.sqlite']);
    const db = await inspectDatabase(dbPath);
    try {
      assert.equal(scalar(db, 'PRAGMA user_version'), 1);
      assert.equal(scalar(db, "SELECT count(*) FROM pragma_table_info('accounts') WHERE name = 'quota_json'"), 0);
      assert.equal(scalar(db, "SELECT count(*) FROM pragma_table_info('shares') WHERE name = 'checked_at'"), 0);
      assert.equal(scalar(db, "SELECT count(*) FROM sqlite_master WHERE name IN ('bot_sessions', 'bot_messages', 'jobs_v3')"), 0);
      assert.equal(scalar(db, "SELECT count(*) FROM pragma_table_info('jobs') WHERE name = 'card_id'"), 0);
      assert.equal(scalar(db, 'SELECT count(*) FROM jobs'), 2);
    } finally {
      db.close();
    }
  });
  assert.deepEqual(state.store.listAccounts(), [legacy.owner]);
  assert.deepEqual(state.store.getShare(legacy.share.id), legacy.share);
  assert.deepEqual(state.store.listCards(), [legacy.card]);
  assert.deepEqual(state.store.getSetting('preferences'), legacy.preferences);
  assert.equal(state.store.getSetting('selectedAccountId'), legacy.owner.id);
  assert.deepEqual(state.store.getJob(legacy.jobs[0].id), legacy.jobs[0]);
  const interrupted = state.store.getJob(legacy.jobs[1].id);
  assert.deepEqual(interrupted, {
    ...legacy.jobs[1], status: 'interrupted', stageMessage: 'Interrupted by application restart.',
    error: 'The previous run ended before this job completed.', updatedAt: interrupted.updatedAt,
  });
  assert.ok(Date.parse(interrupted.updatedAt) > Date.parse(DATE));
  for (const job of state.store.listJobs()) assert.equal(Object.hasOwn(job, 'cardId'), false);
  const db = await inspectDatabase(state.dbPath);
  try {
    assert.equal(scalar(db, 'PRAGMA user_version'), 4);
    assert.equal(scalar(db, 'PRAGMA integrity_check'), 'ok');
    assert.equal(scalar(db, "SELECT count(*) FROM pragma_table_info('accounts') WHERE name = 'quota_json'"), 1);
    assert.equal(scalar(db, "SELECT count(*) FROM pragma_table_info('shares') WHERE name = 'checked_at'"), 1);
    assertNoChatSchema(db);
    assert.equal(scalar(db, "SELECT count(*) FROM pragma_table_info('jobs') WHERE name = 'card_id'"), 1);
    assert.equal(scalar(db, "SELECT count(*) FROM pragma_index_info('jobs_card_idx') WHERE name = 'card_id'"), 1);
    assert.equal(scalar(db, 'SELECT id FROM files'), 'legacy-file');
    assert.equal(scalar(db, 'SELECT remote_id FROM files'), legacy.share.remoteId);
    assert.equal(scalar(db, 'SELECT count(*) FROM jobs WHERE card_id IS NULL'), 2);
    db.run('PRAGMA foreign_keys = ON');
    assert.throws(() => db.run("UPDATE jobs SET card_id = 'missing'"), /FOREIGN KEY/);
    db.run('UPDATE jobs SET card_id = ?', [legacy.card.id]);
    db.run('DELETE FROM cards WHERE id = ?', [legacy.card.id]);
    assert.equal(scalar(db, 'SELECT count(*) FROM jobs WHERE card_id IS NULL'), 2);
    assert.equal(scalar(db, 'SELECT count(*) FROM jobs'), 2);
    assert.equal(scalar(db, 'SELECT count(*) FROM shares'), 0);
    assert.deepEqual(db.exec('PRAGMA foreign_key_check'), []);
  } finally {
    db.close();
  }
  const updated = state.store.saveJob({
    ...legacy.jobs[0], cardId: legacy.card.id,
    options: { ...legacy.jobs[0].options, conflictPolicy: 'keep_both', batchFolderName: 'Migrated batch' },
  });
  const renamed = state.store.renameCard(legacy.card.id, 'Migrated resource');
  await state.reopen();
  assert.deepEqual(state.store.getJob(updated.id), updated);
  assert.deepEqual(state.store.getJob(interrupted.id), interrupted);
  assert.deepEqual(state.store.listCards(), [renamed]);
  assert.deepEqual(state.store.listAccounts(), [legacy.owner]);
  assert.deepEqual(state.store.getSetting('preferences'), legacy.preferences);
  const migratedJobs = state.store.listJobs();
  await state.reopen();
  assert.deepEqual(state.store.listJobs(), migratedJobs);
  assert.deepEqual(state.store.listCards(), [renamed]);
});

test('upgrades populated v3 accounts without cascading or changing stored relations, metadata, rowids or indexes', async (t) => {
  let before;
  const state = await fixture(t, async (dbPath) => {
    const legacy = await createLegacyDatabase(dbPath, 3);
    const db = await inspectDatabase(dbPath);
    try {
      db.run('PRAGMA foreign_keys = ON');
      db.run('UPDATE accounts SET rowid = 42, quota_json = ?', [JSON.stringify({ used: 0, total: 1024, updatedAt: DATE })]);
      db.run(`INSERT INTO accounts(rowid, id, provider, name, remote_user_id, connection, created_at, updated_at, quota_json)
        SELECT 7, 'legacy-quark', 'quark', 'Legacy Quark', remote_user_id, connection, created_at, updated_at, quota_json FROM accounts`);
      db.run('UPDATE shares SET checked_at = ?, stats_json = ?', [DATE, JSON.stringify({ downloads: 0, saves: 4, syncedAt: DATE })]);
      db.run(`INSERT INTO files(id, account_id, provider, remote_id, name, path)
        SELECT 'quark-file', 'legacy-quark', 'quark', remote_id, name, path FROM files`);
      db.run(`INSERT INTO shares(id, account_id, provider, remote_id, remote_share_id, task_id, name, path,
          url, code, created_at, expires_at, status, card_id, checked_at, stats_json)
        SELECT 'quark-share', 'legacy-quark', 'quark', remote_id, remote_share_id, task_id, name, path,
          'https://pan.quark.cn/s/legacy', code, created_at, expires_at, 'unknown', card_id, checked_at, stats_json FROM shares`);
      const remoteEntry = { ...legacy.jobs[0].remoteEntry, accountId: 'legacy-quark', provider: 'quark', parentId: '0' };
      db.run(`INSERT INTO jobs(id, account_id, provider, name, local_paths_json, target_json, options_json,
          kind, status, progress, size, transferred, stage_message, error, remote_entry_json, share_id, card_id, created_at, updated_at)
        SELECT 'legacy-transfer', 'legacy-quark', 'quark', name, '[]', ?, ?,
          'transfer', status, progress, size, transferred, stage_message, error, ?, 'quark-share', card_id, created_at, updated_at
        FROM jobs WHERE id = 'legacy-finished'`, [JSON.stringify({ id: '0', path: '/', name: '/' }),
        JSON.stringify({ ...legacy.jobs[0].options, batchId: 'legacy-batch', conflictPolicy: 'keep_both' }), JSON.stringify(remoteEntry)]);
      db.run('INSERT INTO cards VALUES (?, ?, ?, ?)', ['empty-card', 'Reserved placeholder', DATE, DATE]);
      db.run('INSERT INTO bot_sessions VALUES (?, ?, ?, ?)', ['legacy-session', 'Saved conversation', DATE, DATE]);
      db.run('INSERT INTO bot_sessions VALUES (?, ?, ?, ?)', ['empty-session', 'Empty conversation', DATE, DATE]);
      db.run(`INSERT INTO bot_messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ['legacy-message', 'legacy-session', 'assistant', 'Saved text', 'Saved reasoning',
          JSON.stringify([{ id: 'activity', status: 'done' }]), JSON.stringify({ type: 'shares', shares: [legacy.share.id] }),
          'Saved detail', 'stopped', DATE, DATE]);
      db.run(`INSERT INTO bot_messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ['legacy-user-message', 'legacy-session', 'user', 'Question', null, null, null, null, 'done', DATE, DATE]);
      db.run('INSERT INTO settings VALUES (?, ?)', ['bot:settings', JSON.stringify({ model: { apiKey: 'fixture-only' } })]);
      db.run('INSERT INTO settings VALUES (?, ?)', ['bot:activeSessionId', JSON.stringify('legacy-session')]);
      db.run('INSERT INTO settings VALUES (?, ?)', ['web-accounts', JSON.stringify([
        { id: 'web-uc', provider: 'uc', name: 'Saved UC' },
        { id: 'web-xunlei', provider: 'xunlei', name: 'Saved Xunlei' },
        { id: 'web-mobile', provider: 'mobile', name: 'Saved Mobile' },
      ])]);
      db.run('INSERT INTO settings VALUES (?, ?)', ['transfer-attempt:legacy-transfer', JSON.stringify({ phase: 'ready', entries: [remoteEntry] })]);
      db.run(`CREATE INDEX accounts_connection_name_idx ON accounts(connection, name COLLATE NOCASE) WHERE remote_user_id IS NOT NULL;
        CREATE UNIQUE INDEX accounts_remote_user_idx ON accounts(provider, remote_user_id) WHERE remote_user_id IS NOT NULL;`);
      assert.deepEqual(db.exec('PRAGMA foreign_key_check'), []);
      before = databaseSnapshot(db);
      fs.writeFileSync(dbPath, Buffer.from(db.export()));
    } finally {
      db.close();
    }
    const bytes = fs.readFileSync(dbPath);
    const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('Unit test v3 migration write denied'); });
    try {
      await assert.rejects(createStore({ dbPath }), /Unable to persist.*v3 migration write denied/);
    } finally {
      rename.mock.restore();
    }
    assert.deepEqual(fs.readFileSync(dbPath), bytes);
    assert.deepEqual(fs.readdirSync(path.dirname(dbPath)), ['workbench.sqlite']);
  });
  assert.deepEqual(state.store.listAccounts().map((owner) => owner.id), ['legacy-quark', 'legacy-account']);
  const interrupted = state.store.getJob('legacy-uploading');
  assert.equal(interrupted.status, 'interrupted');
  assert.ok(Date.parse(interrupted.updatedAt) > Date.parse(DATE));
  const expected = structuredClone(before);
  Object.assign(expected.rows.jobs.find((job) => job.id === interrupted.id), {
    status: 'interrupted', stage_message: 'Interrupted by application restart.',
    error: 'The previous run ended before this job completed.', updated_at: interrupted.updatedAt,
  });
  for (let reopen = 0; reopen < 2; reopen += 1) {
    assert.equal(state.store.getSetting('bot:settings', null), null);
    assert.equal(state.store.getSetting('bot:activeSessionId'), undefined);
    assert.throws(() => state.store.setSetting('bot:settings', {}), /reserved/);
    assert.throws(() => state.store.saveJobs([], { 'bot:activeSessionId': null }), /reserved/);
    const db = await inspectDatabase(state.dbPath);
    try {
      assert.equal(scalar(db, 'PRAGMA user_version'), 4);
      assert.equal(scalar(db, 'PRAGMA integrity_check'), 'ok');
      assert.deepEqual(db.exec('PRAGMA foreign_key_check'), []);
      assert.deepEqual(databaseSnapshot(db), expected);
      assert.equal(scalar(db, "SELECT count(*) FROM sqlite_master WHERE name IN ('accounts_v4', 'jobs_v3')"), 0);
      db.run('PRAGMA foreign_keys = ON');
      assert.throws(() => db.run("UPDATE files SET provider = 'uc' WHERE id = 'legacy-file'"), /FOREIGN KEY/);
      assert.throws(() => db.run("UPDATE accounts SET provider = 'unknown' WHERE id = 'legacy-account'"), /CHECK/);
      db.run("DELETE FROM accounts WHERE id = 'legacy-account'");
      assert.equal(scalar(db, 'SELECT count(*) FROM files'), 1);
      assert.equal(scalar(db, 'SELECT count(*) FROM shares'), 1);
      assert.equal(scalar(db, 'SELECT count(*) FROM jobs'), 1);
      assert.equal(scalar(db, 'SELECT count(*) FROM cards'), 2);
      assert.equal(scalar(db, 'SELECT account_id FROM jobs'), 'legacy-quark');
      db.run("DELETE FROM cards WHERE id = 'legacy-card'");
      assert.equal(scalar(db, 'SELECT share_id FROM jobs'), null);
      assert.equal(scalar(db, 'SELECT card_id FROM jobs'), null);
      db.run("DELETE FROM bot_sessions WHERE id = 'legacy-session'");
      assert.equal(scalar(db, 'SELECT count(*) FROM bot_messages'), 0);
      assert.deepEqual(db.exec('PRAGMA foreign_key_check'), []);
    } finally {
      db.close();
    }
    await state.reopen();
  }
});

for (const version of [0, 1, 2, 3]) {
  test(`persists all five provider identities and enforces account/job isolation ${version ? `after upgrading v${version}` : 'in a fresh database'}`, async (t) => {
    const state = await fixture(t, version ? (dbPath) => createLegacyDatabase(dbPath, version) : undefined);
    const originalAccounts = state.store.listAccounts();
    const providers = ['baidu', 'quark', 'uc', 'xunlei', 'mobile'];
    const owners = providers.map((provider) => {
      const owner = state.store.addAccount({
        id: ['uc', 'xunlei', 'mobile'].includes(provider) ? `web-${provider}` : `new-${provider}`,
        provider, name: `Saved ${provider}`,
      });
      return state.store.updateAccount(owner.id, {
        remoteUserId: 'same-remote-user-id', connection: 'connected', quota: { used: 0, total: 100, updatedAt: DATE },
      });
    });
    const jobs = owners.map((owner) => state.store.saveJob(jobInput(owner, {
      id: `job-${owner.provider}`, kind: 'transfer', status: 'completed', localPaths: [], batchId: 'five-provider-batch',
      remoteEntry: {
        id: 'same-remote-file-id', accountId: owner.id, provider: owner.provider,
        parentId: '0', name: 'Saved entry', path: '/Saved entry', isDirectory: false, size: 100,
      },
    })));
    for (const [i, owner] of owners.entries()) {
      const other = owners[(i + 1) % owners.length];
      assert.throws(() => state.store.updateAccount(owner.id, { provider: other.provider }), /cannot be changed/);
      assert.throws(() => state.store.saveJob(jobInput(owner, { provider: other.provider })), /does not match/);
      assert.throws(() => state.store.saveJob({ ...jobs[i], accountId: other.id, provider: other.provider, remoteEntry: null }), /cannot be changed/);
    }
    for (const provider of ['unknown', 'UC', '139', '', null]) {
      assert.throws(() => state.store.addAccount({ provider, name: 'Invalid account' }), /provider/);
      assert.throws(() => state.store.saveJob({ ...jobs[0], provider }), /provider/);
      assert.throws(() => state.store.saveShare({ ...shareInput(owners[0]), provider }), /provider/);
    }
    for (let reopen = 0; reopen < 2; reopen += 1) {
      await state.reopen();
      assert.deepEqual(state.store.listAccounts(), [...originalAccounts, ...owners]);
      for (const job of jobs) assert.deepEqual(state.store.getJob(job.id), job);
    }
    const db = await inspectDatabase(state.dbPath);
    try {
      assert.equal(scalar(db, 'PRAGMA user_version'), 4);
      assert.deepEqual(db.exec('PRAGMA foreign_key_check'), []);
      db.run('PRAGMA foreign_keys = ON');
      for (const owner of owners) {
        db.run('INSERT INTO files(id, account_id, provider, remote_id, name, path) VALUES (?, ?, ?, ?, ?, ?)',
          [`file-${owner.provider}`, owner.id, owner.provider, 'same-remote-file-id', 'Saved entry', '/Saved entry']);
        assert.throws(() => db.run('UPDATE files SET provider = ? WHERE id = ?',
          [providers[(providers.indexOf(owner.provider) + 1) % providers.length], `file-${owner.provider}`]), /FOREIGN KEY/);
        assert.throws(() => db.run('UPDATE accounts SET provider = ? WHERE id = ?', ['unknown', owner.id]), /CHECK/);
        db.run('DELETE FROM accounts WHERE id = ?', [owner.id]);
        assert.equal(scalar(db, `SELECT count(*) FROM jobs WHERE id = 'job-${owner.provider}'`), 0);
        assert.equal(scalar(db, `SELECT count(*) FROM files WHERE id = 'file-${owner.provider}'`), 0);
      }
      assert.deepEqual(db.exec('PRAGMA foreign_key_check'), []);
    } finally {
      db.close();
    }
    state.store.removeAccount('web-uc');
    assert.equal(state.store.getJob('job-uc'), null);
    assert.deepEqual(state.store.listAccounts(), [...originalAccounts, ...owners.filter((owner) => owner.provider !== 'uc')]);
    await state.reopen();
    for (const job of jobs.filter((job) => job.provider !== 'uc')) assert.deepEqual(state.store.getJob(job.id), job);
    assert.equal(state.store.getJob('job-uc'), null);
  });
}

test('SQL migration failures preserve the v3 database and reject invalid local references', async (t) => {
  await fixture(t, async (dbPath) => {
    await createLegacyDatabase(dbPath, 3);
    const original = fs.readFileSync(dbPath);
    const db = await inspectDatabase(dbPath);
    try {
      db.run("UPDATE files SET account_id = 'missing-account'");
      fs.writeFileSync(dbPath, Buffer.from(db.export()));
    } finally {
      db.close();
    }
    const bytes = fs.readFileSync(dbPath);
    await assert.rejects(createStore({ dbPath }), /invalid local references/);
    assert.deepEqual(fs.readFileSync(dbPath), bytes);
    assert.deepEqual(fs.readdirSync(path.dirname(dbPath)), ['workbench.sqlite']);
    fs.writeFileSync(dbPath, original);
  });
});

test('creates a real SQLite file with an empty initial state and synchronous methods', async (t) => {
  const { store, dbPath } = await fixture(t);
  assert.deepEqual(store.listAccounts(), []);
  assert.deepEqual(store.listJobs(), []);
  assert.deepEqual(store.listTransferHistory(), []);
  assert.equal(store.nextQueuedJob('missing'), null);
  assert.deepEqual(store.listCards(), []);
  assert.deepEqual(Object.keys(store).filter((key) => key.includes('Bot')), []);
  assert.deepEqual(store.getShares([]), []);
  assert.equal(store.getJob('missing'), null);
  assert.equal(store.getShare('missing'), null);
  assert.equal(fs.readFileSync(dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const owner = account(store);
  assert.match(owner.id, UUID);
  assert.equal(owner.connection, 'unknown');
  assert.equal(owner.remoteUserId, undefined);
  assert.equal(typeof owner.then, 'undefined');
  const db = await inspectDatabase(dbPath);
  try {
    assert.equal(scalar(db, 'PRAGMA user_version'), 4);
    assert.equal(scalar(db, 'PRAGMA integrity_check'), 'ok');
    assert.deepEqual(db.exec('PRAGMA foreign_key_check'), []);
    assertNoChatSchema(db);
    assert.ok(scalar(db, "SELECT count(*) FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'") >= 9);
    assert.equal(scalar(db, "SELECT type FROM pragma_table_info('jobs') WHERE name = 'card_id'"), 'TEXT');
    assert.equal(scalar(db, "SELECT \"notnull\" FROM pragma_table_info('jobs') WHERE name = 'card_id'"), 0);
    assert.equal(scalar(db, "SELECT \"on_delete\" FROM pragma_foreign_key_list('jobs') WHERE \"from\" = 'card_id' AND \"table\" = 'cards' AND \"to\" = 'id'"), 'SET NULL');
    assert.equal(scalar(db, "SELECT count(*) FROM pragma_index_info('jobs_card_idx') WHERE name = 'card_id'"), 1);
  } finally {
    db.close();
  }
});

test('persists accounts and JSON key/value settings only in the injected database', async (t) => {
  const state = await fixture(t);
  const owner = account(state.store);
  const result = state.store.updateAccount(owner.id, { name: 'Renamed unit test', connection: 'login_required', remoteUserId: '12345678901234567890' });
  assert.equal(result.connection, 'login_required');
  assert.equal(result.name, 'Renamed unit test');
  state.store.setSetting('selectedAccountId', owner.id);
  state.store.setSetting('preferences', { enabled: true, count: 2, list: ['x', null, false] });
  state.store.setSetting('nullable', null);
  assert.equal(state.store.getSetting('missing', 'fallback'), 'fallback');
  const mutable = state.store.getSetting('preferences');
  mutable.list.push('must-not-persist');
  await state.reopen();
  assert.deepEqual(state.store.listAccounts(), [result]);
  assert.equal(state.store.getSetting('selectedAccountId', null), owner.id);
  assert.deepEqual(state.store.getSetting('preferences'), { enabled: true, count: 2, list: ['x', null, false] });
  assert.equal(state.store.getSetting('nullable', 'fallback'), null);
  assert.deepEqual(fs.readdirSync(path.dirname(state.dbPath)), ['workbench.sqlite']);
});

test('saveShare creates a resource card and preserves string file IDs and complete metadata', async (t) => {
  const state = await fixture(t);
  const owner = account(state.store);
  const input = shareInput(owner, { taskId: 'remote-task-123', expiresAt: '2999-01-01T00:00:00.000Z' });
  const saved = state.store.saveShare(input);
  assert.match(saved.id, UUID);
  assert.match(saved.cardId, UUID);
  assert.deepEqual(saved, { ...input, id: saved.id, cardId: saved.cardId });
  assert.equal(typeof saved.remoteId, 'string');
  assert.equal(typeof saved.then, 'undefined');
  const cards = state.store.listCards();
  assert.equal(cards.length, 1);
  assert.equal(cards[0].title, input.name);
  assert.deepEqual(cards[0].shares, [saved]);
  cards[0].shares[0].name = 'must-not-persist';
  await state.reopen();
  assert.deepEqual(state.store.getShare(saved.id), saved);
  const db = await inspectDatabase(state.dbPath);
  try {
    assert.equal(scalar(db, 'SELECT remote_id FROM files'), input.remoteId);
    assert.equal(scalar(db, 'SELECT typeof(remote_id) FROM files'), 'text');
  } finally {
    db.close();
  }
});

test('does not merge same-name files or different shares without an explicit cardId', async (t) => {
  const { store } = await fixture(t);
  const owner = account(store);
  const first = store.saveShare(shareInput(owner));
  const second = store.saveShare(shareInput(owner, { remoteId: 'different-file-id', remoteShareId: 'different-share-id' }));
  const third = store.saveShare(shareInput(owner, { remoteShareId: 'second-share-for-first-file' }));
  assert.equal(store.listCards().length, 3);
  assert.notEqual(first.cardId, second.cardId);
  assert.notEqual(first.cardId, third.cardId);
  assert.deepEqual(store.getShares([third.id, first.id]), [third, first]);
  assert.throws(() => store.getShares([first.id, 'missing']), /Share not found/);
});

test('deduplicates native-page observations by account and remoteShareId with stable local IDs', async (t) => {
  const state = await fixture(t);
  const owner = account(state.store);
  const first = state.store.saveShare(shareInput(owner));
  const repeated = state.store.saveShare(shareInput(owner, { id: randomUUID(), code: 'c3d4', status: 'unknown' }));
  assert.equal(repeated.id, first.id);
  assert.equal(repeated.cardId, first.cardId);
  assert.equal(repeated.code, 'c3d4');
  assert.equal(state.store.listCards().length, 1);
  const anotherOwner = account(state.store);
  const other = state.store.saveShare(shareInput(anotherOwner));
  assert.notEqual(other.id, first.id);
  await state.reopen();
  assert.equal(state.store.listCards().length, 2);
  assert.equal(state.store.getShare(first.id).status, 'unknown');
});

test('requires an existing matching account/provider and immutable share identity', async (t) => {
  const { store } = await fixture(t);
  const owner = account(store);
  assert.throws(() => store.saveShare(shareInput(owner, { accountId: 'missing' })), /Account not found/);
  assert.throws(() => store.saveShare(shareInput(owner, { provider: 'quark', url: 'https://pan.quark.cn/s/unitTest' })), /provider/);
  assert.throws(() => store.saveShare(shareInput(owner, { remoteId: 12345 })), /remoteId/);
  assert.throws(() => store.saveShare(shareInput(owner, { url: 'https://evil.example/s/unitTest' })), /HTTPS host/);
  assert.deepEqual(store.listCards(), []);
  const saved = store.saveShare(shareInput(owner));
  assert.throws(() => store.saveShare(shareInput(owner, { remoteId: 'different-file' })), /cannot be reassigned/);
  assert.throws(() => store.saveShare(shareInput(owner, { id: saved.id, remoteShareId: 'different-share' })), /cannot be reassigned/);
  assert.deepEqual(store.getShare(saved.id), saved);
  assert.equal(store.listCards().length, 1);
});

test('supports explicit cross-provider card grouping without guessing by name', async (t) => {
  const { store } = await fixture(t);
  const baidu = account(store);
  const quark = account(store, 'quark');
  const first = store.saveShare(shareInput(baidu));
  const second = store.saveShare(shareInput(quark, { cardId: first.cardId }));
  assert.equal(store.listCards().length, 1);
  assert.equal(second.cardId, first.cardId);
  assert.deepEqual(store.listCards()[0].shares.map((item) => item.provider), ['baidu', 'quark']);
});

test('mergeCards replaces both cards once, retaining target title, cross-provider copy order and jobs', async (t) => {
  const state = await fixture(t);
  const { store } = state;
  const baidu = account(store);
  const quark = account(store, 'quark');
  const source = store.saveShare(shareInput(quark, { name: 'archive.zip', taskId: 'task', expiresAt: DATE }));
  const target = store.saveShare(shareInput(baidu, { name: 'notes.pdf' }));
  const earlier = store.saveShare(shareInput(baidu, {
    cardId: target.cardId, remoteId: 'earlier', remoteShareId: 'early', createdAt: '2024-01-01T00:00:00Z', status: 'expired',
  }));
  const extra = store.saveShare(shareInput(quark, { cardId: source.cardId, remoteShareId: 'extra', name: 'other.zip' }));
  const checked = store.updateShareStatus(source.id, 'revoked', DATE);
  store.renameCard(target.cardId, 'My collection');
  store.createCard({ id: 'reserved', title: 'Unrelated placeholder' });
  const jobs = store.saveJobs([
    jobInput(baidu, { status: 'completed', shareId: target.id, cardId: target.cardId }),
    jobInput(quark, { status: 'completed', shareId: source.id }),
    jobInput(quark, { status: 'completed', cardId: source.cardId }),
  ]);
  const rename = t.mock.method(fs, 'renameSync');
  const card = store.mergeCards(target.cardId, source.cardId);
  assert.equal(rename.mock.callCount(), 1);
  rename.mock.restore();
  assert.match(card.id, UUID);
  assert.notEqual(card.id, target.cardId);
  assert.notEqual(card.id, source.cardId);
  assert.equal(card.title, 'My collection');
  assert.deepEqual(card.shares, [earlier, checked, target, extra].map((share) => ({ ...share, cardId: card.id })));
  await state.reopen();
  assert.deepEqual(state.store.listCards(), [card]);
  assert.deepEqual(state.store.listAccounts(), [baidu, quark]);
  for (const job of jobs) assert.deepEqual(state.store.getJob(job.id), { ...job, cardId: card.id });
  const db = await inspectDatabase(state.dbPath);
  try {
    assert.equal(scalar(db, 'SELECT count(*) FROM cards'), 2);
    assert.equal(scalar(db, "SELECT title FROM cards WHERE id = 'reserved'"), 'Unrelated placeholder');
    assert.equal(scalar(db, "SELECT name FROM files WHERE provider = 'quark'"), extra.name);
    assert.deepEqual(db.exec('PRAGMA foreign_key_check'), []);
  } finally {
    db.close();
  }
});

test('mergeShares moves only selected shares into the first card and removes only emptied sources', async (t) => {
  const state = await fixture(t);
  const { store } = state;
  const owner = account(store);
  const other = account(store, 'quark');
  const moved = store.saveShare(shareInput(other, { name: 'original.zip' }));
  const kept = store.saveShare(shareInput(other, { remoteShareId: 'kept', cardId: moved.cardId }));
  const first = store.saveShare(shareInput(owner));
  const sibling = store.saveShare(shareInput(owner, { remoteShareId: 'sibling', cardId: first.cardId }));
  const single = store.saveShare(shareInput(owner, { remoteShareId: 'single' }));
  const unrelated = store.saveShare(shareInput(owner, { remoteShareId: 'other' }));
  const untouched = store.listCards().find((card) => card.id === unrelated.cardId);
  const target = store.renameCard(first.cardId, 'Target');
  const source = store.renameCard(moved.cardId, 'Source');
  const [linked, retained, cardOnly, pending] = store.saveJobs([
    jobInput(other, { status: 'completed', cardId: source.id, shareId: moved.id }),
    jobInput(other, { status: 'completed', cardId: source.id, shareId: kept.id }),
    jobInput(owner, { status: 'completed', cardId: single.cardId }),
    jobInput(owner, { cardId: unrelated.cardId }),
  ]);
  const rename = t.mock.method(fs, 'renameSync');
  const merged = store.mergeShares([first.id, single.id, moved.id]);
  assert.equal(rename.mock.callCount(), 1);
  rename.mock.restore();
  assert.deepEqual(merged, {
    ...target, updatedAt: merged.updatedAt,
    shares: [{ ...moved, cardId: target.id }, first, sibling, { ...single, cardId: target.id }],
  });
  const remaining = store.listCards().find((card) => card.id === source.id);
  assert.deepEqual(remaining, { ...source, updatedAt: remaining.updatedAt, shares: [kept] });
  assert.throws(() => store.renameCard(single.cardId, 'Gone'), /Card not found/);
  assert.deepEqual(store.getJob(pending.id), pending);
  await state.reopen();
  const cards = state.store.listCards();
  assert.equal(cards.length, 3);
  for (const card of [merged, remaining, untouched]) assert.deepEqual(cards.find((item) => item.id === card.id), card);
  for (const job of [linked, cardOnly]) assert.deepEqual(state.store.getJob(job.id), { ...job, cardId: target.id });
  assert.deepEqual(state.store.getJob(retained.id), retained);
});

test('splitCard extracts a subset then the whole remainder using real filenames and stable share order', async (t) => {
  const state = await fixture(t);
  const { store } = state;
  const owners = [account(store), account(store, 'quark')];
  const shares = ['one.zip', 'two.pdf', `${'x'.repeat(120)}.txt`, 'four.jpg'].map((name, i) =>
    store.saveShare(shareInput(owners[i % 2], { name, cardId: 'group', remoteId: name, remoteShareId: name })));
  const group = store.renameCard('group', 'Custom title');
  const jobs = store.saveJobs(shares.map((share, i) => jobInput(owners[i % 2], {
    status: 'completed', shareId: share.id, cardId: group.id,
  })));
  const rename = t.mock.method(fs, 'renameSync');
  const first = store.splitCard(group.id, [shares[2].id, shares[0].id]);
  assert.equal(rename.mock.callCount(), 1);
  const remaining = store.listCards().find((card) => card.id === group.id);
  assert.deepEqual(remaining, { ...group, updatedAt: remaining.updatedAt, shares: [shares[1], shares[3]] });
  assert.deepEqual(store.getJob(jobs[1].id), jobs[1]);
  const last = store.splitCard(group.id);
  assert.equal(rename.mock.callCount(), 2);
  rename.mock.restore();
  assert.equal(first.length, 2);
  assert.equal(last.length, 2);
  assert.throws(() => store.renameCard(group.id, 'Gone'), /Card not found/);
  await state.reopen();
  const saved = state.store.listCards();
  assert.equal(saved.length, shares.length);
  for (const [i, card] of [first[0], last[0], first[1], last[1]].entries()) {
    assert.match(card.id, UUID);
    assert.equal(card.title, shares[i].name);
    assert.deepEqual(card.shares, [{ ...shares[i], cardId: card.id }]);
    assert.deepEqual(saved.find((item) => item.id === card.id), card);
    assert.deepEqual(state.store.getJob(jobs[i].id), { ...jobs[i], cardId: card.id });
  }
});

test('regrouping rejects self merges, missing cards, invalid selections and non-members without writing', async (t) => {
  const { store, dbPath } = await fixture(t);
  const owner = account(store);
  const a = store.saveShare(shareInput(owner));
  const b = store.saveShare(shareInput(owner, { cardId: a.cardId, remoteShareId: 'b' }));
  const c = store.saveShare(shareInput(owner, { remoteShareId: 'c' }));
  const empty = store.createCard({ title: 'Placeholder' });
  const cards = store.listCards();
  const bytes = fs.readFileSync(dbPath);
  const rename = t.mock.method(fs, 'renameSync');
  for (const id of [a.cardId, 'missing', '', null, empty.id]) assert.throws(() => store.mergeCards(a.cardId, id));
  for (const ids of [null, a.id, [], [a.id, a.id], [a.id, 'missing'], [a.id, ' '], [a.id, 3]]) {
    assert.throws(() => store.mergeShares(ids));
    assert.throws(() => store.splitCard(a.cardId, ids));
  }
  assert.throws(() => store.mergeShares([a.id]));
  assert.throws(() => store.mergeShares([a.id, b.id]));
  assert.throws(() => store.mergeShares([a.id, c.id, 'missing']), /Share not found/);
  assert.throws(() => store.splitCard(a.cardId, [b.id, c.id]), /belong/);
  assert.throws(() => store.splitCard('missing'), /Card not found/);
  assert.throws(() => store.splitCard(c.cardId));
  assert.equal(rename.mock.callCount(), 0);
  assert.deepEqual(store.listCards(), cards);
  assert.deepEqual(fs.readFileSync(dbPath), bytes);
});

test('regrouping blocks active jobs linked by card or share before making any changes', async (t) => {
  const { store, dbPath } = await fixture(t);
  const owner = account(store);
  const a = store.saveShare(shareInput(owner));
  const b = store.saveShare(shareInput(owner, { remoteShareId: 'b' }));
  store.saveShare(shareInput(owner, { remoteShareId: 'c', cardId: b.cardId }));
  const cards = store.listCards();
  for (const status of ['queued', 'uploading', 'confirming', 'sharing', 'transferring']) {
    const job = store.saveJob(jobInput(owner, {
      status, kind: status === 'transferring' ? 'transfer' : 'upload',
      ...(status === 'sharing' ? { shareId: b.id } : { cardId: b.cardId }),
    }));
    const bytes = fs.readFileSync(dbPath);
    const busy = /\u4efb\u52a1/;
    assert.throws(() => store.mergeCards(a.cardId, b.cardId), busy);
    assert.throws(() => store.mergeCards(b.cardId, a.cardId), busy);
    assert.throws(() => store.mergeShares([a.id, b.id]), busy);
    assert.throws(() => store.splitCard(b.cardId, [b.id]), busy);
    assert.deepEqual(store.getJob(job.id), job);
    assert.deepEqual(store.listCards(), cards);
    assert.deepEqual(fs.readFileSync(dbPath), bytes);
    store.saveJob({ ...job, status: 'completed' });
  }
});

test('failed regrouping persistence restores every card, share and job in memory and on disk', async (t) => {
  const state = await fixture(t);
  const { store, dbPath } = state;
  const owner = account(store);
  const a = store.saveShare(shareInput(owner));
  const b = store.saveShare(shareInput(owner, { remoteShareId: 'b' }));
  store.saveShare(shareInput(owner, { cardId: b.cardId, remoteShareId: 'c' }));
  const job = store.saveJob(jobInput(owner, { status: 'completed', shareId: b.id, cardId: b.cardId }));
  const cards = store.listCards();
  const bytes = fs.readFileSync(dbPath);
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('Regroup write denied'); });
  for (const regroup of [() => store.mergeCards(a.cardId, b.cardId), () => store.mergeShares([a.id, b.id]),
    () => store.splitCard(b.cardId)]) {
    assert.throws(regroup, /Unable to persist.*Regroup write denied/);
    assert.deepEqual(store.listCards(), cards);
    assert.deepEqual(store.listJobs(), [job]);
    assert.deepEqual(fs.readFileSync(dbPath), bytes);
  }
  rename.mock.restore();
  await state.reopen();
  assert.deepEqual(state.store.listCards(), cards);
  assert.deepEqual(state.store.listJobs(), [job]);
});

test('renameCard trims titles, preserves grouped shares and creation time, and persists across reopen', async (t) => {
  const state = await fixture(t);
  const firstOwner = account(state.store);
  const secondOwner = account(state.store, 'quark');
  const first = state.store.saveShare(shareInput(firstOwner));
  const second = state.store.saveShare(shareInput(secondOwner, { cardId: first.cardId }));
  const unrelated = state.store.saveShare(shareInput(firstOwner, { remoteShareId: 'unrelated-share' }));
  const before = state.store.listCards().find((card) => card.id === first.cardId);
  const untouched = state.store.listCards().find((card) => card.id === unrelated.cardId);
  const startedAt = Date.now();
  const renamed = state.store.renameCard(first.cardId, '  Renamed collection \t\n');
  assert.deepEqual(renamed, {
    id: first.cardId, title: 'Renamed collection', createdAt: before.createdAt,
    updatedAt: renamed.updatedAt, shares: [first, second],
  });
  assert.ok(Date.parse(renamed.updatedAt) >= startedAt);
  assert.ok(Date.parse(renamed.updatedAt) >= Date.parse(before.updatedAt));
  assert.equal(typeof renamed.then, 'undefined');
  assert.deepEqual(state.store.listCards().find((card) => card.id === first.cardId), renamed);
  assert.deepEqual(state.store.listCards().find((card) => card.id === unrelated.cardId), untouched);
  await state.reopen();
  assert.deepEqual(state.store.listCards().find((card) => card.id === first.cardId), renamed);
  renamed.shares[0].name = 'must-not-persist';
  assert.deepEqual(state.store.getShare(first.id), first);
});

test('renameCard rejects missing cards, invalid IDs and invalid titles without changing saved data', async (t) => {
  const state = await fixture(t);
  const owner = account(state.store);
  const share = state.store.saveShare(shareInput(owner));
  const before = state.store.listCards();
  const bytes = fs.readFileSync(state.dbPath);
  assert.throws(() => state.store.renameCard('missing', 'Valid title'), /Card not found/);
  for (const id of [undefined, null, '', ' \t', 'bad\0id', 1, {}]) {
    assert.throws(() => state.store.renameCard(id, 'Valid title'), /Card id/);
  }
  for (const title of [undefined, null, '', ' \t\r\n', 'bad\0title', 'x'.repeat(121), 1, {}, []]) {
    assert.throws(() => state.store.renameCard(share.cardId, title), /Card title/);
  }
  assert.deepEqual(state.store.listCards(), before);
  assert.deepEqual(fs.readFileSync(state.dbPath), bytes);
  const boundary = state.store.renameCard(share.cardId, `  ${'x'.repeat(120)}  `);
  assert.equal(boundary.title, 'x'.repeat(120));
  await state.reopen();
  assert.deepEqual(state.store.listCards(), [boundary]);
});

test('clearFinishedJobs removes exactly terminal jobs across accounts and persists without deleting active jobs', async (t) => {
  const state = await fixture(t);
  const owners = [account(state.store), account(state.store, 'quark')];
  const share = state.store.saveShare(shareInput(owners[0]));
  state.store.setSetting('selectedAccountId', owners[0].id);
  const statuses = ['queued', 'uploading', 'confirming', 'sharing', 'completed', 'cancelled', 'failed', 'interrupted'];
  const jobs = owners.flatMap((owner) => statuses.map((status) => state.store.saveJob(jobInput(owner, {
    status, cardId: share.cardId,
    ...(owner === owners[0] ? { shareId: share.id } : {}),
  }))));
  const terminal = jobs.filter((job) => ['completed', 'cancelled', 'failed'].includes(job.status));
  const preserved = state.store.listJobs().filter((job) => !terminal.some((finished) => finished.id === job.id));
  const cards = state.store.listCards();
  assert.deepEqual(state.store.clearFinishedJobs(), { removed: 6 });
  assert.deepEqual(state.store.listJobs(), preserved);
  for (const job of terminal) assert.equal(state.store.getJob(job.id), null);
  for (const job of preserved) assert.deepEqual(state.store.getJob(job.id), job);
  assert.deepEqual(state.store.clearFinishedJobs(), { removed: 0 });
  assert.deepEqual(state.store.listAccounts(), owners);
  assert.deepEqual(state.store.listCards(), cards);
  assert.equal(state.store.getSetting('selectedAccountId'), owners[0].id);
  await state.reopen();
  for (const job of terminal) assert.equal(state.store.getJob(job.id), null);
  for (const job of preserved) {
    const restored = state.store.getJob(job.id);
    assert.equal(restored.status, 'interrupted');
    assert.equal(restored.cardId, job.cardId);
    assert.equal(restored.shareId, job.shareId);
    assert.equal(restored.progress, job.progress);
  }
  assert.equal(state.store.listJobs().length, preserved.length);
  assert.deepEqual(state.store.clearFinishedJobs(), { removed: 0 });
  assert.deepEqual(state.store.listCards(), cards);
});

test('clearFinishedJobs returns zero for an empty database', async (t) => {
  const state = await fixture(t);
  assert.deepEqual(state.store.clearFinishedJobs(), { removed: 0 });
  await state.reopen();
  assert.deepEqual(state.store.listJobs(), []);
});

test('persists and updates optional job cardId through saveJob, getJob and listJobs', async (t) => {
  const state = await fixture(t);
  const owner = account(state.store);
  const first = state.store.saveShare(shareInput(owner));
  const second = state.store.saveShare(shareInput(owner, { remoteShareId: 'second-card' }));
  const input = jobInput(owner, { status: 'completed', cardId: first.cardId });
  const saved = state.store.saveJob(input);
  assert.deepEqual(saved, input);
  assert.deepEqual(state.store.getJob(saved.id), saved);
  assert.deepEqual(state.store.listJobs(), [saved]);
  await state.reopen();
  assert.deepEqual(state.store.getJob(saved.id), saved);
  const updated = state.store.saveJob({ ...saved, cardId: second.cardId });
  assert.equal(updated.cardId, second.cardId);
  await state.reopen();
  assert.deepEqual(state.store.getJob(saved.id), updated);
  assert.deepEqual(state.store.listJobs(), [updated]);
  const db = await inspectDatabase(state.dbPath);
  try {
    assert.equal(scalar(db, 'SELECT card_id FROM jobs'), second.cardId);
    assert.deepEqual(db.exec('PRAGMA foreign_key_check'), []);
  } finally {
    db.close();
  }
});

test('omits null, empty and undefined job cardId and allows clearing an existing reference', async (t) => {
  const state = await fixture(t);
  const owner = account(state.store);
  const share = state.store.saveShare(shareInput(owner));
  const jobs = [];
  for (const cardId of [undefined, null, '']) {
    const linked = state.store.saveJob(jobInput(owner, { status: 'completed', cardId: share.cardId }));
    const saved = state.store.saveJob({ ...linked, cardId });
    assert.equal(Object.hasOwn(saved, 'cardId'), false);
    assert.equal(Object.hasOwn(state.store.getJob(saved.id), 'cardId'), false);
    jobs.unshift(saved);
  }
  await state.reopen();
  assert.deepEqual(state.store.listJobs(), jobs);
  for (const job of state.store.listJobs()) assert.equal(Object.hasOwn(job, 'cardId'), false);
  const db = await inspectDatabase(state.dbPath);
  try {
    assert.equal(scalar(db, 'SELECT count(*) FROM jobs WHERE card_id IS NULL'), 3);
  } finally {
    db.close();
  }
});

test('rejects missing or invalid job cardId without inserting or overwriting a job', async (t) => {
  const state = await fixture(t);
  const owner = account(state.store);
  const share = state.store.saveShare(shareInput(owner));
  const saved = state.store.saveJob(jobInput(owner, { status: 'completed', cardId: share.cardId }));
  const bytes = fs.readFileSync(state.dbPath);
  const missing = jobInput(owner, { status: 'completed', cardId: 'missing' });
  assert.throws(() => state.store.saveJob(missing), /Card not found/);
  assert.equal(state.store.getJob(missing.id), null);
  assert.throws(() => state.store.saveJob({ ...saved, cardId: 'missing' }), /Card not found/);
  for (const cardId of [' \t', 'bad\0id', 123, false, [], {}]) {
    assert.throws(() => state.store.saveJob({ ...saved, cardId }), /Job cardId/);
  }
  assert.deepEqual(state.store.getJob(saved.id), saved);
  assert.deepEqual(state.store.listJobs(), [saved]);
  assert.deepEqual(fs.readFileSync(state.dbPath), bytes);
  await state.reopen();
  assert.deepEqual(state.store.getJob(saved.id), saved);
});

test('orphan cleanup nulls job card references after regrouping shares and removing accounts', async (t) => {
  const state = await fixture(t);
  const firstOwner = account(state.store);
  const secondOwner = account(state.store, 'quark');
  const first = state.store.saveShare(shareInput(firstOwner));
  const second = state.store.saveShare(shareInput(secondOwner));
  const firstJob = state.store.saveJob(jobInput(secondOwner, { status: 'completed', cardId: first.cardId }));
  state.store.saveShare({ ...first, cardId: second.cardId });
  assert.equal(state.store.listCards().some((card) => card.id === first.cardId), false);
  assert.equal(Object.hasOwn(state.store.getJob(firstJob.id), 'cardId'), false);
  const isolated = state.store.saveShare(shareInput(firstOwner, { remoteShareId: 'isolated-card' }));
  const secondJob = state.store.saveJob(jobInput(secondOwner, { status: 'completed', cardId: isolated.cardId }));
  state.store.removeAccount(firstOwner.id);
  assert.equal(Object.hasOwn(state.store.getJob(secondJob.id), 'cardId'), false);
  assert.deepEqual(state.store.listCards()[0].shares, [second]);
  await state.reopen();
  assert.equal(Object.hasOwn(state.store.getJob(firstJob.id), 'cardId'), false);
  assert.equal(Object.hasOwn(state.store.getJob(secondJob.id), 'cardId'), false);
});

test('round-trips each conflict policy and batch folder metadata independently and together', async (t) => {
  const state = await fixture(t);
  const owner = account(state.store);
  const defaults = jobInput(owner).options;
  const combinations = [
    { conflictPolicy: 'stop' },
    { conflictPolicy: 'skip' },
    { conflictPolicy: 'keep_both' },
    { batchFolderName: 'Batch 2026-03-01' },
    { conflictPolicy: 'stop', batchFolderName: 'batch.with.dots' },
    { conflictPolicy: 'skip', batchFolderName: '\u6279\u6b21' },
    { conflictPolicy: 'keep_both', batchFolderName: '  preserved spaces  ' },
  ];
  const jobs = combinations.map((metadata) => {
    const input = jobInput(owner, { status: 'completed', options: { ...defaults, ...metadata } });
    const saved = state.store.saveJob(input);
    assert.deepEqual(saved, input);
    return saved;
  });
  await state.reopen();
  for (const job of jobs) assert.deepEqual(state.store.getJob(job.id), job);
  assert.deepEqual(state.store.listJobs(), [...jobs].reverse());
  const updated = state.store.saveJob({
    ...jobs[0], options: { ...defaults, conflictPolicy: 'keep_both', batchFolderName: 'Updated batch' },
  });
  await state.reopen();
  assert.deepEqual(state.store.getJob(updated.id), updated);
});

test('omits undefined conflict policy and batch folder metadata to preserve the legacy options shape', async (t) => {
  const state = await fixture(t);
  const owner = account(state.store);
  const defaults = jobInput(owner).options;
  const saved = state.store.saveJob(jobInput(owner, {
    status: 'completed', options: { ...defaults, conflictPolicy: 'skip', batchFolderName: 'Old batch' },
  }));
  const cleared = state.store.saveJob({
    ...saved, options: { ...defaults, conflictPolicy: undefined, batchFolderName: undefined },
  });
  assert.deepEqual(cleared.options, defaults);
  assert.equal(Object.hasOwn(cleared.options, 'conflictPolicy'), false);
  assert.equal(Object.hasOwn(cleared.options, 'batchFolderName'), false);
  const legacy = state.store.saveJob(jobInput(owner, { status: 'completed' }));
  assert.deepEqual(legacy.options, defaults);
  await state.reopen();
  assert.deepEqual(state.store.getJob(cleared.id), cleared);
  assert.deepEqual(state.store.getJob(legacy.id), legacy);
  const db = await inspectDatabase(state.dbPath);
  try {
    for (const [optionsJson] of db.exec('SELECT options_json FROM jobs')[0].values) {
      assert.deepEqual(JSON.parse(optionsJson), defaults);
    }
  } finally {
    db.close();
  }
});

test('rejects invalid conflict policies and batch folder names without changing a saved job', async (t) => {
  const state = await fixture(t);
  const owner = account(state.store);
  const saved = state.store.saveJob(jobInput(owner, { status: 'completed' }));
  const bytes = fs.readFileSync(state.dbPath);
  for (const conflictPolicy of [null, '', 'STOP', 'keep-both', 'replace', 'stop ', false, 0, [], {}]) {
    assert.throws(() => state.store.saveJob({ ...saved, options: { ...saved.options, conflictPolicy } }), /conflictPolicy/);
  }
  const invalidFolderNames = [null, '', ' \t ', 'parent/child', 'parent\\child', '/absolute', 'C:\\absolute', false, 0, [], {}];
  for (let code = 0; code <= 0x9f; code += 1) {
    if (code <= 0x1f || code >= 0x7f) invalidFolderNames.push(`batch${String.fromCharCode(code)}name`);
  }
  for (const batchFolderName of invalidFolderNames) {
    assert.throws(() => state.store.saveJob({ ...saved, options: { ...saved.options, batchFolderName } }), /batchFolderName/);
  }
  assert.deepEqual(state.store.getJob(saved.id), saved);
  assert.deepEqual(fs.readFileSync(state.dbPath), bytes);
  await state.reopen();
  assert.deepEqual(state.store.getJob(saved.id), saved);
});

test('failed persistence rolls back card renames and finished-job cleanup in memory and on disk', async (t) => {
  const state = await fixture(t);
  const owner = account(state.store);
  const share = state.store.saveShare(shareInput(owner));
  for (const status of ['completed', 'cancelled', 'failed', 'uploading', 'interrupted']) {
    state.store.saveJob(jobInput(owner, { status, cardId: share.cardId }));
  }
  const cards = state.store.listCards();
  const jobs = state.store.listJobs();
  const bytes = fs.readFileSync(state.dbPath);
  const rename = fs.renameSync;
  fs.renameSync = () => { throw Object.assign(new Error('Unit test write denied'), { code: 'EACCES' }); };
  try {
    assert.throws(() => state.store.renameCard(share.cardId, 'Must not persist'), /Unable to persist.*write denied/);
    assert.deepEqual(state.store.listCards(), cards);
    assert.deepEqual(fs.readFileSync(state.dbPath), bytes);
    assert.throws(() => state.store.clearFinishedJobs(), /Unable to persist.*write denied/);
    assert.deepEqual(state.store.listJobs(), jobs);
    assert.deepEqual(fs.readFileSync(state.dbPath), bytes);
    assert.deepEqual(fs.readdirSync(path.dirname(state.dbPath)), ['workbench.sqlite']);
  } finally {
    fs.renameSync = rename;
  }
  const renamed = state.store.renameCard(share.cardId, 'Persisted rename');
  assert.deepEqual(state.store.clearFinishedJobs(), { removed: 3 });
  state.store.removeCard(share.cardId);
  for (const job of state.store.listJobs()) assert.equal(Object.hasOwn(job, 'cardId'), false);
  await state.reopen();
  assert.equal(renamed.title, 'Persisted rename');
  assert.deepEqual(state.store.listCards(), []);
  assert.equal(state.store.listJobs().length, 2);
});

test('stores expired and revoked history but formatting fails explicitly', async (t) => {
  const { store } = await fixture(t);
  const owner = account(store);
  for (const status of ['expired', 'revoked']) {
    const saved = store.saveShare(shareInput(owner, { remoteShareId: status, status, expiresAt: '2000-01-01T00:00:00.000Z' }));
    assert.equal(store.getShare(saved.id).status, status);
    assert.throws(() => formatShare(saved), new RegExp(status));
  }
  assert.equal(store.listCards().length, 2);
});

test('removing a local card cascades only local shares and clears job share and card references', async (t) => {
  const state = await fixture(t);
  const owner = account(state.store);
  const saved = state.store.saveShare(shareInput(owner));
  const job = state.store.saveJob(jobInput(owner, { status: 'completed', progress: 100, transferred: 100, shareId: saved.id, cardId: saved.cardId }));
  state.store.removeCard(saved.cardId);
  assert.deepEqual(state.store.listCards(), []);
  assert.equal(state.store.getShare(saved.id), null);
  assert.equal(Object.hasOwn(state.store.getJob(job.id), 'shareId'), false);
  assert.equal(Object.hasOwn(state.store.getJob(job.id), 'cardId'), false);
  assert.equal(state.store.getJob(job.id).status, 'completed');
  assert.equal(state.store.listAccounts().length, 1);
  await state.reopen();
  assert.equal(state.store.getJob(job.id).status, 'completed');
  assert.equal(Object.hasOwn(state.store.getJob(job.id), 'cardId'), false);
  const db = await inspectDatabase(state.dbPath);
  try {
    assert.equal(scalar(db, 'SELECT count(*) FROM files'), 0);
    assert.equal(scalar(db, 'SELECT card_id FROM jobs'), null);
    assert.equal(scalar(db, 'SELECT share_id FROM jobs'), null);
    assert.deepEqual(db.exec('PRAGMA foreign_key_check'), []);
  } finally {
    db.close();
  }
});

test('removing an account cleans its local jobs/shares, retains other accounts and clears selection', async (t) => {
  const state = await fixture(t);
  const firstOwner = account(state.store);
  const secondOwner = account(state.store, 'quark');
  const first = state.store.saveShare(shareInput(firstOwner));
  const shared = state.store.saveShare(shareInput(secondOwner, { cardId: first.cardId }));
  const isolated = state.store.saveShare(shareInput(firstOwner, { remoteId: 'second-file', remoteShareId: 'isolated-share' }));
  const firstJob = state.store.saveJob(jobInput(firstOwner, { status: 'completed', shareId: first.id }));
  const secondJob = state.store.saveJob(jobInput(secondOwner, { status: 'completed', shareId: shared.id }));
  state.store.setSetting('selectedAccountId', firstOwner.id);
  state.store.removeAccount(firstOwner.id);
  assert.deepEqual(state.store.listAccounts().map((item) => item.id), [secondOwner.id]);
  assert.equal(state.store.getJob(firstJob.id), null);
  assert.equal(state.store.getJob(secondJob.id).id, secondJob.id);
  assert.equal(state.store.getShare(first.id), null);
  assert.equal(state.store.getShare(isolated.id), null);
  assert.equal(state.store.getSetting('selectedAccountId', 'fallback'), null);
  assert.deepEqual(state.store.listCards().map((item) => item.shares), [[shared]]);
  await state.reopen();
  assert.deepEqual(state.store.listCards()[0].shares, [shared]);
  const db = await inspectDatabase(state.dbPath);
  try {
    assert.equal(scalar(db, 'SELECT count(*) FROM files'), 1);
    assert.deepEqual(db.exec('PRAGMA foreign_key_check'), []);
  } finally {
    db.close();
  }
});

test('reopening interrupts only queued/uploading/confirming/sharing/transferring jobs and preserves their progress', async (t) => {
  const state = await fixture(t);
  const owner = account(state.store);
  const statuses = ['queued', 'uploading', 'confirming', 'sharing', 'transferring', 'completed', 'failed', 'cancelled', 'interrupted'];
  const jobs = statuses.map((status) => state.store.saveJob(jobInput(owner, {
    status, kind: status === 'transferring' ? 'transfer' : 'upload', error: status === 'failed' ? 'Unit test failure' : undefined,
  })));
  await state.reopen();
  for (const original of jobs) {
    const restored = state.store.getJob(original.id);
    const unfinished = ['queued', 'uploading', 'confirming', 'sharing', 'transferring'].includes(original.status);
    assert.equal(restored.status, unfinished ? 'interrupted' : original.status);
    assert.equal(restored.progress, original.progress);
    assert.equal(restored.transferred, original.transferred);
    assert.equal(restored.createdAt, original.createdAt);
    if (unfinished) {
      assert.match(restored.stageMessage, /restart/);
      assert.match(restored.error, /previous run/);
      assert.notEqual(restored.updatedAt, original.updatedAt);
    } else {
      assert.deepEqual(restored, original);
    }
  }
  const interrupted = state.store.listJobs();
  await state.reopen();
  assert.deepEqual(state.store.listJobs(), interrupted);
});

test('saves full jobs with string remote entries and validates account/file links', async (t) => {
  const { store } = await fixture(t);
  const owner = account(store);
  const saved = store.saveShare(shareInput(owner));
  const remoteEntry = {
    id: saved.remoteId, provider: owner.provider, accountId: owner.id, parentId: 'root',
    name: saved.name, path: saved.path, isDirectory: false, size: 100, modifiedAt: undefined,
  };
  const job = store.saveJob(jobInput(owner, { status: 'completed', remoteEntry, shareId: saved.id }));
  assert.equal(job.remoteEntry.id, saved.remoteId);
  assert.equal(job.shareId, saved.id);
  assert.equal(job.remoteEntry.modifiedAt, undefined);
  assert.throws(() => store.saveJob({ ...job, remoteEntry: { ...remoteEntry, id: 'wrong-file' } }), /does not match/);
  assert.throws(() => store.saveJob({ ...job, remoteEntry: { ...remoteEntry, accountId: 'wrong-account' } }), /does not match/);
  assert.throws(() => store.saveJob({ ...job, remoteEntry: { ...remoteEntry, id: 123 } }), /entry id/);
  assert.throws(() => store.saveJob({ ...job, provider: 'quark' }), /does not match|provider/);
  assert.deepEqual(store.getJob(job.id), job);
});

test('failed atomic rename rolls back memory, leaves the old file intact and cleans its temporary file', async (t) => {
  const state = await fixture(t);
  const owner = account(state.store);
  const before = fs.readFileSync(state.dbPath);
  const rename = fs.renameSync;
  fs.renameSync = () => { throw Object.assign(new Error('Unit test write denied'), { code: 'EACCES' }); };
  try {
    assert.throws(() => state.store.saveShare(shareInput(owner)), /Unable to persist.*write denied/);
  } finally {
    fs.renameSync = rename;
  }
  assert.deepEqual(state.store.listCards(), []);
  assert.deepEqual(fs.readFileSync(state.dbPath), before);
  assert.deepEqual(fs.readdirSync(path.dirname(state.dbPath)), ['workbench.sqlite']);
  const saved = state.store.saveShare(shareInput(owner));
  state.store.removeAccount(owner.id);
  assert.equal(state.store.getShare(saved.id), null);
  await state.reopen();
  assert.deepEqual(state.store.listAccounts(), []);
});

test('enforces SQLite foreign keys and remote-share uniqueness in the actual saved schema', async (t) => {
  const { store, dbPath } = await fixture(t);
  const owner = account(store);
  const share = store.saveShare(shareInput(owner));
  store.saveJob(jobInput(owner, { status: 'completed', cardId: share.cardId }));
  const db = await inspectDatabase(dbPath);
  try {
    db.run('PRAGMA foreign_keys = ON');
    assert.throws(() => db.run("INSERT INTO files(id, account_id, provider, remote_id, name, path) VALUES ('x', ?, 'quark', 'x', 'x', '/')", [owner.id]), /FOREIGN KEY/);
    assert.throws(() => db.run(`INSERT INTO shares (id, account_id, provider, remote_id, remote_share_id, task_id,
      name, path, url, code, created_at, expires_at, status, card_id, checked_at)
      SELECT 'duplicate', account_id, provider, remote_id, remote_share_id, task_id,
      name, path, url, code, created_at, expires_at, status, card_id, checked_at FROM shares`), /UNIQUE/);
    assert.throws(() => db.run("UPDATE jobs SET card_id = 'missing'"), /FOREIGN KEY/);
    db.run('DELETE FROM cards WHERE id = ?', [share.cardId]);
    assert.equal(scalar(db, 'SELECT card_id FROM jobs'), null);
    assert.equal(scalar(db, 'SELECT count(*) FROM jobs'), 1);
    assert.deepEqual(db.exec('PRAGMA foreign_key_check'), []);
  } finally {
    db.close();
  }
});

test('rejects invalid settings/account changes and consistently rejects reads after close', async (t) => {
  const { store } = await fixture(t);
  const owner = account(store);
  assert.throws(() => store.addAccount({ provider: 'unknown', name: 'Unit test' }), /provider/);
  assert.throws(() => store.updateAccount(owner.id, { provider: 'quark' }), /cannot be changed/);
  assert.throws(() => store.updateAccount(owner.id, { connection: 'pretend-connected' }), /connection/);
  for (const value of [undefined, () => {}, NaN, Infinity, 1n]) assert.throws(() => store.setSetting('invalid', value), /JSON/);
  const circular = {};
  circular.self = circular;
  assert.throws(() => store.setSetting('invalid', circular), /JSON/);
  assert.equal(store.getSetting('invalid', 'absent'), 'absent');
  assert.equal(store.listAccounts()[0].provider, 'baidu');
  store.close();
  store.close();
  for (const read of [() => store.listAccounts(), () => store.listCards(), () => store.listJobs(),
    () => store.getShare('x'), () => store.getShares([]), () => store.getSetting('x', null)]) {
    assert.throws(read, /closed/);
  }
  assert.throws(() => store.renameCard('x', 'Valid title'), /closed/);
  assert.throws(() => store.clearFinishedJobs(), /closed/);
});

test('migrates populated v2 databases atomically to v4, retaining card links and all legacy records', async (t) => {
  let legacy;
  const state = await fixture(t, async (dbPath) => {
    legacy = await createLegacyDatabase(dbPath, 2);
    const bytes = fs.readFileSync(dbPath);
    const rename = fs.renameSync;
    fs.renameSync = () => { throw new Error('Unit test v2 migration write denied'); };
    try {
      await assert.rejects(createStore({ dbPath }), /Unable to persist.*v2 migration write denied/);
    } finally {
      fs.renameSync = rename;
    }
    assert.deepEqual(fs.readFileSync(dbPath), bytes);
    assert.deepEqual(fs.readdirSync(path.dirname(dbPath)), ['workbench.sqlite']);
    const db = await inspectDatabase(dbPath);
    try {
      assert.equal(scalar(db, 'PRAGMA user_version'), 2);
      assert.equal(scalar(db, 'SELECT count(*) FROM jobs WHERE card_id IS NOT NULL'), 2);
      assert.equal(scalar(db, "SELECT count(*) FROM pragma_table_info('accounts') WHERE name = 'quota_json'"), 0);
      assert.equal(scalar(db, "SELECT count(*) FROM pragma_table_info('shares') WHERE name = 'checked_at'"), 0);
    } finally {
      db.close();
    }
  });
  assert.deepEqual(state.store.listAccounts(), [legacy.owner]);
  assert.deepEqual(state.store.listCards(), [legacy.card]);
  assert.deepEqual(state.store.getShare(legacy.share.id), legacy.share);
  assert.deepEqual(state.store.getJob(legacy.jobs[0].id), legacy.jobs[0]);
  assert.equal(state.store.getJob(legacy.jobs[1].id).status, 'interrupted');
  assert.equal(state.store.getJob(legacy.jobs[1].id).cardId, legacy.card.id);
  assert.deepEqual(state.store.getSetting('preferences'), legacy.preferences);
  assert.equal(state.store.getSetting('selectedAccountId'), legacy.owner.id);
  const transfer = state.store.saveJob(jobInput(legacy.owner, { kind: 'transfer', status: 'completed', localPaths: [], cardId: legacy.card.id }));
  const owner = state.store.updateAccount(legacy.owner.id, { quota: { used: 10, total: 100, updatedAt: DATE } });
  const checked = state.store.updateShareStatus(legacy.share.id, 'unknown', DATE);
  const jobs = state.store.listJobs();
  const cards = state.store.listCards();
  for (let reopen = 0; reopen < 2; reopen += 1) {
    await state.reopen();
    assert.deepEqual(state.store.listAccounts(), [owner]);
    assert.deepEqual(state.store.listJobs(), jobs);
    assert.deepEqual(state.store.getJob(transfer.id), transfer);
    assert.deepEqual(state.store.listCards(), cards);
    assert.deepEqual(state.store.getShare(checked.id), checked);
    assert.deepEqual(state.store.getSetting('preferences'), legacy.preferences);
    assert.equal(state.store.getSetting('selectedAccountId'), legacy.owner.id);
  }
  const db = await inspectDatabase(state.dbPath);
  try {
    assert.equal(scalar(db, 'PRAGMA user_version'), 4);
    assert.equal(scalar(db, 'PRAGMA integrity_check'), 'ok');
    assertNoChatSchema(db);
    assert.equal(scalar(db, "SELECT count(*) FROM sqlite_master WHERE name = 'jobs_v3'"), 0);
    assert.equal(scalar(db, 'SELECT id FROM files'), 'legacy-file');
    for (const index of ['jobs_account_status_idx', 'jobs_status_idx', 'jobs_share_idx', 'jobs_card_idx']) {
      assert.equal(scalar(db, `SELECT count(*) FROM sqlite_master WHERE type = 'index' AND name = '${index}'`), 1);
    }
    assert.deepEqual(db.exec('PRAGMA foreign_key_check'), []);
  } finally {
    db.close();
  }
});

test('SQL migration failures leave the complete v2 database untouched', async (t) => {
  await fixture(t, async (dbPath) => {
    await createLegacyDatabase(dbPath, 2);
    const original = fs.readFileSync(dbPath);
    const invalid = await inspectDatabase(dbPath);
    try {
      invalid.run("UPDATE jobs SET account_id = 'missing-account' WHERE id = 'legacy-uploading'");
      fs.writeFileSync(dbPath, Buffer.from(invalid.export()));
    } finally {
      invalid.close();
    }
    const bytes = fs.readFileSync(dbPath);
    await assert.rejects(createStore({ dbPath }), /FOREIGN KEY|invalid local references/);
    assert.deepEqual(fs.readFileSync(dbPath), bytes);
    const db = await inspectDatabase(dbPath);
    try {
      assert.equal(scalar(db, 'PRAGMA user_version'), 2);
      assert.equal(scalar(db, "SELECT count(*) FROM pragma_table_info('accounts') WHERE name = 'quota_json'"), 0);
      assert.equal(scalar(db, "SELECT count(*) FROM sqlite_master WHERE name IN ('bot_sessions', 'bot_messages', 'jobs_v3')"), 0);
    } finally {
      db.close();
    }
    assert.deepEqual(fs.readdirSync(path.dirname(dbPath)), ['workbench.sqlite']);
    fs.writeFileSync(dbPath, original);
  });
});

test('saves, copies and clears account quota without changing existing account metadata', async (t) => {
  const state = await fixture(t);
  const owner = account(state.store);
  assert.equal(Object.hasOwn(owner, 'quota'), false);
  const quota = { used: 12.5, total: 100, updatedAt: DATE };
  const saved = state.store.updateAccount(owner.id, { quota });
  assert.deepEqual(saved.quota, quota);
  quota.used = 99;
  saved.quota.total = 200;
  assert.deepEqual(state.store.listAccounts()[0].quota, { used: 12.5, total: 100, updatedAt: DATE });
  const renamed = state.store.updateAccount(owner.id, { name: 'Quota owner' });
  assert.deepEqual(renamed.quota, { used: 12.5, total: 100, updatedAt: DATE });
  await state.reopen();
  assert.deepEqual(state.store.listAccounts(), [renamed]);
  const cleared = state.store.updateAccount(owner.id, { quota: null });
  assert.equal(Object.hasOwn(cleared, 'quota'), false);
  await state.reopen();
  assert.deepEqual(state.store.listAccounts(), [cleared]);
  const db = await inspectDatabase(state.dbPath);
  try {
    assert.equal(scalar(db, 'SELECT quota_json FROM accounts'), null);
  } finally {
    db.close();
  }
  const empty = { used: 0, total: 0, updatedAt: '2025-01-01T08:00:00+08:00' };
  assert.deepEqual(state.store.updateAccount(owner.id, { quota: empty }).quota, empty);
  assert.equal(Object.hasOwn(state.store.updateAccount(owner.id, { quota: undefined }), 'quota'), false);
});

test('rejects malformed quotas and non-ISO quota timestamps without changing memory or disk', async (t) => {
  const state = await fixture(t);
  const owner = account(state.store);
  const valid = { used: 1, total: 2, updatedAt: DATE };
  const saved = state.store.updateAccount(owner.id, { quota: valid });
  const bytes = fs.readFileSync(state.dbPath);
  const invalid = [false, [], 'quota', {}, { used: 1, total: 2 }];
  for (const key of ['used', 'total']) {
    for (const value of [-1, NaN, Infinity, -Infinity, '1', null, undefined]) invalid.push({ ...valid, [key]: value });
  }
  for (const updatedAt of ['', 'invalid', '2025-01-01', 'January 1, 2025', '2025-02-30T00:00:00.000Z', '2025-01-01T24:00:00Z', null, 123]) {
    invalid.push({ ...valid, updatedAt });
  }
  for (const quota of invalid) assert.throws(() => state.store.updateAccount(owner.id, { quota }), /quota/);
  assert.deepEqual(state.store.listAccounts(), [saved]);
  assert.deepEqual(fs.readFileSync(state.dbPath), bytes);
  await state.reopen();
  assert.deepEqual(state.store.listAccounts(), [saved]);
});

test('statistics follow the exact owner and share through regroup and reopen without losing zeros',async t=>{
  const state=await fixture(t);
  const a=account(state.store),b=account(state.store,'quark');
  const sa=state.store.saveShare(shareInput(a)),sb=state.store.saveShare(shareInput(b));
  const counts={remoteShareId:sa.remoteShareId,downloads:0,saves:4,views:null};
  assert.equal(state.store.saveShareStats(a.id,[counts,{remoteShareId:'absent',saves:42}],DATE),1);
  assert.equal(state.store.getShare(sb.id).stats,undefined);
  assert.deepEqual(state.store.shareStatsTargets(a.id),[{remoteShareId:sa.remoteShareId,syncedAt:DATE}]);
  const merged=state.store.mergeCards(sa.cardId,sb.cardId);
  state.store.splitCard(merged.id);
  await state.reopen();
  assert.deepEqual(state.store.getShare(sa.id).stats,{downloads:0,saves:4,syncedAt:DATE});
  assert.equal(state.store.getShare(sb.id).stats,undefined);
  assert.equal(state.store.getShare(sa.id).checkedAt,undefined);
});

test('sparse share snapshots keep each previous metric, accept zero, and resume when data returns',async t=>{
  const state=await fixture(t),owner=account(state.store,'xunlei');
  const share=state.store.saveShare({...shareInput(owner),url:'https://pan.xunlei.com/s/demo'});
  const remoteShareId=share.remoteShareId;
  const apply=patch=>state.store.saveShareStats(owner.id,[{remoteShareId,...patch}],DATE);
  assert.equal(apply({downloads:2,saves:8,views:3}),1);
  assert.equal(apply({saves:-2,views:9}),1);
  assert.equal(apply({downloads:null,saves:'',views:undefined}),0);
  await state.reopen();
  assert.deepEqual(state.store.getShare(share.id).stats,{downloads:2,saves:8,views:9,syncedAt:DATE});
  assert.equal(apply({downloads:0,saves:12}),1);
  assert.deepEqual(state.store.getShare(share.id).stats,{downloads:0,saves:12,views:9,syncedAt:DATE});
});

test('updates and persists all share statuses with explicit or default check timestamps', async (t) => {
  const state = await fixture(t);
  const owner = account(state.store);
  const share = state.store.saveShare(shareInput(owner));
  assert.equal(Object.hasOwn(share, 'checkedAt'), false);
  for (const status of ['active', 'expired', 'revoked', 'unknown']) {
    const updated = state.store.updateShareStatus(share.id, status, DATE);
    assert.deepEqual(updated, { ...share, status, checkedAt: DATE });
    assert.deepEqual(state.store.getShares([share.id]), [updated]);
    assert.deepEqual(state.store.listCards()[0].shares, [updated]);
    await state.reopen();
    assert.deepEqual(state.store.getShare(share.id), updated);
  }
  const startedAt = Date.now();
  const checked = state.store.updateShareStatus(share.id, 'active');
  assert.ok(Date.parse(checked.checkedAt) >= startedAt);
  assert.deepEqual(state.store.saveShare(shareInput(owner)), checked);
  const bytes = fs.readFileSync(state.dbPath);
  assert.throws(() => state.store.updateShareStatus('missing', 'active'), /Share not found/);
  for (const status of [null, '', 'valid', 'ACTIVE', 123]) {
    assert.throws(() => state.store.updateShareStatus(share.id, status), /status/);
  }
  for (const checkedAt of [null, '', 'invalid', 123]) {
    assert.throws(() => state.store.updateShareStatus(share.id, 'active', checkedAt), /checkedAt/);
  }
  assert.deepEqual(state.store.getShare(share.id), checked);
  assert.deepEqual(fs.readFileSync(state.dbPath), bytes);
});

test('saveJobs persists once and keeps batchId outside options through updates and restart', async (t) => {
  const state = await fixture(t);
  const { store } = state;
  const batchId = randomUUID();
  const jobs = [account(store), account(store, 'quark')].map((owner) =>
    jobInput(owner, { kind: 'transfer', localPaths: [], batchId }));
  const settings = {
    [`transfer-input:${jobs[0].id}`]: { url: 'https://pan.baidu.com/s/1First', code: 'a1b2' },
    [`transfer-input:${jobs[1].id}`]: { url: 'https://pan.quark.cn/s/second', code: 'c3d4' },
    preferences: { nested: [null, true, 5] },
  };
  const rename = t.mock.method(fs, 'renameSync');
  assert.deepEqual(store.saveJobs(jobs, settings), jobs);
  assert.equal(rename.mock.callCount(), 1);
  rename.mock.restore();
  assert.deepEqual(store.nextQueuedJob(jobs[0].accountId), jobs[0]);
  const updated = store.saveJob({ ...jobs[0], batchId: undefined, status: 'transferring' });
  assert.deepEqual(updated, { ...jobs[0], status: 'transferring' });
  const [finished] = store.saveJobs([{ ...jobs[1], status: 'completed' }]);
  await state.reopen();
  assert.deepEqual(state.store.getJob(finished.id), { ...jobs[1], status: 'completed' });
  const interrupted = state.store.getJob(updated.id);
  assert.equal(interrupted.status, 'interrupted');
  assert.equal(interrupted.batchId, batchId);
  assert.deepEqual(interrupted.options, jobs[0].options);
  for (const [key, value] of Object.entries(settings)) assert.deepEqual(state.store.getSetting(key), value);
});

test('saveJobs rolls back inserts, updates and settings on a later invalid job or setting', async (t) => {
  const state = await fixture(t);
  const { store } = state;
  const owner = account(store);
  const original = store.saveJob(jobInput(owner, { status: 'completed' }));
  store.setSetting('existing', 'before');
  const bytes = fs.readFileSync(state.dbPath);
  const added = jobInput(owner, { kind: 'transfer' });
  const jobs = [{ ...original, status: 'failed' }, added];
  const key = `transfer-input:${added.id}`;
  const settings = { existing: 'after', [key]: { url: 'https://pan.baidu.com/s/1Test', code: 'a1b2' } };
  assert.throws(() => store.saveJobs([...jobs, jobInput(owner, { accountId: 'missing' })], settings), /Account not found/);
  assert.throws(() => store.saveJobs([...jobs, jobInput(owner, { remoteEntry: { id: 42 } })], settings), /Remote entry id/);
  assert.throws(() => store.saveJobs([...jobs, jobInput(owner, { batchId: 42 })], settings), /batchId/);
  assert.throws(() => store.saveJobs(jobs, { ...settings, invalid: { nested: undefined } }), /JSON/);
  assert.throws(() => store.saveJobs(jobs, { ...settings, '': 1 }), /Setting key/);
  assert.throws(() => store.saveJobs(added), /array/);
  assert.throws(() => store.saveJobs(jobs, []), /object/);
  assert.deepEqual(store.listJobs(), [original]);
  assert.equal(store.getSetting('existing'), 'before');
  assert.equal(store.getSetting(key), undefined);
  assert.deepEqual(fs.readFileSync(state.dbPath), bytes);
  await state.reopen();
  assert.deepEqual(state.store.listJobs(), [original]);
  assert.equal(state.store.getSetting('existing'), 'before');
  assert.equal(state.store.getSetting(key), undefined);
});

test('listTransferHistory joins only transfer inputs and optional phases without exposing codes or entries', async (t) => {
  const state = await fixture(t);
  const { store } = state;
  const owner = account(store);
  const other = account(store, 'quark');
  const first = jobInput(owner, { kind: 'transfer', status: 'failed' });
  const remoteEntry = {
    id: 'entry', provider: other.provider, accountId: other.id, parentId: '0',
    name: 'file', path: '/file', isDirectory: false, size: 100,
  };
  const second = jobInput(other, { kind: 'transfer', status: 'completed', remoteEntry });
  const upload = jobInput(owner);
  const input = { url: 'https://pan.baidu.com/s/1First', code: 'a1b2' };
  const otherInput = { url: 'https://pan.quark.cn/s/second', code: 'c3d4' };
  store.saveJobs([first, second, upload, jobInput(owner, { kind: 'transfer' })], {
    [`transfer-input:${first.id}`]: input,
    [`transfer-input:${second.id}`]: otherInput,
    [`transfer-attempt:${second.id}`]: { phase: 'ready', entries: [remoteEntry] },
    [`transfer-input:${upload.id}`]: input,
    'transfer-input:no-job': input,
  });
  const expected = [
    { id: second.id, accountId: other.id, provider: other.provider, target: second.target,
      status: 'completed', hasRemoteEntry: true, url: otherInput.url, phase: 'ready' },
    { id: first.id, accountId: owner.id, provider: owner.provider, target: first.target,
      status: 'failed', hasRemoteEntry: false, url: input.url },
  ];
  assert.deepEqual(store.listTransferHistory(), expected);
  await state.reopen();
  assert.deepEqual(state.store.listTransferHistory(), expected);
});

test('nextQueuedJob is FIFO by timestamp then insertion order within each account', async (t) => {
  const state = await fixture(t);
  const { store } = state;
  const owner = account(store);
  const other = jobInput(account(store));
  const late = jobInput(owner, { createdAt: '2025-01-02T00:00:00.000Z' });
  const first = jobInput(owner, { id: 'z', kind: 'transfer' });
  const tied = jobInput(owner, { id: 'a', kind: 'share' });
  store.saveJobs([other, late, jobInput(owner, { status: 'uploading' }), first, tied]);
  for (const job of [first, tied, late]) {
    assert.deepEqual(store.nextQueuedJob(owner.id), job);
    store.saveJob({ ...job, status: 'completed' });
  }
  assert.equal(store.nextQueuedJob(owner.id), null);
  assert.deepEqual(store.nextQueuedJob(other.accountId), other);
  await state.reopen();
  assert.equal(state.store.nextQueuedJob(other.accountId), null);
});

test('job deletion cleans only exact job settings and keeps active share locations and other accounts', async (t) => {
  const state = await fixture(t);
  const { store } = state;
  const owner = account(store);
  const other = account(store);
  const share = store.saveShare(shareInput(other));
  const finished = jobInput(other, { id: 'done', kind: 'transfer', status: 'completed', shareId: share.id });
  const removed = jobInput(owner, { id: 'pending', kind: 'transfer' });
  const kept = jobInput(other, { id: 'pending:share:1', kind: 'share', status: 'interrupted' });
  const prefixes = ['transfer-input:', 'transfer-attempt:', 'share-attempt:', 'upload-attempt:'];
  const locationKey = `file-location:${share.accountId}:${share.remoteId}`;
  const settings = { [locationKey]: { id: share.remoteId }, 'transfer-input:done:extra': 'unrelated' };
  for (const job of [finished, removed, kept]) {
    for (const prefix of prefixes) settings[prefix + job.id] = job.id;
  }
  store.saveJobs([finished, removed, kept], settings);
  assert.deepEqual(store.clearFinishedJobs(), { removed: 1 });
  for (const prefix of prefixes) {
    assert.equal(store.getSetting(prefix + finished.id), undefined);
    assert.equal(store.getSetting(prefix + removed.id), removed.id);
    assert.equal(store.getSetting(prefix + kept.id), kept.id);
  }
  store.removeAccount(owner.id);
  await state.reopen();
  assert.deepEqual(state.store.listJobs(), [kept]);
  for (const prefix of prefixes) {
    assert.equal(state.store.getSetting(prefix + finished.id), undefined);
    assert.equal(state.store.getSetting(prefix + removed.id), undefined);
    assert.equal(state.store.getSetting(prefix + kept.id), kept.id);
  }
  assert.equal(state.store.getSetting('transfer-input:done:extra'), 'unrelated');
  assert.deepEqual(state.store.getSetting(locationKey), { id: share.remoteId });
  assert.deepEqual(state.store.getShare(share.id), share);
});

test('round-trips transfer jobs through saveJob/getJob/listJobs and interrupts every active transfer state', async (t) => {
  const state = await fixture(t);
  const owners = [account(state.store), account(state.store, 'quark')];
  const active = ['queued', 'uploading', 'confirming', 'sharing', 'transferring'];
  const terminal = ['completed', 'failed', 'cancelled', 'interrupted'];
  const jobs = owners.flatMap((owner) => [...active, ...terminal].map((status) => {
    const input = jobInput(owner, { kind: 'transfer', status, localPaths: [] });
    const saved = state.store.saveJob(input);
    assert.deepEqual(saved, input);
    assert.deepEqual(state.store.getJob(saved.id), input);
    return saved;
  }));
  assert.deepEqual(state.store.listJobs(), [...jobs].reverse());
  assert.throws(() => state.store.saveJob({ ...jobs[0], kind: 'upload' }), /cannot be changed/);
  assert.throws(() => state.store.saveJob(jobInput(owners[0], { kind: 'copy' })), /kind/);
  await state.reopen();
  for (const job of jobs) {
    const restored = state.store.getJob(job.id);
    assert.equal(restored.kind, 'transfer');
    assert.equal(restored.status, active.includes(job.status) ? 'interrupted' : job.status);
    assert.equal(restored.progress, job.progress);
    assert.equal(restored.transferred, job.transferred);
    if (terminal.includes(job.status)) assert.deepEqual(restored, job);
  }
  const restored = state.store.listJobs();
  await state.reopen();
  assert.deepEqual(state.store.listJobs(), restored);
});

test('failed persistence rolls back quotas and share checks', async (t) => {
  const state = await fixture(t);
  const owner = account(state.store);
  const share = state.store.saveShare(shareInput(owner));
  const bytes = fs.readFileSync(state.dbPath);
  const rename = fs.renameSync;
  fs.renameSync = () => { throw new Error('Unit test new API write denied'); };
  try {
    const writes = [
      () => state.store.updateAccount(owner.id, { quota: { used: 1, total: 2, updatedAt: DATE } }),
      () => state.store.updateShareStatus(share.id, 'revoked'),
    ];
    for (const write of writes) {
      assert.throws(write, /Unable to persist.*new API write denied/);
      assert.deepEqual(state.store.listAccounts(), [owner]);
      assert.deepEqual(state.store.getShare(share.id), share);
      assert.deepEqual(fs.readFileSync(state.dbPath), bytes);
      assert.deepEqual(fs.readdirSync(path.dirname(state.dbPath)), ['workbench.sqlite']);
    }
  } finally {
    fs.renameSync = rename;
  }
  await state.reopen();
  assert.deepEqual(state.store.listAccounts(), [owner]);
  assert.deepEqual(state.store.getShare(share.id), share);
});

test('rejects non-SQLite existing data without overwriting it', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), '.store-test-'));
  const dbPath = path.join(directory, 'not-sqlite.db');
  t.after(() => {
    removeTestDirectory(directory);
    assert.equal(fs.existsSync(directory), false, 'The test fixture must be removed after the test.');
  });
  fs.writeFileSync(dbPath, 'Unit test existing data');
  await assert.rejects(createStore({ dbPath }), /not a SQLite/);
  assert.equal(fs.readFileSync(dbPath, 'utf8'), 'Unit test existing data');
  await assert.rejects(createStore(), /dbPath/);
  await assert.rejects(createStore({ dbPath: ':memory:' }), /persistent/);
});

test('createCard supports pre-bound multi-upload placeholder cards hidden until shares arrive', async (t) => {
  const state = await fixture(t);
  const baidu = account(state.store, 'baidu');
  const quark = account(state.store, 'quark');
  const placeholder = state.store.createCard({ title: '  Multi-drive pack  ' });
  assert.equal(placeholder.title, 'Multi-drive pack');
  assert.deepEqual(placeholder.shares, []);
  assert.deepEqual(state.store.listCards(), []);
  const j1 = state.store.saveJob(jobInput(baidu, { status: 'queued', cardId: placeholder.id }));
  const j2 = state.store.saveJob(jobInput(quark, { status: 'uploading', cardId: placeholder.id }));
  assert.equal(j1.cardId, placeholder.id);
  assert.equal(j2.cardId, placeholder.id);
  // Active jobs keep the placeholder card alive across orphan cleanup (e.g. clearFinishedJobs).
  assert.deepEqual(state.store.clearFinishedJobs(), { removed: 0 });
  const s1 = state.store.saveShare(shareInput(baidu, { cardId: placeholder.id }));
  const s2 = state.store.saveShare(shareInput(quark, { cardId: placeholder.id }));
  const cards = state.store.listCards();
  assert.equal(cards.length, 1);
  assert.equal(cards[0].id, placeholder.id);
  assert.equal(cards[0].title, 'Multi-drive pack');
  assert.deepEqual(cards[0].shares, [s1, s2]);
  // Unused placeholder card whose jobs all failed is cleaned up once finished jobs are cleared.
  const unused = state.store.createCard({ title: 'Unused batch' });
  state.store.saveJob(jobInput(baidu, { status: 'failed', cardId: unused.id }));
  assert.equal(state.store.listCards().length, 1);
  assert.deepEqual(state.store.clearFinishedJobs(), { removed: 1 });
  assert.throws(() => state.store.renameCard(unused.id, 'Gone'), /Card not found/);
});
