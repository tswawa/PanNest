const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const {createAdapter:createBaidu}=require('../electron/providers/baidu.cjs');
const {createAdapter:createQuark}=require('../electron/providers/quark.cjs');
const {formatShare}=require('../electron/share-format.cjs');
function reply(body){return new Response(JSON.stringify(body),{headers:{'Content-Type':'application/json'}});}

test('current Baidu index/all route is a personal directory, categories remain separate',async()=>{
 let url='https://pan.baidu.com/disk/main#/index?category=all&path=%2F';
 const adapter=createBaidu({account:{id:'a',provider:'baidu'},session:{fetch:async()=>reply({errno:0,list:[]})},webContents:{getURL:()=>url,executeJavaScript:async()=>({url})}});
 assert.equal((await adapter.currentDirectory()).path,'/');
 url='https://pan.baidu.com/disk/main#/index?category=3';
 await assert.rejects(adapter.currentDirectory(),/all-files/);
});

test('Baidu missing page identity falls back to the live template response envelope',async()=>{
 const requests=[];
 const url='https://pan.baidu.com/disk/main#/index?category=all';
 const adapter=createBaidu({account:{id:'a',provider:'baidu'},session:{fetch:async value=>{const request=new URL(value);requests.push(request);return reply(request.pathname==='/api/list'?{errno:0,list:[]}:{errno:0,result:{uk:'900719925474099312345',username:'Live owner'}});}},webContents:{getURL:()=>url,executeJavaScript:async()=>({url})}});
 const actual=await adapter.inspect();
 assert.equal(actual.remoteUserId,'900719925474099312345');
 assert.equal(actual.name,'Live owner');
 assert.deepEqual(JSON.parse(requests[1].searchParams.get('fields')),['uk','username']);
});

test('Baidu modern nested create/list/enter uses supplied paths independently of the displayed folder', async () => {
 const token = 'offlineTemplateToken0123456789';
 const targetPath = '/示例/示例目录';
 const directoryUrl = path => `https://pan.baidu.com/disk/main#/index?category=all&path=${encodeURIComponent(path)}`;
 let url = directoryUrl(targetPath);
 let nextId = 900719925474099312345n;
 const directory = (id, path) => ({ fs_id: id, path, server_filename: path.split('/').pop(), isdir: 1, size: 0 });
 const rows = [directory('900719925474099312340', '/示例'), directory('900719925474099312341', targetPath)];
 const requests = [];
 const document = { readyState: 'complete', scripts: [], querySelector: () => null, querySelectorAll: () => [] };
 const adapter = createBaidu({
  account: { id: 'a', provider: 'baidu' },
  session: { fetch: async (href, init) => {
   const request = new URL(href);
   const form = new URLSearchParams(init.body);
   requests.push({ request, form });
   if (request.pathname === '/api/list') {
    const path = request.searchParams.get('dir');
    return reply({ errno: 0, list: rows.filter(row => (row.path.slice(0, row.path.lastIndexOf('/')) || '/') === path), has_more: 0 });
   }
   if (request.pathname === '/api/gettemplatevariable') return reply({ errno: 0, result: { uk: '900719925474099312339', username: 'Live owner', bdstoken: token } });
   assert.equal(request.pathname, '/api/create');
   assert.equal(request.searchParams.get('bdstoken'), token);
   assert.equal(form.get('isdir'), '1');
   const created = directory(String(nextId++), form.get('path'));
   rows.push(created);
   return reply({ errno: 0, info: created });
  } },
  webContents: { getURL: () => url, executeJavaScript: async source => vm.runInNewContext(source, { window: {}, document, location: new URL(url) }, { timeout: 1000 }) },
 });
 assert.equal((await adapter.inspect()).remoteUserId, '900719925474099312339');
 assert.deepEqual(JSON.parse(requests[1].request.searchParams.get('fields')), ['uk', 'username']);
 const promotion = (await adapter.list({ id: '/', path: '/' })).entries[0];
 const target = (await adapter.list(promotion)).entries[0];
 assert.equal(target.path, targetPath);
 assert.equal(target.id, '900719925474099312341');
 const created = await adapter.createFolder(target, '新目录 空格 + & # %2F');
 assert.equal(created.parentId, target.id);
 assert.equal(created.id, '900719925474099312345');
 const encodedRoute = `/index?category=all&path=${encodeURIComponent(created.path)}`;
 url = `https://pan.baidu.com/disk/main#${encodeURIComponent(encodedRoute)}`;
 assert.deepEqual(await adapter.currentDirectory(), { id: created.id, path: created.path, name: created.name });
 assert.deepEqual(await adapter.list(created), { entries: [], complete: true });
 const child = await adapter.createFolder(created, '子目录');
 assert.equal(child.parentId, created.id);
 assert.equal(child.path, `${created.path}/子目录`);
 assert.deepEqual((await adapter.list(created)).entries.map(entry => entry.id), [child.id]);
 for (const [id, name] of [['/', '任意兄弟 A'], ['0', '其他兄弟 + %2F']]) {
  assert.equal((await adapter.createFolder({ id, path: '/' }, name)).path, `/${name}`);
  assert.equal((await adapter.currentDirectory()).path, created.path);
 }
 url = 'https://pan.baidu.com/disk/main#/recent';
 assert.deepEqual((await adapter.list(target)).entries.map(entry => entry.id), [created.id]);
 const sibling = await adapter.createFolder({ id: 'root', path: '/' }, '最近页面上的根目录创建');
 assert.equal(sibling.parentId, 'root');
 assert.equal((await adapter.list({ path: '/' })).entries.length, 4);
 await assert.rejects(adapter.currentDirectory(), { code: 'BAIDU_PAGE_REQUIRED' });
});

