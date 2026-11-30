// VeilRelay · lib/red-packets.js —— 红包（零 npm 依赖）。
//
// 语义：属主凭自己 Key 的 slug 发一个红包，把这条 Key 的「一部分额度」在限定时限内
// 分给来抢的人。抢到的每一份都会生成一条**独立的授权地址**
//     /u/<发放者>/<红包ID>/<slug>/v1/…
// 授权地址与普通托管地址走同一套中继（限流 / 额度 / 模型范围 / 统计完全复用），
// 区别只有两点：额度是这一份的、到期时间是这一份的，而且只能从这个长路径进入。
//
// 存储：store 门面的自由文档 `red_packets`（docs 表），内容形如
//   { version: 1, items: [ envelope ] }
// envelope = {
//   id, userId, username, keyId,           // id = 16 位 hex（路径段，也是接口里的 id）
//   type: 'lucky'|'normal', unit: 'tokens'|'requests'|'cost',
//   total: '十进制整数（最小单位）',        // tokens = token 数；requests = 调用次数；cost = 分
//   count, shares: [...],                  // 拼手气在创建时一次切好，领取只按顺序取
//   claims: [{ index, minor, at, ipHash, fpHash, grantKeyId, aggregate }],
//   note, createdAt, expiresAt,            // expiresAt = 领取截止（≤24h）
//   grantHours,                            // 领取到的地址有效小时数（≤24h）
//   status: 'open'|'cancelled',            // 过期 / 领完由时间与 claims 推导
//   sealed: {iv, ct, tag},                 // 服务端封装的上游凭据（只有服务端能解）
//   protocolFormat, modelPolicy, keyLimit, // 创建时的快照，抢到的人拿到的就是这套规则
// }
//
// 三条硬边界：
//   1. **不落盘明文凭据**：上游 baseUrl / 原始 Key 只在 create 时读一次，随即用
//      cryptoUtil.sealServer 封装；领取时解封再以「领取者的 slug」重新加密写给 app_keys。
//      红包文档里没有 slug 明文，只有 slug 哈希（在 app_keys 里）。
//   2. **每人每红包只能领一次**：设备指纹哈希 + 真实客户端 IP 哈希双重判定；
//      拿不到真实 IP（入口聚合身份）时只按指纹判定，避免整条隧道被一个人锁死。
//   3. **时限封顶 24 小时**：领取截止与授权地址时效都在 [1,24]。
'use strict';

const crypto = require('crypto');
const store = require('./store');
const logger = require('./logger');
const cryptoUtil = require('./crypto-util');
const keyManager = require('./key-manager');
const stats = require('./stats');

const DOC_NAME = 'red_packets';
const COST_CREATE = 20;            // 发一个红包消耗的积分（管理员 / root 免费）
const HOURS_MIN = 1;
const HOURS_MAX = 24;              // 领取截止与授权时效的硬上限
const COUNT_MAX = 100;             // 一个红包最多多少份
const MAX_ACTIVE_PER_USER = 30;    // 单账号同时进行中的红包上限
const MAX_ITEMS = 5000;            // 整份文档的条目上限（防无限增长，超出先清过期）
const RETENTION_MS = 24 * 3600 * 1000; // 已结束的红包再保留一天便于回看
const NOTE_MAX = 60;
const ID_RE = /^[0-9a-f]{16}$/;
const FP_RE = /^[A-Za-z0-9._-]{8,128}$/;
const MAX_TOTAL_TOKENS = 100000000; // 1e8 tokens
const MAX_TOTAL_REQUESTS = 100000;   // 10 万次调用
const MAX_TOTAL_COST_CENTS = 100000; // $1000

function httpError(status, message) {
  const err = new Error(message);
  err.code = status;
  return err;
}

