// 仅供本地验证：分页 + 用户列表独立页 + 公开页模型过滤的实拍与断言（跑在临时实例上）。
// 用法：node scratch/verify-paging.js --base http://127.0.0.1:7399 --token <t> [--out scratch/ui-snap/paging]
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
const TOKEN = arg('token', '');
const OUT = path.resolve(arg('out', path.join(__dirname, 'ui-snap', 'paging')));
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
  if (!TOKEN) throw new Error('缺少 --token');
  fs.mkdirSync(OUT, { recursive: true });
  const me = await fetch(BASE + '/api/auth/me', { headers: { Authorization: 'Bearer ' + TOKEN } });
  if (!me.ok) throw new Error('/api/auth/me ' + me.status);
  const who = await me.json();
  console.log('signed in as ' + who.username + ' (' + who.role + ')');

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'veil-edge-'));
  const port = await freePort();
  const child = spawn(EDGE, [
    '--headless=new', '--remote-debugging-port=' + port, '--user-data-dir=' + profile,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--disable-background-networking', '--disable-sync', '--disable-features=Translate,MediaRouter',
    '--window-size=1440,900', 'about:blank',
  ], { stdio: 'ignore' });

  let cdp;
  const report = { errors: [] };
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
      if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description));
      return r.result && r.result.value;
    };

    const goto = async (route) => {
      await cdp.send('Page.navigate', { url: BASE + route }, S);
      for (let i = 0; i < 120; i += 1) {
        if (await evaluate('document.documentElement.getAttribute("data-veil-ready") === "1"')) break;
        await sleep(100);
      }
      await sleep(700);
    };

    const shoot = async (name, width, height, clipH) => {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 }, S);
      await sleep(250);
      const params = { format: 'png', fromSurface: true, captureBeyondViewport: false };
      if (clipH) params.clip = { x: 0, y: 0, width, height: clipH, scale: 1 };
      const shot = await cdp.send('Page.captureScreenshot', params, S);
      fs.writeFileSync(path.join(OUT, name + '.png'), Buffer.from(shot.data, 'base64'));
    };

    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, S);
    await goto('/docs');
    const wrote = await evaluate('(() => { localStorage.setItem("veil.token", ' + JSON.stringify(TOKEN) + '); return "ok"; })()');
    if (wrote !== 'ok') throw new Error('token write failed');

    /* ---- 1. /keys 分页 ---- */
    await goto('/keys');
    await sleep(400);
    report.keys = await evaluate(`(() => {
      const pager = document.querySelector('#keys-pager');
      const setSize = (n) => {
        const i = pager.querySelector('[data-pg-size]');
        i.value = String(n);
        i.dispatchEvent(new Event('change', { bubbles: true }));
      };
      const cards = () => document.querySelectorAll('#keys-list .key-card').length;
      const before = { cards: cards(), info: pager.querySelector('.pager__info').textContent, pages: pager.dataset.pages };
      setSize(2);
      const afterSize = { cards: cards(), info: pager.querySelector('.pager__info').textContent, pages: pager.dataset.pages };
      pager.querySelector('[data-pg="next"]').click();
      return {
        before, afterSize,
        afterNext: { cards: cards(), info: pager.querySelector('.pager__info').textContent, page: pager.dataset.page },
        max: pager.querySelector('[data-pg-size]').max
      };
    })()`);
    await shoot('01-keys-paged', 1440, 900, 700);

    /* ---- 2. /public 分页 ---- */
    await goto('/public');
    await sleep(400);
    report.pub = await evaluate(`(() => {
      const pager = document.querySelector('#pub-pager');
      const i = pager.querySelector('[data-pg-size]');
      i.value = '1';
      i.dispatchEvent(new Event('change', { bubbles: true }));
      const cards = () => document.querySelectorAll('#pub-list .pub-card').length;
      return { cards: cards(), info: pager.querySelector('.pager__info').textContent, pages: pager.dataset.pages,
               chips: document.querySelectorAll('#pub-list .scope-chip').length };
    })()`);
    await shoot('02-public-paged', 1440, 900, 800);

    /* ---- 3. /admin/users 独立页：查询 + 分页 ---- */
    await goto('/admin/users');
    await sleep(500);
    const setSearch = async (value) => {
      await evaluate(`(() => {
        const s = document.querySelector('#au-search');
        s.value = ${JSON.stringify(value)};
        s.dispatchEvent(new Event('input', { bubbles: true }));
        return null;
      })()`);
      await sleep(350);
      return evaluate(`(() => ({
        rows: document.querySelectorAll('#au-body tr').length,
        sub: document.querySelector('#au-sub').textContent,
        empty: (document.querySelector('#au-body td[colspan]') || {}).textContent || ''
      }))()`);
    };
    report.users = {
      first: await evaluate(`(() => ({
        rows: document.querySelectorAll('#au-body tr').length,
        sub: document.querySelector('#au-sub').textContent
      }))()`),
      byUsername: await setSearch(who.username),      // 用户名精确片段
      byEmailDomain: await setSearch('@'),             // 邮箱里的 @
      byNothing: await setSearch('no-such-user-zzz')    // 查不到
    };
    await setSearch('');
    report.users.paged = await evaluate(`(() => {
      const pager = document.querySelector('#au-pager');
      const i = pager.querySelector('[data-pg-size]');
      i.value = '3';
      i.dispatchEvent(new Event('change', { bubbles: true }));
      return null;
    })()`);
    await sleep(400);
    report.users.paged = await evaluate(`(() => {
      const pager = document.querySelector('#au-pager');
      return {
        rows: document.querySelectorAll('#au-body tr').length,
        info: pager.querySelector('.pager__info').textContent,
        pages: pager.dataset.pages,
        page: pager.dataset.page,
        max: pager.querySelector('[data-pg-size]').max
      };
    })()`);
    await shoot('03-admin-users-paged', 1440, 900, 820);

    /* ---- 4. /admin 里的入口 ---- */
    await goto('/admin');
    await sleep(600);
    report.admin = await evaluate(`(() => ({
      link: !!document.querySelector('#admin-users a[href="/admin/users"]'),
      sub: (document.querySelector('#admin-users-sub') || {}).textContent,
      invitePager: !!document.querySelector('#admin-invites-pager'),
      codePager: !!document.querySelector('#admin-codes-pager')
    }))()`);
    await shoot('04-admin-link', 1440, 900, 620);

    /* ---- 6. 模型价格弹窗分页 ---- */
    await goto('/keys');
    await sleep(500);
    await evaluate('document.querySelector("[data-act=\\"pricing\\"]").click()');
    await sleep(500);
    report.pricing = await evaluate(`(() => {
      const pager = document.querySelector('#pr-pager');
      const rows = () => document.querySelectorAll('#pr-rows .price-row').length;
      const out = { sum: document.querySelector('#pr-sum').textContent, rows: rows() };
      if (!pager) { out.noPager = true; return out; }
      // 把每页条数压到 2，保证一定能翻页（与这张 Key 有多少模型无关）
      const sizeInput = pager.querySelector('[data-pg-size]');
      sizeInput.value = '2';
      sizeInput.dispatchEvent(new Event('change', { bubbles: true }));
      out.smallPage = { rows: rows(), info: pager.querySelector('.pager__info').textContent, pages: pager.dataset.pages };
      if (Number(pager.dataset.pages) > 1) {
        pager.querySelector('[data-pg="next"]').click();
        out.afterNext = { rows: rows(), info: pager.querySelector('.pager__info').textContent, page: pager.dataset.page };
        // 在第二页第一行填个价，翻回第一页再翻回来，值要还在（说明编辑写回了 entries）
        const first = document.querySelector('#pr-rows .price-row [data-f="in"]');
        if (first) { first.value = '1.5'; first.dispatchEvent(new Event('input', { bubbles: true })); }
        pager.querySelector('[data-pg="prev"]').click();
        pager.querySelector('[data-pg="next"]').click();
        const back = document.querySelector('#pr-rows .price-row [data-f="in"]');
        out.keptAcrossPages = back ? back.value : '(none)';
      }
      return out;
    })()`);
    await shoot('06-pricing-paged', 1440, 900, 820);
    await evaluate('if (window.VeilUI) window.VeilUI.closeModal();');
    await sleep(300);

    /* ---- 7. 游乐场：粘贴链接自动解析 ---- */
    await goto('/playground');
    await sleep(400);
    report.playground = await evaluate(`(() => {
      const link = document.querySelector('#pg-link');
      const fill = (v) => { link.value = v; link.dispatchEvent(new Event('input', { bubbles: true })); };
      const read = () => ({ user: document.querySelector('#pg-user').value, slug: document.querySelector('#pg-slug').value,
                            target: (document.querySelector('#pg-target') || {}).textContent || '' });
      const out = {};
      fill('https://vruk.linmouapi.us.ci/u/alice/abcd1234/v1/chat/completions');
      out.withOrigin = read();
      fill('/u/bob/Xk9-mZ_q');
      out.barePath = read();
      fill('https://site/u/%E5%BC%A0%E4%B8%89/slug%2D1/v1beta/models/gemini-2.0-flash:generateContent');
      out.encoded = read();
      fill('https://site/v1/chat/completions');
      document.querySelector('#pg-link-parse').click();
      out.badLinkBanner = (document.querySelector('.banner') || {}).textContent || '';
      out.afterBad = read();
      return out;
    })()`);
    await shoot('07-playground-link', 1440, 900, 820);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }, S);
    await goto('/admin/users');
    await sleep(500);
    report.mobile = await evaluate(`(() => ({
      scrollW: document.documentElement.scrollWidth,
      clientW: document.documentElement.clientWidth,
      pagerVisible: !document.querySelector('#au-pager').hidden
    }))()`);
    await shoot('05-admin-users-mobile', 390, 844, 844);

    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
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
  console.error('verify-paging failed: ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});