test('queued random extraction code is reused instead of regenerated by Baidu',async()=>{
 let submitted;
 const url='https://pan.baidu.com/disk/main#/all?path=%2F';
 const adapter=createBaidu({account:{id:'a',provider:'baidu'},session:{fetch:async(_,init)=>{submitted=new URLSearchParams(init.body);return reply({errno:0,shareid:'123',link:'https://pan.baidu.com/s/realId',pwd:submitted.get('pwd')});}},webContents:{getURL:()=>url,executeJavaScript:async()=>({url,token:'abcdefghijklmnop1234567890'})}});
 const result=await adapter.createShare({id:'42',provider:'baidu',accountId:'a',path:'/sample.zip'},{passwordMode:'random',password:'a1b2',expireDays:7});
 assert.equal(submitted.get('pwd'),'a1b2');assert.equal(result.code,'a1b2');
});

test('Quark resumes a saved task without issuing a second share creation',async()=>{
 const requests=[];
 const adapter=createQuark({account:{id:'q',provider:'quark'},session:{fetch:async u=>{const url=new URL(u);requests.push(url.pathname);if(url.pathname.endsWith('/task'))return reply({status:200,code:0,data:{status:2,share_id:'share42'}});return reply({status:200,code:0,data:{share_url:'https://pan.quark.cn/s/realId',passcode:'a1b2'}});}},webContents:{getURL:()=> 'https://pan.quark.cn/#/list/all/0'},getObserved:()=>({url:'https://pan.quark.cn/#/list/all/0',responses:[]})});
 const result=await adapter.resumeShare({id:'fid42',provider:'quark',accountId:'q',name:'sample.zip'},{passwordMode:'random',password:'a1b2',expireDays:7},{taskId:'task42'});
 assert.equal(result.taskId,'task42');assert.equal(result.code,'a1b2');assert(!requests.includes('/1/clouddrive/share'));
});

test('modern Baidu selection and shorturl sharing survive observed token rollover', async () => {
 const token = 'offlineTemplateToken0123456789';
 const url = 'https://pan.baidu.com/disk/main#/index?category=all&path=%2FReports';
 const requests = [];
 const selectedRow = {
  closest() { return this; }, getClientRects: () => [{}], getAttribute: () => null,
  __vueParentComponent: { parent: { parent: { setupState: { fileInfo: { fs_id: '4242' } } } } },
 };
 let responses = [
  { url: 'https://pan.baidu.com/api/gettemplatevariable', body: { errno: 0, result: { uk: '900719925474099312345', username: 'Live owner', bdstoken: token } } },
  { url: 'https://pan.baidu.com/api/list?dir=%2FReports', body: { errno: 0, list: [{ fs_id: '4242', path: '/Reports/report.zip', server_filename: 'report.zip', isdir: 0, size: 123 }] } },
 ];
 const document = {
  scripts: [], querySelector: () => null,
  querySelectorAll: selector => selector.split(',').map(value => value.trim()).includes('.wp-s-pan-table__body-row.is-selected') ? [selectedRow] : [],
 };
 Object.defineProperty(document, 'cookie', { get() { throw Error('Cookies must not be read'); } });
 const adapter = createBaidu({
  account: { id: 'a', provider: 'baidu' },
  session: { fetch: async (href, init) => {
   const request = new URL(href);
   requests.push(request.pathname);
   if (request.pathname === '/api/list') return reply({ errno: 0, list: [] });
   assert.equal(request.pathname, '/share/set');
   assert.equal(request.searchParams.get('bdstoken'), token);
   assert.equal(new URLSearchParams(init.body).get('fid_list'), '[4242]');
   return reply({ errno: 0, shareid: '123', shorturl: 'https://pan.baidu.com/s/returnedShortUrl', pwd: 'a1b2' });
  } },
  webContents: { getURL: () => url, executeJavaScript: async source => vm.runInNewContext(source, { window: { locals: {} }, document, location: new URL(url) }, { timeout: 1000 }) },
  getObserved: () => ({ url, responses }),
 });
 assert.equal((await adapter.inspect()).remoteUserId, '900719925474099312345');
 responses = [];
 const selected = await adapter.selection();
 assert.equal(selected.length, 1);
 assert.equal(selected[0].id, '4242');
 const share = await adapter.createShare(selected[0], { passwordMode: 'custom', password: 'a1b2', expireDays: 0 });
 assert.equal(formatShare({ provider: 'baidu', ...share }), 'https://pan.baidu.com/s/returnedShortUrl\na1b2');
 assert.deepEqual(requests, ['/api/list', '/share/set']);
});

