// VeilRelay · lib/events.js —— 服务端主动推送（SSE），让前端从「轮询/手动刷新」改成被动接收。
//
// 设计要点：
//   * 只推「有变化」的通知，不推业务数据：客户端收到后自己按需 GET 最新数据（避免两套序列化）。
//   * 事件按用户隔离：keys / stats 只发给 Key 的属主；admin 事件只发给 admin/root。
//   * EventSource 不能带 Authorization 头，所以用「一次性 ticket」：先 POST 取票（走正常鉴权），
//     再用 /api/events?ticket=... 建流。ticket 60 秒过期、只能用一次，不会把长期令牌放进 URL。
//   * 无订阅者时 publish 是一次 Map 查询即返回，热路径（每次中继请求）几乎零成本。
'use strict';

const crypto = require('crypto');

const MAX_PER_USER = 4;
const MAX_TOTAL = 200;
const TICKET_TTL_MS = 60 * 1000;
const HEARTBEAT_MS = 20000;
const USAGE_THROTTLE_MS = 1000;
// 公开流（首页平台统计 / 公开 Key 目录）不需要登录，但要有更硬的上限：
// 单 IP 3 条、全站 120 条；统计类事件额外节流，避免有流量时把所有人刷爆。
const MAX_PUBLIC_TOTAL = 120;
const MAX_PUBLIC_PER_IP = 3;
const PUBLIC_STATS_THROTTLE_MS = 4000;

const subscribers = new Set(); // { res, userId, isAdmin, createdAt }
const publicSubs = new Set(); // { res, ip, createdAt }
let publicStatsAt = 0;
const tickets = new Map(); // ticket -> { userId, isAdmin, expiresAt }
const lastUsageAt = new Map(); // userId -> ts（usage 事件节流）

function totalSubscribers() {
  return subscribers.size;
}

function isAdminRole(role) {
  return role === 'admin' || role === 'root';
}

// ---- ticket ----

function issueTicket(ctx) {
  if (!ctx || !ctx.user || typeof ctx.user.id !== 'string') return null;
  const ticket = crypto.randomBytes(24).toString('hex');
  tickets.set(ticket, {
    userId: ctx.user.id,
    isAdmin: isAdminRole(ctx.user.role),
    expiresAt: Date.now() + TICKET_TTL_MS,
  });
  // 顺手清过期票，避免长期堆积（无定时器，只在取票时做）
  if (tickets.size > 500) {
    const now = Date.now();
    for (const [k, v] of tickets) if (v.expiresAt <= now) tickets.delete(k);
  }
  return { ticket, expiresIn: Math.floor(TICKET_TTL_MS / 1000) };
}

function consumeTicket(ticket) {
  if (typeof ticket !== 'string' || ticket === '') return null;
  const hit = tickets.get(ticket);
  if (!hit) return null;
  tickets.delete(ticket); // 一次性
  if (hit.expiresAt <= Date.now()) return null;
  return { userId: hit.userId, isAdmin: hit.isAdmin };
}

// ---- 订阅 ----

function writeEvent(res, type, data) {
  try {
    res.write('event: ' + type + '\n' + 'data: ' + JSON.stringify(data || {}) + '\n\n');
  } catch {
    /* 客户端已断开：由 close 事件清理 */
  }
}

// 返回 { ok:true, close } 或 { ok:false, reason }
function subscribe(req, res, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const userId = typeof o.userId === 'string' ? o.userId : '';
  if (userId === '') return { ok: false, reason: 'unauthorized' };
  let mine = 0;
  for (const s of subscribers) if (s.userId === userId) mine += 1;
  if (mine >= MAX_PER_USER) return { ok: false, reason: 'too_many_streams' };
  if (subscribers.size >= MAX_TOTAL) return { ok: false, reason: 'server_busy' };

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store, no-cache, must-revalidate',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const entry = { res, userId, isAdmin: o.isAdmin === true, createdAt: Date.now() };
  subscribers.add(entry);
  writeEvent(res, 'hello', { at: Date.now() });

  const beat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      /* ignore */
    }
  }, HEARTBEAT_MS);
  if (typeof beat.unref === 'function') beat.unref();

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(beat);
    subscribers.delete(entry);
    try {
      res.end();
    } catch {
      /* ignore */
    }
  };
  req.on('close', close);
  req.on('aborted', close);
  res.on('close', close);
  res.on('error', close);
  return { ok: true, close };
}

