// VeilRelay · test/maintenance.test.js —— 自动维护调度（零依赖，node 直跑）。
// 覆盖：中周期同时清理过期令牌与已用/过期邀请码、状态计数、幂等、手动任务。
'use strict';

const H = require('./helpers');

const store = require('../lib/store');
const db = require('../lib/db');
const maintenance = require('../lib/maintenance');

const HOUR = 3600e3;

function token(expiresAt) {
  return { tid: 'abcd1234', hash: 'h'.repeat(64), tail: '1234', scopes: ['keys:read'], createdAt: Date.now() - HOUR, expiresAt };
}

function invite(code, extra) {
  return Object.assign({
    code,
    createdBy: 'u-1',
    source: 'user',
    note: '',
    createdAt: Date.now() - HOUR,
    expiresAt: Date.now() + 24 * HOUR,
    maxUses: 1,
    uses: 0,
    usedBy: null,
    usedAt: null,
    revoked: false,
  }, extra);
}

async function main() {
  H.reset();
  const now = Date.now();
  await store.write('users', [
    { id: 'u-1', username: 'alice', role: 'user', tokens: [token(now - HOUR)], lastProxyAt: now },
    { id: 'u-2', username: 'bob', role: 'user', tokens: [token(now + HOUR)], lastProxyAt: now },
  ]);
  await store.write('invites', [
    invite('usedinvite1', { uses: 1, usedBy: 'u-2', usedAt: now - 25 * HOUR }), // 已用很久 → 删
    invite('usedrecent01', { uses: 1, usedBy: 'u-2', usedAt: now - HOUR }),     // 已用 1 小时 → 删（保留窗口 10 分钟）
    invite('usedjustnow1', { uses: 1, usedBy: 'u-2', usedAt: now - 30e3 }),     // 刚用 30 秒 → 留一轮
    invite('expiredinv01', { expiresAt: now - 31 * 24 * HOUR }),               // 过期超 30 天 → 删
    invite('activeinv001'),                                                     // 可用 → 留
    invite('unlimitedinv', { maxUses: 0, uses: 0 }),                            // 不限次数且从未用过 → 不能当成已用
  ]);
  // 公开目录孤儿条目要等「清理全部」时才放进去（中周期也会清，早放就被上一轮吃掉了）

  // 兑换码：过期 / 已用尽 / 已撤销 / 有效
  db.insertRedeemCode({ code: 'aaaa1111', amount: 10, expiresAt: now - HOUR, maxUses: 1 });
  db.insertRedeemCode({ code: 'bbbb2222', amount: 10, expiresAt: now + HOUR, maxUses: 1 });
  db.recordRedemption('bbbb2222', 'u-2', 10, now);
  db.insertRedeemCode({ code: 'cccc3333', amount: 5, expiresAt: now + HOUR, maxUses: 0, revoked: true });
  db.insertRedeemCode({ code: 'dddd4444', amount: 7, expiresAt: now + HOUR, maxUses: 1 });

  await maintenance.runMedium();

  const usersDisk = H.readData('users');
  H.check('中周期清理过期令牌', usersDisk.find((u) => u.id === 'u-1').tokens.length === 0);
  H.check('有效令牌保留', usersDisk.find((u) => u.id === 'u-2').tokens.length === 1);

  const inviteCodes = H.readData('invites').map((i) => i.code);
  H.check('中周期清理已用（超保留窗口）与过期邀请码',
    inviteCodes.indexOf('usedinvite1') === -1 && inviteCodes.indexOf('usedrecent01') === -1 &&
    inviteCodes.indexOf('expiredinv01') === -1);
  H.check('刚使用过的邀请码再留一轮', inviteCodes.indexOf('usedjustnow1') !== -1);
  H.check('可用与不限次数的邀请码保留',
    inviteCodes.indexOf('activeinv001') !== -1 && inviteCodes.indexOf('unlimitedinv') !== -1);

  const codeLeft = db.listRedeemCodes().map((c) => c.code);
  H.check('中周期清理过期/用尽/撤销的兑换码', ['aaaa1111', 'bbbb2222', 'cccc3333'].every((c) => codeLeft.indexOf(c) === -1));
  H.check('有效兑换码保留', codeLeft.indexOf('dddd4444') !== -1);
  H.check('清理兑换码时移除孤儿使用记录', db.listRedeemUses('u-2').length === 0);

  const status = maintenance.status();
  H.check('状态记录本轮清理计数', status.lastResult.prunedTokens === 1 && status.lastResult.prunedInvites === 3 &&
    status.lastResult.prunedRedeemCodes === 3);
  H.check('状态带最近一次任务名（后台不再显示「—」）', status.lastTask && status.lastTask.task === 'medium' && status.lastTask.at > 0);

  await maintenance.runMedium();
  H.check('重复执行无副作用', maintenance.status().lastResult.prunedTokens === 0 &&
    maintenance.status().lastResult.prunedInvites === 0 && maintenance.status().lastResult.prunedRedeemCodes === 0);

  const manual = await maintenance.runOnce('prune-invites');
  H.check('手动任务可单独触发且幂等', manual.task === 'prune-invites' && manual.prunedInvites === 0);
  H.check('手动任务也更新 lastTask', maintenance.status().lastTask.task === 'manual:prune-invites');

  // 「清理全部」要覆盖自动中周期的每一项：这里验证公开目录孤儿条目
  await store.write('public_keys', {
    version: 1,
    items: [{
      id: 'deadbeef01', keyId: 'key-does-not-exist', userId: 'u-1', slug: 'orphanslug',
      note: '', showQuota: true, createdAt: now - HOUR, updatedAt: now - HOUR,
    }],
  });
  const manualAll = await maintenance.runOnce('all');
  H.check('「清理全部」清理公开目录孤儿条目', manualAll.prunedPublicKeys === 1);
  H.check('「清理全部」后索引里没有孤儿', ((H.readData('public_keys') || {}).items || []).length === 0);
  H.check('「清理全部」结果回填到 lastResult', maintenance.status().lastResult.prunedPublicKeys === 1);

  const manualCodes = await maintenance.runOnce('prune-redeem-codes');
  H.check('手动清理兑换码可单独触发', manualCodes.task === 'prune-redeem-codes' && manualCodes.prunedRedeemCodes === 0);

  maintenance.start();
  H.check('start() 后状态为运行中', maintenance.status().running === true);
  maintenance.stop();
  H.check('stop() 后状态为未启动', maintenance.status().running === false);

  H.summary('maintenance');
}

main().catch((err) => {
  console.error('FATAL', err && (err.stack || err.message));
  process.exit(1);
});