// 读 → 改 → 整份写必须串行：并发领取会互相覆盖 claims。
let chain = Promise.resolve();
function withLock(fn) {
  const run = chain.then(fn, fn);
  chain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

const cache = { sig: null, list: [] };

// ---- 归一化 ----

function minorToNumber(minor) {
  const n = Number(minor);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function normalizeClaim(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const index = Number(raw.index);
  const minor = minorToNumber(raw.minor);
  if (!Number.isInteger(index) || index < 0 || minor <= 0) return null;
  const grantKeyId = typeof raw.grantKeyId === 'string' ? raw.grantKeyId : '';
  if (grantKeyId === '') return null;
  return {
    index,
    minor: String(minor),
    at: Number(raw.at) > 0 ? Number(raw.at) : 0,
    ipHash: typeof raw.ipHash === 'string' ? raw.ipHash : '',
    fpHash: typeof raw.fpHash === 'string' ? raw.fpHash : '',
    aggregate: raw.aggregate === true,
    grantKeyId,
    // 最近一次「计入调用」的时间（由 noteGrantUse → flushUsage 落盘）；0 = 从未调用
    lastUsedAt: Number(raw.lastUsedAt) > 0 ? Number(raw.lastUsedAt) : 0,
    // 空闲回收：被系统回收的授权地址永久失效（份额仍算已领，不会重新放回）
    revokedAt: Number(raw.revokedAt) > 0 ? Number(raw.revokedAt) : 0,
    revokedReason: typeof raw.revokedReason === 'string' ? raw.revokedReason : '',
  };
}

function normalizeEnvelope(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id : '';
  if (!ID_RE.test(id)) return null;
  const userId = typeof raw.userId === 'string' ? raw.userId : '';
  const username = typeof raw.username === 'string' ? raw.username : '';
  const keyId = typeof raw.keyId === 'string' ? raw.keyId : '';
  if (userId === '' || username === '' || keyId === '') return null;
  const type = raw.type === 'normal' ? 'normal' : 'lucky';
  const unit = raw.unit === 'cost' ? 'cost' : raw.unit === 'requests' ? 'requests' : 'tokens';
  const count = Math.floor(Number(raw.count));
  if (!Number.isInteger(count) || count < 1 || count > COUNT_MAX) return null;
  const shares = (Array.isArray(raw.shares) ? raw.shares : []).map(minorToNumber);
  if (shares.length !== count) return null;
  const total = shares.reduce((a, b) => a + b, 0);
  if (total <= 0) return null;
  const claims = (Array.isArray(raw.claims) ? raw.claims : []).map(normalizeClaim).filter(Boolean);
  if (claims.length > count) return null;
  const createdAt = Number(raw.createdAt) > 0 ? Number(raw.createdAt) : 0;
  const expiresAt = Number(raw.expiresAt) > 0 ? Number(raw.expiresAt) : 0;
  if (createdAt === 0 || expiresAt === 0) return null;
  const grantHours = Math.floor(Number(raw.grantHours));
  if (!Number.isInteger(grantHours) || grantHours < HOURS_MIN || grantHours > HOURS_MAX) return null;
  // 每个红包自己的空闲回收窗口：null = 跟站点设置；0 = 这个红包不回收；1–24 = 自定义
  const rawIdle = Number(raw.idleHours);
  const idleHours = raw.idleHours === null || raw.idleHours === undefined
    ? null
    : Number.isInteger(rawIdle) && rawIdle >= 0 && rawIdle <= HOURS_MAX ? rawIdle : null;
  const sealed = raw.sealed && typeof raw.sealed === 'object' ? raw.sealed : null;
  if (!sealed || typeof sealed.iv !== 'string' || typeof sealed.ct !== 'string' || typeof sealed.tag !== 'string') {
    return null;
  }
  return {
    id,
    userId,
    username,
    keyId,
    type,
    unit,
    total: String(total),
    count,
    shares: shares.map(String),
    claims,
    note: typeof raw.note === 'string' ? raw.note.slice(0, NOTE_MAX) : '',
    createdAt,
    expiresAt,
    grantHours,
    idleHours,
    status: raw.status === 'cancelled' ? 'cancelled' : 'open',
    cancelledAt: Number(raw.cancelledAt) > 0 ? Number(raw.cancelledAt) : 0,
    cancelReason: typeof raw.cancelReason === 'string' ? raw.cancelReason : '',
    sealed: { iv: sealed.iv, ct: sealed.ct, tag: sealed.tag },
    protocolFormat: typeof raw.protocolFormat === 'string' ? raw.protocolFormat : 'openai',
    modelPolicy: raw.modelPolicy && typeof raw.modelPolicy === 'object' ? raw.modelPolicy : null,
    keyLimit: raw.keyLimit && typeof raw.keyLimit === 'object' ? raw.keyLimit : null,
  };
}

async function load() {
  const sig = await store.signature(DOC_NAME);
  if (cache.sig === sig) return cache.list;
  const raw = await store.read(DOC_NAME);
  const items = raw && Array.isArray(raw.items) ? raw.items : [];
  const list = [];
  for (const item of items) {
    const env = normalizeEnvelope(item);
    if (env) list.push(env);
  }
  cache.sig = sig;
  cache.list = list;
  return list;
}

async function save(list) {
  await store.write(DOC_NAME, { version: 1, items: list });
  cache.sig = null;
  cache.list = [];
}

// ---- 金额口径 ----
// tokens：最小单位就是 1 token（整数）；requests：最小单位是 1 次调用（整数）；
// cost：最小单位是 1 分（两位小数）。

const UNITS = ['tokens', 'requests', 'cost'];

function toMinor(unit, value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (unit === 'cost') {
    const cents = Math.round(n * 100);
    if (cents < 1 || cents > MAX_TOTAL_COST_CENTS) return 0;
    return cents;
  }
  const int = Math.floor(n);
  if (int < 1) return 0;
  if (unit === 'requests') return int > MAX_TOTAL_REQUESTS ? 0 : int;
  return int > MAX_TOTAL_TOKENS ? 0 : int;
}

function minorOf(env) {
  return Number(env.total);
}

function claimedMinor(env) {
  return env.claims.reduce((sum, c) => sum + Number(c.minor), 0);
}

function remainingMinor(env) {
  return Math.max(0, minorOf(env) - claimedMinor(env));
}

function amountOf(unit, minor) {
  return unit === 'cost' ? Math.round(minor) / 100 : Math.floor(minor);
}

// 拼手气分配：二倍均值法（与微信同一思路）——每次在 [1, 剩余均值×2] 里取，
// 余量必须够后面每人至少 1 份，最后一份拿走余额。创建时一次切好，
// 领取只按顺序取，既不依赖领取顺序也不可能并发超发。
function splitShares(totalMinor, count) {
  if (totalMinor < count) {
    throw httpError(400, 'amount_too_small_for_count');
  }
  const out = [];
  let remain = totalMinor;
  for (let left = count; left > 1; left -= 1) {
    const cap = Math.floor((remain / left) * 2);
    const max = cap > 1 ? cap : 1;
    let take = 1 + crypto.randomInt(max);
    if (remain - take < left - 1) take = remain - (left - 1);
    out.push(take);
    remain -= take;
  }
  out.push(remain);
  return out;
}

function hoursOf(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Math.floor(Number(value));
  if (!Number.isInteger(n) || n < HOURS_MIN || n > HOURS_MAX) {
    throw httpError(400, 'invalid_hours');
  }
  return n;
}

function normalizeNote(value) {
  if (value === undefined || value === null) return '';
  return String(value).replace(/\s+/g, ' ').trim().slice(0, NOTE_MAX);
}

// ---- 状态与视图 ----

function statusOf(env, now) {
  if (env.status === 'cancelled') return 'cancelled';
  if (now >= env.expiresAt) return 'expired';
  if (env.claims.length >= env.count) return 'done';
  return 'open';
}

function claimView(claim) {
  return {
    index: claim.index + 1,
    at: claim.at,
    amount: null, // 由 viewOwn 按 unit 填
    minor: claim.minor,
    // 只给短摘要：既能核对「是不是同一个人/同一台设备」，又不落明文 IP / 指纹。
    ipHash: claim.ipHash ? claim.ipHash.slice(0, 12) : '',
    fpHash: claim.fpHash ? claim.fpHash.slice(0, 12) : '',
    aggregate: claim.aggregate === true,
    // 最近一次计入调用的时间 / 被系统回收的时间（0 = 没有）
    lastUsedAt: claim.lastUsedAt || 0,
    revokedAt: claim.revokedAt || 0,
  };
}

// 这个红包实际使用的空闲窗口：自己的设置优先，null 时跟站点默认值
function resolveIdle(env, siteIdle) {
  const own = env && env.idleHours;
  if (own === 0 || (Number.isInteger(own) && own > 0)) return own;
  return typeof siteIdle === 'number' ? siteIdle : 0;
}

// 属主视图：含每一份的金额、领取时间、摘要、授权 Key id
function viewOwn(env, now, idle) {
  const claims = env.claims.map((c) => {
    const v = claimView(c);
    v.amount = amountOf(env.unit, Number(c.minor));
    return v;
  });
  return {
    id: env.id,
    mine: true,
    username: env.username,
    type: env.type,
    unit: env.unit,
    total: amountOf(env.unit, minorOf(env)),
    count: env.count,
    claimed: env.claims.length,
    remaining: env.count - env.claims.length,
    remainingAmount: amountOf(env.unit, remainingMinor(env)),
    claimHours: Math.round((env.expiresAt - env.createdAt) / 3600000),
    grantHours: env.grantHours,
    note: env.note,
    status: statusOf(env, now),
    createdAt: env.createdAt,
    expiresAt: env.expiresAt,
    cancelledAt: env.cancelledAt || 0,
    cancelReason: env.cancelReason || '',
    claims,
    claimPath: '/red/' + env.id,
    // 空闲回收窗口（0 = 关闭）：这个红包自己的设置优先，null 时跟站点（第三个参数）
    idleHours: resolveIdle(env, idle),
    idleHoursOwn: env.idleHours === undefined ? null : env.idleHours,
  };
}

// 属性用量：授权 Key 的权威用量来自 lib/stats（getQuotaState 内部读 k:<id> 生命周期计数），
// 所以这里只按「这一份的额度维度」取数，不看别的维度（其它维度恒为 0）。
function grantState(record, now) {
  if (!record) return 'gone';
  const exp = record.expiresAt === null || record.expiresAt === undefined ? null : Date.parse(record.expiresAt);
  if (Number.isFinite(exp) && exp <= now) return 'expired';
  return null;
}

// 签名: viewStatus(id, viewerId): Promise<{packet, summary, grants}>
//   属主专用：每一份的用量（用掉多少 / 还剩多少 / 是否用尽或已过期）。
//   用量按红包自己的额度维度取（token / 调用次数 / 金额），与 keyManager.getQuotaState 同口径。
async function viewStatus(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const id = String(o.id === undefined || o.id === null ? '' : o.id);
  if (!ID_RE.test(id)) throw httpError(400, 'invalid_red_packet_id');
  const viewerId = typeof o.viewerId === 'string' ? o.viewerId : '';
  const list = await load();
  const env = list.find((e) => e.id === id) || null;
  if (!env) throw httpError(404, 'red_packet_not_found');
  if (viewerId === '' || env.userId !== viewerId) throw httpError(403, 'forbidden');

  const now = Date.now();
  const grants = [];
  let usedTotal = 0;
  const counts = { idle: 0, active: 0, exhausted: 0, expired: 0, gone: 0, revoked: 0 };
  for (const c of env.claims) {
    let record = null;
    try {
      record = await keyManager.getKeyById(c.grantKeyId);
    } catch {
      record = null;
    }
    const amount = amountOf(env.unit, Number(c.minor));
    const view = claimView(c);
    view.amount = amount;
    view.expiresAt = record ? record.expiresAt : null;
    view.lastUsedAt = c.lastUsedAt || 0;
    view.revokedAt = c.revokedAt || 0;
    view.max = amount;
    view.used = 0;
    view.remaining = amount;
    view.progress = 0;
    view.usage = null;

    if (record) {
      const q = keyManager.getQuotaState(record);
      const used = env.unit === 'cost' ? q.usedCost : env.unit === 'requests' ? q.usedRequests : q.usedTokens;
      view.used = Math.min(amount, Math.max(0, used));
      view.remaining = Math.max(0, amount - view.used);
      view.progress = amount > 0 ? Math.min(100, Math.round((view.used / amount) * 100)) : 0;
      view.usage = {
        tokens: q.usedTokens,
        requests: q.usedRequests,
        cost: q.usedCost,
      };
      const ended = grantState(record, now);
      view.state = ended || (q.blocked ? 'exhausted' : view.used > 0 ? 'active' : 'idle');
    } else {
      view.state = 'gone';
      view.remaining = 0;
      view.progress = 100;
    }
    // 空闲回收优先于其它状态：地址已经被系统删除，剩余额度不会再放出去
    if (view.revokedAt) {
      view.state = 'revoked';
      view.remaining = 0;
      view.progress = 100;
    }
    usedTotal += view.used;
    if (counts[view.state] !== undefined) counts[view.state] += 1;
    grants.push(view);
  }

  const total = amountOf(env.unit, minorOf(env));
  return {
    packet: viewOwn(env, now, await idleHours()),
    summary: {
      total,
      used: usedTotal,
      remaining: Math.max(0, total - usedTotal),
      progress: total > 0 ? Math.min(100, Math.round((usedTotal / total) * 100)) : 0,
      counts,
    },
    grants,
  };
}

// 公开视图：只给「这个红包还剩几份、总共多少、什么时候截止」，绝不含领取记录
function viewPublic(env, now, extra, idle) {
  const out = {
    id: env.id,
    username: env.username,
    type: env.type,
    unit: env.unit,
    total: amountOf(env.unit, minorOf(env)),
    count: env.count,
    claimed: env.claims.length,
    remaining: env.count - env.claims.length,
    grantHours: env.grantHours,
    note: env.note,
    status: statusOf(env, now),
    expiresAt: env.expiresAt,
    createdAt: env.createdAt,
    idleHours: resolveIdle(env, idle),
    idleHoursOwn: env.idleHours === undefined ? null : env.idleHours,
  };
  if (extra && extra.mine) {
    out.mine = true;
    out.claims = env.claims.map((c) => {
      const v = claimView(c);
      v.amount = amountOf(env.unit, Number(c.minor));
      return v;
    });
  }
  return out;
}

// ---- 创建 ----

// 签名: create({user, slug, type, unit, count, total, perAmount, claimHours, grantHours, note})
//   lucky  ：total（总限额）+ count（份数），按二倍均值切分
//   normal ：perAmount（单份限额）+ count（份数）
// 失败一律抛 err.code = HTTP 状态码。
async function create(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const user = o.user;
  if (!user || typeof user.id !== 'string' || user.id === '' || typeof user.username !== 'string') {
    throw httpError(401, 'unauthorized');
  }
  const type = o.type === 'normal' ? 'normal' : o.type === 'lucky' ? 'lucky' : '';
  if (type === '') throw httpError(400, 'invalid_red_packet_type');
  const unit = UNITS.indexOf(o.unit) !== -1 ? o.unit : o.unit === undefined || o.unit === '' ? 'tokens' : '';
  if (unit === '') throw httpError(400, 'invalid_red_packet_unit');
  const count = Math.floor(Number(o.count));
  if (!Number.isInteger(count) || count < 1 || count > COUNT_MAX) {
    throw httpError(400, 'invalid_red_packet_count');
  }
  const claimHours = hoursOf(o.claimHours, HOURS_MAX);
  const grantHours = hoursOf(o.grantHours, HOURS_MAX);
  // 每个红包可以有自己的空闲回收窗口：null = 跟站点设置，0 = 不回收，1–24 = 自定义
  let idleHoursOwn = null;
  if (o.idleHours !== undefined && o.idleHours !== null && o.idleHours !== '') {
    const n = Math.floor(Number(o.idleHours));
    if (!Number.isInteger(n) || n < 0 || n > HOURS_MAX) throw httpError(400, 'invalid_idle_hours');
    idleHoursOwn = n;
  }
  const note = normalizeNote(o.note);

  const slug = String(o.slug === undefined || o.slug === null ? '' : o.slug).trim();
  if (!cryptoUtil.validateSlug(slug)) throw httpError(400, 'invalid_slug');

  let totalMinor;
  let shares;
  if (type === 'lucky') {
    totalMinor = toMinor(unit, o.total);
    if (totalMinor === 0) throw httpError(400, 'invalid_red_packet_amount');
    shares = splitShares(totalMinor, count);
  } else {
    const per = toMinor(unit, o.perAmount);
    if (per === 0) throw httpError(400, 'invalid_red_packet_amount');
    totalMinor = per * count;
    const maxTotal = unit === 'cost' ? MAX_TOTAL_COST_CENTS : unit === 'requests' ? MAX_TOTAL_REQUESTS : MAX_TOTAL_TOKENS;
    if (totalMinor > maxTotal) {
      throw httpError(400, 'red_packet_too_large');
    }
    shares = new Array(count).fill(per);
  }

  // 凭 slug 找到属主自己的 Key（slugHash 比对等价于「知道 slug」）；红包授权 Key 不在此列。
  let owned = [];
  try {
    owned = await keyManager.listKeysByUser(user.id);
  } catch {
    owned = [];
  }
  const hash = cryptoUtil.slugHash(slug);
  const record = owned.find((k) => k && k.slugHash === hash) || null;
  if (!record) throw httpError(404, 'key_not_found');
  if (record.expiresAt !== null && record.expiresAt !== undefined) {
    const expMs = Date.parse(record.expiresAt);
    if (Number.isFinite(expMs) && expMs <= Date.now()) throw httpError(400, 'key_expired');
  }

  const [baseUrl, originalKey] = await Promise.all([
    cryptoUtil.decryptWithSlugAsync(slug, record.encBaseUrl),
    cryptoUtil.decryptWithSlugAsync(slug, record.encKey),
  ]);
  if (!baseUrl || !originalKey) throw httpError(502, 'key_record_corrupted');

  const now = Date.now();
  const id = crypto.randomBytes(8).toString('hex');
  const sealed = cryptoUtil.sealServer('redpacket:' + id, JSON.stringify({ b: baseUrl, k: originalKey }));
  const env = {
    id,
    userId: user.id,
    username: record.username || user.username,
    keyId: record.id,
    type,
    unit,
    total: String(totalMinor),
    count,
    shares: shares.map(String),
    claims: [],
    note,
    createdAt: now,
    expiresAt: now + claimHours * 3600 * 1000,
    grantHours,
    idleHours: idleHoursOwn,
    status: 'open',
    cancelledAt: 0,
    cancelReason: '',
    sealed,
    protocolFormat: record.protocolFormat || 'openai',
    modelPolicy: record.modelPolicy || null,
    keyLimit: record.keyLimit || null,
  };

  return withLock(async () => {
    const list = await load();
    const now2 = Date.now();
    const active = list.filter((e) => e.userId === user.id && statusOf(e, now2) === 'open').length;
    if (active >= MAX_ACTIVE_PER_USER) throw httpError(429, 'too_many_red_packets');
    // 文档上限兜底：先落一遍过期条目清理，再判断（清理失败不影响创建）
    let next = list;
    if (next.length >= MAX_ITEMS) {
      next = next.filter((e) => now2 - (e.cancelledAt || e.expiresAt) < RETENTION_MS);
      if (next.length >= MAX_ITEMS) throw httpError(429, 'too_many_red_packets');
    }
    await save(next.concat([env]));
    logger.info('red_packet_created', {
      id,
      userId: user.id,
      type,
      unit,
      count,
      total: env.total,
      claimHours,
      grantHours,
      idleHours: idleHoursOwn,
    });
    notifyAccount(user.id, 'redpackets');
    return viewOwn(env, now2, await idleHours());
  });
}

// ---- 查询 ----

async function listMine(userId) {
  if (typeof userId !== 'string' || userId === '') return [];
  const list = await load();
  const now = Date.now();
  const idle = await idleHours();
  return list
    .filter((e) => e.userId === userId)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((e) => viewOwn(e, now, idle));
}

// 签名: getView({id, viewerId}) → 公开视图（可含 mine）
async function getView(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const id = String(o.id === undefined || o.id === null ? '' : o.id);
  if (!ID_RE.test(id)) throw httpError(400, 'invalid_red_packet_id');
  const list = await load();
  const env = list.find((e) => e.id === id) || null;
  if (!env) throw httpError(404, 'red_packet_not_found');
  const mine = typeof o.viewerId === 'string' && o.viewerId !== '' && env.userId === o.viewerId;
  return viewPublic(env, Date.now(), { mine }, await idleHours());
}

// 签名: lookupGrant({id, grantKeyId}) → {packet, share} | null
//   「这一份授权地址」的公开视图（查询页用）：红包摘要 + 这一份的编号与面额。
//   只在调用方已经凭完整授权路径解出授权 Key 记录后才调用 —— 这里的 slug 哈希与红包 ID
//   反过来都不构成凭据，所以本函数不做鉴权，也不返回任何领取记录（别人的份额）。
async function lookupGrant(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const id = String(o.id === undefined || o.id === null ? '' : o.id);
  const grantKeyId = typeof o.grantKeyId === 'string' ? o.grantKeyId : '';
  if (!ID_RE.test(id) || grantKeyId === '') return null;
  const list = await load();
  const env = list.find((e) => e.id === id) || null;
  if (!env) return null;
  const claim = env.claims.find((c) => c.grantKeyId === grantKeyId) || null;
  if (!claim) return null;
  return {
    packet: {
      id: env.id,
      username: env.username,
      type: env.type,
      unit: env.unit,
      total: amountOf(env.unit, minorOf(env)),
      count: env.count,
      claimed: env.claims.length,
      remaining: env.count - env.claims.length,
      grantHours: env.grantHours,
      note: env.note,
      status: statusOf(env, Date.now()),
      createdAt: env.createdAt,
      expiresAt: env.expiresAt,
    },
    share: {
      index: claim.index + 1,
      amount: amountOf(env.unit, Number(claim.minor)),
      at: claim.at || 0,
      lastUsedAt: claim.lastUsedAt || 0,
      revokedAt: claim.revokedAt || 0,
    },
  };
}

// ---- 领取 ----

function fpHashOf(id, fp) {
  // 指纹本身也走 HMAC：库里不该出现可直接比对的原始指纹（跨红包撞库无意义）。
  return cryptoUtil.hashToken('fp|' + id + '|' + fp);
}

// 签名: claim({id, fp, ipHash, aggregate}) → {amount, unit, slug, path, expiresAt, index, remaining}
//   需要人机验证由调用方（server）在进来之前完成；这里负责额度、去重与签发授权地址。
async function claim(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const id = String(o.id === undefined || o.id === null ? '' : o.id);
  if (!ID_RE.test(id)) throw httpError(400, 'invalid_red_packet_id');
  const fp = String(o.fp === undefined || o.fp === null ? '' : o.fp).trim();
  if (!FP_RE.test(fp)) throw httpError(400, 'invalid_fingerprint');
  const ipHash = typeof o.ipHash === 'string' ? o.ipHash : '';
  const aggregate = o.aggregate === true;
  const fpHash = fpHashOf(id, fp);

  return withLock(async () => {
    const list = await load();
    const idx = list.findIndex((e) => e.id === id);
    if (idx < 0) throw httpError(404, 'red_packet_not_found');
    const env = list[idx];
    const now = Date.now();
    const status = statusOf(env, now);
    if (status === 'cancelled') throw httpError(410, 'red_packet_cancelled');
    if (status === 'expired') throw httpError(410, 'red_packet_expired');
    if (status === 'done') throw httpError(409, 'red_packet_empty');

    // 同一台设备：指纹命中即拒绝
    if (env.claims.some((c) => c.fpHash === fpHash)) throw httpError(409, 'already_claimed');
    // 同一个真实 IP：也在拒绝之列（入口拿不到真实 IP 时只按指纹判定，见文件头边界 2）
    if (!aggregate && ipHash !== '' && env.claims.some((c) => c.ipHash === ipHash)) {
      throw httpError(409, 'already_claimed');
    }

    // 源 Key 还在才继续：属主删了 Key、Key 已过期、账号被清理，红包随之作废。
    const source = await keyManager.getKeyById(env.keyId);
    const sourceExpired = source && source.expiresAt !== null && source.expiresAt !== undefined
      ? (() => {
        const ms = Date.parse(source.expiresAt);
        return Number.isFinite(ms) && ms <= now;
      })()
      : false;
    if (!source || source.userId !== env.userId || sourceExpired) {
      const next = list.slice();
      next[idx] = Object.assign({}, env, {
        status: 'cancelled',
        cancelledAt: now,
        cancelReason: sourceExpired ? 'key_expired' : 'key_gone',
      });
      await save(next);
      throw httpError(410, 'red_packet_key_gone');
    }

    const cred = cryptoUtil.openServer('redpacket:' + id, env.sealed);
    let parsed = null;
    try {
      parsed = cred ? JSON.parse(cred) : null;
    } catch {
      parsed = null;
    }
    if (!parsed || typeof parsed.b !== 'string' || typeof parsed.k !== 'string') {
      throw httpError(500, 'red_packet_corrupt');
    }

    const index = env.claims.length;
    const minor = Number(env.shares[index]);
    if (!Number.isFinite(minor) || minor <= 0) throw httpError(409, 'red_packet_empty');

    // 授权地址：至少 1 小时、最多 grantHours，并且不超过红包本身的截止时间。
    const expiresAtMs = Math.min(now + env.grantHours * 3600 * 1000, env.expiresAt);
    const grantSlug = cryptoUtil.randomToken(16);
    const grant = await keyManager.createKey({
      user: { id: env.userId, username: env.username },
      slug: grantSlug,
      baseUrl: parsed.b,
      originalKey: parsed.k,
      protocolFormat: env.protocolFormat,
      expiresAt: new Date(expiresAtMs).toISOString(),
      keyLimit: env.keyLimit || undefined,
      // 只看这一份的额度：其它维度显式写 0（不限），否则会继承 Key 的默认额度
      // （默认 5M tokens / $50），大额份额会被别的维度提前卡死。
      totalLimit: env.unit === 'cost'
        ? { maxTokens: 0, maxCost: amountOf('cost', minor), maxRequests: 0 }
        : env.unit === 'requests'
          ? { maxTokens: 0, maxCost: 0, maxRequests: Math.floor(minor) }
          : { maxTokens: minor, maxCost: 0, maxRequests: 0 },
      modelPolicy: env.modelPolicy || undefined,
      note: '红包 ' + id + ' #' + (index + 1),
      redPacketId: id,
      // 用量归集：授权地址消耗的额度同时记在原 Key（发红包那条）的累计用量上。
      redSourceKeyId: env.keyId,
      autoExtend: false,
      autoDeleteOnExhaust: false,
    });

    const claimRecord = {
      index,
      minor: String(minor),
      at: now,
      ipHash: aggregate ? '' : ipHash,
      fpHash,
      aggregate,
      grantKeyId: grant.id,
    };
    const next = list.slice();
    next[idx] = Object.assign({}, env, { claims: env.claims.concat([claimRecord]) });
    await save(next);
    logger.info('red_packet_claimed', {
      id,
      index,
      unit: env.unit,
      minor: minor,
      grantKeyId: grant.id,
    });
    notifyAccount(env.userId, 'redpackets');

    return {
      amount: amountOf(env.unit, minor),
      unit: env.unit,
      slug: grantSlug,
      path: '/u/' + encodeURIComponent(env.username) + '/' + id + '/' + grantSlug,
      expiresAt: new Date(expiresAtMs).toISOString(),
      index: index + 1,
      remaining: env.count - (index + 1),
    };
  });
}

// ---- 撤销 / 清理 ----

// 签名: cancel({user, id}) → {ok, id}
//   只停掉「还没被领走的部分」：已经发出去的授权地址不会被远程作废
//   （拿到的人可能已经在用；他的额度仍然只到那一份、时间仍然只到那一刻）。
async function cancel(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const user = o.user;
  if (!user || typeof user.id !== 'string' || user.id === '') throw httpError(401, 'unauthorized');
  const id = String(o.id === undefined || o.id === null ? '' : o.id);
  if (!ID_RE.test(id)) throw httpError(400, 'invalid_red_packet_id');
  return withLock(async () => {
    const list = await load();
    const idx = list.findIndex((e) => e.id === id);
    if (idx < 0) throw httpError(404, 'red_packet_not_found');
    if (list[idx].userId !== user.id) throw httpError(403, 'forbidden');
    if (list[idx].status === 'cancelled') return { ok: true, id, status: 'cancelled' };
    const now = Date.now();
    const next = list.slice();
    next[idx] = Object.assign({}, list[idx], { status: 'cancelled', cancelledAt: now, cancelReason: 'owner' });
    await save(next);
    logger.info('red_packet_cancelled', { id, userId: user.id });
    notifyAccount(user.id, 'redpackets');
    return { ok: true, id, status: 'cancelled' };
  });
}

// ---- 未使用回收 ----
//
// 「调用」的口径与调用次数额度一致：只有真正产生 usage 的请求（聊天 / 补全 / 媒体等）才算，
// 拉取模型清单（GET /v1/models）不计入调用次数，也不刷新空闲计时。
//
// 规则：**只有从未被调用过的授权地址**会在领取后 N 小时被回收（N = 站点设置 / 红包自己的设置）；
// 一旦有过调用，地址就不再回收，只在它自己的到期时间失效。回收窗口的作用是收拾「领了不用」的
// 地址，而不是把有效期截短成 N 小时。
//
// 计数不落盘：中继每命中一次就往内存 Map 里记一笔（O(1)，没有 IO），维护任务每 60 秒
// flush 一次进红包文档；服务刚重启、还没来得及落盘时，另有一条兜底判断（见 grantUsed）。

const useMap = new Map(); // grantKeyId -> 最近一次调用的毫秒时间戳
const USE_MAP_MAX = 20000;

// 签名: noteGrantUse(grantKeyId): void —— 中继命中后调用，纯内存
function noteGrantUse(grantKeyId) {
  if (typeof grantKeyId !== 'string' || grantKeyId === '') return;
  if (useMap.size >= USE_MAP_MAX) useMap.clear();
  useMap.set(grantKeyId, Date.now());
}

// ---- 空闲窗口的配置 ----
// 优先级：管理页保存的值（docs 自由文档 `site_settings`）> 环境变量 VEIL_REDPACKET_IDLE_HOURS
// > 默认 1 小时。读的是落盘值 + 按签名缓存，所以管理页改完立刻生效、不需要重启服务。
const SETTINGS_DOC = 'site_settings';
const idleCache = { sig: null, value: null };

function envIdleHours() {
  const raw = process.env.VEIL_REDPACKET_IDLE_HOURS;
  if (raw === undefined || raw === '') return 1;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 1;
  if (n === 0) return 0;
  return Math.min(HOURS_MAX, Math.max(1, Math.floor(n)));
}

async function storedIdleHours() {
  const sig = await store.signature(SETTINGS_DOC);
  if (idleCache.sig === sig) return idleCache.value;
  let value = null;
  try {
    const raw = await store.read(SETTINGS_DOC);
    const n = raw && typeof raw === 'object' ? raw.redPacketIdleHours : null;
    if (Number.isInteger(n) && n >= 0 && n <= HOURS_MAX) value = n;
  } catch {
    value = null;
  }
  idleCache.sig = sig;
  idleCache.value = value;
  return value;
}

// 签名: idleHours(): Promise<number> —— 0 = 关闭；默认 1 小时；上限 24 小时
async function idleHours() {
  const stored = await storedIdleHours();
  return stored === null ? envIdleHours() : stored;
}

// 签名: idleSettings(): Promise<{idleHours, stored, env, maxHours}>
//   管理页用：stored = 管理页保存的值（null = 没设过），idleHours = 当前生效值
async function idleSettings() {
  const stored = await storedIdleHours();
  return {
    idleHours: stored === null ? envIdleHours() : stored,
    stored,
    env: envIdleHours(),
    maxHours: HOURS_MAX,
  };
}
// 签名: saveIdleHours(value|null, actorId): Promise<{idleHours}>
//   value = null → 清除管理页设置，回落到环境变量/默认值；0 = 关闭；1–24 = 窗口小时数
async function saveIdleHours(value, actorId) {
  let next = null;
  if (value !== null && value !== undefined && value !== '') {
    const n = Math.floor(Number(value));
    if (!Number.isInteger(n) || n < 0 || n > HOURS_MAX) throw httpError(400, 'invalid_idle_hours');
    next = n;
  }
  return withLock(async () => {
    const sig = await store.signature(SETTINGS_DOC);
    const raw = await store.read(SETTINGS_DOC).catch(() => null);
    const doc = raw && typeof raw === 'object' && !Array.isArray(raw) ? Object.assign({}, raw) : {};
    if (next === null) delete doc.redPacketIdleHours;
    else doc.redPacketIdleHours = next;
    await store.write(SETTINGS_DOC, doc);
    idleCache.sig = sig; // 下一读按新签名失效
    idleCache.value = next;
    logger.info('red_packet_idle_settings_saved', { idleHours: next, actorId: String(actorId || '') });
    return { idleHours: await idleHours() };
  });
}

// 签名: flushUsage(): Promise<number> —— 把内存里的「最近调用时间」写进红包文档
async function flushUsage() {
  if (useMap.size === 0) return 0;
  return withLock(async () => {
    const list = await load();
    let changed = 0;
    const next = list.map((env) => {
      let touched = false;
      const claims = env.claims.map((c) => {
        const ts = useMap.get(c.grantKeyId);
        if (!ts || ts <= (c.lastUsedAt || 0)) return c;
        touched = true;
        return Object.assign({}, c, { lastUsedAt: ts });
      });
      if (!touched) return env;
      changed += 1;
      return Object.assign({}, env, { claims });
    });
    useMap.clear();
    if (changed === 0) return 0;
    await save(next);
    return changed;
  });
}

// 这份授权地址是否已经被真正调用过：文档里的 lastUsedAt 是 60 秒一次的落盘值，
// 服务刚重启时可能还没写回来，所以再查一次授权 Key 的生命周期请求数（内存计数，O(1)），
// 避免把「刚用过、但还没来得及落盘」的地址误删。
function grantUsed(claim) {
  if (!claim) return false;
  if ((claim.lastUsedAt || 0) > 0) return true;
  if (typeof claim.grantKeyId !== 'string' || claim.grantKeyId === '') return false;
  try {
    const raw = stats.getKeyLifetimeRaw(claim.grantKeyId);
    return Number(raw && raw.requests) > 0;
  } catch {
    return false;
  }
}

// 签名: pruneIdleGrants(): Promise<{removed, disabled?}>
//   把「领取后一直没有被调用」的授权地址删掉：Key 记录直接移除（地址立即 401），
//   claims 里打上 revokedAt 标记（份额算已领走，不会重新放回红包）。
//   只要被真正调用过一次，地址就不再参与回收（只在自身到期时间失效）。
//   窗口按每个红包自己的设置（idleHours）算，没设过才用站点默认值。
//   已自然到期的地址不在这里处理（由 keyManager.cleanupExpired 负责），避免状态说法打架。
async function pruneIdleGrants() {
  const siteIdle = await idleHours();
  const now = Date.now();
  return withLock(async () => {
    const list = await load();
    const doomed = [];
    const affectedUsers = new Set();
    let anyEnabled = false;
    const next = list.map((env) => {
      const hours = resolveIdle(env, siteIdle);
      if (hours === 0) return env; // 这个红包关掉了回收
      anyEnabled = true;
      const windowMs = hours * 3600 * 1000;
      let touched = false;
      const claims = env.claims.map((c) => {
        if (c.revokedAt) return c;
        const grantExpiry = Math.min((c.at || 0) + env.grantHours * 3600 * 1000, env.expiresAt);
        if (!Number.isFinite(grantExpiry) || now >= grantExpiry) return c; // 已到期，交给过期清理
        if (grantUsed(c)) return c; // 用过就不再回收
        if (now - (c.at || 0) < windowMs) return c;
        touched = true;
        doomed.push(c.grantKeyId);
        return Object.assign({}, c, { revokedAt: now, revokedReason: 'unused' });
      });
      if (!touched) return env;
      affectedUsers.add(env.userId);
      return Object.assign({}, env, { claims });
    });
    if (doomed.length === 0) return { removed: 0, disabled: !anyEnabled };
    await save(next);
    let removed = 0;
    try {
      const r = await keyManager.destroyKeys(doomed, 'red_packet_unused');
      removed = r && typeof r.removed === 'number' ? r.removed : 0;
    } catch {
      removed = 0;
    }
    logger.info('red_packet_unused_revoked', { count: doomed.length, removed, siteIdle });
    for (const userId of affectedUsers) notifyAccount(userId, 'redpackets');
    return { removed: doomed.length };
  });
}

// 周期维护：清掉「结束超过一天」的红包（已过期 / 已领完 / 已撤销）。
// 授权 Key 由 keyManager.cleanupExpired 按自己的到期时间删除，互不依赖。
async function pruneExpired() {
  const now = Date.now();
  return withLock(async () => {
    const list = await load();
    const keep = list.filter((e) => {
      const end = e.cancelledAt || e.expiresAt;
      if (statusOf(e, now) === 'open') return true;
      return now - end < RETENTION_MS;
    });
    if (keep.length === list.length) return 0;
    await save(keep);
    return list.length - keep.length;
  });
}

function notifyAccount(userId, action) {
  if (typeof userId !== 'string' || userId === '') return;
  try {
    require('./events').publishAccount(userId, action || 'redpackets');
  } catch {
    /* 推送失败不影响业务 */
  }
}

module.exports = {
  create,
  claim,
  cancel,
  listMine,
  getView,
  lookupGrant,
  viewStatus,
  pruneExpired,
  noteGrantUse,
  flushUsage,
  pruneIdleGrants,
  idleHours,
  idleSettings,
  saveIdleHours,
  statusOf,
  DOC_NAME,
  COST_CREATE,
  HOURS_MIN,
  HOURS_MAX,
  COUNT_MAX,
  NOTE_MAX,
  MAX_ACTIVE_PER_USER,
  UNITS,
  ID_RE,
  FP_RE,
};