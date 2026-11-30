// 仅供本地验证：模型范围 / 价格弹窗里的「拉取模型」端到端检查。
// 用法：node scratch/ui-fetch-check.js --base http://127.0.0.1:7398 --token <token> --slug fetchkey0001 --out scratch\fetch-check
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

const BASE = arg('base', 'http://127.0.0.1:7398');
const TOKEN = arg('token', '');
const SLUG = arg('slug', 'fetchkey0001');
const OUT = path.resolve(arg('out', path.join(__dirname, 'fetch-check')));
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
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'veil-edge-f-'));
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
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: 'try{localStorage.setItem("veil.token",' + JSON.stringify(TOKEN) + ')}catch(e){}',
    }, S);

    async function evalJs(expression) {
      const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, S);
      if (r.exceptionDetails) {
        const d = r.exceptionDetails;
        throw new Error('evaluate failed: ' + (d.text || '') + ' ' + ((d.exception && d.exception.description) || ''));
      }
      return r.result ? r.result.value : undefined;
    }
    async function waitFor(expr, timeoutMs) {
      const started = Date.now();
      while (Date.now() - started < (timeoutMs || 15000)) {
        if (await evalJs(expr)) return true;
        await sleep(120);
      }
      return false;
    }
    async function shot(name) {
      const s = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true }, S);
      fs.writeFileSync(path.join(OUT, name + '.png'), Buffer.from(s.data, 'base64'));
    }

    await cdp.send('Page.navigate', { url: BASE + '/keys' }, S);
    await sleep(150);
    const ready = await waitFor(
      'location.pathname === "/keys" && document.documentElement.getAttribute("data-veil-ready") === "1" && !!document.querySelector(".key-card")',
      20000
    );
    if (!ready) throw new Error('keys page not ready');
    await sleep(500);

    const obs = {};

    // ---- 模型范围 ----
    await evalJs('document.querySelector(".key-card [data-act=\\"policy\\"]").click()');
    await waitFor('!!document.querySelector("#mp-fetch")', 8000);
    await sleep(300);
    obs.policyHasFetch = await evalJs('!!document.querySelector("#mp-slug") && !!document.querySelector("#mp-fetch")');
    obs.policyInitialModels = await evalJs('Array.from(document.querySelectorAll("#mp-models input[data-model]")).map(function(n){return n.getAttribute("data-model")})');

    await evalJs('document.querySelector("#mp-fetch").click()');
    await sleep(300);
    obs.policyEmptySlugMsg = await evalJs('(document.querySelector("#mp-msg")||{}).textContent || ""');

    await evalJs('(function(){var i=document.querySelector("#mp-slug"); i.value=' + JSON.stringify(SLUG) + '; i.dispatchEvent(new Event("input",{bubbles:true}));})()');
    await evalJs('document.querySelector("#mp-fetch").click()');
    const gotPolicy = await waitFor('!!document.querySelector("#mp-models input[data-model=\\"model-alpha\\"]")', 20000);
    await sleep(300);
    obs.policyFetched = gotPolicy;
    obs.policyModels = await evalJs('Array.from(document.querySelectorAll("#mp-models input[data-model]")).map(function(n){return n.getAttribute("data-model")})');
    obs.policyMsg = await evalJs('(document.querySelector("#mp-msg")||{}).textContent || ""');
    await shot('policy');
    await evalJs('document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"}))');
    await sleep(400);

    // ---- 价格 ----
    await evalJs('document.querySelector(".key-card [data-act=\\"pricing\\"]").click()');
    await waitFor('!!document.querySelector("#pr-fetch")', 8000);
    await sleep(300);
    obs.pricingHasFetch = await evalJs('!!document.querySelector("#pr-slug") && !!document.querySelector("#pr-fetch")');
    obs.pricingInitialRows = await evalJs('Array.from(document.querySelectorAll("#pr-rows .price-row [data-f=\\"model\\"]")).map(function(n){return n.value})');

    await evalJs('document.querySelector("#pr-fetch").click()');
    await sleep(300);
    obs.pricingEmptySlugMsg = await evalJs('(document.querySelector("#pr-msg")||{}).textContent || ""');

    await evalJs('(function(){var i=document.querySelector("#pr-slug"); i.value=' + JSON.stringify(SLUG) + '; i.dispatchEvent(new Event("input",{bubbles:true}));})()');
    await evalJs('document.querySelector("#pr-fetch").click()');
    const gotPricing = await waitFor('!!document.querySelector("#pr-rows .price-row [data-f=\\"model\\"][value=\\"model-alpha\\"]")', 20000);
    await sleep(300);
    obs.pricingFetched = gotPricing;
    obs.pricingRows = await evalJs('Array.from(document.querySelectorAll("#pr-rows .price-row [data-f=\\"model\\"]")).map(function(n){return n.value})');
    obs.pricingMsg = await evalJs('(document.querySelector("#pr-msg")||{}).textContent || ""');
    await shot('pricing');

    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(obs, null, 2));
    console.log(JSON.stringify(obs, null, 2));
    const ok = obs.policyHasFetch && obs.policyFetched && obs.policyModels.indexOf('model-alpha') !== -1
      && obs.pricingHasFetch && obs.pricingFetched && obs.pricingRows.indexOf('model-alpha') !== -1
      && obs.policyEmptySlugMsg.indexOf('slug') !== -1 && obs.pricingEmptySlugMsg.indexOf('slug') !== -1;
    console.log('\nRESULT: ' + (ok ? 'OK' : 'FAIL'));
    if (!ok) process.exitCode = 1;
  } finally {
    try { if (cdp) cdp.ws.close(); } catch { /* ignore */ }
    try { child.kill(); } catch { /* ignore */ }
    try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* ignore */ }
    await sleep(300);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
  }
})().catch((err) => {
  console.error('ui-fetch-check failed: ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});