'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseShareLinks, parseTransferImport, transferKey } = require('../electron/share-link-parser.cjs');
const { formatShares, formatSharesCsv } = require('../electron/share-format.cjs');

const BAIDU = 'https://pan.baidu.com/s/1BaiduToken';
const QUARK = 'https://pan.quark.cn/s/QuarkToken123';

function link(provider, url, code = '') {
  return { provider, url, code };
}

test('parses mixed Baidu and Quark batches amid Chinese labels and promotional text', () => {
  const text = [
    '\u8d44\u6e90\u5206\u4eab\uff0c\u6b22\u8fce\u4e0b\u8f7d\uff01',
    `\u767e\u5ea6\u94fe\u63a5\uff1a${BAIDU} \u63d0\u53d6\u7801\uff1aA1B2`,
    '\u4e0b\u9762\u8fd8\u6709\u5938\u514b\u94fe\u63a5\uff1a',
    `${QUARK} \u5bc6\u7801: 1234`,
    '\u4ec5\u4f9b\u6d4b\u8bd5\uff0c\u8c22\u8c22\u3002',
  ].join('\n');
  assert.deepEqual(parseShareLinks(text), [link('baidu', BAIDU, 'a1b2'), link('quark', QUARK, '1234')]);
});

test('round-trips pure URL/newline/CODE batches emitted by formatShares', () => {
  const shares = [link('baidu', BAIDU, 'A1B2'), link('quark', QUARK), link('baidu', 'https://yun.baidu.com/s/OtherToken', 'C3D4')];
  assert.deepEqual(parseShareLinks(formatShares(shares)), shares.map((share) => ({ ...share, code: share.code.toLowerCase() })));
  assert.deepEqual(parseShareLinks(`${BAIDU}\r\nA1B2\r\n\r\n${QUARK}\r\nC3D4`), [
    link('baidu', BAIDU, 'a1b2'), link('quark', QUARK, 'c3d4'),
  ]);
});

test('recognizes Chinese and English code labels, including adjacent Chinese text', () => {
  for (const label of ['\u63d0\u53d6\u7801\uff1a', '\u5bc6\u7801:', '\u63d0\u53d6\u7801 ', '\u63d0\u53d6\u5bc6\u7801\uff1a', 'code: ', 'pwd=']) {
    assert.deepEqual(parseShareLinks(`\u94fe\u63a5\uff1a${BAIDU} ${label}A1B2`), [link('baidu', BAIDU, 'a1b2')], label);
  }
  assert.deepEqual(parseShareLinks(`${BAIDU}\u63d0\u53d6\u7801\uff1aA1B2\u8bf7\u4fdd\u5b58`), [link('baidu', BAIDU, 'a1b2')]);
  assert.deepEqual(parseShareLinks(`\u5bc6\u7801\uff1aC3D4 \u94fe\u63a5\uff1a${QUARK}`), [link('quark', QUARK, 'c3d4')]);
  assert.deepEqual(parseShareLinks(`Link:${BAIDU} code: A1B2`), [link('baidu', BAIDU, 'a1b2')]);
});

test('extracts valid pwd parameters, prefers them over nearby labels, and preserves clean query and fragment', () => {
  const baidu = `${BAIDU}?pwd=A1B2&from=share#folder`;
  const quark = `${QUARK}?pwd=C3D4`;
  assert.deepEqual(parseShareLinks(`${baidu} \u63d0\u53d6\u7801\uff1a9999\n${quark}`), [
    link('baidu', baidu, 'a1b2'), link('quark', quark, 'c3d4'),
  ]);
  const encoded = `${BAIDU}?pwd=%41%31%42%32`;
  assert.deepEqual(parseShareLinks(encoded), [link('baidu', encoded, 'a1b2')]);
});

test('accepts Baidu yun links and share/init surl routes but distinguishes separate init shares', () => {
  const yun = 'https://yun.baidu.com/s/1LegacyToken';
  const first = 'https://pan.baidu.com/share/init?surl=FirstToken&pwd=A1B2';
  const second = 'https://pan.baidu.com/share/init?pwd=C3D4&surl=SecondToken';
  assert.deepEqual(parseShareLinks([yun, first, second].join('\n')), [
    link('baidu', yun), link('baidu', first, 'a1b2'), link('baidu', second, 'c3d4'),
  ]);
});