// ---- 公开流（匿名可读的首页统计与公开目录） ----
// 只推「有变化」的信号，不带任何用户数据；客户端收到后自己 GET 公开接口。
function subscribePublic(req, res, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  // bucket = 限流分桶键：设备指纹摘要（浏览器）或 IP 摘要（没有指纹的客户端）。
  // 旧调用方仍可传 { ip }，语义等价。
  const bucket = typeof o.bucket === 'string' && o.bucket !== ''
    ? o.bucket
    : typeof o.ip === 'string' ? o.ip : '';
  if (publicSubs.size >= MAX_PUBLIC_TOTAL) return { ok: false, reason: 'server_busy' };
  if (bucket !== '') {
    let mine = 0;
    for (const s of publicSubs) if (s.bucket === bucket) mine += 1;
    if (mine >= MAX_PUBLIC_PER_IP) return { ok: false, reason: 'too_many_streams' };
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store, no-cache, must-revalidate',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const entry = { res, bucket, createdAt: Date.now() };
  publicSubs.add(entry);
  writeEvent(res, 'hello', { scope: 'public', at: Date.now() });

  const beat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      /* ignore */
    }
  }, HEARTBEAT_MS);
  if (typeof beat.unref === 'function') beat.unref();

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(beat);
    publicSubs.delete(entry);
    try {
      res.end();
    } catch {
      /* ignore */
    }
  };
  req.on('close', close);
  req.on('aborted', close);
  res.on('close', close);
  res.on('error', close);
  return { ok: true, close };
}

// 公开数据有变化：'stats'（平台用量）/'keys'（公开目录）/'changed'
function publishPublic(action) {
  if (publicSubs.size === 0) return 0;
  const act = action || 'changed';
  const now = Date.now();
  if (act === 'stats') {
    if (now - publicStatsAt < PUBLIC_STATS_THROTTLE_MS) return 0;
    publicStatsAt = now;
  }
  let n = 0;
  for (const s of publicSubs) {
    writeEvent(s.res, 'public', { action: act, at: now });
    n += 1;
  }
  return n;
}

// ---- 发布 ----

function sendTo(predicate, type, data) {
  if (subscribers.size === 0) return 0; // 快速返回：没人订阅时零开销
  let n = 0;
  for (const s of subscribers) {
    if (!predicate(s)) continue;
    writeEvent(s.res, type, data);
    n += 1;
  }
  return n;
}

// 某个用户的 Key 发生变化（创建/改限额/改策略/续期/删除/重置）
function publishKeys(userId, action, keyId) {
  if (!userId) return 0;
  return sendTo((s) => s.userId === userId, 'keys', { action: action || 'changed', keyId: keyId || '', at: Date.now() });
}

// 某个用户产生了新的用量（按 userId 节流：客户端收到后自己拉最新统计）
function publishUsage(userId) {
  if (!userId) return 0;
  const now = Date.now();
  const last = lastUsageAt.get(userId) || 0;
  if (now - last < USAGE_THROTTLE_MS) return 0;
  if (lastUsageAt.size >= 5000) lastUsageAt.clear();
  lastUsageAt.set(userId, now);
  return sendTo((s) => s.userId === userId, 'stats', { at: now });
}

// 平台级变化：发给所有 admin（用量、Key 增删、维护任务完成）
function publishAdmin(action) {
  const now = Date.now();
  return sendTo((s) => s.isAdmin === true, 'admin', { action: action || 'changed', at: now });
}

// 单用户的额度过期/重置等需要连 admin 一起刷新的场景
function publishUsageAndAdmin(userId, action) {
  const n = publishUsage(userId);
  return n + publishAdmin(action || 'stats');
}

// 账号侧变化：积分、邀请码、令牌（同账号的其它标签页要跟着刷新）
function publishAccount(userId, action) {
  if (!userId) return 0;
  return sendTo((s) => s.userId === userId, 'account', { action: action || 'changed', at: Date.now() });
}

function shutdown() {
  for (const s of Array.from(subscribers)) {
    try {
      s.res.end();
    } catch {
      /* ignore */
    }
  }
  for (const s of Array.from(publicSubs)) {
    try {
      s.res.end();
    } catch {
      /* ignore */
    }
  }
  subscribers.clear();
  publicSubs.clear();
  tickets.clear();
  lastUsageAt.clear();
  publicStatsAt = 0;
}

module.exports = {
  consumeTicket,
  issueTicket,
  publishAccount,
  publishAdmin,
  publishKeys,
  publishPublic,
  publishUsage,
  publishUsageAndAdmin,
  shutdown,
  stats: { subscribers: totalSubscribers, tickets: () => tickets.size, publicSubscribers: () => publicSubs.size },
  subscribe,
  subscribePublic,
  MAX_PER_USER,
  MAX_PUBLIC_TOTAL,
  TICKET_TTL_MS,
};