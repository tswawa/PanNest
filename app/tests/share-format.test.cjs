'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { formatShare, formatShares, formatSharesCsv } = require('../electron/share-format.cjs');

const CSV_HEADER = '\u5361\u7247\u540d\u79f0,\u6587\u4ef6\u540d,\u7f51\u76d8,\u8d26\u53f7,\u8def\u5f84,\u5206\u4eab\u94fe\u63a5,\u63d0\u53d6\u7801,\u72b6\u6001,\u8fc7\u671f\u65f6\u95f4,\u521b\u5efa\u65f6\u95f4';

function share(patch = {}) {
  return { provider: 'baidu', url: 'https://pan.baidu.com/s/1UnitTestToken', code: '', status: 'active', ...patch };
}

test('formats only URL and a separate extraction code, preserving query and fragment', () => {
  const url = 'https://pan.baidu.com/s/1UnitTestToken?pwd=a1B2&from=share#list/path=%2Fdocs';
  assert.equal(formatShare(share({ url, code: 'a1B2' })), `${url}\na1B2`);
  assert.equal(formatShare(share()), 'https://pan.baidu.com/s/1UnitTestToken');
  assert.equal(formatShare(share({ provider: 'quark', url: 'https://pan.quark.cn/s/UnitTestToken?pwd=A1b2#folder', code: 'A1b2' })),
    'https://pan.quark.cn/s/UnitTestToken?pwd=A1b2#folder\nA1b2');
});

test('accepts Baidu share/init identifiers and keeps necessary query parameters', () => {
  for (const url of [
    'https://pan.baidu.com/share/init?surl=UnitTestToken&pwd=a1b2#share',
    'https://pan.baidu.com/share/init?shareid=123456&uk=987654&pwd=a1b2',
    'https://pan.baidu.com/share/link?shareid=123456&uk=987654#list',
    'https://yun.baidu.com/s/1UnitTestToken?pwd=a1b2',
  ]) {
    assert.equal(formatShare(share({ url })), url);
  }
});

test('formats empty and multiple selections without labels or trailing blank lines', () => {
  assert.equal(formatShares([]), '');
  const first = share({ code: 'a1b2' });
  const second = share({ provider: 'quark', url: 'https://pan.quark.cn/s/UnitTestToken' });
  assert.equal(formatShares([first, second]), `${first.url}\na1b2\n\n${second.url}`);
});

test('never includes record metadata or labels in pure-link output', () => {
  const first = share({
    code: 'a1B2', name: 'Untrusted title\nhttps://evil.example/',
    path: '/private/file.zip', title: 'Do not copy this label', accountId: 'private-account',
  });
  const second = share({ provider: 'quark', url: 'https://pan.quark.cn/s/UnitTestToken', code: null });
  const third = share({ url: 'https://yun.baidu.com/share/link?shareid=123&uk=456', code: 'C3d4' });
  const expected = `${first.url}\na1B2\n\n${second.url}\n\n${third.url}\nC3d4`;
  assert.equal(formatShare(first), `${first.url}\na1B2`);
  assert.equal(formatShares([first, second, third]), expected);
  assert.equal(expected.endsWith('\n'), false);
  assert.equal(expected.includes('\r'), false);
});

test('rejects provider download URLs and invalid share identifiers throughout a selection', () => {
  const cases = [
    ['baidu', 'https://pan.baidu.com/api/download?fsid=123'],
    ['baidu', 'https://pan.baidu.com/share/download?shareid=123&uk=456'],
    ['baidu', 'https://pan.baidu.com/rest/2.0/pcs/file?method=download&path=%2Ffile.zip'],
    ['baidu', 'https://pan.baidu.com/share/link?shareid=123&uk=invalid'],
    ['baidu', 'https://yun.baidu.com/s/1UnitTestToken/download'],
    ['quark', 'https://pan.quark.cn/1/clouddrive/file/download?fid=123'],
    ['quark', 'https://pan.quark.cn/file/download?fid=123'],
    ['quark', 'https://pan.quark.cn/s/UnitTestToken/download'],
    ['quark', 'https://drive-pc.quark.cn/1/clouddrive/file/download?fid=123'],
    ['quark', 'https://pan.quark.cn/share/link?shareid=123&uk=456'],
  ];
  for (const [provider, url] of cases) {
    const invalid = share({ provider, url });
    assert.throws(() => formatShare(invalid), Error, url);
    assert.throws(() => formatShares([invalid, share()]), Error, url);
    assert.throws(() => formatShares([share(), invalid]), Error, url);
  }
});

