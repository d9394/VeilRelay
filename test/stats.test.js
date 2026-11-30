// VeilRelay · test/stats.test.js —— lib/stats 单元测试（零依赖，node 直跑）。
// 覆盖：同步累计 / 三 scope / 生命周期总量 / 窗口与序列 / 定价与 costKnown /
//       概览 / 持久化与重启恢复 / 修剪 / 清除 / 配额视图 / 计数器
'use strict';

const H = require('./helpers');

const fs = require('fs');
const path = require('path');

process.env.VEIL_STATS_FLUSH_INTERVAL_MS = '50';

const stats = require('../lib/stats');
const store = require('../lib/store');

const HOUR = 3600e3;

function codeOf(fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => 0, (err) => (err && err.code) || -1);
}

async function main() {
  H.reset();
  stats.options.flushIntervalMs = 50;
  stats.options.flushEveryN = 3;

  await store.write('keys', [
    { id: 'k1', userId: 'u1', modelPricing: { priced: { in: 2, out: 4 } } },
    { id: 'k2', userId: 'u2', modelPricing: {} },
  ]);
  await stats.refreshKeyPricing();

  // ---------- 1. 同步累加 ----------
  const ret = stats.recordUsage({ keyId: 'k1', userId: 'u1', model: 'priced', tokensIn: 10, tokensOut: 5, tokensCache: 2 });
  H.check('recordUsage 同步且无返回值', ret === undefined);
  const k = stats.getKeyStats('k1', '24h');
  H.check('Key scope 累计三项 token', k.totals.in === 10 && k.totals.out === 5 && k.totals.cache === 2);
  H.check('请求数计入', k.totals.requests === 1);
  H.check('用户 scope 同步累计', stats.getUserStats('u1', '24h').totals.in === 10);
  H.check('平台 scope 同步累计', stats.getPlatformStats('24h').totals.out === 5);
  H.check('定价按输入/输出/缓存计费（美元/1M tokens）', Math.abs(k.totals.cost - 0.000044) < 1e-12 && k.totals.costKnown === true, String(k.totals.cost));

  stats.recordUsage({ keyId: 'k1', userId: 'u1', model: 'unknown', tokensIn: 3, tokensOut: 1 });
  const mixed = stats.getKeyStats('k1', '24h').totals;
  H.check('未定价请求标记 costKnown=false', mixed.costKnown === false);
  H.check('未定价不额外计金额', Math.abs(mixed.cost - 0.000044) < 1e-12, String(mixed.cost));

  stats.recordUsage({ keyId: 'ghost', userId: 'ghost', model: 'm', tokensIn: 1, tokensOut: 1 });
  H.check('未知 key 金额未知', stats.getKeyStats('ghost', '24h').totals.costKnown === false);

  // 按次计费 + 缓存单独定价
  await store.write('keys', [{ id: 'k4', userId: 'u4', modelPricing: { call: { in: 0, out: 0, cache: 0, perRequest: 0.02 } } }]);
  await stats.refreshKeyPricing();
  stats.recordUsage({ keyId: 'k4', userId: 'u4', model: 'call', tokensIn: 500, tokensOut: 100, tokensCache: 200 });
  const callTotals = stats.getKeyStats('k4', '24h').totals;
  H.check('按次计费只收每次固定价', Math.abs(callTotals.cost - 0.02) < 1e-12 && callTotals.costKnown === true, String(callTotals.cost));

  await store.write('keys', [{ id: 'k5', userId: 'u5', modelPricing: { mixed: { in: 1, out: 2, cache: 0.1, perRequest: 0.001 } } }]);
  await stats.refreshKeyPricing();
  stats.recordUsage({ keyId: 'k5', userId: 'u5', model: 'mixed', tokensIn: 1000000, tokensOut: 500000, tokensCache: 2000000 });
  const mixedPrice = stats.getKeyStats('k5', '24h').totals;
  const wantMixed = (1000000 * 1 + 500000 * 2 + 2000000 * 0.1) / 1000000 + 0.001;
  H.check('按量（输入/输出/缓存）+ 按次组合计费', Math.abs(mixedPrice.cost - wantMixed) < 1e-9, mixedPrice.cost + ' vs ' + wantMixed);

  await store.write('keys', [{ id: 'k3', userId: 'u3', modelPricing: { free: { in: 0, out: 0 } } }]);
  await stats.refreshKeyPricing();
  stats.recordUsage({ keyId: 'k3', userId: 'u3', model: 'free', tokensIn: 100, tokensOut: 100 });
  const freeTotals = stats.getKeyStats('k3', '24h').totals;
  H.check('0 单价 cost=0 且 costKnown=true', freeTotals.cost === 0 && freeTotals.costKnown === true);

  stats.recordUsage({ tokensIn: -5, tokensOut: 'x', tokensCache: null });
  H.check('垃圾数值归零不抛', stats.getPlatformStats('24h').totals.in >= 0);

  // ---------- 1b. 用量归集（红包授权 Key → 原 Key） ----------
  await store.write('keys', [
    { id: 'src1', userId: 'u6', modelPricing: { priced: { in: 2, out: 4 } } },
    { id: 'grant1', userId: 'u6', modelPricing: {} },
  ]);
  await stats.refreshKeyPricing();
  const reqBefore = stats.getCounters().requests;
  stats.recordUsage({ keyId: 'grant1', userId: 'u6', model: 'priced', tokensIn: 100, tokensOut: 50, rollupKeyId: 'src1' });
  const srcLife = stats.getKeyLifetime('src1');
  H.check('归集：原 Key 拿到同一份用量',
    srcLife.in === 100 && srcLife.out === 50 && srcLife.requests === 1, JSON.stringify(srcLife));
  H.check('归集：授权 Key 自己也记一份', stats.getKeyLifetime('grant1').in === 100);
  H.check('归集：金额按原 Key 定价算',
    Math.abs(srcLife.cost - (100 * 2 + 50 * 4) / 1000000) < 1e-12 && srcLife.costKnown === true, String(srcLife.cost));
  H.check('归集：用户 scope 不重复计数', stats.getUserLifetime('u6').in === 100);
  H.check('归集：请求计数器只加一次', stats.getCounters().requests === reqBefore + 1);
  H.check('归集：明细桶也只有一份',
    stats.getKeyStats('src1', '24h').totals.requests === 1 && stats.getPlatformStats('24h').totals.in >= 100);

  const selfBefore = stats.getKeyLifetime('src1').in;
  stats.recordUsage({ keyId: 'src1', userId: 'u6', model: 'priced', tokensIn: 10, tokensOut: 0, rollupKeyId: 'src1' });
  H.check('归集：指向自己时只加一次', stats.getKeyLifetime('src1').in === selfBefore + 10);

  stats.recordUsage({ keyId: 'grant1', userId: 'u6', model: 'unknown-model', tokensIn: 7, tokensOut: 0, rollupKeyId: 'src1' });
  H.check('归集：两边都没有定价时标记金额未知', stats.getKeyLifetime('src1').costKnown === false);

  // ---------- 2. 生命周期与窗口 ----------
  H.check('lifetime 视图累计', stats.getKeyLifetime('k1').tokens === 21);
  stats.recordUsage({ keyId: 'k1', userId: 'u1', model: 'priced', tokensIn: 1, tokensOut: 1, ts: Date.now() - 26 * HOUR });
  H.check('24h 窗口排除 26h 前数据', stats.getKeyStats('k1', '24h').totals.in === 13);
  H.check('lifetime 含 26h 前数据', stats.getKeyLifetime('k1').in === 14);
  const allWin = stats.getKeyStats('k1', 'all');
  H.check('all 窗口 totals 取 lifetime', allWin.totals.in === 14);
  H.check('all 窗口仍给序列', allWin.series.length >= 1);

  // ---------- 3. series 形状 ----------
  const w = stats.getKeyStats('k1', '24h');
  H.check('series 连续补零', w.series.length >= 24 && w.series.every((p) => typeof p.in === 'number'));
  H.check('series 时间升序', w.series.every((p, i, a) => i === 0 || a[i - 1].t < p.t));
  H.check('series 点值和等于 totals', w.series.reduce((s, p) => s + p.in, 0) === w.totals.in);
  H.check('3d/7d 粒度不同', stats.getKeyStats('k1', '3d').series.length !== stats.getKeyStats('k1', '7d').series.length);
  H.check('非法窗口 400', (await codeOf(() => stats.getKeyStats('k1', 'nope'))) === 400);

  // ---------- 4. 概览 ----------
  const ov = stats.getOverview('u1', ['k1', 'k3']);
  H.check('overview 覆盖四窗口', ['24h', '3d', '7d', 'all'].every((x) => ov.me[x] && ov.keys.k1[x] && ov.platform[x]));
  H.check('overview 只含传入 key', Object.keys(ov.keys).length === 2);
  H.check('overview key 累计正确', ov.keys.k1.all.in === 14);

  // ---------- 4b. 聚合缓存（同一 5 分钟桶内必须实时，不能冻结） ----------
  const beforeCache = stats.getKeyTotals('k1', '24h');
  H.check('totals 接口与 stats 接口口径一致',
    beforeCache.in === stats.getKeyStats('k1', '24h').totals.in &&
    beforeCache.requests === stats.getKeyStats('k1', '24h').totals.requests);
  const again = stats.getKeyTotals('k1', '24h');
  H.check('重复取合计结果稳定', again.in === beforeCache.in && again.cost === beforeCache.cost);
  stats.recordUsage({ keyId: 'k1', userId: 'u1', model: 'priced', tokensIn: 7, tokensOut: 0 });
  H.check('同一桶内新增用量立刻反映（缓存只冻结历史桶）', stats.getKeyTotals('k1', '24h').in === beforeCache.in + 7);
  H.check('缓存命中后曲线仍然实时', stats.getKeyStats('k1', '24h').totals.in === beforeCache.in + 7);
  H.check('all 窗口合计等于 lifetime（不重复计当前桶）',
    stats.getKeyTotals('k1', 'all').in === stats.getKeyLifetime('k1').in);
  H.check('用户/平台合计接口与 aggregate 一致',
    stats.getUserTotals('u1', '24h').in === stats.getUserStats('u1', '24h').totals.in &&
    stats.getPlatformTotals('24h').in === stats.getPlatformStats('24h').totals.in);
  // 带 ts 的旧桶写入后，缓存不能给出旧值
  const beforeOld = stats.getKeyTotals('k1', '24h').in;
  stats.recordUsage({ keyId: 'k1', userId: 'u1', model: 'priced', tokensIn: 3, tokensOut: 0, ts: Date.now() - 2 * HOUR });
  H.check('历史桶补写后合计同步变化', stats.getKeyTotals('k1', '24h').in === beforeOld + 3);

  // ---------- 5. 计数器 ----------
  H.check('计数器统计请求数', stats.getCounters().requests >= 5);
  stats.recordUsage({ keyId: 'k1', userId: 'u1', model: 'priced', tokensIn: 1, tokensOut: 0, status: 502 });
  H.check('错误状态计入 errors 与 byStatus', stats.getCounters().errors >= 1 && stats.getCounters().byStatus['502'] === 1);

  // ---------- 6. 落盘与恢复 ----------
  await stats.flush();
  const disk = H.readData('stats');
  H.check('落盘 version=2 且含 lifetime', disk.version === 2 && Boolean(disk.lifetime['k:k1']));

  const beforeAll = stats.getKeyLifetime('k1');
  delete require.cache[require.resolve('../lib/stats')];
  const stats2 = require('../lib/stats');
  await stats2.load();
  H.check('重启后 lifetime 恢复', stats2.getKeyLifetime('k1').in === beforeAll.in);
  H.check('重启后 24h 数据恢复', stats2.getKeyStats('k1', '24h').totals.in >= 13);
  H.check('重启后 lastProxyAt 恢复', typeof stats2.getLastProxyAt('u1') === 'number');

  await new Promise((r) => setTimeout(r, 140));
  H.check('定时器自动落盘到 SQLite', fs.existsSync(path.join(H.DATA_DIR, 'veil.db')) && Boolean((H.readData('stats') || {}).lifetime));

  // ---------- 7. 修剪 ----------
  stats2.recordUsage({ keyId: 'k1', userId: 'u1', model: 'priced', tokensIn: 1, tokensOut: 1, ts: Date.now() - 31 * 24 * HOUR });
  H.check('修剪丢弃 30 天前的桶', stats2.cleanupBuckets() >= 1);
  stats2.recordUsage({ keyId: 'k1', userId: 'u1', model: 'priced', tokensIn: 1, tokensOut: 0, ts: Date.now() - 29 * 24 * HOUR });
  H.check('30 天内的桶保留', stats2.cleanupBuckets() === 0);
  H.check('修剪不影响 lifetime', stats2.getKeyLifetime('k1').in === beforeAll.in + 2);

  // ---------- 8. 清除 ----------
  await stats2.purgeKey('k1');
  H.check('purgeKey 清空该 key', stats2.getKeyStats('k1', 'all').totals.in === 0);
  H.check('purgeKey 不清平台总量', stats2.getPlatformStats('all').totals.in > 0);
  stats2.recordUsage({ keyId: 'k9', userId: 'u9', model: 'm', tokensIn: 1, tokensOut: 0 });
  await stats2.purgeUser('u9');
  H.check('purgeUser 清空用户 scope', stats2.getUserStats('u9', 'all').totals.in === 0);
  H.check('purgeUser 清空 lastProxyAt', stats2.getLastProxyAt('u9') === null);
  H.check('purge 未知 id 不抛', await stats2.purgeKey('nope').then(() => true, () => false));

  stats2.stop();
  H.summary('stats');
}

main().catch((err) => {
  console.error('FATAL', err && (err.stack || err.message));
  process.exit(1);
});
