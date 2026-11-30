// 仅供本地验证：抓 /docs 页导航的真实渲染（截图 + 盒模型），确认「一坨文字」的成因。
// 用法：node scratch/docs-nav-shot.js --out scratch/ui-snap/docs-nav [--base http://127.0.0.1:7301]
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

const OUT = path.resolve(arg('out', path.join(__dirname, 'ui-snap', 'docs-nav')));
const BASE = arg('base', 'http://127.0.0.1:7301');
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
  const waiters = new Map();

  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
      return;
    }
    if (msg.method) {
      const list = waiters.get(msg.method);
      if (list && list.length) list.shift()(msg.params);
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

const PROBE = `(() => {
  const box = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return {
      text: (el.textContent || '').trim().slice(0, 40),
      x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height),
      display: cs.display, gap: cs.gap, pad: cs.padding, margin: cs.margin,
      border: cs.border, font: cs.fontSize + '/' + cs.lineHeight, color: cs.color,
    };
  };
  const list = document.querySelector('.docs__pages-list');
  return {
    innerWidth: innerWidth,
    pages: box(document.querySelector('.docs__pages')),
    navTitle: box(document.querySelector('.docs__nav-title')),
    list: box(list),
    links: Array.from(document.querySelectorAll('.docs__pages-list a')).map((a) => {
      const b = box(a);
      b.active = a.classList.contains('is-active');
      b.href = a.getAttribute('href');
      return b;
    }),
    toc: box(document.querySelector('.docs__toc')),
  };
})()`;

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'veil-edge-'));
  const port = await freePort();
  const child = spawn(EDGE, [
    '--headless=new',
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + profile,
    '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-background-networking', '--disable-sync',
    '--disable-features=Translate,MediaRouter',
    '--window-size=1440,900',
    'about:blank',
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
      return r.result && r.result.value;
    };

    const shoot = async (name, width, height, full) => {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width, height, deviceScaleFactor: 1, mobile: width < 600,
      }, S);
      const shot = await cdp.send('Page.captureScreenshot', {
        format: 'png', fromSurface: true, captureBeyondViewport: !!full,
      }, S);
      fs.writeFileSync(path.join(OUT, name + '.png'), Buffer.from(shot.data, 'base64'));
    };

    for (const [route, w, h, tag] of [['/docs', 1440, 900, 'desktop-docs'], ['/docs/guide', 1440, 900, 'desktop-guide'], ['/docs', 390, 844, 'mobile-docs'], ['/docs/guide', 390, 844, 'mobile-guide'], ['/docs?theme=dark', 1440, 900, 'dark-docs'], ['/docs/guide?theme=dark', 390, 844, 'dark-mobile-guide'], ['/docs', 768, 1024, 'tablet-docs'], ['/docs', 900, 700, 'narrow-docs'], ['/docs/guide', 979, 700, 'edge979-guide'], ['/docs/guide', 980, 700, 'edge980-guide']]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w < 600 }, S);
      await cdp.send('Page.navigate', { url: BASE + route }, S);
      for (let i = 0; i < 120; i += 1) {
        const ok = await evaluate('document.documentElement.getAttribute("data-veil-ready") === "1"');
        if (ok) break;
        await sleep(100);
      }
      await sleep(700);
      report[tag] = await evaluate(PROBE);
      await shoot('docs-nav-' + tag, w, h, false);
    }

    fs.writeFileSync(path.join(OUT, 'probe.json'), JSON.stringify(report, null, 2));
    console.log('ok -> ' + OUT);
  } finally {
    try { if (cdp) cdp.ws.close(); } catch { /* ignore */ }
    try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* ignore */ }
    await sleep(200);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main().catch((err) => {
  console.error('docs-nav-shot failed: ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});