test('rejects every raw and percent-encoded C0 and C1 control character in URLs', () => {
  for (let code = 0; code <= 0x9f; code += 1) {
    if (code > 0x1f && code < 0x7f) continue;
    const character = String.fromCharCode(code);
    for (const suffix of [character, encodeURIComponent(character)]) {
      const url = `${share().url}?note=${suffix}`;
      assert.throws(() => formatShare(share({ url })), Error, JSON.stringify(url));
    }
  }
});

test('rejects incorrect providers, hosts, protocols, userinfo and non-share routes', () => {
  const invalidUrls = [
    'http://pan.baidu.com/s/1UnitTestToken',
    'javascript:alert(1)',
    'file:///s/1UnitTestToken',
    '//pan.baidu.com/s/1UnitTestToken',
    'https://pan.baidu.com.evil.example/s/1UnitTestToken',
    'https://evilpan.baidu.com/s/1UnitTestToken',
    'https://pan.baidu.com./s/1UnitTestToken',
    'https://evil.example/?url=https://pan.baidu.com/s/1UnitTestToken',
    'https://pan.baidu.com@evil.example/s/1UnitTestToken',
    'https://user:password@pan.baidu.com/s/1UnitTestToken',
    'https://@pan.baidu.com/s/1UnitTestToken',
    'https://pan.baidu.com:8443/s/1UnitTestToken',
    'https://pan.baidu.com/disk/main',
    'https://pan.baidu.com/s/',
    'https://pan.baidu.com/s/1UnitTestToken/download',
    'https://pan.baidu.com/share/init',
    'https://pan.baidu.com/share/init?pwd=a1b2',
    'https://pan.baidu.com/share/init?shareid=123456',
    'https://pan.baidu.com/share/init?surl=',
    'https://d.pcs.baidu.com/file/unit-test',
    'https://pan.quark.cn/s/UnitTestToken',
  ];
  for (const url of invalidUrls) {
    assert.throws(() => formatShare(share({ url })), Error, url);
  }
  assert.throws(() => formatShare(share({ provider: 'other' })), /provider/i);
  assert.throws(() => formatShare(share({ provider: 'quark' })), /host/i);
  assert.throws(() => formatShare(share({ provider: 'quark', url: 'https://drive.quark.cn/s/UnitTestToken' })), /host/i);
  assert.throws(() => formatShare(share({ provider: 'quark', url: 'https://pan.quark.cn/share/init?surl=UnitTestToken' })), /share link/i);
});

test('rejects raw and encoded control characters, whitespace, malformed escapes and backslashes', () => {
  const invalidUrls = [
    ' https://pan.baidu.com/s/1UnitTestToken',
    'https://pan.baidu.com/s/1UnitTestToken ',
    'https://pan.baidu.com/s/1UnitTestToken\n',
    'https://pan.bai\tdu.com/s/1UnitTestToken',
    'https://pan.baidu.com/s/1UnitTestToken?pwd=ab\0cd',
    'https://pan.baidu.com/s/1UnitTestToken?pwd=%0aabcd',
    'https://pan.baidu.com/s/1UnitTestToken#%00',
    'https://pan.baidu.com/s/1UnitTestToken?pwd=%7f',
    'https://pan.baidu.com/s/1UnitTestToken?pwd=%C2%85',
    'https://pan.baidu.com/s/1UnitTestToken?pwd=%ZZ',
    'https://pan.baidu.com/s/1UnitTestToken?text=two words',
    'https://pan.baidu.com\\s\\1UnitTestToken',
    'https://pan.baidu.com\\@evil.example/s/1UnitTestToken',
  ];
  for (const url of invalidUrls) assert.throws(() => formatShare(share({ url })), Error, JSON.stringify(url));
});

test('rejects extraction-code labels and line injection', () => {
  for (const code of ['code: a1b2', 'a1b2\nhttps://evil.example/', 'a1b2\r', ' a1b2', 'a1 b2', '\0', 1234]) {
    assert.throws(() => formatShare(share({ code })), /code/i);
  }
});

