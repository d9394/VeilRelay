// 仅供本地验证使用：拆解 /api/admin/status 各子调用的耗时。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'veil-admin-status-'));
process.env.VEIL_DATA_DIR = DATA;

const store = require('../lib/store');
const auth = require('../lib/auth');
const keyManager = require('../lib/key-manager');
const stats = require('../lib/stats');
const maintenance = require('../lib/maintenance');
const cryptoUtil = require('../lib/crypto-util');

const users = [];
for (let i = 0; i < 26; i += 1) {
  users.push({
    id: 'u-' + i, username: 'user' + i, passwordHash: 'a:b', role: 'root',
    points: 1, createdAt: 1700000000000, tokens: [], pointsLog: [],
  });
}
const keys = [];
for (let i = 0; i < 42; i += 1) {
  keys.push({ id: 'key-' + i, userId: 'u-' + (i % 20), username: 'user' + (i % 20), slugHash: 'f'.repeat(64), encKey: {}, encBaseUrl: {}, protocolFormat: 'openai', modelPricing: {}, models: [] });
}

async function timed(label, fn, rounds) {
  await fn(); // 预热
  const list = [];
  for (let i = 0; i < rounds; i += 1) {
    const a = process.hrtime.bigint();
    await fn();
    list.push(Number(process.hrtime.bigint() - a) / 1e6);
  }
  list.sort((x, y) => x - y);
  console.log(label.padEnd(28) + 'p50 ' + list[Math.floor(list.length / 2)].toFixed(3) + ' ms');
}

(async () => {
  await store.write('users', users);
  await store.write('keys', keys);
  const R = 20;
  await timed('auth.countUsers', () => auth.countUsers(), R);
  await timed('keyManager.countKeys', () => keyManager.countKeys(), R);
  await timed('auth.listInvites', () => auth.listInvites(), R);
  await timed('store.dirSize', () => store.dirSize(), R);
  await timed('stats.getPlatformLifetime', () => stats.getPlatformLifetime(), R);
  await timed('stats.getPlatformTotals(24h)', () => stats.getPlatformTotals('24h'), R);
  await timed('stats.getCounters', () => stats.getCounters(), R);
  await timed('maintenance.status', () => maintenance.status(), R);
  await timed('cryptoUtil.keyCacheStats', () => cryptoUtil.keyCacheStats(), R);
  await timed('auth.getRootUsername', () => auth.getRootUsername(), R);
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < R; i += 1) process.memoryUsage();
  console.log('process.memoryUsage'.padEnd(28) + 'p50 ' + (Number(process.hrtime.bigint() - t0) / 1e6 / R).toFixed(3) + ' ms');
  await timed('auth.listUsers(26)', () => auth.listUsers(), R);

  // ---- dashboard 聚合：旧实现（每窗口全量扫桶） vs 现在（getOverview，走缓存）----
  const now = Date.now();
  const start = Math.floor(now / 300000) * 300000;
  const buckets = {};
  for (let s = 0; s < 77; s += 1) {
    const scope = s === 0 ? 'p' : s % 2 === 0 ? 'u:u-' + s : 'k:key-' + s;
    const inner = {};
    for (let b = 0; b < 288; b += 1) inner[String(start - b * 300000)] = { in: '10', out: '20', cache: '0', cost: '0.01', costKnown: true, req: '1' };
    buckets[scope] = inner;
  }
  const lifetime = {};
  for (const scope of Object.keys(buckets)) lifetime[scope] = { in: '1', out: '1', cache: '0', cost: '0', costKnown: true, requests: '1' };
  await store.write('stats', { version: 2, buckets, lifetime, lastProxyAt: {}, counters: { startedAt: 1, requests: '1', errors: '0', byStatus: {} } });
  const stats2 = require('../lib/stats');
  void stats2;
  await stats.load();
  const W = ['24h', '3d', '7d', 'all'];
  const keyIds = ['key-1', 'key-2', 'key-3', 'key-4', 'key-5', 'key-6'];
  await timed('冷: 6×4 全量 aggregate', async () => {
    await stats.purgeKey('warmup-key'); // purgeKey 会清空聚合缓存，模拟冷启动/换桶边界
    for (const id of keyIds) for (const w of W) stats.getKeyStats(id, w);
    for (const w of W) stats.getUserStats('u-2', w);
    for (const w of W) stats.getPlatformStats(w);
  }, 10);
  await timed('热: getOverview(6 keys)', () => stats.getOverview('u-2', keyIds), 10);
  store.close();
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch { /* ignore */ }
})();