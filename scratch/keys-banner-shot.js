// 仅供本地验证：密钥页「执行反馈走顶部横幅」的实拍。
// 用法：node scratch/keys-banner-shot.js [--base http://127.0.0.1:7301] [--out scratch/ui-snap/keys-banner]
// 做法：临时给管理员签一个 api 令牌 → headless Edge 里写进 localStorage → 打开 /keys
//       ① 空表单提交（校验报错横幅 + 弹窗仍开着）② 点「刷新」的成功横幅 ③ 390 竖屏同场景
// 结束时把这个临时令牌吊销（不留在用户身上）。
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

const OUT = path.resolve(arg('out', path.join(__dirname, 'ui-snap', 'keys-banner')));
const BASE = arg('base', 'http://127.0.0.1:7301');
// 令牌由 scratch/keys-token.js 先签好再传进来（服务必须已重启，见该脚本注释）
const TOKEN = arg('token', '');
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

// 横幅与弹窗的层级/位置关系：横幅必须压在弹窗之上（z-index 130 > 100）且在最顶栏下方
const PROBE = `(() => {
  const banner = document.querySelector('.banner');
  const host = document.querySelector('.banners');
  const modal = document.querySelector('.modal__panel');
  if (!banner) return { banner: null };
  const br = banner.getBoundingClientRect();
  const hit = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2);
  const cs = getComputedStyle(banner);
  return {
    text: banner.textContent,
    tone: banner.className,
    role: banner.getAttribute('role'),
    rect: { x: Math.round(br.x), y: Math.round(br.y), w: Math.round(br.width), h: Math.round(br.height) },
    hostZ: host ? getComputedStyle(host).zIndex : null,
    modalZ: modal ? getComputedStyle(modal.parentNode).zIndex : null,
    // 横幅中心点命中的元素是不是横幅自己（弹窗遮罩没有盖住它）
    hitIsBanner: !!(hit && (hit.classList.contains('banner') || hit.closest('.banner'))),
    borderColor: cs.borderLeftColor,
    inlineMsgs: document.querySelectorAll('.modal .msg, #keys-list .msg').length
  };
})()`;

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  if (!TOKEN) throw new Error('缺少 --token（先跑 node scratch/keys-token.js mint，然后重启服务）');
  // 先确认这个令牌真的被服务认（避免又白跑一次截图）
  const me = await fetch(BASE + '/api/auth/me', { headers: { Authorization: 'Bearer ' + TOKEN, Accept: 'application/json' } });
  if (!me.ok) throw new Error('/api/auth/me 返回 ' + me.status + '：令牌没被服务认，先重启服务再截');
  const who = await me.json();
  console.log('signed in as ' + (who && who.username));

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
      if (r.exceptionDetails) throw new Error('eval failed: ' + JSON.stringify(r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
      return r.result && r.result.value;
    };

    const goto = async (route) => {
      await cdp.send('Page.navigate', { url: BASE + route }, S);
      for (let i = 0; i < 120; i += 1) {
        const ok = await evaluate('document.documentElement.getAttribute("data-veil-ready") === "1"');
        if (ok) break;
        await sleep(100);
      }
      await sleep(600);
    };

    const shoot = async (name, width, height, clipH) => {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width, height, deviceScaleFactor: 1, mobile: width < 600,
      }, S);
      await sleep(250);
      const params = { format: 'png', fromSurface: true, captureBeyondViewport: false };
      if (clipH) params.clip = { x: 0, y: 0, width, height: clipH, scale: 1 };
      const shot = await cdp.send('Page.captureScreenshot', params, S);
      fs.writeFileSync(path.join(OUT, name + '.png'), Buffer.from(shot.data, 'base64'));
    };

    // 令牌要在同源页面里写：about:blank 上写 localStorage 落在别的 origin，进站就丢了。
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, S);
    await goto('/docs');
    const wrote = await evaluate('(() => { try { localStorage.setItem("veil.token", ' + JSON.stringify(TOKEN) +
      '); return localStorage.getItem("veil.token") ? "ok" : "empty"; } catch (e) { return "err:" + e.message; } })()');
    if (wrote !== 'ok') throw new Error('令牌写入失败：' + wrote);

    const keyCount = async () => evaluate('document.querySelectorAll("#keys-list .key-card").length');

    /* ---- ① 桌面：空表单提交 → 校验报错横幅（弹窗仍开着） ---- */
    await goto('/keys');
    await sleep(500);
    const cardsDesktop = await keyCount();
    await shoot('01-keys-desktop', 1440, 900, 620);

    await evaluate('document.querySelector("#keys-create").click()');
    await sleep(400);
    await evaluate('document.querySelector("#kc-submit").click()');
    await sleep(450);
    report.desktopValidation = await evaluate(PROBE);
    await shoot('02-desktop-validation-banner', 1440, 900, 620);

    // 关掉弹窗，回到列表
    await evaluate('if (window.VeilUI) window.VeilUI.closeModal();');
    await sleep(300);

    /* ---- ② 桌面：点「刷新」→ 成功横幅 ---- */
    await evaluate('document.querySelector("#keys-reload").click()');
    await sleep(900);
    report.desktopReload = await evaluate(PROBE);
    await shoot('03-desktop-reload-banner', 1440, 900, 620);

    /* ---- ③ 竖屏：同场景 ---- */
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }, S);
    await goto('/keys');
    await sleep(500);
    const cardsMobile = await keyCount();
    await shoot('04-keys-mobile', 390, 844, 844);

    await evaluate('document.querySelector("#keys-create").click()');
    await sleep(400);
    await evaluate('document.querySelector("#kc-submit").click()');
    await sleep(450);
    report.mobileValidation = await evaluate(PROBE);
    await shoot('05-mobile-validation-banner', 390, 844, 844);

    // 横向溢出检查：弹窗开着时页面不应左右滚动
    report.mobileOverflow = await evaluate('({ scrollW: document.documentElement.scrollWidth, clientW: document.documentElement.clientWidth })');

    report.cardsDesktop = cardsDesktop;
    report.cardsMobile = cardsMobile;

    fs.writeFileSync(path.join(OUT, 'probe.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    console.log('ok -> ' + OUT);
  } finally {
    try { if (cdp) cdp.ws.close(); } catch { /* ignore */ }
    try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* ignore */ }
    await sleep(200);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main().catch((err) => {
  console.error('keys-banner-shot failed: ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});