test('removes trailing ASCII and Chinese punctuation and surrounding link wrappers', () => {
  for (const punctuation of ['\uff0c', '\u3002', ')', ']', '>', '"', "'", '.', ',', ';', '!', '?', '\uff09', '\u3011', '\u300b', ').\uff0c']) {
    assert.deepEqual(parseShareLinks(`\u94fe\u63a5\uff1a${BAIDU}${punctuation}`), [link('baidu', BAIDU)], punctuation);
  }
  assert.deepEqual(parseShareLinks(`[${BAIDU}]\nA1B2\n<${QUARK}>\nC3D4`), [
    link('baidu', BAIDU, 'a1b2'), link('quark', QUARK, 'c3d4'),
  ]);
  assert.deepEqual(parseShareLinks(`'${BAIDU}'\nA1B2`), [link('baidu', BAIDU, 'a1b2')]);
});

test('deduplicates normalized provider/base URLs and fills only missing extraction codes', () => {
  const init = 'https://pan.baidu.com/share/init?surl=InitToken';
  const text = [
    BAIDU, `${BAIDU}?pwd=A1B2`, `${BAIDU}?pwd=C3D4`,
    QUARK, `${QUARK}/?pwd=E5F6`, `${QUARK}#folder`,
    init, 'https://pan.baidu.com/share/init?pwd=G7H8&surl=InitToken&from=share',
  ].join('\n');
  assert.deepEqual(parseShareLinks(text), [
    link('baidu', BAIDU, 'a1b2'), link('quark', QUARK, 'e5f6'), link('baidu', init, 'g7h8'),
  ]);
  assert.deepEqual(parseShareLinks(`HTTPS://PAN.BAIDU.COM/s/1BaiduToken/\n${BAIDU}`), [
    link('baidu', `${BAIDU}/`),
  ]);
});

test('does not borrow extraction codes from the next link or from rejected URL entries', () => {
  assert.deepEqual(parseShareLinks(`${BAIDU}\n${QUARK} \u63d0\u53d6\u7801\uff1aA1B2`), [
    link('baidu', BAIDU), link('quark', QUARK, 'a1b2'),
  ]);
  assert.deepEqual(parseShareLinks(`${BAIDU}\nhttps://evil.example/s/token \u5bc6\u7801: C3D4`), [link('baidu', BAIDU)]);
  assert.deepEqual(parseShareLinks(`${BAIDU}\n\u94fe\u63a5\uff1a${QUARK}`), [link('baidu', BAIDU), link('quark', QUARK)]);
});

test('ignores extraction codes unless they are exactly four ASCII alphanumeric characters', () => {
  for (const code of ['', 'abc', 'abcde', 'a-b2', 'a_b2', 'ab%20', '\u4e2d\u6587\u5bc6\u7801']) {
    const url = `${BAIDU}?${new URLSearchParams({ pwd: code })}`;
    assert.deepEqual(parseShareLinks(url), [link('baidu', url)], code);
    assert.deepEqual(parseShareLinks(`${QUARK}\n\u63d0\u53d6\u7801\uff1a${code}`), [link('quark', QUARK)], code);
  }
});

test('rejects HTTP, lookalike hosts, credentials, nonofficial routes and embedded malicious URLs', () => {
  const invalid = [
    'http://pan.baidu.com/s/1BaiduToken',
    'http://pan.quark.cn/s/QuarkToken123',
    'ftp://pan.baidu.com/s/1BaiduToken',
    '//pan.baidu.com/s/1BaiduToken',
    'https://evil.example/s/1BaiduToken',
    'https://pan.baidu.com.evil.example/s/1BaiduToken',
    'https://evilpan.baidu.com/s/1BaiduToken',
    'https://pan.baidu.com./s/1BaiduToken',
    'https://pan.quark.cn.evil.example/s/QuarkToken123',
    'https://quark.cn/s/QuarkToken123',
    'https://drive-pc.quark.cn/s/QuarkToken123',
    'https://user:password@pan.baidu.com/s/1BaiduToken',
    'https://user@pan.quark.cn/s/QuarkToken123',
    'https://@pan.baidu.com/s/1BaiduToken',
    'https://pan.baidu.com@evil.example/s/1BaiduToken',
    'https://pan.baidu.com:8443/s/1BaiduToken',
    'https://pan.baidu.com/disk/main',
    'https://pan.baidu.com/s/',
    'https://pan.baidu.com/s/1BaiduToken/download',
    'https://pan.baidu.com/S/1BaiduToken',
    'https://pan.baidu.com/share/init?pwd=a1b2',
    'https://pan.baidu.com/share/init?surl=',
    'https://pan.baidu.com/share/init?surl=bad%2Fid',
    'https://yun.baidu.com/share/init?surl=Token',
    'https://pan.baidu.com/share/link?shareid=123&uk=456',
    'https://pan.quark.cn/share/init?surl=Token',
    'https://pan.baidu.com\\@evil.example/s/1BaiduToken',
    'https://evil.example/?url=https://pan.baidu.com/s/1BaiduToken',
    'https://evil.example/#https://pan.quark.cn/s/QuarkToken123',
    'http://evil.example/https://pan.baidu.com/s/1BaiduToken',
    'javascript:https://pan.baidu.com/s/1BaiduToken',
    'data:text/plain,https://pan.baidu.com/s/1BaiduToken',
    'https://pan.baidu.com/s/1BaiduToken?pwd=%0aabcd',
    'https://pan.baidu.com/s/1BaiduToken#%00',
    'https://pan.baidu.com/s/1BaiduToken?pwd=%ZZ',
  ];
  for (const url of invalid) assert.deepEqual(parseShareLinks(url), [], url);
  assert.deepEqual(parseShareLinks(`${invalid.join('\n')}\n${QUARK}`), [link('quark', QUARK)]);
});

