// 仅供本地验证使用：用 Edge headless 执行一串真实交互，记录可比较的 DOM 观测值。
// 用于「改动前后行为/渲染不变」的对照（同一份数据库、同一个 token）。
// 用法：node scratch/ui-interact.js --base http://127.0.0.1:7411 --token <token> --out <file.json>
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

const BASE = arg('base', 'http://127.0.0.1:7411');
const TOKEN = arg('token', '');
const OUT = arg('out', '');
const FREEZE = '2026-11-14T16:00:00Z';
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

async function waitHttp(url, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.ok) return await r.json();
    } catch { /* retry */ }
    await sleep(150);
  }
  throw new Error('timeout waiting for ' + url);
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

(async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'veil-edge-i-'));
  const port = await freePort();
  const child = spawn(EDGE, [
    '--headless=new', '--remote-debugging-port=' + port, '--user-data-dir=' + profile,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--disable-background-networking', '--disable-sync', '--window-size=1440,900', 'about:blank',
  ], { stdio: 'ignore' });
  let cdp = null;
  const obs = {};
  try {
    const version = await waitHttp('http://127.0.0.1:' + port + '/json/version', 20000);
    cdp = createCdp(version.webSocketDebuggerUrl);
    await cdp.ready;
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId: S } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Page.enable', {}, S);
    await cdp.send('Runtime.enable', {}, S);
    await cdp.send('Network.enable', {}, S);
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true }, S);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
    }, S);
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: 'try{if(localStorage.getItem("veil.noToken")==="1"){' +
        'localStorage.removeItem("veil.token")}else if(!/^\\/(login|register|reset)/.test(location.pathname)){' +
        'localStorage.setItem("veil.token",' + JSON.stringify(TOKEN) + ')}else{' +
        'localStorage.removeItem("veil.token")}}catch(e){}',
    }, S);
    const stamp = Date.parse(FREEZE);
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: '(function(){var R=Date;var fixed=' + stamp + ';' +
        'var D=class extends R{constructor(){if(arguments.length===0){super(fixed)}else{super(...arguments)}}' +
        'static now(){return fixed}};window.Date=D;})()',
    }, S);
    // 关闭 View Transition：headless 下过渡回调的调度时机不稳定，
    // 关掉后走同一条降级路径（theme-anim 类 + 同步 applyTheme），最终 DOM 完全一致且可复现。
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: 'try{Document.prototype.startViewTransition=undefined}catch(e){}',
    }, S);

    async function evalJs(expression) {
      const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, S);
      if (r.exceptionDetails) throw new Error('evaluate failed: ' + (r.exceptionDetails.text || ''));
      return r.result ? r.result.value : undefined;
    }

    async function go(route) {
      await cdp.send('Page.navigate', { url: BASE + route }, S);
      await sleep(120);
      for (let i = 0; i < 120; i += 1) {
        const ok = await evalJs(
          'location.pathname === ' + JSON.stringify(route) +
          ' && document.documentElement.getAttribute("data-veil-ready") === "1"'
        );
        if (ok) break;
        await sleep(100);
      }
      await sleep(900);
    }

    // 1) 主题切换（浅色 → 图标/aria/主题色）
    await go('/');
    obs.homeNav = await evalJs('({links: document.querySelectorAll("#nav .nav__link").length, account: !!document.querySelector("#nav .nav__account"), brand: !!document.querySelector("#nav .brand")})');
    await evalJs('document.querySelector("#theme-toggle").click()');
    await sleep(600);
    obs.themeLight = await evalJs('({theme: document.documentElement.getAttribute("data-theme"), icon: document.querySelector("#theme-toggle").innerHTML, aria: document.querySelector("#theme-toggle").getAttribute("aria-label"), meta: document.querySelector("#meta-theme").getAttribute("content"), stored: localStorage.getItem("veil.theme")})');
    await evalJs('document.querySelector("#theme-toggle").click()');
    await sleep(600);
    obs.themeDark = await evalJs('({theme: document.documentElement.getAttribute("data-theme"), icon: document.querySelector("#theme-toggle").innerHTML, aria: document.querySelector("#theme-toggle").getAttribute("aria-label")})');

    // 2) 移动端抽屉：打开 → 点链接导航 → 应自动收起
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }, S);
    await go('/');
    obs.drawerBefore = await evalJs('({hidden: document.querySelector("#nav-drawer").hidden, expanded: document.querySelector("#nav-toggle").getAttribute("aria-expanded")})');
    await evalJs('document.querySelector("#nav-toggle").click()');
    await sleep(200);
    obs.drawerOpen = await evalJs('({hidden: document.querySelector("#nav-drawer").hidden, expanded: document.querySelector("#nav-toggle").getAttribute("aria-expanded"), bodyOpen: document.body.classList.contains("is-drawer-open")})');
    await evalJs('document.querySelector("#nav-drawer a[href=\\"/docs\\"]").click()');
    // 等 SPA 真的把文档视图挂载好（片段+模块按需加载，慢机器上可能超过 1s）
    for (let i = 0; i < 100; i += 1) {
      const done = await evalJs(
        'location.pathname === "/docs" && !!document.querySelector("#view .docs")'
      );
      if (done) break;
      await sleep(100);
    }
    await sleep(400);
    obs.drawerAfterNav = await evalJs('({path: location.pathname, hidden: document.querySelector("#nav-drawer").hidden, expanded: document.querySelector("#nav-toggle").getAttribute("aria-expanded"), bodyOpen: document.body.classList.contains("is-drawer-open"), current: (document.querySelector("#nav [aria-current=\\"page\\"]")||{}).textContent || ""})');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, S);

    // 3) 控制台：时间窗切换 + 资料弹窗
    await go('/dashboard');
    obs.dashKpi = await evalJs('({inText: document.querySelector("#kpi-in").textContent, sub: document.querySelector("#dash-chart-sub").textContent, seg: document.querySelector("#dash-window .seg__item[aria-selected=\\"true\\"]").getAttribute("data-value")})');
    await evalJs('document.querySelector("#dash-window .seg__item[data-value=\\"7d\\"]").click()');
    await sleep(1200);
    obs.dash7d = await evalJs('({inText: document.querySelector("#kpi-in").textContent, sub: document.querySelector("#dash-chart-sub").textContent, seg: document.querySelector("#dash-window .seg__item[aria-selected=\\"true\\"]").getAttribute("data-value"), points: document.querySelector("#dash-points").textContent, tokens: document.querySelectorAll("#dash-tokens tr").length, invites: document.querySelectorAll("#dash-invites tr").length})');
    await evalJs('document.querySelector("#dash-profile").click()');
    await sleep(400);
    obs.profileModal = await evalJs('({open: !!document.querySelector(".modal"), title: (document.querySelector(".modal .card__title")||{}).textContent || "", fields: document.querySelectorAll(".modal input").length})');
    await evalJs('document.dispatchEvent(new KeyboardEvent("keydown", {key: "Escape"}))');
    await sleep(400);
    obs.profileClosed = await evalJs('!!document.querySelector(".modal")');

    // 4) 密钥页：新建弹窗
    await go('/keys');
    obs.keys = await evalJs('({cards: document.querySelectorAll(".key-card").length, summary: document.querySelector("#keys-summary").textContent.replace(/\\s+/g, " ").trim().slice(0, 80)})');
    await evalJs('document.querySelector("#keys-create").click()');
    await sleep(400);
    obs.createModal = await evalJs('({open: !!document.querySelector(".modal"), title: (document.querySelector(".modal .card__title")||{}).textContent || "", fields: document.querySelectorAll(".modal input").length, protoOptions: document.querySelectorAll("#kc-proto option").length})');
    await evalJs('document.dispatchEvent(new KeyboardEvent("keydown", {key: "Escape"}))');
    await sleep(400);

    // 5) 管理页：筛选 + 计数
    await go('/admin');
    obs.admin = await evalJs('({rows: document.querySelectorAll("#admin-users-body tr").length, users: document.querySelector("#admin-count-users").textContent, keys: document.querySelector("#admin-count-keys").textContent, codes: document.querySelectorAll("#admin-codes-body tr").length, invites: document.querySelectorAll("#admin-invites-body tr").length})');
    await evalJs('(function(){var f=document.querySelector("#admin-user-filter"); if(!f) return "no-filter"; f.value="demo2"; f.dispatchEvent(new Event("input", {bubbles:true})); return "ok";})()');
    await sleep(500);
    obs.adminFiltered = await evalJs('({rows: document.querySelectorAll("#admin-users-body tr").length, text: (document.querySelector("#admin-users-body tr")||{}).textContent || ""})');

    // 6) 退出登录 → 顶栏回到未登录态（不真的退出，只验证按钮存在）
    obs.logoutButton = await evalJs('!!document.querySelector("#nav-logout")');

    // 7) 未登录深链：/dashboard → /login。
    // 新实现会并行预取 dashboard 片段/CSS（含 dashboard.css），这里核对最终登录页 DOM 与像素不变。
    await evalJs('localStorage.removeItem("veil.token"); localStorage.setItem("veil.noToken", "1")');
    await cdp.send('Page.navigate', { url: BASE + '/dashboard' }, S);
    await sleep(200);
    for (let i = 0; i < 120; i += 1) {
      const ok = await evalJs(
        'location.pathname === "/login" && document.documentElement.getAttribute("data-veil-ready") === "1"'
      );
      if (ok) break;
      await sleep(100);
    }
    await sleep(1200);
    obs.unauthRedirect = await evalJs('({path: location.pathname, search: location.search, view: document.querySelector("#view").outerHTML, sheets: Array.from(document.querySelectorAll("link[rel=stylesheet]")).map(function(l){return l.getAttribute("href")})})');
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true }, S);
    if (OUT) fs.writeFileSync(OUT.replace(/\.json$/i, '') + '-unauth.png', Buffer.from(shot.data, 'base64'));

    const text = JSON.stringify(obs, null, 2);
    if (OUT) fs.writeFileSync(OUT, text);
    console.log(text);
  } finally {
    try { if (cdp) cdp.ws.close(); } catch { /* ignore */ }
    try { child.kill(); } catch { /* ignore */ }
    try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* ignore */ }
    await sleep(300);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
  }
})().catch((err) => {
  console.error('ui-interact failed: ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});