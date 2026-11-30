'use strict';
/* test/integration-a.test.js — 集成验收 A（会话 16）：加密闭环/篡改/SSRF/限流/协议/统计/角色 */
process.env.VEIL_STATS_FLUSH_INTERVAL_MS = '50'; // 必须在 require lib/stats 前设置（flush 间隔 50ms）
process.env.VEIL_CAPTCHA_ENV_OPTIONAL = '1'; // 测试不跑浏览器环境指纹
// 安全护栏：未显式指定临时数据目录时，绝不碰仓库里的真实 data/
{
  const p0 = require('path');
  const o0 = require('os');
  const real = p0.resolve(__dirname, '..', 'data');
  if (!process.env.VEIL_DATA_DIR || p0.resolve(process.env.VEIL_DATA_DIR) === real) {
    process.env.VEIL_DATA_DIR = p0.join(o0.tmpdir(), 'veilrelay-itg-a-' + process.pid + '-' + Date.now());
  }
}
const fs = require('fs');
const path = require('path');
const store = require('../lib/store');
const cryptoUtil = require('../lib/crypto-util');
const keyManager = require('../lib/key-manager');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.VEIL_DATA_DIR || path.join(ROOT, 'data');
let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log('PASS ' + name + (detail !== undefined ? ' (' + detail + ')' : '')); }
  else { fail++; console.log('FAIL ' + name + (detail !== undefined ? ' (' + detail + ')' : '')); }
}
function wipe(...names) {
  for (const n of names) { try { store.removeSync(n); } catch {} }
}
function captchaAnswerOf(captchaId) {
  const payload = String(captchaId).split('.')[0];
  const json = JSON.parse(Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  const prefix = '0'.repeat(json.d);
  for (let i = 0; i < 5000000; i += 1) {
    const nonce = String(i);
    const hash = require('crypto').createHash('sha256').update(String(json.c) + ':' + nonce, 'utf8').digest('hex');
    if (hash.startsWith(prefix)) return nonce;
  }
  return '';
}
async function api(base, method, p, token, bodyObj) {
  const headers = {};
  if (token) headers.authorization = 'Bearer ' + token;
  const opts = { method, headers };
  if (bodyObj !== undefined) { headers['content-type'] = 'application/json'; opts.body = JSON.stringify(bodyObj); }
  const res = await fetch(base + p, opts);
  let json = null, text = '';
  try { text = await res.text(); json = JSON.parse(text); } catch { /* 保留 text */ }
  return { status: res.status, json, text, headers: res.headers };
}
function slugFor(n, tag) { return ('itg' + tag + n + 'abcdefghjkmnpqrstuvwxyz23456789').slice(0, 12 + (n % 20)); }
function makeUser(n) {
  return { id: 'u-itg-' + n, username: 'itguser' + n, passwordHash: 'x:y', role: 'admin', tokens: [], lastProxyAt: Date.now(), createdAt: Date.now() };
}
function makeKeyRecord(user, encryptSlug, baseUrl, opts) {
  const o = opts || {};
  return {
    id: 'key-itg-' + user.id, userId: user.id, username: user.username,
    slugHash: cryptoUtil.slugHash(encryptSlug),
    encKey: cryptoUtil.encryptWithSlug(encryptSlug, o.originalKey || 'sk-itg-orig'),
    encBaseUrl: cryptoUtil.encryptWithSlug(encryptSlug, baseUrl),
    protocolFormat: o.protocolFormat || 'openai',
    expiresAt: o.expiresAt === undefined ? null : o.expiresAt,
    createdAt: Date.now(), lastRefreshedAt: Date.now(),
    ipLimit: o.ipLimit || { rpm: 0, tpm: 0 },
    keyLimit: o.keyLimit || { rpm: 0, tpm: 0 },
    totalLimit: o.totalLimit || { maxTokens: 10000000, maxCost: 100 },
    modelPricing: {}, models: [],
    totalUsage: o.totalUsage || { in: 0, out: 0, cache: 0, cost: 0 },
  };
}

(async () => {
  // ========== A. 加密闭环（lib 层） ==========
  wipe('users', 'invites', 'keys', 'stats');
  {
    const user = makeUser(1);
    const slug = slugFor(1, 'enc');
    const rec = await keyManager.createKey({
      user, slug, baseUrl: 'https://1.2.3.4/v1', originalKey: 'sk-itg-secret-1',
      protocolFormat: 'openai', ttlHours: 24,
    });
    const disk = await store.read('keys');
    const raw = JSON.stringify(disk);
    check('A createKey 落盘无原始 Key 明文', !raw.includes('sk-itg-secret-1'));
    check('A createKey 落盘无 baseUrl 明文', !raw.includes('1.2.3.4'));
    check('A createKey 落盘无 slug 明文', !raw.includes(slug));
    const r1 = await keyManager.refreshKey({ user, keyId: rec.id, slug, ttlHours: 24 });
    const exp = r1 && (r1.expiresAt !== undefined ? r1.expiresAt : (r1.record && r1.record.expiresAt));
    const expMs = typeof exp === 'number' ? exp : Date.parse(exp);
    check('A 正确 slug refresh ≈ +24h', Number.isFinite(expMs) && Math.abs(expMs - (Date.now() + 24 * 3600e3)) < 60000, String(exp));
    const noSlugRefresh = await keyManager.refreshKey({ user, keyId: rec.id, ttlHours: 24 });
    check('A 续期不再要求 slug', noSlugRefresh.expiresAt !== null);
    let threw403 = false;
    try { await keyManager.refreshKey({ user: { id: 'u-other', username: 'other', role: 'user' }, keyId: rec.id, ttlHours: 24 }); }
    catch (e) { threw403 = e && e.code === 403; }
    check('A 他人 Key 续期 → 403', threw403);
  }

  // ========== B. SSRF：8 个危险 baseUrl 全 400 ==========
  {
    const user = makeUser(1);
    const badUrls = [
      'http://127.0.0.1:8080', 'http://10.0.0.1', 'http://172.20.0.1', 'http://192.168.1.1',
      'http://169.254.1.1', 'http://localhost:9000', 'file:///etc/passwd', 'http://0.0.0.0',
    ];
    let all400 = true, first = '';
    for (let i = 0; i < badUrls.length; i++) {
      try {
        await keyManager.createKey({ user, slug: slugFor(200 + i, 'ssrf'), baseUrl: badUrls[i], originalKey: 'sk-x', protocolFormat: 'openai', ttlHours: 24 });
        all400 = false; first = badUrls[i] + ' 被放行';
      } catch (e) { if (!(e && e.code === 400)) { all400 = false; first = badUrls[i] + ' code=' + (e && e.code); } }
    }
    check('B SSRF 8 个 baseUrl 全 400', all400, first);
  }

  // ========== C-F. proxy 层（假上游 + 真实 server） ==========
  const { startServer } = require('../server.js');
  require('../lib/proxy').setAssertSafeUrlForTest(async () => true); // 假上游在回环，放行 SSRF 复检
  let upstreamHandler = null;
  const fake = require('http').createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      if (upstreamHandler) return upstreamHandler(req, res, b);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ delta: { content: 'hi' } }], usage: { prompt_tokens: 7, completion_tokens: 11 } }));
    });
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const fakePort = fake.address().port;
  const baseUrl = 'http://127.0.0.1:' + fakePort;

  const server = await startServer({ port: 0 });
  const port = server.address().port;
  const base = 'http://127.0.0.1:' + port;

  try {
    // C. 篡改 ct → 502 且不泄露密文材料
    {
      const user = makeUser(2);
      const slug = slugFor(2, 'tamper');
      const rec = makeKeyRecord(user, slug, baseUrl, { originalKey: 'sk-orig-c' });
      await store.write('keys', [rec]);
      // 篡改 encKey 的 ct（翻转 ct 首字节）
      const ctArr = Buffer.from(rec.encKey.ct, 'base64');
      ctArr[0] = ctArr[0] ^ 0xff;
      const keysNow = await store.read('keys');
      keysNow[0].encKey.ct = Buffer.from(ctArr).toString('base64');
      await store.write('keys', keysNow);
      const r = await api(base, 'POST', '/u/' + user.username + '/' + slug + '/v1/chat/completions', null, { model: 'm' });
      check('C 篡改 ct → 502', r.status === 502, String(r.status) + ' ' + r.text.slice(0, 80));
      check('C 响应不含 ct/slug/marker 字样', !/ct|slug|marker/i.test(r.text), r.text.slice(0, 80));
    }

    // D1. keyLimit rpm=2 → 第 3 次 429 + Retry-After（IP 维度已停用）
    {
      const user = makeUser(3);
      const slug = slugFor(3, 'rpm');
      await store.write('keys', [makeKeyRecord(user, slug, baseUrl, { originalKey: 'sk-orig-d1', keyLimit: { rpm: 2, tpm: 200000 } })]);
      upstreamHandler = null;
      const p = '/u/' + user.username + '/' + slug + '/v1/chat/completions';
      const r1 = await api(base, 'POST', p, null, { model: 'm3' });
      const r2 = await api(base, 'POST', p, null, { model: 'm3' });
      const r3 = await api(base, 'POST', p, null, { model: 'm3' });
      check('D keyRpm 前 2 次放行', r1.status === 200 && r2.status === 200, r1.status + '/' + r2.status);
      check('D keyRpm 第 3 次 429', r3.status === 429, String(r3.status));
      const ra = Number(r3.headers.get('retry-after'));
      check('D Retry-After 整数 ≥1', Number.isInteger(ra) && ra >= 1, String(ra));
    }

    // D2. totalLimit.maxTokens=10 → 累计超限后 403（直写 totalUsage 模拟累计）
    {
      const user = makeUser(4);
      const slug = slugFor(4, 'tok');
      await store.write('keys', [makeKeyRecord(user, slug, baseUrl, {
        originalKey: 'sk-orig-d2', totalLimit: { maxTokens: 10, maxCost: 100 }, totalUsage: { in: 0, out: 0, cache: 0, cost: 0 },
      })]);
      const p = '/u/' + user.username + '/' + slug + '/v1/chat/completions';
      const r1 = await api(base, 'POST', p, null, { model: 'm4' });
      check('D maxTokens 第 1 次放行', r1.status === 200, String(r1.status));
      const keys = await store.read('keys');
      const rec = Array.isArray(keys) ? keys.find((k) => k && k.id === 'key-itg-' + user.id) : null;
      if (rec) rec.totalUsage = { in: 5, out: 5, cache: 0, cost: 0 };
      await store.write('keys', keys);
      const r2 = await api(base, 'POST', p, null, { model: 'm4' });
      check('D 累计超限后 403', r2.status === 403, String(r2.status) + ' ' + r2.text.slice(0, 60));
    }

    // E. 协议：同协议直通 / 跨协议经 adapter 不崩 / gemini 501
    {
      const user = makeUser(5);
      const slug = slugFor(5, 'proto');
      await store.write('keys', [makeKeyRecord(user, slug, baseUrl, { originalKey: 'sk-orig-e', protocolFormat: 'openai' })]);
      let seen = { auth: '', body: '' };
      upstreamHandler = (req, res, b) => {
        seen = { auth: req.headers['authorization'] || '', body: b };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: 1 }));
      };
      const pOpen = '/u/' + user.username + '/' + slug + '/v1/chat/completions';
      const rSame = await api(base, 'POST', pOpen, null, { model: 'm5' });
      check('E 同协议直通 200', rSame.status === 200, String(rSame.status));
      check('E 上游收到替换后原始 Key', seen.auth === 'Bearer sk-orig-e', seen.auth);
      // 跨协议：openai 记录 + anthropic 入口 → adapter 存在 → 转换后转发不崩
      const pAnth = '/u/' + user.username + '/' + slug + '/v1/messages';
      const rCross = await api(base, 'POST', pAnth, null, { model: 'm5', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] });
      check('E 跨协议（anthropic→openai）不崩', rCross.status === 200, String(rCross.status) + ' ' + rCross.text.slice(0, 60));
      check('E 上游收到转换后请求体（无 system 位置冲突）', typeof seen.body === 'string' && seen.body.length > 2);
      // gemini 入口 → adapter NOT_IMPLEMENTED → 501
      const pGem = '/u/' + user.username + '/' + slug + '/v1beta/models/m:generateContent';
      const rGem = await api(base, 'POST', pGem, null, { contents: [] });
      check('E gemini 入口已实现 (200)', rGem.status === 200, String(rGem.status) + ' ' + rGem.text.slice(0, 60));
      upstreamHandler = null;
    }

    // F. 统计：请求后（50ms flush 间隔）写入 SQLite；重启模拟后 24h 窗口仍有数据
    {
      const user = makeUser(6);
      const slug = slugFor(6, 'stat');
      const rec = makeKeyRecord(user, slug, baseUrl, { originalKey: 'sk-orig-f' });
      await store.write('keys', [rec]);
      const p = '/u/' + user.username + '/' + slug + '/v1/chat/completions';
      await api(base, 'POST', p, null, { model: 'm6' });
      await new Promise((r) => setTimeout(r, 400)); // >50ms flush 间隔
      const dbFile = path.join(DATA, 'veil.db');
      check('F SQLite 数据库已落盘', fs.existsSync(dbFile));
      const sDisk = store.readSync('stats') || {};
      check('F 库内有该 key scope', JSON.stringify(sDisk).indexOf('"k:' + rec.id) !== -1 || JSON.stringify(sDisk).indexOf('k:' + rec.id) !== -1);
      check('F 累计数字以字符串保存', sDisk.lifetime && sDisk.lifetime['k:' + rec.id] && typeof sDisk.lifetime['k:' + rec.id].in === 'string');
      // 重启模拟：清缓存重载 stats，24h 窗口仍有数据
      const statsPath = require.resolve('../lib/stats.js');
      delete require.cache[statsPath];
      const stats2 = require('../lib/stats.js');
      await stats2.load(); // load 为异步火忘式，显式 await 确保从磁盘恢复完成
      const pf = stats2.getPlatformStats('24h');
      check('F 重启后 24h 窗口 tokens 仍在', pf && pf.totals && (pf.totals.in > 0 || pf.totals.out > 0), JSON.stringify(pf && pf.totals));
      if (stats2.stop) stats2.stop();
    }
  } finally {
    await new Promise((r) => server.close(r));
    await new Promise((r) => fake.close(r));
  }

  // ========== G. 角色闭环（API 层） ==========
  {
    wipe('users', 'invites', 'keys', 'stats');
    const server = await startServer({ port: 0 });
    const base = 'http://127.0.0.1:' + server.address().port;
    try {
      const bad = await api(base, 'POST', '/api/auth/register', null, { username: 'bad name!', password: 'root-password-1', confirmPassword: 'root-password-1' });
      check('G register-admin 非法用户名 → 400', bad.status === 400, bad.text.slice(0, 60));
      const ok = await api(base, 'POST', '/api/auth/register', null, { username: 'admin', password: 'root-password-1', confirmPassword: 'root-password-1' });
      check('G admin 初始化成功', ok.status === 200 && ok.json.role === 'root', ok.text.slice(0, 60));
      const dup = await require('../lib/auth').registerAdmin({ password: 'root-password-2', confirmPassword: 'root-password-2' }).then(() => null, (e) => e);
      check('G 重复初始化 → 409', dup && dup.code === 409, String(dup && dup.code));
      const lgCap = await api(base, 'GET', '/api/auth/captcha');
      const lg = await api(base, 'POST', '/api/auth/login', null, {
        username: 'admin', password: 'root-password-1',
        captchaId: lgCap.json.captchaId, captchaAnswer: captchaAnswerOf(lgCap.json.captchaId),
      });
      const rootToken = lg.json.token;
      // 邀请码注册 alice
      const inv = await api(base, 'POST', '/api/admin/invites', rootToken, { ttlHours: 72 });
      const cap = await api(base, 'GET', '/api/auth/captcha');
      const reg = await api(base, 'POST', '/api/auth/register', null, {
        username: 'alice', password: 'alice-pass-123', confirmPassword: 'alice-pass-123',
        inviteCode: inv.json.code, captchaId: cap.json.captchaId, captchaAnswer: captchaAnswerOf(cap.json.captchaId),
      });
      check('G alice 注册成功', reg.status === 200 && reg.json.role === 'user', reg.text.slice(0, 60));
      const lgACap = await api(base, 'GET', '/api/auth/captcha');
      const lgA = await api(base, 'POST', '/api/auth/login', null, {
        username: 'alice', password: 'alice-pass-123',
        captchaId: lgACap.json.captchaId, captchaAnswer: captchaAnswerOf(lgACap.json.captchaId),
      });
      const aliceToken = lgA.json.token;
      const meA = await api(base, 'GET', '/api/auth/me', aliceToken);
      const aliceId = meA.json.id;
      // alice 建永久 Key（先升 admin 才能永久）
      await api(base, 'POST', '/api/admin/users/' + aliceId + '/promote', rootToken);
      const meA2 = await api(base, 'GET', '/api/auth/me', aliceToken);
      check('G promote 后 me role=admin 且 scopes 含 admin', meA2.json.role === 'admin' && meA2.json.scopes.indexOf('admin') !== -1);
      const pk = await api(base, 'POST', '/api/keys', aliceToken, { slug: slugFor(9, 'perm'), baseUrl: 'https://1.2.3.4/v1', originalKey: 'sk-alice-perm', protocolFormat: 'openai', ttl: 'forever' });
      check('G admin 建永久 Key expiresAt=null', pk.status === 200 && pk.json.key && pk.json.key.expiresAt === null, pk.text.slice(0, 80));
      const permId = (pk.json.key && pk.json.key.id) || pk.json.id;
      // admin 调 promote → 403
      const pBad = await api(base, 'POST', '/api/admin/users/' + aliceId + '/promote', aliceToken);
      check('G admin 调 promote → 403', pBad.status === 403, String(pBad.status));
      // root 自 demote / 自删 → 403
      const meR = await api(base, 'GET', '/api/auth/me', rootToken);
      const rootId = meR.json.id;
      const dSelf = await api(base, 'POST', '/api/admin/users/' + rootId + '/demote', rootToken);
      const delSelf = await api(base, 'DELETE', '/api/admin/users/' + rootId, rootToken);
      check('G root 自 demote/self-delete → 403', dSelf.status === 403 && delSelf.status === 403, dSelf.status + '/' + delSelf.status);
      // demote alice → 永久 Key 降级 ≈ now+168h
      const dm = await api(base, 'POST', '/api/admin/users/' + aliceId + '/demote', rootToken);
      check('G root demote admin 成功且报 downgradedKeys', dm.status === 200 && dm.json.downgradedKeys !== undefined, dm.text.slice(0, 80));
      const keysDisk = await store.read('keys');
      const perm = keysDisk.find((k) => k && k.id === permId);
      const expMs = typeof perm.expiresAt === 'number' ? perm.expiresAt : Date.parse(perm.expiresAt);
      check('G demote 后永久 Key ≈ now+168h', Number.isFinite(expMs) && Math.abs(expMs - (Date.now() + 168 * 3600e3)) < 120000, String(perm.expiresAt));
    } finally {
      await new Promise((r) => server.close(r));
    }
  }

  console.log('---');
  console.log('PASS: ' + pass + ' / FAIL: ' + fail);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