test('keeps all unique items while allowing a later duplicate to supply a code', () => {
  const urls = Array.from({ length: 205 }, (_, index) => `https://pan.baidu.com/s/Token${index}`);
  const output = parseShareLinks([...urls, `${urls[0]}?pwd=A1B2`].join('\n'));
  assert.equal(output.length, urls.length);
  assert.deepEqual(output, urls.map((url, index) => link('baidu', url, index === 0 ? 'a1b2' : '')));
});

test('returns clean deterministic records and rejects non-string input', () => {
  assert.deepEqual(parseShareLinks(''), []);
  assert.deepEqual(parseShareLinks('\u6ca1\u6709\u94fe\u63a5\u7684\u6587\u672c'), []);
  const first = parseShareLinks(BAIDU);
  first[0].code = 'must-not-persist';
  assert.deepEqual(parseShareLinks(BAIDU), [link('baidu', BAIDU)]);
  assert.deepEqual(Object.keys(parseShareLinks(BAIDU)[0]).sort(), ['code', 'provider', 'url']);
  for (const input of [undefined, null, {}, [], 123]) assert.throws(() => parseShareLinks(input), /string/);
});

function imported(links, counts = {}) {
  return { links, duplicates: 0, invalid: 0, unsupported: 0, overflow: 0, conflicts: [], ...counts };
}

test('transfer keys follow provider identities without case folding, tracking or credentials', () => {
  const alias = 'https://yun.baidu.com/s/1BaiduToken';
  const init = 'https://pan.baidu.com/share/init?surl=BaiduToken';
  const key = transferKey(BAIDU);
  assert.ok(key);
  assert.equal(transferKey(`${alias}/?pwd=A1B2&from=share#folder`), key);
  assert.equal(transferKey(`${init}&filter=video`), key);
  assert.equal(transferKey('https://pan.baidu.com/share/init/?pwd=1234&surl=%42aiduToken'), key);
  assert.notEqual(transferKey(`${init}2`), key);
  assert.notEqual(transferKey(init.replace('=Baidu', '=1Baidu')), key);
  assert.notEqual(transferKey(BAIDU.toLowerCase()), key);
  assert.notEqual(transferKey('https://pan.quark.cn/s/BaiduToken'), key);
  assert.equal(transferKey(`${QUARK}/?pwd=abcd#folder`), transferKey(QUARK));
  assert.notEqual(transferKey(QUARK.replace('/s/', '/s/1')), transferKey(QUARK));
  assert.equal(transferKey('https://evil.example/s/BaiduToken'), '');
  assert.equal(parseShareLinks([BAIDU, alias, init].join('\n')).length, 3);
});

