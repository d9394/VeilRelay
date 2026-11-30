// 仅供本地验证使用：用 Edge headless + CDP 抓取每个路由的 DOM 与截图，用于前后对比。
// 用法：node scratch/ui-compare.js --out <dir> [--base http://127.0.0.1:7399] [--token <token>]
// 说明：这是验证工具，不参与生产运行，也不被 server.js / public 引用。
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const ROUTES = [
  ['/', 'home'],
  ['/docs', 'docs'],
  ['/playground', 'playground'],
  ['/login', 'login'],
  ['/register', 'register'],
  ['/reset', 'reset'],
  ['/dashboard', 'dashboard'],
  ['/keys', 'keys'],
  ['/public', 'public'],
  ['/admin', 'admin'],
  ['/no-such-page', 'notfound'],
];
const MOBILE_ROUTES = new Set(['home', 'dashboard', 'keys', 'public', 'admin', 'docs', 'playground']);

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

const OUT = path.resolve(arg('out', path.join(__dirname, 'ui-snap')));
const BASE = arg('base', 'http://127.0.0.1:7399');
const TOKEN = arg('token', '');
// 冻结页面时钟，让「倒计时 / 更新于 / 相对时间」在两次抓取之间保持字面一致。
// 时间点取在种子数据之前，保证 Key 仍未过期。
const FREEZE = arg('freeze', '2026-11-14T16:00:00Z');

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
    } catch {
      /* 还没起来 */
    }
    await sleep(150);
  }
  throw new Error('timeout waiting for ' + url);
}

function createCdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let seq = 0;
  const pending = new Map();
  const waiters = new Map();
  const events = [];

  ws.addEventListener('message', (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
      return;
    }
    if (msg.method) {
      events.push(msg);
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

  function nextEvent(method, timeoutMs) {
    return new Promise((resolve, reject) => {
      const list = waiters.get(method) || [];
      const timer = setTimeout(() => reject(new Error('event timeout ' + method)), timeoutMs || 15000);
      list.push((params) => {
        clearTimeout(timer);
        resolve(params);
      });
      waiters.set(method, list);
    });
  }

  return { ws, ready, send, nextEvent, events };
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'veil-edge-'));
  const port = await freePort();
  const child = spawn(EDGE, [
    '--headless=new',
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + profile,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-features=Translate,MediaRouter',
    '--window-size=1440,900',
    'about:blank',
  ], { stdio: 'ignore' });

  let cdp;
  try {
    const version = await waitHttp('http://127.0.0.1:' + port + '/json/version', 20000);
    cdp = createCdp(version.webSocketDebuggerUrl);
    await cdp.ready;

    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const S = sessionId;

    await cdp.send('Page.enable', {}, S);
    await cdp.send('Runtime.enable', {}, S);
    await cdp.send('Network.enable', {}, S);
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true }, S);

    if (TOKEN) {
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source:
          'try{if(!/^\\/(login|register|reset)/.test(location.pathname)){' +
          'localStorage.setItem("veil.token",' + JSON.stringify(TOKEN) + ')}else{' +
          'localStorage.removeItem("veil.token")}}catch(e){}',
      }, S);
    }
    if (FREEZE) {
      const stamp = Date.parse(FREEZE);
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source:
          '(function(){var R=Date;var fixed=' + stamp + ';' +
          'var D=class extends R{constructor(){if(arguments.length===0){super(fixed)}else{super(...arguments)}}' +
          'static now(){return fixed}};window.Date=D;})()',
      }, S);
    }

    const consoleLines = [];
    const onEvent = (p) => {
      if (p.type === 'error' || p.type === 'warning') {
        consoleLines.push((p.type || '') + ': ' + (p.args || []).map((a) => a.value || a.description || '').join(' '));
      }
    };
    const origPush = cdp.events.push.bind(cdp.events);
    cdp.events.push = (msg) => {
      origPush(msg);
      if (msg.method === 'Runtime.consoleAPICalled') onEvent(msg.params);
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params && msg.params.exceptionDetails;
        consoleLines.push('exception: ' + (d && (d.text || (d.exception && d.exception.description))));
      }
    };

    async function shoot(name, width, height) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width, height, deviceScaleFactor: 1, mobile: width < 600,
      }, S);
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true }, S);
      fs.writeFileSync(path.join(OUT, name + '-' + width + '.png'), Buffer.from(shot.data, 'base64'));
    }

    for (const [route, name] of ROUTES) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
      }, S);
      await cdp.send('Page.navigate', { url: BASE + route }, S);
      await sleep(120);
      let ok = false;
      const readyExpr = 'location.pathname === ' + JSON.stringify(route) +
        ' && document.documentElement.getAttribute("data-veil-ready") === "1"';
      for (let i = 0; i < 120; i += 1) {
        try {
          const r = await cdp.send('Runtime.evaluate', {
            expression: readyExpr,
            returnByValue: true,
          }, S);
          if (r.result && r.result.value === true) { ok = true; break; }
        } catch {
          /* 导航中 */
        }
        await sleep(100);
      }
      if (!ok) consoleLines.push('ready-timeout: ' + route);
      await sleep(1400);
      const html = await cdp.send('Runtime.evaluate', {
        expression: 'document.documentElement.outerHTML',
        returnByValue: true,
      }, S);
      fs.writeFileSync(path.join(OUT, name + '-1440.html'), String(html.result.value));
      await shoot(name, 1440, 900);
      if (MOBILE_ROUTES.has(name)) await shoot(name, 390, 844);
    }

    fs.writeFileSync(path.join(OUT, 'console.log'), consoleLines.join('\n') + (consoleLines.length ? '\n' : ''));
    console.log('snapshots -> ' + OUT + ' (console lines: ' + consoleLines.length + ')');
  } finally {
    try {
      if (cdp) cdp.ws.close();
    } catch {
      /* ignore */
    }
    try {
      child.kill();
    } catch {
      /* ignore */
    }
    try {
      require('child_process').spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      /* ignore */
    }
    await sleep(300);
    try {
      fs.rmSync(profile, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

main().catch((err) => {
  console.error('ui-compare failed: ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});