test('Baidu live identity fallback caches a validated template token without changing requested fields', async () => {
 const token = 'offlineTemplateToken0123456789';
 const url = 'https://pan.baidu.com/disk/main#/index?category=all';
 const requests = [];
 const adapter = createBaidu({
  account: { id: 'a', provider: 'baidu' },
  session: { fetch: async href => {
   const request = new URL(href);
   requests.push(request);
   if (request.pathname === '/api/list') return reply({ errno: 0, list: [] });
   if (request.pathname === '/api/gettemplatevariable') return reply({ errno: 0, result: { uk: '42', username: 'Owner', bdstoken: token } });
   assert.equal(request.pathname, '/api/create');
   assert.equal(request.searchParams.get('bdstoken'), token);
   return reply({ errno: 0, fs_id: '43', path: '/Created', server_filename: 'Created', isdir: 1, size: 0 });
  } },
  webContents: { getURL: () => url, executeJavaScript: async () => ({ url }) },
 });
 assert.equal((await adapter.inspect()).remoteUserId, '42');
 assert.deepEqual(JSON.parse(requests[1].searchParams.get('fields')), ['uk', 'username']);
 assert.equal((await adapter.createFolder({ id: 'root', path: '/', name: '/' }, 'Created')).id, '43');
 assert.equal(requests.length, 3);
});

test('Quark QR-login inspection can precede strict directory selection and queued sharing', async () => {
 let url = 'https://pan.quark.cn/';
 const requests = [];
 const selectedRow = {
  getAttribute: key => key === 'data-file-id' ? 'fid42' : null,
  querySelector: () => null,
  '__reactProps$test': { record: { fid: 'fid42', file_name: 'sample.zip', pdir_fid: '0', dir: false, size: 123 } },
 };
 const document = {
  querySelector: () => null,
  querySelectorAll: selector => selector.split(',').includes('.ant-checkbox-checked') ? [{ closest: () => selectedRow }] : [],
 };
 const adapter = createQuark({
  account: { id: 'q', provider: 'quark' },
  session: { fetch: async (href, init) => {
   const request = new URL(href);
   requests.push(request.pathname);
   if (request.pathname === '/account/info') return reply({ status: 200, code: 0, data: { open_id: 'open42', user_name: 'Owner' } });
   if (request.pathname.endsWith('/file/sort')) return reply({ status: 200, code: 0, data: { list: [] } });
   if (request.pathname.endsWith('/share')) {
    assert.equal(JSON.parse(init.body).passcode, 'a1b2');
    return reply({ status: 200, code: 0, data: { task_id: 'task42' } });
   }
   if (request.pathname.endsWith('/task')) return reply({ status: 200, code: 0, data: { status: 2, share_id: 'share42' } });
   assert.equal(request.pathname, '/1/clouddrive/share/password');
   return reply({ status: 200, code: 0, data: { share_url: 'https://pan.quark.cn/s/returnedToken?pwd=a1b2', passcode: 'a1b2' } });
  } },
  webContents: { getURL: () => url, executeJavaScript: async source => vm.runInNewContext(source, { document, location: { href: url } }, { timeout: 1000 }) },
 });
 assert.deepEqual(await adapter.inspect(), { connection: 'connected', directory: { id: '0', path: '/', name: '/' }, remoteUserId: 'open42', name: 'Owner' });
 await assert.rejects(adapter.currentDirectory(), { code: 'QUARK_DIRECTORY_UNAVAILABLE' });
 url = 'https://pan.quark.cn/#/list/recent';
 assert.equal((await adapter.inspect()).connection, 'connected');
 await assert.rejects(adapter.currentDirectory(), { code: 'QUARK_DIRECTORY_UNAVAILABLE' });
 url = 'https://pan.quark.cn/#/list/all/0';
 const selected = await adapter.selection();
 assert.equal(selected.length, 1);
 assert.equal(selected[0].id, 'fid42');
 const share = await adapter.createShare(selected[0], { passwordMode: 'random', password: 'a1b2', expireDays: 7 });
 assert.equal(share.code, 'a1b2');
 assert.equal(share.url, 'https://pan.quark.cn/s/returnedToken?pwd=a1b2');
 assert.equal(requests.filter(path => path === '/1/clouddrive/share').length, 1);
 assert.equal(requests.length, 7);
});

test('legacy official Baidu share host remains a native share, not a download URL',()=>{
 assert.equal(formatShare({provider:'baidu',url:'https://yun.baidu.com/s/realId',code:'a1b2'}),'https://yun.baidu.com/s/realId\na1b2');
 assert.throws(()=>formatShare({provider:'baidu',url:'https://pcs.baidu.com/rest/2.0/pcs/file?method=download'}));
});
