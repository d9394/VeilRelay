// 仅供本地验证使用：检查登录页「密码登录 / 邮箱验证码」是否只显示一套表单。
// 用法：node scratch/ui-login-check.js --base http://127.0.0.1:7399 --out scratch\login-check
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

const BASE = arg('base', 'http://127.0.0.1:7399');
const OUT = path.resolve(arg('out', path.join(__dirname, 'login-check')));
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
  fs.mkdirSync(OUT, { recursive: true });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'veil-edge-l-'));
  const port = await freePort();
  const child = spawn(EDGE, [
    '--headless=new', '--remote-debugging-port=' + port, '--user-data-dir=' + profile,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--disable-background-networking', '--disable-sync', '--window-size=1440,900', 'about:blank',
  ], { stdio: 'ignore' });
  let cdp = null;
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
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, S);
    // 未登录：确保 localStorage 里没有 token
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: 'try{localStorage.removeItem("veil.token")}catch(e){}',
    }, S);

    async function evalJs(expression) {
      const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, S);
      if (r.exceptionDetails) {
        const d = r.exceptionDetails;
        throw new Error('evaluate failed: ' + (d.text || '') + ' ' + ((d.exception && d.exception.description) || ''));
      }
      return r.result ? r.result.value : undefined;
    }
    async function shot(name) {
      const s = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true }, S);
      fs.writeFileSync(path.join(OUT, name + '.png'), Buffer.from(s.data, 'base64'));
    }
    async function snapshot(label) {
      const diag = await evalJs('({path: location.pathname, ready: document.documentElement.getAttribute("data-veil-ready"), err: document.documentElement.getAttribute("data-veil-error"), hasPass: !!document.querySelector("#form-login"), viewHead: (document.querySelector("#view")||{innerHTML:""}).innerHTML.slice(0,200)})');
      if (!diag.hasPass) return { label, missing: true, diag };
      return {
        label,
        diag,
        passwordForm: await evalJs('(function(){var f=document.querySelector("#form-login");var cs=getComputedStyle(f);return {hidden:f.hidden, display:cs.display, visibility:cs.visibility, height:f.getBoundingClientRect().height}})()'),
        codeForm: await evalJs('(function(){var f=document.querySelector("#form-login-code");var cs=getComputedStyle(f);return {hidden:f.hidden, display:cs.display, visibility:cs.visibility, height:f.getBoundingClientRect().height}})()'),
        modeSelected: await evalJs('(function(){var b=document.querySelector("#login-mode .seg__item[aria-selected=\\"true\\"]");return b?b.getAttribute("data-mode"):null})()'),
        visibleInputs: await evalJs('Array.from(document.querySelectorAll(".auth__panel .input")).filter(function(i){return i.getBoundingClientRect().height>0}).map(function(i){return i.id})'),
      };
    }

    await cdp.send('Page.navigate', { url: BASE + '/login' }, S);
    await sleep(150);
    for (let i = 0; i < 120; i += 1) {
      const ok = await evalJs('location.pathname === "/login" && document.documentElement.getAttribute("data-veil-ready") === "1"');
      if (ok) break;
      await sleep(100);
    }
    await sleep(800);
    const before = await snapshot('initial');
    await shot('initial');

    await evalJs('document.querySelector("#login-mode .seg__item[data-mode=\\"code\\"]").click()');
    await sleep(600);
    const after = await snapshot('code-tab');
    await shot('code-tab');

    await evalJs('document.querySelector("#login-mode .seg__item[data-mode=\\"password\\"]").click()');
    await sleep(600);
    const back = await snapshot('password-tab');
    await shot('password-tab');

    const report = { before, after, back };
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    const onlyOne = (r) => (r.passwordForm.display !== 'none') !== (r.codeForm.display !== 'none');
    console.log('\nRESULT: initial only-one=' + onlyOne(before) + ' code only-one=' + onlyOne(after) + ' back only-one=' + onlyOne(back));
    if (!(onlyOne(before) && onlyOne(after) && onlyOne(back))) process.exitCode = 1;
  } finally {
    try { if (cdp) cdp.ws.close(); } catch { /* ignore */ }
    try { child.kill(); } catch { /* ignore */ }
    try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* ignore */ }
    await sleep(300);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
  }
})().catch((err) => {
  console.error('ui-login-check failed: ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});