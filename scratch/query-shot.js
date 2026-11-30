// 仅供本地验证：Key 查询页的实拍与布局检查（headless Edge + CDP，零依赖）。
// 用法：node scratch/query-shot.js
// 做法：临时数据目录起服务 → 建普通 Key / 红包并领取 → 打开 /query 用真实输入查询
//       → 桌面 1440、平板 900（看导航是否挤坏）、手机 390 各截一张 + 溢出探测。
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const H = require('../test/helpers');
const store = require('../lib/store');
const keyManager = require('../lib/key-manager');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const OUT = path.resolve(path.join(__dirname, 'ui-snap', 'query'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const net = require('net');
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

async function waitJson(url, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.ok) return await r.json();
    } catch { /* 还没起来 */ }
    await sleep(150);
  }
  throw new Error('timeout ' + url);
}

function createCdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let seq = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    }
  });
  const ready = new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', () => reject(new Error('cdp socket error')));
  });
  function send(method, params, sessionId) {
    const id = ++seq;
    const payload = { id, method, params: params || {} };
    if (sessionId) payload.sessionId = sessionId;
    ws.send(JSON.stringify(payload));
    return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
  }
  return { ws, ready, send };
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const srv = await H.start();
  const base = srv.base;

  // ---- 种子数据 ----
  const root = await H.initRoot(base);
  const rootToken = (await H.login(base, root.username, root.password)).token;
  const keyRes = await H.req(base, 'POST', '/api/keys', {
    slug: 'query-demo-01',
    baseUrl: 'https://1.2.3.4/v1',
    originalKey: 'sk-demo',
    protocolFormat: 'openai',
    ttlHours: 24,
    totalLimit: { maxTokens: 1000000, maxCost: 5, maxRequests: 1000 },
  }, rootToken);
  if (keyRes.status !== 200) throw new Error('create key: ' + keyRes.text);

  const rp = await H.req(base, 'POST', '/api/red-packets', {
    slug: 'query-demo-01', type: 'lucky', unit: 'tokens', total: 1000, count: 4,
    claimHours: 2, grantHours: 1, note: '演示红包',
  }, rootToken);
  if (rp.status !== 200) throw new Error('create packet: ' + rp.text);
  const packetId = rp.json.packet.id;
  const cap = (await H.req(base, 'GET', '/api/auth/captcha')).json;
  const claim = await H.req(base, 'POST', '/api/red-packets/' + packetId + '/claim',
    Object.assign({ fp: 'querydemofp00001' }, H.captchaBody(cap)), null);
  if (claim.status !== 200) throw new Error('claim: ' + claim.text);
  const grantPath = claim.json.path;
  const shareAmount = claim.json.amount;

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'veil-edge-'));
  const port = await freePort();
  const child = spawn(EDGE, [
    '--headless=new', '--remote-debugging-port=' + port, '--user-data-dir=' + profile,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--disable-background-networking', '--disable-sync', '--disable-features=Translate,MediaRouter',
    '--window-size=1440,900', 'about:blank',
  ], { stdio: 'ignore' });

  let cdp;
  const report = {};
  try {
    const version = await waitJson('http://127.0.0.1:' + port + '/json/version', 20000);
    cdp = createCdp(version.webSocketDebuggerUrl);
    await cdp.ready;
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId: S } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Page.enable', {}, S);
    await cdp.send('Runtime.enable', {}, S);
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true }, S);

    const evaluate = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, S);
      if (r.exceptionDetails) {
        const d = r.exceptionDetails.exception && r.exceptionDetails.exception.description;
        throw new Error('eval failed: ' + (d || r.exceptionDetails.text));
      }
      return r.result && r.result.value;
    };
    // 导航过程中 document 会被换掉：这类探测失败按「还没好」处理，不当作致命错误
    const probe = async (expression) => {
      try {
        return await evaluate(expression);
      } catch {
        return null;
      }
    };
    const goto = async (route) => {
      await cdp.send('Page.navigate', { url: base + route }, S);
      for (let i = 0; i < 150; i += 1) {
        const ok = await probe('!!document.documentElement && location.pathname === ' + JSON.stringify(route) +
          ' && document.documentElement.getAttribute("data-veil-ready") === "1"');
        if (ok) break;
        await sleep(100);
      }
      await sleep(500);
    };
    const shoot = async (name, width, height, clipH) => {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 }, S);
      await sleep(300);
      const params = { format: 'png', fromSurface: true, captureBeyondViewport: false };
      if (clipH) params.clip = { x: 0, y: 0, width, height: clipH, scale: 1 };
      const shot = await cdp.send('Page.captureScreenshot', params, S);
      fs.writeFileSync(path.join(OUT, name + '.png'), Buffer.from(shot.data, 'base64'));
    };
    const query = async (value) => {
      const fill = 'document.querySelector("#kq-input").value = ' + JSON.stringify(value) + ';' +
        'document.querySelector("#kq-input").dispatchEvent(new Event("input", { bubbles: true }));' +
        'document.querySelector("#kq-form").requestSubmit(); "ok"';
      if ((await probe(fill)) !== 'ok') {
        await sleep(500);
        if ((await probe(fill)) !== 'ok') throw new Error('查询页没挂载：#kq-form 不存在');
      }
      for (let i = 0; i < 100; i += 1) {
        const busy = await probe('!!document.querySelector("#kq-form") && ' +
          'document.querySelector("#kq-form").getAttribute("aria-busy") === "true"');
        if (busy === false) break;
        await sleep(100);
      }
      await sleep(450);
    };

    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, S);
    await goto('/query');
    await shoot('01-empty-1440', 1440, 900, 900);

    // 登录后查自己的普通 Key（属主视角）
    await evaluate('(() => { try { localStorage.setItem("veil.token", ' + JSON.stringify(rootToken) + '); return 1; } catch (e) { return 0; } })()');
    await goto('/query');
    report.tokenApplied = await evaluate('!!localStorage.getItem("veil.token")');

    await query('/u/' + root.username + '/query-demo-01/v1');
    report.keyCard = await evaluate(`(() => {
      const c = document.querySelector('.kq-card');
      return c ? {
        badges: Array.from(c.querySelectorAll('.badge')).map(b => b.textContent),
        quotaRows: c.querySelectorAll('.kq-quota__row').length,
        text: c.innerText.slice(0, 220)
      } : null;
    })()`);
    await shoot('02-key-1440', 1440, 900, 1000);

    // 过期态：把这条 Key 的到期时间改到过去，再查一次
    const list = await H.req(base, 'GET', '/api/keys', null, rootToken);
    const keyId = list.json.keys[0] && list.json.keys[0].id;
    const keysDoc = H.readData('keys');
    const keyRec = keysDoc.find((k) => k && k.id === keyId);
    if (keyRec) {
      keyRec.expiresAt = new Date(Date.now() - 60000).toISOString();
      await store.write('keys', keysDoc);
      keyManager.invalidateIndex();
      await goto('/query');
      await query('/u/' + root.username + '/query-demo-01');
      report.expiredCard = await evaluate(`(() => {
        const c = document.querySelector('.kq-card');
        return c ? {
          badges: Array.from(c.querySelectorAll('.badge')).map(b => b.textContent),
          state: (c.querySelector('.kq-card__state') || {}).textContent || ''
        } : null;
      })()`);
      await shoot('02b-expired-1440', 1440, 900, 1000);
    }

    // 匿名视角：先清掉令牌，再查红包授权地址
    await evaluate('localStorage.removeItem("veil.token")');
    await goto('/query');
    await query(grantPath + '/v1');
    report.grantCard = await evaluate(`(() => {
      const c = document.querySelector('.kq-card');
      return c ? {
        badges: Array.from(c.querySelectorAll('.badge')).map(b => b.textContent),
        grantRows: c.querySelectorAll('.kq-grant__grid .kq-stat').length,
        text: c.innerText.slice(0, 240)
      } : null;
    })()`);
    await shoot('03-grant-1440', 1440, 900, 1100);

    await query('/red/' + packetId);
    report.packetCard = await evaluate(`(() => {
      const c = document.querySelector('.kq-card');
      return c ? { badges: Array.from(c.querySelectorAll('.badge')).map(b => b.textContent), text: c.innerText.slice(0, 200) } : null;
    })()`);
    await shoot('04-packet-1440', 1440, 900, 900);

    // 普通地址匿名查询 → 登录引导
    await query('/u/' + root.username + '/query-demo-01');
    report.anonDenied = await evaluate('document.querySelector("#kq-result").innerText');
    await shoot('05-anon-1440', 1440, 900, 900);

    // 领取页「查询这条地址的余额」的交接：sessionStorage 放地址 → /query 预填并自动查
    await evaluate('sessionStorage.setItem("veil.kq.pending", ' + JSON.stringify(grantPath) + ')');
    await goto('/query');
    report.pending = await evaluate(`(async () => {
      const input = document.querySelector('#kq-input');
      for (let i = 0; i < 60; i += 1) {
        if (document.querySelector('.kq-card')) break;
        await new Promise(r => setTimeout(r, 100));
      }
      return {
        value: input.value,
        card: !!document.querySelector('.kq-card'),
        badges: Array.from(document.querySelectorAll('.kq-card .badge')).map(b => b.textContent),
        cleared: sessionStorage.getItem('veil.kq.pending')
      };
    })()`);

    // 领取页：本机已领取时直接显示结果块 + 「查询这条地址的余额」入口 → 点击后查询页自动带出
    await goto('/red/' + packetId);
    await evaluate('localStorage.setItem("veil.redpacket.' + packetId + '", ' + JSON.stringify(JSON.stringify({
      amount: shareAmount,
      unit: 'tokens',
      path: grantPath,
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
      index: 1,
      remaining: 3,
    })) + ')');
    await goto('/red/' + packetId);
    report.claimResult = await evaluate(`(() => {
      const q = document.querySelector('#rpc-query');
      const url = document.querySelector('#rpc-url');
      return {
        queryLink: q ? q.textContent.trim() : null,
        url: url ? url.textContent : null,
        resultVisible: document.querySelector('#rpc-result').hidden === false
      };
    })()`);
    await evaluate('document.querySelector("#rpc-query").click()');
    report.fromClaim = await evaluate(`(async () => {
      for (let i = 0; i < 80; i += 1) {
        if (location.pathname === '/query' && document.querySelector('.kq-card')) {
          return {
            path: location.pathname,
            value: document.querySelector('#kq-input').value,
            card: true,
            pending: sessionStorage.getItem('veil.kq.pending')
          };
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return { path: location.pathname, value: null, card: false };
    })()`);
    await shoot('05b-from-claim-1440', 1440, 900, 900);

    // 平板 900：7 个导航项是否挤坏（品牌不应被裁切，导航不溢出）
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 800, deviceScaleFactor: 1, mobile: false }, S);
    await evaluate('localStorage.setItem("veil.token", ' + JSON.stringify(rootToken) + ')');
    await goto('/query');
    report.nav900 = await evaluate(`(() => {
      const inner = document.querySelector('.nav__inner');
      const brand = document.querySelector('.brand');
      const links = document.querySelector('.nav__links');
      const r = brand.getBoundingClientRect();
      return {
        innerScroll: inner.scrollWidth, innerClient: inner.clientWidth,
        linksScroll: links ? links.scrollWidth : 0, linksClient: links ? links.clientWidth : 0,
        brandW: Math.round(r.width), brandRight: Math.round(r.right),
        linksRight: links ? Math.round(links.getBoundingClientRect().right) : 0,
        rightLeft: Math.round(document.querySelector('.nav__right').getBoundingClientRect().left),
        brandClipped: brand.scrollWidth > brand.clientWidth + 1,
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth
      };
    })()`);
    // 最坏情况压测：管理员多一项「管理」+ 12 字符用户名 + 五位数积分徽章
    report.nav900Worst = await evaluate(`(() => {
      const links = document.querySelector('.nav__links');
      const adminLink = Array.from(links.querySelectorAll('a')).find(a => a.textContent === '管理');
      if (!adminLink) {
        const a = document.createElement('a');
        a.className = 'nav__link';
        a.textContent = '管理';
        links.appendChild(a);
      }
      const name = document.querySelector('.nav__name');
      if (name) name.textContent = 'wwwwwwwwwwww';
      const badge = document.querySelector('.nav__account .badge');
      if (badge) badge.textContent = '99999 分';
      const inner = document.querySelector('.nav__inner');
      const brand = document.querySelector('.brand');
      const right = document.querySelector('.nav__right');
      return {
        innerScroll: inner.scrollWidth, innerClient: inner.clientWidth,
        brandW: Math.round(brand.getBoundingClientRect().width),
        brandClipped: brand.scrollWidth > brand.clientWidth + 1,
        linksRight: Math.round(links.getBoundingClientRect().right),
        rightLeft: Math.round(right.getBoundingClientRect().left),
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth
      };
    })()`);
    await shoot('06-900-nav', 900, 800, 300);

    // 断点复核：979 走抽屉，980/1000 展开导航；都注入最坏情况看品牌是否被裁
    report.breakpoints = {};
    for (const w of [979, 980, 1000, 1024]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: 800, deviceScaleFactor: 1, mobile: false }, S);
      await goto('/query');
      report.breakpoints[w] = await evaluate(`(() => {
        const links = document.querySelector('.nav__links');
        const toggle = document.querySelector('#nav-toggle');
        const wide = links && getComputedStyle(links).display !== 'none';
        if (wide) {
          if (!Array.from(links.querySelectorAll('a')).some(a => a.textContent === '管理')) {
            const a = document.createElement('a');
            a.className = 'nav__link';
            a.textContent = '管理';
            links.appendChild(a);
          }
          const n = document.querySelector('.nav__name');
          if (n) n.textContent = 'wwwwwwwwwwww';
          const b = document.querySelector('.nav__account .badge');
          if (b) b.textContent = '99999 分';
        }
        const brand = document.querySelector('.brand');
        const inner = document.querySelector('.nav__inner');
        return {
          wide,
          toggleVisible: toggle ? getComputedStyle(toggle).display !== 'none' : null,
          brandW: Math.round(brand.getBoundingClientRect().width),
          brandClipped: brand.scrollWidth > brand.clientWidth + 1,
          innerScroll: inner.scrollWidth, innerClient: inner.clientWidth,
          docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth
        };
      })()`);
    }

    // 手机 390：结果卡与溢出
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }, S);
    await goto('/query');
    await query(grantPath + '/v1');
    report.mobile = await evaluate(`(() => {
      const doc = document.documentElement;
      return {
        overflow: doc.scrollWidth - doc.clientWidth,
        cardW: Math.round(document.querySelector('.kq-card').getBoundingClientRect().width),
        viewport: doc.clientWidth
      };
    })()`);
    await shoot('07-grant-390', 390, 844, 844);
    report.mobileFull = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: true }, S).then((s) => {
      fs.writeFileSync(path.join(OUT, '08-grant-390-full.png'), Buffer.from(s.data, 'base64'));
      return 'ok';
    });

    // 320 极窄：不能出现横向滚动（先登录，再看属主视角）
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 720, deviceScaleFactor: 1, mobile: true }, S);
    await goto('/query');
    await evaluate('localStorage.setItem("veil.token", ' + JSON.stringify(rootToken) + ')');
    await goto('/query');
    await query('/u/' + root.username + '/query-demo-01');
    report.w320 = await evaluate(`(() => {
      const doc = document.documentElement;
      return { overflow: doc.scrollWidth - doc.clientWidth, width: doc.clientWidth };
    })()`);
    await shoot('09-key-320', 320, 720, 720);

    fs.writeFileSync(path.join(OUT, 'probe.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    console.log('ok -> ' + OUT);
  } finally {
    try { if (cdp) cdp.ws.close(); } catch { /* ignore */ }
    try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* ignore */ }
    await sleep(200);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
    await srv.stop();
  }
}

main().catch((err) => {
  console.error('query-shot failed: ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});