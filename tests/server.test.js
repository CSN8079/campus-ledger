/* ============================================================
   server.test.js - 服务器端测试：访问控制 + 数据同步 + 冲突合并
   运行： node tests/server.test.js
   ============================================================ */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PKG_VERSION = require('../package.json').version;
const PORT = 18899;
const BASE = 'http://127.0.0.1:' + PORT;
const PW = '135790';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jzb-srv-'));
const CFG = path.join(tmp, 'server.json');
const DATA = path.join(tmp, 'data.json');
const BACKUPS = path.join(tmp, 'backups');

let pass = 0, fail = 0;
function ok(c, m) { if (c) { pass++; console.log('  \u2713 ' + m); } else { fail++; console.log('  \u2717 ' + m); } }
function eq(a, b, m) { ok(a === b, m + '  → 期望 ' + JSON.stringify(b) + '，实际 ' + JSON.stringify(a)); }
function section(t) { console.log('\n' + t); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let cookie = '';
let token = '';

async function api(p, opts) {
  opts = opts || {};
  const headers = Object.assign({}, opts.headers || {});
  if (cookie) headers['Cookie'] = cookie;
  if (token) headers['Authorization'] = 'Bearer ' + token;
  const res = await fetch(BASE + p, Object.assign({}, opts, { headers: headers, redirect: 'manual' }));
  const setCookie = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  if (setCookie && setCookie.length) cookie = setCookie[0].split(';')[0];
  return res;
}

function tx(id, amount, updatedAt, extra) {
  return Object.assign({
    id: id, type: 'expense', amount: amount, time: Date.now(),
    dateKey: '2026-10-11', categoryId: 'c1', categoryName: '餐饮',
    counterparty: '食堂', item: '午餐', account: '微信',
    excludeStat: false, hidden: false, source: 'manual',
    createdAt: updatedAt, updatedAt: updatedAt
  }, extra || {});
}

/* 把网页那一侧的 Store 原样跑在沙箱里（和 tests/core.test.js 同一套最小浏览器环境），
   数据只存在内存里，用来和真实的服务器对跑整条同步链路 */
function makeSandbox() {
  const vm = require('node:vm');
  const mem = new Map();
  const quiet = { log() {}, warn() {}, error() {} };
  const sb = {
    console: quiet, TextDecoder: TextDecoder, TextEncoder: TextEncoder,
    crypto: require('node:crypto').webcrypto,
    setTimeout: setTimeout, clearTimeout: clearTimeout, setInterval: setInterval, clearInterval: clearInterval,
    Date: Date, Math: Math, JSON: JSON,
    indexedDB: undefined,
    localStorage: {
      getItem: (k) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => { mem.set(k, String(v)); },
      removeItem: (k) => { mem.delete(k); },
      clear: () => mem.clear()
    },
    navigator: {},
    document: {
      createElement: () => ({ style: {}, setAttribute() {}, appendChild() {}, addEventListener() {}, remove() {} }),
      createTextNode: (t) => ({ text: t })
    }
  };
  sb.window = sb;
  sb.self = sb;
  vm.createContext(sb);
  ['util', 'defaults', 'xlsx', 'db', 'store', 'stats', 'importer', 'report', 'ai', 'holiday'].forEach((name) => {
    const file = path.join(ROOT, 'web', 'js', name + '.js');
    vm.runInContext(fs.readFileSync(file, 'utf8'), sb, { filename: file });
  });
  return sb;
}

function postSync(body) {
  return api('/api/sync', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

(async () => {
  /* 启动服务器（本机也要求口令，方便测试认证逻辑）。
     配置、数据、备份、导入箱、配对端口全部指到临时目录 / 临时端口，
     不碰项目里真实的 .server.json、.sync-data.json、backups/ */
  const proc = spawn(process.execPath,
    [path.join(ROOT, 'tools', 'serve.js'), '--port', String(PORT), '--password', PW, '--auth-all'],
    { env: Object.assign({}, process.env, { JZB_CONFIG_FILE: CFG, JZB_DATA_FILE: DATA,
      JZB_BACKUP_DIR: BACKUPS, JZB_DISCOVER_PORT: String(PORT + 1),
      JZB_INBOX_DIR: path.join(tmp, 'inbox'), JZB_INBOX_INTERVAL: 700 }), stdio: 'ignore' });

  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    await sleep(150);
    try { const r = await fetch(BASE + '/', { redirect: 'manual' }); up = r.status > 0; } catch (e) { /* 继续等 */ }
  }
  if (!up) { console.error('服务器未能启动'); proc.kill(); process.exit(1); }

  try {
    section('1. 访问控制');
    let res = await fetch(BASE + '/', { headers: { Accept: 'text/html' } });
    let html = await res.text();
    eq(res.status, 200, '未登录访问首页返回 200');
    ok(html.indexOf('请输入口令') >= 0 || html.indexOf('访问口令') >= 0, '未登录时返回的是登录页而不是应用');

    res = await fetch(BASE + '/api/ping');
    eq(res.status, 401, '未登录调用接口返回 401');

    res = await fetch(BASE + '/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: '000000' })
    });
    eq(res.status, 401, '口令错误时拒绝登录');

    res = await api('/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: PW, remember: true })
    });
    let j = await res.json();
    eq(res.status, 200, '口令正确时登录成功');
    eq(j.ok, true, '登录返回 ok');
    ok(!!j.token, '登录返回令牌（供安卓 App 使用）');
    token = j.token;
    ok(!!cookie && cookie.indexOf('jzb_auth=') === 0, '登录下发了 Cookie（供浏览器自动登录）');

    res = await api('/api/ping');
    j = await res.json();
    eq(res.status, 200, '登录后可以调用接口');
    eq(j.txCount, 0, '服务器初始没有账目');
    ok(j.serverTime > 0, '返回服务器时间');
    eq(j.version, PKG_VERSION, '返回当前版本号（' + PKG_VERSION + '）');

    /* 静态文件只从 web/ 里拿：不能借着 web/ 的名义读到项目里的其它文件 */
    const leaks = ['/..%5C.server.json', '/..%5C..%5C.server.json', '/%2e%2e/.server.json', '/..%5Ctools%5Cserve.js'];
    for (let i = 0; i < leaks.length; i++) {
      res = await api(leaks[i]);
      const body = await res.text();
      ok(body.indexOf('"password"') < 0 && body.indexOf('node:http') < 0, '读不到 web/ 之外的文件：' + leaks[i] + '（HTTP ' + res.status + '）');
    }
    /* 名字同样以 web 开头的兄弟目录，不能被当成在 web/ 里面 */
    const probeDir = path.join(ROOT, 'web-probe-' + process.pid);
    try {
      fs.mkdirSync(probeDir);
      fs.writeFileSync(path.join(probeDir, 'x.txt'), 'probe-secret-' + process.pid);
      res = await api('/..%5C' + path.basename(probeDir) + '%5Cx.txt');
      ok((await res.text()).indexOf('probe-secret-') < 0, '读不到 web/ 旁边同开头的目录（HTTP ' + res.status + '）');
    } finally {
      try { fs.rmSync(probeDir, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
    }

    res = await api('/', { headers: { Accept: 'text/html' } });
    html = await res.text();
    ok(html.indexOf('大学生活记账本') >= 0 && html.indexOf('js/app.js') >= 0, '登录后返回应用首页');

    section('2. 跨源支持（安卓 App 直连）');
    res = await fetch(BASE + '/api/sync', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://app.local',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type,authorization'
      }
    });
    eq(res.status, 204, '预检请求返回 204');
    eq(res.headers.get('access-control-allow-origin'), 'https://app.local', '允许应用外壳的跨源请求');
    ok((res.headers.get('access-control-allow-headers') || '').toLowerCase().indexOf('authorization') >= 0, '允许携带认证请求头');

    section('3. 数据同步与冲突合并');
    const t1 = tx('tx-1', 10, 1000);
    const t2 = tx('tx-2', 20, 1000);
    res = await api('/api/sync', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceName: '电脑', tx: [t1, t2], categories: [], tombstones: [] })
    });
    j = await res.json();
    eq(j.stats.serverTx, 2, '首次同步写入 2 条账目');
    eq(j.stats.pushed, 2, '报告上传了 2 项');

    // 旧版本不应覆盖新版本
    res = await api('/api/sync', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tx: [tx('tx-1', 999, 500)], categories: [], tombstones: [] })
    });
    j = await res.json();
    const onServer = j.tx.find((x) => x.id === 'tx-1');
    eq(onServer.amount, 10, '时间戳更旧的修改不会覆盖服务器上的新数据');

    // 新版本应覆盖
    res = await api('/api/sync', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tx: [tx('tx-1', 15, 2000)], categories: [], tombstones: [] })
    });
    j = await res.json();
    eq(j.tx.find((x) => x.id === 'tx-1').amount, 15, '时间戳更新的修改会覆盖服务器数据');

    // 另一台设备拉取
    res = await api('/api/sync', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceName: '手机', tx: [tx('tx-3', 30, 3000)], categories: [], tombstones: [] })
    });
    j = await res.json();
    eq(j.stats.serverTx, 3, '多设备合并后共 3 条');
    ok(j.tx.some((x) => x.id === 'tx-2'), '另一台设备能拿到服务器上已有的数据');

    section('4. 删除同步（墓碑）');
    res = await api('/api/sync', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tx: [], categories: [], tombstones: [{ id: 'tx-2', at: 5000 }] })
    });
    j = await res.json();
    eq(j.tx.filter((x) => x.id === 'tx-2').length, 0, '被删除的账目从服务器移除');
    eq(j.tombstones.filter((x) => x.id === 'tx-2').length, 1, '返回删除记录，避免被别的设备推回来');

    res = await api('/api/sync', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tx: [tx('tx-2', 20, 1000)], categories: [], tombstones: [] })
    });
    j = await res.json();
    eq(j.tx.filter((x) => x.id === 'tx-2').length, 0, '已被删除的数据不会被旧设备重新推上来');

    // 删除之后，用户又从备份里把这一笔还原回来：记录上带着 restoredAt
    const back4 = tx('tx-2', 20, 1000);
    back4.restoredAt = 4000;   // 比删除（5000）还早：不算还原
    res = await postSync({ tx: [back4], categories: [], tombstones: [] });
    j = await res.json();
    eq(j.tx.filter((x) => x.id === 'tx-2').length, 0, '「还原时间」早于删除时间的，不算还原，照旧拦下');

    back4.restoredAt = 6000;   // 晚于删除：以还原为准
    res = await postSync({ tx: [back4], categories: [], tombstones: [] });
    j = await res.json();
    eq(j.tx.filter((x) => x.id === 'tx-2').length, 1, '从备份还原回来的账目会被接受');
    eq(j.tombstones.filter((x) => x.id === 'tx-2').length, 0, '对应的删除标记随之作废');

    // 别的设备还留着旧的删除标记，离线久了才推上来
    res = await postSync({ tx: [], categories: [], tombstones: [{ id: 'tx-2', at: 5000 }] });
    j = await res.json();
    eq(j.tx.filter((x) => x.id === 'tx-2').length, 1, '别的设备推来旧的删除标记，已还原的账目不会被删');
    eq(j.tombstones.filter((x) => x.id === 'tx-2').length, 0, '过期的删除标记不会被记下');

    // 还原之后再删一次：照常删除
    res = await postSync({ tx: [], categories: [], tombstones: [{ id: 'tx-2', at: 7000 }] });
    j = await res.json();
    eq(j.tx.filter((x) => x.id === 'tx-2').length, 0, '还原之后再删一次，照常删除');

    section('5. 设置同步');
    res = await api('/api/sync', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tx: [], categories: [], tombstones: [],
        settings: { weekStart: 1, semesters: [{ id: 's1', name: '2026 秋季学期', start: '2026-09-01', end: '2027-01-15' }] },
        settingsUpdatedAt: 8000
      })
    });
    j = await res.json();
    eq(j.settings.weekStart, 1, '设置同步到服务器');

    res = await api('/api/sync', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tx: [], categories: [], tombstones: [], settings: { weekStart: 0 }, settingsUpdatedAt: 1000 })
    });
    j = await res.json();
    eq(j.settings.weekStart, 1, '时间戳更旧的设置不会覆盖新设置');

    section('6. 登录失败限速');
    let blocked = false;
    for (let i = 0; i < 10; i++) {
      const r = await fetch(BASE + '/api/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'wrong-' + i })
      });
      if (r.status === 429) { blocked = true; break; }
    }
    ok(blocked, '连续输错口令后会被暂时锁定');

    section('7. 数据持久化');
    await sleep(600);
    ok(fs.existsSync(DATA), '服务器把数据写入了磁盘文件');
    const saved = JSON.parse(fs.readFileSync(DATA, 'utf8'));
    ok(Object.keys(saved.tx).length === 2, '磁盘上保存了 2 条账目（共 3 条，删除 1 条）');
    const bkFiles = fs.existsSync(BACKUPS) ? fs.readdirSync(BACKUPS).filter((f) => /^sync-.*\.json$/.test(f)) : [];
    ok(bkFiles.length >= 1, '同步之后自动留了一份备份（' + bkFiles.length + ' 份，写在临时目录里，没碰真实的 backups/）');
    const bkSaved = bkFiles.length ? JSON.parse(fs.readFileSync(path.join(BACKUPS, bkFiles[0]), 'utf8')) : null;
    ok(!!bkSaved && bkSaved.kind === 'server-backup' && Array.isArray(bkSaved.tx), '备份文件里有全部账目，可以直接还原');

    section('8. 内置 AI 转发（手机可以借电脑的网去问 AI）');
    res = await fetch(BASE + '/api/ai', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    eq(res.status, 401, '没登录不能使用 AI 转发');

    res = await api('/api/ai', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'ftp://example.com/x' }) });
    let j8 = await res.json();
    eq(res.status, 400, '只接受 http/https 地址');
    eq(j8.ok, false, '返回 ok:false，前端能给出提示');

    res = await api('/api/ai', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'http://127.0.0.1:9/v1/chat/completions' }) });
    eq(res.status, 403, '不允许转发到本机地址（防止拿它探测内网）');

    res = await api('/api/ai', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'http://192.168.1.1/x' }) });
    eq(res.status, 403, '常见的路由器地址同样被拦下');

    res = await api('/api/ai', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '这不是 JSON' });
    eq(res.status, 400, '请求体不合法时返回 400，而不是让服务出错');
    res = await api('/api/ping');
    eq(res.status, 200, '几次非法请求之后服务依然存活');

    section('9. 单个请求出错不会让服务退出');
    res = await fetch(BASE + '/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: '{ 这不是合法的 JSON'
    });
    ok([400, 401, 429].indexOf(res.status) >= 0, '畸形请求得到正常回应（HTTP ' + res.status + '），没有把服务弄崩');

    /* 请求中途断开：最容易把服务带崩的场景 */
    for (let i = 0; i < 3; i++) {
      try {
        const ctrl = new AbortController();
        const p = fetch(BASE + '/api/sync', {
          method: 'POST',
          headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}),
          body: JSON.stringify({
            deviceName: '断开测试',
            tx: new Array(30).fill(0).map((_, k) => tx('cut-' + i + '-' + k, 1, 1000)),
            categories: [], tombstones: []
          }),
          signal: ctrl.signal
        });
        setTimeout(() => ctrl.abort(), 1);
        await p.catch(() => {});
      } catch (e) { /* 预期内 */ }
    }

    /* 更狠一点：直接建 socket 发一半就断开 */
    await new Promise((resolve) => {
      const net = require('node:net');
      const sock = net.connect(PORT, '127.0.0.1', () => {
        sock.write('POST /api/sync HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 999999\r\n\r\n{"tx":[');
        setTimeout(() => { sock.destroy(); resolve(); }, 30);
      });
      sock.on('error', () => resolve());
    });

    await sleep(600);
    res = await api('/api/ping');
    j = await res.json();
    eq(res.status, 200, '几次中途断开之后，服务依然存活（这就是「按任意键继续」那个问题）');
    eq(j.ok, true, '接口仍然正常返回');
    section('10. 手机自动配对（局域网广播）与账单导入箱');
    res = await api('/api/pair-open', { method: 'POST' });
    let j10 = await res.json();
    eq(res.status, 200, '可以在电脑上打开配对窗口');
    ok(j10.ok && j10.discoverPort > 0, '配对端口是 ' + j10.discoverPort);

    const dgram = require('node:dgram');
    const reply = await new Promise((resolve) => {
      const s = dgram.createSocket('udp4');
      let done = false;
      const finish = (v) => { if (done) return; done = true; try { s.close(); } catch (e) { /* 忽略 */ } resolve(v); };
      s.on('message', (m) => finish(String(m)));
      s.on('error', () => finish(''));
      s.bind(() => {
        try { s.setBroadcast(true); s.send(Buffer.from('JIZHANGBEN_DISCOVER'), j10.discoverPort || 8789, '127.0.0.1'); }
        catch (e) { finish(''); }
      });
      setTimeout(() => finish(''), 2500);
    });
    ok(!!reply, '手机广播之后能收到电脑的回包');
    if (reply) {
      const p10 = JSON.parse(reply);
      eq(p10.port, PORT, '回包里带着电脑的端口');
      ok(!!p10.password, '回包里带着口令（手机就不用手输了）');
      ok(!!p10.host, '回包里带着电脑地址：' + p10.host);
    }

    /* 账单导入箱：把文件丢进去，电脑自动解析入库 */
    const inbox = path.join(tmp, 'inbox');
    fs.mkdirSync(inbox, { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'tests', 'fixtures', 'alipay-sample.csv'), path.join(inbox, '支付宝账单.csv'));
    let landed = false;
    for (let i = 0; i < 30 && !landed; i++) {
      await sleep(400);
      res = await api('/api/ping');
      j = await res.json();
      if (j.txCount > 2) landed = true;
    }
    ok(landed, '丢进导入箱的账单被自动导入（现在 ' + (j ? j.txCount : 0) + ' 条）');
    await sleep(1200);   // 入库之后才挪文件，等它挪完
    ok(fs.existsSync(path.join(inbox, '已导入')), '处理过的原文件被挪进「已导入」文件夹');

    section('11. 整条链路：删除 → 同步 → 从备份还原 → 再同步');
    /* 网页那一侧（Store）原样跑在沙箱里，和上面这个真实的服务器对话。
       之前的问题：还原回来的账目，会被电脑上还留着的删除标记再删一遍，手机和电脑两边都没了。 */
    const S = makeSandbox().Store;
    await S.init();
    const syncPhone = async () => {
      const r = await postSync(S.syncSnapshot('test-phone', '测试手机'));
      const remote = await r.json();
      await S.applyRemote(remote);
      return remote;
    };
    const a = await S.addTx({ type: 'expense', amount: 12.5, categoryName: '餐饮', counterparty: '食堂' });
    await S.addTx({ type: 'expense', amount: 30, categoryName: '交通', counterparty: '地铁' });
    await syncPhone();
    const snap = JSON.parse(JSON.stringify(S.exportObject()));   // 相当于当时的自动备份快照
    ok(snap.tx.some((x) => x.id === a.id), '快照里有这一笔');
    await S.removeTx(a.id);
    const deadAt = S.tombstones[a.id];
    let remote = await syncPhone();
    eq(remote.tx.filter((x) => x.id === a.id).length, 0, '手机上删掉一笔并同步，电脑上也没有了');

    await S.importObject(snap, 'replace');                        // 和「备份管理 → 还原」走的是同一段代码
    ok(S.tx.some((x) => x.id === a.id), '从快照还原之后，这一笔回来了');
    remote = await syncPhone();
    ok(S.tx.some((x) => x.id === a.id), '再同步一次，还原回来的账目还在手机上');
    ok(remote.tx.some((x) => x.id === a.id), '电脑上也回来了');
    eq(remote.tombstones.filter((x) => x.id === a.id).length, 0, '电脑上的删除标记已经作废');

    remote = await (await postSync({ tx: [], categories: [], tombstones: [{ id: a.id, at: deadAt }] })).json();
    ok(remote.tx.some((x) => x.id === a.id), '另一台设备推来旧的删除标记，也删不掉它');

    await S.removeTx(a.id);
    remote = await syncPhone();
    eq(S.tx.filter((x) => x.id === a.id).length, 0, '还原之后再删一次，手机上没有了');
    eq(remote.tx.filter((x) => x.id === a.id).length, 0, '电脑上也没有了');

  } catch (e) {
    fail++;
    console.log('\n测试过程中出错：' + e.message);
    console.log(e.stack);
  } finally {
    proc.kill();
    await sleep(300);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }

  console.log('\n' + '='.repeat(52));
  console.log('服务器测试：通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  console.log('='.repeat(52));
  process.exit(fail ? 1 : 0);
})();