test('does not silently omit expired or revoked records in a selection', () => {
  for (const status of ['expired', 'revoked']) {
    assert.throws(() => formatShare(share({ status })), new RegExp(status));
    assert.throws(() => formatShares([share(), share({ status })]), new RegExp(status));
  }
  assert.throws(() => formatShare(share({ expiresAt: '2000-01-01T00:00:00.000Z' })), /expired/);
  assert.throws(() => formatShares([share(), share({ expiresAt: '2000-01-01T00:00:00.000Z' })]), /expired/);
  assert.throws(() => formatShare(share({ expiresAt: 'invalid' })), /expiry/);
  assert.equal(formatShare(share({ status: 'unknown', expiresAt: '2999-01-01T00:00:00.000Z' })), share().url);
});

test('CSV exports real counters with zero distinct from unavailable; plain links stay unchanged',()=>{
  const record=share({stats:{downloads:0,views:12,syncedAt:'2026-05-01T03:00:00Z'}});
  const csv=formatSharesCsv([record]);
  assert.match(csv,/下载量,转存量,浏览量,统计同步时间/);
  assert.ok(csv.endsWith(',0,,12,2026-05-01T03:00:00Z'));
  assert.equal(formatShare(record),formatShare(share()));
});

test('CSV emits the exact Chinese header with a UTF-8 BOM, even for no shares', () => {
  const output = formatSharesCsv([]);
  assert.equal(output, `\uFEFF${CSV_HEADER}`);
  assert.deepEqual(Buffer.from(output, 'utf8').subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]));
  assert.equal(output.endsWith('\r\n'), false);
});

test('CSV joins card and account metadata, labels both providers and every share status, and uses CRLF rows', () => {
  const statuses = ['active', 'expired', 'revoked', 'unknown'];
  const labels = ['\u6709\u6548', '\u5df2\u8fc7\u671f', '\u5df2\u64a4\u9500', '\u5f85\u6838\u9a8c'];
  const shares = statuses.map((status, index) => share({
    provider: index % 2 ? 'quark' : 'baidu',
    url: index % 2 ? 'https://pan.quark.cn/s/TestToken' : 'https://pan.baidu.com/s/TestToken',
    cardId: 'card-1', accountId: 'account-1', name: `file-${index}.zip`, path: `/file-${index}.zip`,
    status, code: 'A1b2', expiresAt: '2025-01-02T00:00:00.000Z', createdAt: '2025-01-01T00:00:00.000Z',
  }));
  const output = formatSharesCsv(shares, {
    cards: [{ id: 'other-card', title: 'Wrong card' }, { id: 'card-1', title: 'Collection' }],
    accounts: [{ id: 'other-account', name: 'Wrong account' }, { id: 'account-1', name: 'Personal' }],
  });
  assert.equal(output, `\uFEFF${[
    CSV_HEADER,
    ...shares.map((record, index) => [
      'Collection', record.name, index % 2 ? '\u5938\u514b\u7f51\u76d8' : '\u767e\u5ea6\u7f51\u76d8', 'Personal',
      record.path, record.url, 'A1b2', labels[index], record.expiresAt, record.createdAt,
    ].join(',')),
  ].join('\r\n')}`);
  assert.equal(output.replace(/\r\n/g, '').includes('\n'), false);
  assert.equal(output.replace(/\r\n/g, '').includes('\r'), false);
});

test('CSV uses empty fields for missing metadata and preserves valid HTTPS URLs without an apostrophe', () => {
  const record = share({ url: 'https://pan.baidu.com/s/TestToken?pwd=A1b2&from=share#folder', code: null });
  const output = formatSharesCsv([record]);
  assert.equal(output, `\uFEFF${CSV_HEADER}\r\n,,\u767e\u5ea6\u7f51\u76d8,,,${record.url},,\u6709\u6548,,`);
  assert.equal(output.includes(`'${record.url}`), false);
});

