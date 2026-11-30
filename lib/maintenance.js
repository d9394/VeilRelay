// VeilRelay · lib/maintenance.js —— 后台维护调度（零 npm 依赖）。
//
// 职责（全部容错：单项失败只记日志，不中断其它任务）：
//   fast  每 60s ：过期 Key 清理、lastProxyAt 落盘、限流窗口修剪、stats 桶修剪
//   medium 每 10min：过期令牌清理、已用/过期邀请码清理、失效兑换码清理、失效邮箱验证码清理、
//                   stats 定价缓存刷新、公开 Key 目录的孤儿条目清理
//   slow   每 6h ：365 天未调用账号注销（仅 role=user）
//
// 导出：start() / stop() / runOnce(task) / status()
//   runOnce('cleanup-expired'|'cleanup-users'|'prune-tokens'|'prune-invites'|'prune-redeem-codes'|'prune-email-codes'|'prune-public-keys'|'flush'|'all')
//
// 所有定时器 unref()：绝不阻止进程退出。
'use strict';

const logger = require('./logger');
const auth = require('./auth');
const keyManager = require('./key-manager');
const publicKeys = require('./public-keys');
const redPackets = require('./red-packets');
const stats = require('./stats');
const ratelimit = require('./ratelimit');

let timers = [];
const lastRun = { fast: null, medium: null, slow: null };
const lastResult = { cleanupExpired: 0, quotaResets: 0, inactiveUsers: 0, prunedTokens: 0, prunedInvites: 0, prunedRedeemCodes: 0, prunedEmailCodes: 0, prunedPublicKeys: 0, prunedRedPackets: 0, prunedIdleGrants: 0, flushTargets: 0 };
// 最近一次「被触发」的任务（自动周期或管理员手动），供后台显示「上次任务」——
// 早先 status() 里只有一个没有 task 字段的计数对象，后台永远显示「—」。
let lastTask = null;

function noteTask(task, at) {
  lastTask = { task: String(task), at: at || Date.now() };
}

function safe(name, fn) {
  return Promise.resolve()
    .then(fn)
    .catch((err) => {
      logger.warn('maintenance_failed', { task: name, message: err && err.message });
      return null;
    });
}

// 快周期：过期 Key、lastProxyAt、限流窗口
async function runFast() {
  const removed = await safe('cleanup-expired', () => keyManager.cleanupExpired());
  if (typeof removed === 'number') lastResult.cleanupExpired = removed;
  await safe('flush-last-proxy', () => auth.flushLastProxyAt());
  const resets = await safe('scheduled-quota-reset', () => keyManager.applyScheduledResets());
  if (typeof resets === 'number') lastResult.quotaResets = resets;
  await safe('sweep-ratelimit', () => ratelimit.sweepAll());
  await safe('sweep-proxy-windows', () => {
    const proxy = require('./proxy');
    if (proxy && typeof proxy.sweepWindows === 'function') proxy.sweepWindows();
  });
  await safe('stats-buckets', () => stats.cleanupBuckets());
  // 红包：先把内存里的「最近调用时间」落盘，再回收空闲超时的授权地址
  // （VEIL_REDPACKET_IDLE_HOURS，0 = 关闭，默认 1 小时）
  await safe('red-packet-usage', () => redPackets.flushUsage());
  const idle = await safe('prune-idle-red-packets', () => redPackets.pruneIdleGrants());
  if (idle && typeof idle.removed === 'number') lastResult.prunedIdleGrants = idle.removed;
  lastRun.fast = Date.now();
  noteTask('fast', lastRun.fast);
}

// 中周期：过期令牌、邀请码修剪、定价缓存
async function runMedium() {
  const pruned = await safe('prune-tokens', () => auth.pruneExpiredTokens());
  if (typeof pruned === 'number') lastResult.prunedTokens = pruned;
  const invites = await safe('prune-invites', () => auth.pruneInvites());
  if (typeof invites === 'number') lastResult.prunedInvites = invites;
  const codes = await safe('prune-redeem-codes', () => auth.pruneRedeemCodes());
  if (typeof codes === 'number') lastResult.prunedRedeemCodes = codes;
  const emailCodes = await safe('prune-email-codes', () => auth.pruneEmailCodes());
  if (typeof emailCodes === 'number') lastResult.prunedEmailCodes = emailCodes;
  const pubPruned = await safe('prune-public-keys', () => publicKeys.pruneOrphans());
  if (typeof pubPruned === 'number') lastResult.prunedPublicKeys = pubPruned;
  // 红包文档：过期的授权 Key 由快周期的 cleanupExpired 删除，这里只清「结束超过一天」的红包记录
  const rpPruned = await safe('prune-red-packets', () => redPackets.pruneExpired());
  if (typeof rpPruned === 'number') lastResult.prunedRedPackets = rpPruned;
  await safe('refresh-pricing', () => stats.refreshKeyPricing());
  lastRun.medium = Date.now();
  noteTask('medium', lastRun.medium);
}