test('imports mixed providers and separates unsupported share routes from invalid URLs', () => {
  const extra = 'https://pan.baidu.com/s/1Other';
  const pwd = 'https://pan.quark.cn/s/Next?pwd=%41%31%42%32';
  const text = [
    `\u94fe\u63a5\uff1a${BAIDU}\u3002`, `\u5bc6\u7801: C3D4 \u94fe\u63a5\uff1a${QUARK}`,
    `Link:${extra}`, '0012', pwd, 'https://drive.uc.cn/s/uc code: xxxx',
    'https://pan.xunlei.com/s/thunder', 'https://yun.139.com/shareweb/#/w/mobile',
    'https://evil.example/s/private', 'http://pan.baidu.com/s/Token', 'https://pan.quark.cn/disk',
    'https://drive.uc.cn.evil.example/s/uc', `javascript:${BAIDU}`, `https://evil.example/?url=${QUARK}`,
    '//pan.baidu.com/s/Token', 'https://user:secret@pan.quark.cn/s/Token',
  ].join('\r\n');
  assert.deepEqual(parseTransferImport({ format: 'text', text }), imported([
    link('baidu', BAIDU), link('quark', QUARK, 'c3d4'), link('baidu', extra, '0012'), link('quark', pwd, 'a1b2'),
    link('uc','https://drive.uc.cn/s/uc','xxxx'),link('xunlei','https://pan.xunlei.com/s/thunder'),
  ], { unsupported: 1, invalid: 8 }));
});

test('Mobile personal-drive link variants share a stable case-sensitive identity and extraction code',()=>{
  const urls=['https://yun.139.com/shareweb/#/w/i/MobKey&Xz42','https://yun.139.com/w/#/share/MobKey?passwd=Xz42','https://caiyun.139.com/m/i?MobKey&pwd=Xz42','https://yun.139.com/m/i?MobKey'];
  urls.push('https://yun.139.com/w/r?linkID=MobKey','https://caiyun.139.com/w/#/i?linkID=MobKey&pwd=Xz42');
  for(const url of urls){
    assert.equal(transferKey(url),'mobile:MobKey');
    assert.equal(parseShareLinks(url+'\nXz42')[0].code,'Xz42');
    assert.equal(formatShares([link('mobile',url,'Xz42')]),url+'\nXz42');
  }
  assert.deepEqual(parseTransferImport({format:'text',text:urls.join('\n')}),imported([link('mobile',urls[0],'Xz42')],{duplicates:5}));
  const csv='分享链接,提取码\n'+urls[0]+',Xz42\n'+urls[3]+',xz42\nhttps://caiyun.139.com/m/i?Other,0Aa4';
  const parsed=parseTransferImport({format:'csv',text:csv});
  assert.equal(parsed.links.length,2);assert.deepEqual(parsed.conflicts,[urls[0]]);
  assert.equal(parsed.links[1].code,'0Aa4');assert.equal(transferKey(parsed.links[1].url),'mobile:Other');
  for(const bad of ['https://yun.139.com.evil.example/shareweb/#/w/i/Good','https://yun.139.com/m/i?token=private','https://caiyun.139.com/m/i?wrong&passwd=abcd123','https://yun.139.com/w/#/main/MobKey']){
    assert.equal(transferKey(bad),'');assert.throws(()=>formatShares([link('mobile',bad)]));
  }
});

test('adjacent URLs separated by punctuation cannot hide an external link inside a query', () => {
  const first = `${BAIDU}?pwd=A1B2`;
  const text = `${first},https://evil.example/s/other\uff0c${QUARK}`;
  assert.deepEqual(parseTransferImport({ format: 'text', text }), imported([
    link('baidu', first, 'a1b2'), link('quark', QUARK),
  ], { invalid: 1 }));
});

test('imports fill missing codes, prefer URL pwd within an entry and report each conflicting URL once', () => {
  const firstQuark = `${QUARK}?pwd=9876`;
  const text = [
    BAIDU, 'https://yun.baidu.com/s/1BaiduToken/?pwd=A1B2', 'https://pan.baidu.com/share/init?surl=BaiduToken code: a1b2',
    `${BAIDU} \u63d0\u53d6\u7801\uff1aC3D4`, `${BAIDU}?pwd=7777`, `${firstQuark} pwd: 1234`, QUARK,
  ].join('\n');
  assert.deepEqual(parseTransferImport({ format: 'text', text }), imported([
    link('baidu', BAIDU, 'a1b2'), link('quark', firstQuark, '9876'),
  ], { duplicates: 5, conflicts: [BAIDU, firstQuark] }));
});

