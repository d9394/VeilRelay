// 仅供本地验证使用：对比 store.write 在大集合上的写入开销。
// 用法：node scratch/bench-store.js --root <repo> [--n 120] [--users 400]
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

const ROOT = path.resolve(arg('root', path.join(__dirname, '..')));
const N = Number(arg('n', '120'));
const USERS = Number(arg('users', '400'));
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'veil-bench-store-'));
process.env.VEIL_DATA_DIR = DATA;

const store = require(path.join(ROOT, 'lib', 'store.js'));

function makeUsers(n) {
  const list = [];
  for (let i = 0; i < n; i += 1) {
    list.push({
      id: 'u-' + String(i).padStart(16, '0'),
      username: 'user' + i,
      passwordHash: 'a'.repeat(64) + ':' + 'b'.repeat(128),
      role: 'user',
      points: 100 + i,
      createdAt: 1700000000000 + i,
      tokens: [{ hash: 'c'.repeat(64), tid: 't' + i, tail: 'abcd', scopes: ['keys:read'], createdAt: 1700000000000, expiresAt: 1800000000000, channel: 'web' }],
      pointsLog: [{ delta: 100, reason: 'welcome', ts: 1700000000000 }],
    });
  }
  return list;
}

(async () => {
  const users = makeUsers(USERS);
  await store.write('users', users); // 建表 / 预热
  for (let i = 0; i < 10; i += 1) await store.write('users', users);

  const t0 = process.hrtime.bigint();
  for (let i = 0; i < N; i += 1) await store.write('users', users);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log('root=' + ROOT + ' users=' + USERS + ' writes=' + N + ' total=' + ms.toFixed(0) + 'ms per-write=' + (ms / N).toFixed(3) + 'ms');
  store.close();
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch { /* ignore */ }
})().catch((err) => {
  console.error('bench failed: ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});