// 慢周期：365 天未使用账号注销
async function runSlow() {
  const r = await safe('cleanup-inactive-users', () => auth.cleanupInactiveUsers({ maxIdleDays: auth.INACTIVE_DAYS_DEFAULT }));
  if (r && typeof r.removed === 'number') lastResult.inactiveUsers = r.removed;
  lastRun.slow = Date.now();
  noteTask('slow', lastRun.slow);
}

function every(ms, fn) {
  const t = setInterval(() => {
    void fn();
  }, ms);
  if (typeof t.unref === 'function') t.unref();
  timers.push(t);
  return t;
}

// 签名: start(): void —— 幂等
function start() {
  if (timers.length > 0) return;
  every(60000, runFast);
  every(600000, runMedium);
  every(6 * 3600 * 1000, runSlow);
  // 启动后错峰跑一次（不阻塞监听）
  const boot = setTimeout(() => {
    void runFast();
    void runMedium();
  }, 5000);
  if (typeof boot.unref === 'function') boot.unref();
}

function stop() {
  for (const t of timers) clearInterval(t);
  timers = [];
}

// 签名: runOnce(task): Promise<object> —— 供 /api/admin/maintenance 手动触发
async function runOnce(task) {
  const which = typeof task === 'string' && task !== '' ? task : 'all';
  const out = { task: which };
  if (which === 'cleanup-expired' || which === 'all') {
    out.expiredKeysRemoved = (await safe('cleanup-expired', () => keyManager.cleanupExpired())) || 0;
  }
  if (which === 'cleanup-users' || which === 'all') {
    const r = await safe('cleanup-inactive-users', () => auth.cleanupInactiveUsers({ maxIdleDays: auth.INACTIVE_DAYS_DEFAULT }));
    out.inactiveUsersRemoved = r && typeof r.removed === 'number' ? r.removed : 0;
  }
  if (which === 'prune-tokens' || which === 'all') {
    out.prunedTokens = (await safe('prune-tokens', () => auth.pruneExpiredTokens())) || 0;
  }
  if (which === 'prune-invites' || which === 'all') {
    out.prunedInvites = (await safe('prune-invites', () => auth.pruneInvites())) || 0;
  }
  if (which === 'prune-redeem-codes' || which === 'all') {
    out.prunedRedeemCodes = (await safe('prune-redeem-codes', () => auth.pruneRedeemCodes())) || 0;
  }
  if (which === 'prune-email-codes' || which === 'all') {
    out.prunedEmailCodes = (await safe('prune-email-codes', () => auth.pruneEmailCodes())) || 0;
  }
  // 自动中周期会清公开目录的孤儿条目，手动「清理全部」也必须覆盖它，否则两边行为不一致
  if (which === 'prune-public-keys' || which === 'all') {
    out.prunedPublicKeys = (await safe('prune-public-keys', () => publicKeys.pruneOrphans())) || 0;
  }
  if (which === 'prune-red-packets' || which === 'all') {
    out.prunedRedPackets = (await safe('prune-red-packets', () => redPackets.pruneExpired())) || 0;
  }
  if (which === 'prune-idle-red-packets' || which === 'all') {
    const idle = await safe('prune-idle-red-packets', () => redPackets.pruneIdleGrants());
    out.prunedIdleGrants = idle && typeof idle.removed === 'number' ? idle.removed : 0;
  }
  if (which === 'flush' || which === 'all') {
    await safe('flush-stats', () => stats.flush());
    await safe('flush-last-proxy', () => auth.flushLastProxyAt());
    await safe('flush-store', () => require('./store').flushAll());
    out.flushed = true;
  }
  // 手动跑出来的数字也回填到 lastResult：后台卡片不会永远显示自动周期的旧计数
  if (typeof out.expiredKeysRemoved === 'number') lastResult.cleanupExpired = out.expiredKeysRemoved;
  if (typeof out.inactiveUsersRemoved === 'number') lastResult.inactiveUsers = out.inactiveUsersRemoved;
  if (typeof out.prunedTokens === 'number') lastResult.prunedTokens = out.prunedTokens;
  if (typeof out.prunedInvites === 'number') lastResult.prunedInvites = out.prunedInvites;
  if (typeof out.prunedRedeemCodes === 'number') lastResult.prunedRedeemCodes = out.prunedRedeemCodes;
  if (typeof out.prunedEmailCodes === 'number') lastResult.prunedEmailCodes = out.prunedEmailCodes;
  if (typeof out.prunedPublicKeys === 'number') lastResult.prunedPublicKeys = out.prunedPublicKeys;
  if (typeof out.prunedRedPackets === 'number') lastResult.prunedRedPackets = out.prunedRedPackets;
  if (typeof out.prunedIdleGrants === 'number') lastResult.prunedIdleGrants = out.prunedIdleGrants;
  noteTask('manual:' + which);
  logger.info('maintenance_manual', out);
  return out;
}

function status() {
  return {
    running: timers.length > 0,
    lastRun: Object.assign({}, lastRun),
    lastResult: Object.assign({}, lastResult),
    lastTask: lastTask ? Object.assign({}, lastTask) : null,
  };
}

module.exports = { start, stop, runOnce, status, runFast, runMedium, runSlow };