test('imports real BOM CSV exports with quoted multiline names, ignoring links and codes in other fields', () => {
  const name = 'plan, "v2"\r\nfinal.zip';
  const text = formatSharesCsv([
    { ...link('baidu', BAIDU, 'AB12'), name, cardId: 'card', accountId: 'account', path: '/private,folder' },
    { ...link('quark', QUARK), path: 'pwd: 4321', status: 'unknown' },
  ], {
    cards: [{ id: 'card', title: 'private, "card"\nhttps://pan.quark.cn/s/Hidden' }],
    accounts: [{ id: 'account', name: 'private account' }],
  });
  assert.deepEqual(parseTransferImport({ format: 'csv', text }), imported([
    { ...link('baidu', BAIDU, 'ab12'), name }, link('quark', QUARK),
  ]));
  assert.deepEqual(parseTransferImport({ format: 'csv', text: formatSharesCsv([]) }), imported([]));
});

test('CSV selects only named fields in different column orders and accepts headerless URL/code pairs', () => {
  for (const header of ['File Name,Share_URL,Extraction Code', 'name,link,pwd', '\u6587\u4ef6\u540d,\u94fe\u63a5,\u5bc6\u7801']) {
    const text = `${header}\n,${BAIDU},\nfirst,${BAIDU}?pwd=1234,AbCd\nlater,${BAIDU},4321`;
    assert.deepEqual(parseTransferImport({ format: 'csv', text }), imported([
      { ...link('baidu', BAIDU, '1234'), name: 'first' },
    ], { duplicates: 2, conflicts: [BAIDU] }));
  }
  const text = `\uFEFF"${QUARK}","0012"\r\n\r\n${BAIDU},B2a1,private`;
  assert.deepEqual(parseTransferImport({ format: 'csv', text }), imported([
    link('quark', QUARK, '0012'), link('baidu', BAIDU, 'b2a1'),
  ]));
});

test('CSV counts invalid URL fields without extracting nested shares or exposing rejected rows', () => {
  const text = [
    'account,URL,code', `secret,https://evil.example/?dest=${BAIDU},ABCD`, `${BAIDU},,1234`,
    `secret,"${BAIDU} ${QUARK}",5555`, 'private,https://caiyun.139.com/m/i?token=private,9876',
    `secret,${QUARK},not-a-code`,
  ].join('\n');
  assert.deepEqual(parseTransferImport({ format: 'csv', text }), imported([link('quark', QUARK)], { invalid: 3, unsupported: 1 }));
  assert.throws(() => parseTransferImport({ format: 'csv', text: 'url,code\n"private secret,1234' }), { message: 'Invalid CSV format.' });
});

test('both formats retain every unique link with late codes beyond the old cap', () => {
  const urls = Array.from({ length: 203 }, (_, i) => `https://pan.baidu.com/s/1Bulk${i}`);
  const text = [...urls, `${urls[202]}?pwd=1234`, `${urls[0]}?pwd=A1B2`, 'https://evil.example/s/x'].join('\n');
  const expected = urls.map((url, i) => link('baidu', url, i === 0 ? 'a1b2' : i === 202 ? '1234' : ''));
  for (const format of ['text', 'csv']) {
    assert.deepEqual(parseTransferImport({ format, text }), imported(expected, { duplicates: 2, invalid: 1 }));
  }
});

test('imports require explicit string data and format and ignore plain prose', () => {
  assert.deepEqual(parseTransferImport({ format: 'text', text: 'no links here' }), imported([]));
  assert.deepEqual(parseTransferImport({ format: 'csv', text: '' }), imported([]));
  for (const input of [null, {}, { text: 123, format: 'csv' }, { text: BAIDU, format: 'file' }]) {
    assert.throws(() => parseTransferImport(input), TypeError);
  }
});


test("UC and Xunlei share identities and case-sensitive codes survive mixed text and CSV imports",()=>{
  const uc="https://drive.uc.cn/s/CaseShare?pwd=A1b2",xl="https://pan.xunlei.com/s/CaseShare";
  const expected=[link("uc",uc,"A1b2"),link("xunlei",xl,"C3d4")];
  assert.deepEqual(parseShareLinks(uc+'\n\n'+xl+'\nC3d4'),expected);
  assert.deepEqual(parseTransferImport({format:'csv',text:'url,code\n'+uc+',A1b2\n'+xl+',C3d4'}),imported(expected));
  assert.equal(transferKey(uc),"uc:CaseShare");assert.equal(transferKey(xl),"xunlei:CaseShare");
  assert.notEqual(transferKey(uc),transferKey(xl));
  assert.deepEqual(parseShareLinks(`${xl}?pass_code=Zl90#`),[link('xunlei',`${xl}?pass_code=Zl90#`,'Zl90')]);
});
