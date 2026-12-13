'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { inspectProfile } = require('../electron/providers/mobile-profile.cjs');

const home = 'https://yun.139.com/w/';
const unknown = { connection: 'unknown' };
const signedOut = { connection: 'login_required' };

// Synthetic selector matches only. No browser, network, or stored site profile.
function field(innerText, overrides = {}) {
  return {
    innerText, closest: () => null, querySelector: () => null,
    checkVisibility: () => true,
    getBoundingClientRect: () => ({ width: 80, height: 20, left: 10, top: 10, right: 90, bottom: 30 }),
    ...overrides,
  };
}

function panel(fields) {
  return {
    closest: () => null,
    querySelectorAll(selector) {
      return selector.split(/,\s*/).filter(key => Object.hasOwn(fields, key))
        .map(key => typeof fields[key] === 'string' ? field(fields[key]) : fields[key]);
    },
  };
}

async function inspect(fields, { url = home, page = url, after = url, loading = false, destroyed = false } = {}) {
  const accesses = [];
  const document = { ...panel(fields), readyState: loading ? 'loading' : 'complete', hidden: true };
  for (const key of ['cookie', 'body', 'title']) {
    Object.defineProperty(document, key, { get() { accesses.push(key); } });
  }
  let current = url;
  const result = await inspectProfile({
    get session() { accesses.push('session'); },
    webContents: {
      getURL: () => current, isDestroyed: () => destroyed,
      async executeJavaScript(source, gesture) {
        if (gesture !== false || destroyed || !url.startsWith(home)) accesses.push('unexpected execution');
        current = after;
        const snapshot = vm.runInNewContext(source, {
          document, location: new URL(page), innerWidth: 1200, innerHeight: 800,
        }, { timeout: 1000 });
        if (/138[ -]?0000[ -]?1234/.test(snapshot?.name)) accesses.push('unmasked phone');
        return snapshot;
      },
    },
  });
  assert.deepEqual(accesses, []);
  return result;
}

test('the visible nickname wins over the account label, including during hidden-window restore', async () => {
  assert.deepEqual(await inspect({
    '.user-info': panel({ '.nick-name': '  纸飞机 Sky  ', '.user-name': '130' + '0'.repeat(8), '.user-avatar': '' }),
    '.space-info': '已用 128 GB / 2 TB',
  }), { connection: 'connected', name: '纸飞机 Sky', quota: { used: 128 * 1024 ** 3, total: 2 * 1024 ** 4 } });
});

test('phone labels are masked; absent, unsupported or conflicting meters do not invent a quota', async () => {
  for (const name of ['130' + '0'.repeat(8), '+86 130 0000 0000', '130****0000']) {
    const header = panel({ '.userName': name, '.userAvatar': '' });
    for (const meters of [{}, { '.capacity': '剩余 8 GB / 1 TB' }, { '.capacity': '50%' },
      { '.capacity': '1G/2T', '.user-space': '2G/3T' }]) {
      assert.deepEqual(await inspect({ header, ...meters }), { connection: 'connected', name: '130****0000' });
    }
  }
});

test('a personal meter can corroborate a visible account label without an avatar', async () => {
  const header = panel({ '.user-name': '小舟' });
  assert.deepEqual(await inspect({ header, '.user-space': '0 B / 1,024 GB' }), {
    connection: 'connected', name: '小舟', quota: { used: 0, total: 1024 ** 4 },
  });
});

test('only rendered sign-in controls signal login_required, not a loading shell', async () => {
  const login = { '.login-base .default_box_login': '登录/注册' };
  assert.deepEqual(await inspect(login), signedOut);
  assert.deepEqual(await inspect({ '.login-base .login-tab .tab-item': '短信登录' }), signedOut);
  assert.deepEqual(await inspect(login, { loading: true }), unknown);
  assert.deepEqual(await inspect({ '.login-base': '', '.login-base .default_box_login': '' }), unknown);
  assert.deepEqual(await inspect({ '.login-form button': '免费领取' }), unknown);
});

test('incomplete, unrelated, anonymous and promotional UI is not a profile', async () => {
  const meter = { '.space-info': '1G/2T' };
  const user = name => panel({ '.user-name': name, '.user-avatar': '' });
  for (const fields of [{}, meter, { header: panel({ '.user-name': '小舟' }) },
    { '.file-list': user('文件名'), ...meter }, { header: user('甲'), '.user-info': user('乙') }]) {
    assert.deepEqual(await inspect(fields), unknown);
  }
  for (const name of ['匿名用户', '游客', 'Guest', '立即登录', '中国移动云盘', '开通会员', '免费领取 2TB', '加载中...']) {
    assert.deepEqual(await inspect({ header: user(name), ...meter }), unknown);
  }
});

test('hidden, offscreen and editable fields are skipped before their text is read', async () => {
  const reads = [];
  function forbidden(overrides) {
    const element = field('', overrides);
    Object.defineProperty(element, 'innerText', { get() { reads.push('forbidden'); } });
    return element;
  }
  assert.deepEqual(await inspect({
    '.login-base .default_box_login': forbidden({ checkVisibility: () => false }),
    header: panel({ '.nick-name': forbidden({ closest: () => ({}) }), '.user-name': '小舟', '.user-photo': '' }),
    '.space-info': forbidden({ getBoundingClientRect: () => ({ width: 30, height: 10, right: -1, bottom: 20 }) }),
    '.capacity': forbidden({ querySelector: () => ({}) }),
    '.user-space': forbidden({ closest: selector => selector.includes('.family-space') ? {} : null }),
    '.storage-info': forbidden({ closest: selector => selector.includes('.promotion') ? {} : null }),
  }), { connection: 'connected', name: '小舟' });
  assert.deepEqual(reads, []);
});

test('reject untrusted pages, share pages, navigation races and unavailable renderers', async () => {
  const fields = { header: panel({ '.user-name': '小舟', '.user-avatar': '' }) };
  for (const url of ['http://yun.139.com/w/', 'https://yun.139.com.example/w/', 'https://passport.139.com/', 'https://yun.139.com:444/w/']) {
    assert.deepEqual(await inspect(fields, { url }), unknown);
  }
  for (const options of [{ page: 'https://example.org/w/' }, { page: 'https://yun.139.com/shareweb/' },
    { after: home + '#/other' }, { destroyed: true }]) {
    assert.deepEqual(await inspect(fields, options), unknown);
  }
  assert.deepEqual(await inspectProfile({ webContents: {
    getURL: () => home, executeJavaScript: async () => { throw new Error('renderer gone'); },
  } }), unknown);
});
