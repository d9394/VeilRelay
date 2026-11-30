// 只读/副本审计：报告各清理队列里「本该被清掉」的行，并在一份副本上实际跑一遍各 prune。
// 用法：$env:VEIL_DATA_DIR='<副本目录>'; node scratch/audit-cleanup.js
'use strict';
const store = require('../lib/store');
const auth = require('../lib/auth');
const db = require('../lib/db');
const keyManager = require('../lib/key-manager');
const stats = require('../lib/stats');
const publicKeys = require('../lib/public-keys');

const DAY = 24 * 3600 * 1000;
const now = Date.now();
const fmtAge = (ts) => {
  if (!ts) return '—';
  const d = now - Number(ts);
  if (!Number.isFinite(d)) return String(ts);
  const abs = Math.abs(d);
  const unit = abs < 3600e3 ? (abs / 60e3).toFixed(0) + 'min'
    : abs < DAY ? (abs / 3600e3).toFixed(1) + 'h'
      : (abs / DAY).toFixed(1) + 'd';
  return (d >= 0 ? '前 ' : '未来 ') + unit;
};

(async () => {
  console.log('=== 邀请码 ===');
  const invites = await auth.listInvites();
  console.log('共 ' + invites.length + ' 条');
  for (const v of invites) {
    const used = Number(v.uses) >= Math.max(1, Number(v.maxUses) || 1) || Boolean(v.usedBy);
    console.log('  ' + v.code + ' used=' + used + ' uses=' + v.uses + '/' + v.maxUses +
      ' usedAt=' + fmtAge(v.usedAt) + ' expiresAt=' + fmtAge(v.expiresAt) + ' created=' + fmtAge(v.createdAt));
  }
  console.log('pruneInvites 实际清理 → ' + (await auth.pruneInvites()));

  console.log('\n=== 邮箱验证码 ===');
  const emailCodes = db.listEmailCodes ? db.listEmailCodes() : null;
  if (emailCodes) {
    console.log('共 ' + emailCodes.length + ' 条');
    for (const c of emailCodes) {
      console.log('  ' + c.id + ' purpose=' + c.purpose + ' consumed=' + fmtAge(c.consumedAt) +
        ' expiresAt=' + fmtAge(c.expiresAt));
    }
  } else {
    console.log('(db.listEmailCodes 不存在，跳过逐条)');
  }
  console.log('pruneEmailCodes 实际清理 → ' + (await auth.pruneEmailCodes()));

  console.log('\n=== 兑换码 ===');
  const codes = db.listRedeemCodes ? db.listRedeemCodes() : null;
  if (codes) {
    console.log('共 ' + codes.length + ' 条');
    for (const c of codes) {
      console.log('  ' + c.code + ' revoked=' + c.revoked + ' uses=' + c.uses + '/' + c.maxUses +
        ' expiresAt=' + fmtAge(c.expiresAt));
    }
  }
  console.log('pruneRedeemCodes 实际清理 → ' + (await auth.pruneRedeemCodes()));

  console.log('\n=== 过期令牌 ===');
  const users = await store.read('users');
  let expiredTokens = 0;
  for (const u of users) {
    for (const t of (u.tokens || [])) if (!(Number(t.expiresAt) > now)) expiredTokens += 1;
  }
  console.log('过期令牌 ' + expiredTokens + ' 个');
  console.log('pruneExpiredTokens 实际清理 → ' + (await auth.pruneExpiredTokens()));

  console.log('\n=== 过期 Key ===');
  const keys = await store.read('keys');
  let expiredKeys = 0;
  for (const k of keys) if (k.expiresAt && Date.parse(k.expiresAt) <= now) expiredKeys += 1;
  console.log('已过期 Key ' + expiredKeys + ' 个（共 ' + keys.length + '）');
  console.log('cleanupExpired 实际清理 → ' + (await keyManager.cleanupExpired()));

  console.log('\n=== 统计桶 ===');
  console.log('cleanupBuckets 实际清理 → ' + (stats.cleanupBuckets ? stats.cleanupBuckets() : '无此函数'));

  console.log('\n=== 公开 Key 孤儿 ===');
  console.log('pruneOrphans 实际清理 → ' + (await publicKeys.pruneOrphans()));

  console.log('\n=== 不活跃账号 ===');
  const r = await auth.cleanupInactiveUsers();
  console.log('cleanupInactiveUsers → ' + JSON.stringify(r));

  store.close();
})();