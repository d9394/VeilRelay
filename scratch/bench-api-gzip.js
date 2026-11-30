// 仅供本地验证使用：量一下「API JSON 响应 gzip」在真实响应体上的收益。
// 铺底数据与 scratch/bench-server.js 同量级（26 用户 / 42 Key / 统计桶），
// 起真实服务后用同样的账号登录，逐个接口取明文体积与 gzip 体积。
// 用法：node scratch/bench-api-gzip.js
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'veil-bench-gzip-'));
process.env.VEIL_DATA_DIR = DATA;
process.env.VEIL_EDGE_PROFILE = 'direct';
process.env.VEIL_EXTRA_LISTENERS = '';

const H = require(path.join(__dirname, '..', 'test', 'helpers.js'));
const store = require(path.join(__dirname, '..', 'lib', 'store.js'));
const cryptoUtil = require(path.join(__dirname, '..', 'lib', 'crypto-util.js'));

function makeRoot() {
  return {
    id: 'u-root00000000000000',
    username: 'benchroot',
    passwordHash: 'x', // 登录走下面的 login 之前的 hashPassword 覆盖
    role: 'root',
    points: 0,
    createdAt: 1700000000000,
    tokens: [],
    pointsLog: [],
  };
}

function makeUsers(n) {
  const list = [];
  for (let i = 0; i < n; i += 1) {
    const tokens = [];
    for (let t = 0; t < 3; t += 1) {
      tokens.push({
        hash: crypto.createHash('sha256').update('u' + i + 't' + t).digest('hex'),
        tid: 'tid-' + i + '-' + t,
        tail: 'abcd',
        scopes: ['keys:read', 'stats:read'],
        createdAt: 1700000000000,
        expiresAt: 1900000000000,
        channel: 'web',
      });
    }
    list.push({
      id: 'u-' + String(i).padStart(16, '0'),
      username: 'user' + i,
      passwordHash: 'a'.repeat(64) + ':' + 'b'.repeat(128),
      role: 'user',
      points: 100 + i,
      createdAt: 1700000000000 + i,
      tokens,
      pointsLog: [{ delta: 20, reason: 'checkin', ts: 1700000000000 }],
    });
  }
  return list;
}

function makeKeys(n, enc) {
  const list = [];
  for (let i = 0; i < n; i += 1) {
    const models = [];
    for (let m = 0; m < 12; m += 1) models.push('bench-model-' + m);
    const pricing = {};
    for (const m of models) pricing[m] = { in: 0.15 + m / 100, out: 0.6 + m / 100, cache: 0.075 };
    list.push({
      id: 'key-' + String(i).padStart(16, '0'),
      userId: 'u-' + String(i % 20).padStart(16, '0'),
      username: 'user' + (i % 20),
      slugHash: enc.slugHash,
      encKey: enc.encKey,
      encBaseUrl: enc.encBaseUrl,
      protocolFormat: 'openai',
      expiresAt: new Date(Date.now() + 86400000 * 30).toISOString(),
      createdAt: new Date(1700000000000 + i).toISOString(),
      lastRefreshedAt: null,
      ipLimit: { rpm: 0, tpm: 0 },
      keyLimit: { rpm: 0, tpm: 0 },
      totalLimit: { maxTokens: 0, maxCost: 0, maxRequests: 0 },
      modelPricing: pricing,
      models,
      modelPolicy: { mode: 'blacklist', models: [] },
      note: 'bench key ' + i + ' —— 一条带中文备注的 Key，用来模拟真实备注长度',
      autoExtend: false,
      resetPolicy: { mode: 'none', atMinute: null, hours: null, lastResetAt: null },
      autoDeleteOnExhaust: false,
      totalUsage: { in: '0', out: '0', cache: '0', cost: '0', costKnown: true, requests: '0' },
    });
  }
  return list;
}

async function main() {
  H.reset();
  const enc = {
    slugHash: cryptoUtil.slugHash('benchpass123'),
    encKey: cryptoUtil.encryptWithSlug('benchpass123', 'sk-bench-upstream-key'),
    encBaseUrl: cryptoUtil.encryptWithSlug('benchpass123', 'http://127.0.0.1:1/v1'),
  };
  const root = makeRoot();
  root.passwordHash = await cryptoUtil.hashPassword('benchrootpass123');
  await store.write('users', [root].concat(makeUsers(26)));
  await store.write('keys', makeKeys(42, enc));

  const app = await H.start({ reset: false, maintenance: false });
  const login = await H.login(app.base, 'benchroot', 'benchrootpass123');
  const token = login.token;

  // H.req 不带 accept-encoding → 明文；再用 fetch 拿明文响应体做体积对比
  const list = [
    ['GET /api/keys', '/api/keys'],
    ['GET /api/stats/overview', '/api/stats/overview'],
    ['GET /api/admin/users', '/api/admin/users'],
    ['GET /api/admin/status', '/api/admin/status'],
    ['GET /api/auth/me', '/api/auth/me'],
  ];
  console.log('payload'.padEnd(26) + 'plain'.padStart(9) + 'gzip'.padStart(9) + '  压缩比');
  for (const [label, p] of list) {
    const res = await H.req(app.base, 'GET', p, undefined, token);
    const text = res.text || '';
    const plain = Buffer.byteLength(text, 'utf8');
    const gz = plain > 0 ? zlib.gzipSync(Buffer.from(text, 'utf8'), { level: 5 }).length : 0;
    console.log(
      label.padEnd(26) +
      String(plain).padStart(9) +
      String(gz).padStart(9) +
      (plain > 0 ? ('  ' + (plain / gz).toFixed(1) + 'x') : '  —')
    );
  }

  await app.stop();
  try { store.close(); } catch { /* ignore */ }
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch { /* ignore */ }
}

main().catch((err) => {
  console.error('bench failed: ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});