test('CSV escapes commas, double quotes, CR and LF according to RFC 4180', () => {
  const record = share({
    cardId: 'card', accountId: 'account', name: 'line1\r\nline2.zip', path: '/a,b', code: 'A1b2',
    createdAt: '2025-01-01T00:00:00.000Z',
  });
  const output = formatSharesCsv([record], {
    cards: [{ id: 'card', title: 'Plan, "quoted"' }], accounts: [{ id: 'account', name: 'She said "yes"' }],
  });
  const row = `"Plan, ""quoted""","line1\r\nline2.zip",\u767e\u5ea6\u7f51\u76d8,"She said ""yes""","/a,b",${record.url},A1b2,\u6709\u6548,,${record.createdAt}`;
  assert.equal(output, `\uFEFF${CSV_HEADER}\r\n${row}`);
  assert.equal(formatSharesCsv([share({ name: 'line1\nline2' })]).includes('"line1\nline2"'), true);
});

test('CSV neutralizes every Excel formula prefix in all text columns before quoting', () => {
  for (const prefix of ['=', '+', '-', '@', '\t', '\r']) {
    const value = `${prefix}SUM(1,2)`;
    const record = {
      cardId: 'card', accountId: 'account', name: value, provider: value, path: value, url: value,
      code: value, status: value, expiresAt: value, createdAt: value,
    };
    const output = formatSharesCsv([record], {
      cards: [{ id: 'card', title: value }], accounts: [{ id: 'account', name: value }],
    });
    assert.equal(output, `\uFEFF${CSV_HEADER}\r\n${Array(10).fill(`"'${value}"`).join(',')}`, JSON.stringify(prefix));
  }
  const record = share({ name: '=HYPERLINK("https://evil.example/","click")' });
  assert.equal(formatSharesCsv([record]).includes('"\'=HYPERLINK(""https://evil.example/"",""click"")"'), true);
  assert.equal(formatSharesCsv([share({ name: "'already safe" })]).includes(",'already safe,"), true);
});

test('CSV export never changes or decorates the strictly pure formatShares output', () => {
  const records = [
    Object.freeze(share({
      code: 'A1b2', cardId: 'card', accountId: 'account', name: '=SUM(1,2)', path: '/private/file',
      checkedAt: '2025-01-01T00:00:00.000Z', createdAt: '2025-01-01T00:00:00.000Z',
    })),
    Object.freeze(share({ provider: 'quark', url: 'https://pan.quark.cn/s/TestToken' })),
  ];
  const expected = `${records[0].url}\nA1b2\n\n${records[1].url}`;
  assert.equal(formatShares(records), expected);
  assert.ok(formatSharesCsv(records, {
    cards: [{ id: 'card', title: 'CSV only title' }], accounts: [{ id: 'account', name: 'CSV only account' }],
  }).includes('CSV only title'));
  assert.equal(formatShares(records), expected);
  assert.equal(formatShares(records).includes('\uFEFF'), false);
  assert.equal(formatShares(records).includes('\r'), false);
});

test('CSV rejects invalid collections and sparse share arrays', () => {
  for (const input of [undefined, null, {}, 'text']) assert.throws(() => formatSharesCsv(input), /arrays/);
  assert.throws(() => formatSharesCsv([], { cards: null }), /arrays/);
  assert.throws(() => formatSharesCsv([], { accounts: {} }), /arrays/);
  assert.throws(() => formatSharesCsv(new Array(1)), /record/);
  assert.throws(() => formatSharesCsv([null]), /record/);
});

test('rejects invalid records and sparse arrays instead of emitting incomplete results', () => {
  for (const input of [undefined, null, 'text', [], 1]) assert.throws(() => formatShare(input));
  assert.throws(() => formatShare(share({ status: 'invalid' })), /status/);
  assert.throws(() => formatShares(null), /array/);
  assert.throws(() => formatShares(new Array(1)), /record/);
});


test("UC and Xunlei use the same pure-link output and preserve their actual extraction codes",()=>{
  for(const [provider,url] of [["uc","https://drive.uc.cn/s/NativeUC"],["xunlei","https://pan.xunlei.com/s/NativeXL"]]){
    assert.equal(formatShare(share({provider,url,code:'A1b2'})),url+'\nA1b2');
    assert.throws(()=>formatShare(share({provider,url:url.replace("/s/","/files/")})),/share link/);
    assert.throws(()=>formatShare(share({provider,url:url.replace(".com/",".com.evil.example/").replace(".cn/",".cn.evil.example/")})),/host/);
  }
});
