// 仅供本地验证使用：对比 authenticate() 在大用户量下的每请求开销。
// 用法：node scratch/bench-auth.js --root <repo> [--users 200] [--n 3000]
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

const ROOT = path.resolve(arg('root', path.join(__dirname, '..')));
const USERS = Number(arg('users', '200'));
const N = Number(arg('n', '3000'));
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'veil-bench-auth-'));
process.env.VEIL_DATA_DIR = DATA;

const store = require(path.join(ROOT, 'lib', 'store.js'));
const cryptoUtil = require(path.join(ROOT, 'lib', 'crypto-util.js'));
const auth = require(path.join(ROOT, 'lib', 'auth.js'));

function buildUsers(n, token) {
  const hash = cryptoUtil.hashToken(token);
  const list = [];
  for (let i = 0; i < n; i += 1) {
    const tokens = [];
    // 每个用户 2 个令牌，目标令牌放在最后一个用户
    for (let j = 0; j < 2; j += 1) {
      tokens.push({
        hash: i === n - 1 && j === 1 ? hash : 'f'.repeat(64),
        tid: 't' + i + '' + j,
        tail: 'a' + j,
        scopes: ['keys:read', 'keys:write'],
        channel: 'api',
        createdAt: Date.now(),
        expiresAt: Date.now() + 86400000 * 30,
      });
    }
    list.push({
      id: 'u-' + String(i).padStart(16, '0'),
      username: 'user' + i,
      passwordHash: 'x:y',
      role: 'user',
      points: 100,
      createdAt: Date.now(),
      tokens,
    });
  }
  return list;
}

(async () => {
  const token = cryptoUtil.randomToken(32);
  await store.write('users', buildUsers(USERS, token));
  const req = { headers: { authorization: 'Bearer ' + token } };

  // 预热（第一次会建索引/读库，不计入）
  const first = await auth.authenticate(req);
  if (!first) throw new Error('authenticate 未命中目标令牌');
  for (let i = 0; i < 200; i += 1) await auth.authenticate(req);

  const t0 = process.hrtime.bigint();
  let sink = 0;
  for (let i = 0; i < N; i += 1) {
    const ctx = await auth.authenticate(req);
    if (!ctx) throw new Error('authenticate 失败');
    sink += ctx.scopes.length;
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log('root=' + path.basename(ROOT) + ' users=' + USERS + ' calls=' + N +
    ' total=' + ms.toFixed(0) + 'ms per-call=' + ((ms / N) * 1000).toFixed(2) + 'µs (sink ' + sink + ')');
  store.close();
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch { /* ignore */ }
})().catch((err) => {
  console.error('bench failed: ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});