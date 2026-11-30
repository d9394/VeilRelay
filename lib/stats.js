// VeilRelay · lib/stats.js —— 用量统计（内存 5 分钟桶 + 生命周期累计 + 周期落盘；零 npm 依赖）。
//
// 导出：
//   recordUsage({keyId,userId,model,tokensIn,tokensOut,tokensCache,cost?,latencyMs?,status?,ts?,rollupKeyId?}) : void
//       【同步、纯内存】累计到三个 scope：'p'（平台）/ 'u:{userId}' / 'k:{keyId}'；
//       rollupKeyId 非空时再累加一份到 'k:{rollupKeyId}'（红包授权 → 原 Key 的用量归集），
//       只加这一份，平台/用户计数不重复。
//       同时累计「生命周期总量」（lifetime，不随 30 天保留窗口过期），供总限额判定与「总消耗」展示。
//       cost 缺省时按 key.modelPricing 现算；该模型未定价 → costKnown=false（金额不完整）。
//   flush() / load() / options / start() / stop()
//   getUserStats(userId, window) / getKeyStats(keyId, window) / getPlatformStats(window)
//       window ∈ '24h'|'3d'|'7d'|'all'；返回 {totals:{in,out,cache,cost,costKnown,requests}, series:[…]}
//   getOverview(userId, keyIds) : {me, keys:{id:{…}}, platform}  —— 一次拿全 dashboard 所需
//   getKeyLifetime(keyId) / getUserLifetime(userId) / getPlatformLifetime()
//   purgeKey(keyId) / purgeUser(userId) / cleanupBuckets()
//   refreshKeyPricing() : Promise<number>
//   getLastProxyAt(userId) : number|null
//   getCounters() : {requests, errors, byStatus, startedAt, lastRequestAt}
//
// 【聚合语义】totals.cost 为窗口内已定价请求的金额之和；costKnown=false 表示有未定价请求
//   （金额不完整，前端显示 "≥"）。0 单价是合法值（cost=0 且 costKnown=true）。
// 【保留窗口】明细桶保留 30 天（cleanupBuckets 修剪）；lifetime 与 lastProxyAt 不修剪。
// 【自查】周期定时器 unref()：绝不阻止进程退出。
'use strict';

const store = require('./store');
const logger = require('./logger');
const bignum = require('./bignum');

// ---- 常量 ----
const BUCKET_MS = 5 * 60 * 1000;
const RETENTION_MS = 30 * 24 * 3600 * 1000; // 明细数据保留 30 天
const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const PLATFORM_SCOPE = 'p';
const MAX_SERIES_POINTS = 500;

const WINDOWS = {
  '24h': { ms: DAY_MS, gran: HOUR_MS },
  '3d': { ms: 3 * DAY_MS, gran: 3 * HOUR_MS },
  '7d': { ms: 7 * DAY_MS, gran: 6 * HOUR_MS },
  all: { ms: null, gran: DAY_MS },
};
const WINDOW_KEYS = ['24h', '3d', '7d', 'all'];

function envInt(name, fallback, min) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = parseInt(raw, 10);
  if (!Number.isInteger(n) || n < min) return fallback;
  return n;
}

const options = {
  flushIntervalMs: envInt('VEIL_STATS_FLUSH_INTERVAL_MS', 30000, 1),
  flushEveryN: envInt('VEIL_STATS_FLUSH_EVERY_N', 200, 1),
};

// ---- 内存状态 ----
const buckets = new Map();   // scope -> Map<bucketStart, {in,out,cache,cost,costKnown,req}>
const lifetime = new Map();  // scope -> {in,out,cache,cost,costKnown,req}
const lastProxyAt = new Map();
const pricingCache = new Map(); // keyId -> {userId, pricing}

let dirty = false;
let pendingSinceFlush = 0;
let tickTimer = null;
let loadPromise = null;

// ---- 增量脏标记（2.5.9）----
// 旧实现每次 flush 都重写整份统计（线上 4389 个桶 ≈ 40ms 同步事务，每 30s / 每 200 次调用一次）。
// 现在只记录「变过的桶 / 生命周期 / 最近调用时间 / 计数器」，flush 时写一条 UPSERT 事务。
const dirtyBuckets = new Map(); // scope -> Set<bucketStart>
const dirtyLifetime = new Set(); // scope
const dirtyLastProxy = new Set(); // userId
const wipedScopes = new Set(); // scope（Key / 账号被删，明细与生命周期都要清）
const deletedLastProxy = new Set(); // userId
let pendingPruneBefore = 0; // >0 时顺带修剪更早的明细桶
let countersDirty = false;
let hydrating = false; // load() 恢复期间不标脏（否则启动后第一次 flush 会把刚读进来的全写一遍）

function markBucketDirty(scope, bucketStart) {
  let set = dirtyBuckets.get(scope);
  if (set === undefined) {
    set = new Set();
    dirtyBuckets.set(scope, set);
  }
  set.add(bucketStart);
}

function markLifetimeDirty(scope) {
  dirtyLifetime.add(scope);
}

function clearDirty() {
  dirtyBuckets.clear();
  dirtyLifetime.clear();
  dirtyLastProxy.clear();
  wipedScopes.clear();
  deletedLastProxy.clear();
  pendingPruneBefore = 0;
  countersDirty = false;
}

const counters = {
  startedAt: Date.now(),
  requests: '0',
  errors: '0',
  byStatus: {}, // '200' -> '1'
  lastRequestAt: null,
};

// ---- 小工具 ----

// 只增计数一律用十进制字符串保存；非法/负数按 0 处理。
function sanitizeCount(v) {
  return bignum.normalizeInt(v);
}

// 金额同样用十进制字符串（1e-9 精度），避免浮点累计误差与 2^53 溢出。
function sanitizeCost(v) {
  return bignum.normalizeDecimal(v);
}

function emptyTotals() {
  return { in: '0', out: '0', cache: '0', cost: '0', costKnown: true, requests: '0' };
}

// 内部字符串总量 → 对外展示用的数字（超出 2^53 仅影响界面显示，不影响落盘）
function totalsToNumbers(t) {
  return {
    in: bignum.toNumber(t.in),
    out: bignum.toNumber(t.out),
    cache: bignum.toNumber(t.cache),
    cost: bignum.toNumber(t.cost),
    costKnown: t.costKnown !== false,
    requests: bignum.toNumber(t.requests),
  };
}

function addToScope(scope, bucketStart, tin, tout, tcache, cost, costKnown, req) {
  let m = buckets.get(scope);
  if (!m) {
    m = new Map();
    buckets.set(scope, m);
  }
  let e = m.get(bucketStart);
  if (!e) {
    e = { in: '0', out: '0', cache: '0', cost: '0', costKnown: true, req: '0' };
    m.set(bucketStart, e);
  }
  e.in = bignum.addInt(e.in, tin);
  e.out = bignum.addInt(e.out, tout);
  e.cache = bignum.addInt(e.cache, tcache);
  e.cost = bignum.addDecimal(e.cost, cost);
  if (!costKnown) e.costKnown = false;
  e.req = bignum.addInt(e.req, req);

  let life = lifetime.get(scope);
  if (!life) {
    life = emptyTotals();
    lifetime.set(scope, life);
  }
  life.in = bignum.addInt(life.in, tin);
  life.out = bignum.addInt(life.out, tout);
  life.cache = bignum.addInt(life.cache, tcache);
  life.cost = bignum.addDecimal(life.cost, cost);
  if (!costKnown) life.costKnown = false;
  life.requests = bignum.addInt(life.requests, req);

  if (!hydrating) {
    markBucketDirty(scope, bucketStart);
    markLifetimeDirty(scope);
  }
}

// ---- recordUsage：同步、纯内存 ----

// 按某条 Key 的定价表算一次请求的金额；该模型未定价 → null（金额未知）
function costOfKey(keyId, model, tin, tout, tcache) {
  const cached = pricingCache.get(keyId);
  const price = cached && cached.pricing ? cached.pricing[model] : undefined;
  if (!price || !Number.isFinite(Number(price.in)) || !Number.isFinite(Number(price.out))) return null;
  const inPrice = Number(price.in) || 0; // 美元 / 1M tokens
  const outPrice = Number(price.out) || 0;
  const cachePrice = price.cache === undefined || price.cache === null ? inPrice : Number(price.cache) || 0;
  const perRequest = Number(price.perRequest) || 0; // 美元 / 次
  // 单次请求的 token 数很小，这里用 Number 做乘法；累计仍走 bignum 字符串加法
  return sanitizeCost(
    (Number(tin) * inPrice + Number(tout) * outPrice + Number(tcache) * cachePrice) / 1000000 + perRequest
  );
}

// 事件总线按需加载并记住引用：recordUsage 是每请求热路径，以前在函数体里
// require('./events') 两次，等于每请求做两遍模块解析（require 有缓存，但仍有
// Module._load 与路径处理开销）。惰性加载保留，避免与 events ← stats 形成加载环。
let eventsBus = null;
function eventsModule() {
  if (eventsBus === null) {
    try {
      eventsBus = require('./events');
    } catch {
      eventsBus = false;
    }
  }
  return eventsBus || null;
}

// 签名: recordUsage({keyId,userId,model,tokensIn,tokensOut,tokensCache,cost?,latencyMs?,status?,ts?,rollupKeyId?}): void
//   rollupKeyId：把这次用量同时累计到另一条 Key 的 scope（红包授权地址归集到原 Key）。
//   只累加 'k:' 明细桶与生命周期，不动平台/用户 scope 与请求计数器，避免重复计数。
function recordUsage(entry) {
  const o = entry && typeof entry === 'object' ? entry : {};
  const now = Date.now();
  const ts = Number.isFinite(o.ts) && o.ts > 0 ? Math.floor(o.ts) : now;
  const bucketStart = Math.floor(ts / BUCKET_MS) * BUCKET_MS;
  const tin = sanitizeCount(o.tokensIn);
  const tout = sanitizeCount(o.tokensOut);
  const tcache = sanitizeCount(o.tokensCache);
  const keyId = typeof o.keyId === 'string' && o.keyId !== '' ? o.keyId : null;
  const userId = typeof o.userId === 'string' && o.userId !== '' ? o.userId : null;
  const model = typeof o.model === 'string' ? o.model : '';
  const req = '1';

  counters.requests = bignum.addInt(counters.requests, '1');
  counters.lastRequestAt = ts;
  countersDirty = true;
  const status = Number(o.status);
  if (Number.isFinite(status) && status > 0) {
    const key = String(status);
    counters.byStatus[key] = bignum.addInt(counters.byStatus[key] || '0', '1');
    if (status >= 400) counters.errors = bignum.addInt(counters.errors, '1');
  }

  // 计费：显式 cost 优先；否则查定价表。每次请求的 token 数很小，乘法用普通数字即可，
  // 累计到总量时才走九位分块的字符串加法。
  const explicit = Number(o.cost);
  const hasExplicit = o.cost !== undefined && o.cost !== null && Number.isFinite(explicit);
  let cost = '0';
  let costKnown = true;
  if (hasExplicit) {
    cost = sanitizeCost(explicit);
  } else if (keyId !== null) {
    const priced = costOfKey(keyId, model, tin, tout, tcache);
    if (priced !== null) cost = priced;
    else costKnown = false;
  } else {
    costKnown = false;
  }

  addToScope(PLATFORM_SCOPE, bucketStart, tin, tout, tcache, cost, costKnown, req);
  if (userId !== null) {
    addToScope('u:' + userId, bucketStart, tin, tout, tcache, cost, costKnown, req);
    lastProxyAt.set(userId, now);
    dirtyLastProxy.add(userId);
  }
  if (keyId !== null) addToScope('k:' + keyId, bucketStart, tin, tout, tcache, cost, costKnown, req);

  // 落到的不是当前桶（补录历史）：缓存的历史合计作废
  if (bucketStart !== Math.floor(now / BUCKET_MS) * BUCKET_MS) {
    invalidateAgg(PLATFORM_SCOPE);
    if (userId !== null) invalidateAgg('u:' + userId);
    if (keyId !== null) invalidateAgg('k:' + keyId);
  }

  // 用量归集（红包授权地址 → 原 Key）：只累加目标 Key 的 scope，平台/用户/计数器不再加一次。
  // 授权 Key 一般没有自己的定价表，金额按原 Key 的定价现算；仍算不出来就沿用「金额未知」。
  const rollupKeyId = typeof o.rollupKeyId === 'string' && o.rollupKeyId !== '' ? o.rollupKeyId : null;
  if (rollupKeyId !== null && rollupKeyId !== keyId) {
    let rollupCost = cost;
    let rollupKnown = costKnown;
    if (!hasExplicit && !costKnown) {
      const priced = costOfKey(rollupKeyId, model, tin, tout, tcache);
      if (priced !== null) {
        rollupCost = priced;
        rollupKnown = true;
      }
    }
    addToScope('k:' + rollupKeyId, bucketStart, tin, tout, tcache, rollupCost, rollupKnown, req);
  }

  dirty = true;
  pendingSinceFlush += 1;
  if (pendingSinceFlush >= Math.max(1, Number(options.flushEveryN) || 200)) {
    void flush().catch(() => {});
  }
  // 用量变化 → 通知持有者的 SSE 连接（节流在 lib/events 里做；无人订阅时是一次 Map 查询）
  const bus = eventsModule();
  if (bus !== null) {
    if (userId !== null) {
      try {
        bus.publishUsageAndAdmin(userId, 'stats');
      } catch {
        /* 推送失败不影响记账 */
      }
    }
    // 平台统计（首页那张卡）也是同一份数据：给匿名公开流一条节流后的信号
    try {
      bus.publishPublic('stats');
    } catch {
      /* ignore */
    }
  }
}

// ---- flush / load ----

function serializeState() {
  const bucketsOut = {};
  for (const [scope, m] of buckets) {
    const inner = {};
    for (const [start, e] of m) {
      inner[String(start)] = { in: e.in, out: e.out, cache: e.cache, cost: e.cost, costKnown: e.costKnown, req: e.req };
    }
    bucketsOut[scope] = inner;
  }
  const lifeOut = {};
  for (const [scope, v] of lifetime) lifeOut[scope] = v;
  const lpa = {};
  for (const [uid, ts] of lastProxyAt) lpa[uid] = ts;
  return {
    version: 2,
    buckets: bucketsOut,
    lifetime: lifeOut,
    lastProxyAt: lpa,
    counters: { startedAt: counters.startedAt, requests: counters.requests, errors: counters.errors, byStatus: counters.byStatus },
  };
}

// 整份快照（flush 已改为增量；这里保留给排障/整份重写场景，见 flushAllState）
async function flushAllState() {
  clearDirty();
  dirty = false;
  pendingSinceFlush = 0;
  await store.write('stats', serializeState());
}

// 把脏标记拼成落盘增量（值取内存最新值；失败重标时只重标键，值下次重新读）
function buildDelta() {
  const bucketRows = [];
  for (const [scope, set] of dirtyBuckets) {
    const m = buckets.get(scope);
    if (!m) continue; // scope 已被清空（purge / 修剪）
    for (const start of set) {
      const e = m.get(start);
      if (e) bucketRows.push([scope, start, e]);
    }
  }
  const lifeRows = [];
  for (const scope of dirtyLifetime) {
    const e = lifetime.get(scope);
    if (e) lifeRows.push([scope, e]);
  }
  const proxyRows = [];
  for (const userId of dirtyLastProxy) {
    const ts = lastProxyAt.get(userId);
    if (typeof ts === 'number' && ts > 0) proxyRows.push([userId, ts]);
  }
  const proxyDeletes = [];
  for (const userId of deletedLastProxy) {
    if (!lastProxyAt.has(userId)) proxyDeletes.push(userId);
  }
  const wipe = [];
  for (const scope of wipedScopes) {
    if (!buckets.has(scope) && !lifetime.has(scope)) wipe.push(scope);
  }
  const countersDelta = countersDirty
    ? { startedAt: counters.startedAt, requests: counters.requests, errors: counters.errors, byStatus: counters.byStatus }
    : null;
  if (
    bucketRows.length === 0 && lifeRows.length === 0 && proxyRows.length === 0 &&
    proxyDeletes.length === 0 && wipe.length === 0 && pendingPruneBefore === 0 && countersDelta === null
  ) {
    return null;
  }
  return {
    buckets: bucketRows,
    lifetime: lifeRows,
    lastProxyAt: proxyRows,
    deleteLastProxy: proxyDeletes,
    wipeScopes: wipe,
    pruneBefore: pendingPruneBefore > 0 ? pendingPruneBefore : null,
    counters: countersDelta,
  };
}

// 签名: flush(): Promise<void> —— 只写自上次以来变化的部分（见 buildDelta）
async function flush() {
  const delta = buildDelta();
  pendingSinceFlush = 0;
  dirty = false;
  clearDirty();
  if (delta === null) return;
  try {
    await store.applyStats(delta);
  } catch (err) {
    // 失败回滚脏标记：值仍在内存里，下一次 flush 会重新读取并写一次
    for (const [scope, start] of delta.buckets.map((r) => [r[0], r[1]])) markBucketDirty(scope, start);
    for (const row of delta.lifetime) markLifetimeDirty(row[0]);
    for (const row of delta.lastProxyAt) dirtyLastProxy.add(row[0]);
    for (const userId of delta.deleteLastProxy) deletedLastProxy.add(userId);
    for (const scope of delta.wipeScopes) wipedScopes.add(scope);
    if (delta.pruneBefore !== null && delta.pruneBefore > pendingPruneBefore) pendingPruneBefore = delta.pruneBefore;
    if (delta.counters !== null) countersDirty = true;
    dirty = true;
    logger.warn('stats_flush_failed', { message: err && err.message });
    throw err;
  }
}

// 签名: load(): Promise<void> —— 幂等
function load() {
  if (loadPromise) return loadPromise;
  loadPromise = doLoad();
  return loadPromise;
}

async function doLoad() {
  try {
    const raw = await store.read('stats');
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.buckets && typeof raw.buckets === 'object') {
      const hasLifetime = raw.lifetime && typeof raw.lifetime === 'object' && !Array.isArray(raw.lifetime);
      let scopeCount = 0;
      // 恢复期间不标脏：刚读进来的数据没必要原样再写一遍
      hydrating = true;
      try {
        for (const scope of Object.keys(raw.buckets)) {
          const inner = raw.buckets[scope];
          if (!inner || typeof inner !== 'object' || Array.isArray(inner)) continue;
          scopeCount += 1;
          for (const startKey of Object.keys(inner)) {
            const start = Number(startKey);
            if (!Number.isFinite(start) || start < 0 || start !== Math.floor(start)) continue;
            const e = inner[startKey];
            if (!e || typeof e !== 'object') continue;
            const costKnown = e.costKnown === undefined ? e.cost !== null : e.costKnown !== false;
            addToScope(
              String(scope),
              start,
              sanitizeCount(e.in),
              sanitizeCount(e.out),
              sanitizeCount(e.cache),
              sanitizeCost(e.cost),
              costKnown,
              sanitizeCount(e.req)
            );
          }
        }
      } finally {
        hydrating = false;
      }
      // v2 有独立 lifetime：以文件为准（覆盖 v1 迁移时由桶累加得到的值）
      if (hasLifetime) {
        lifetime.clear();
        for (const scope of Object.keys(raw.lifetime)) {
          const v = raw.lifetime[scope];
          if (!v || typeof v !== 'object') continue;
          lifetime.set(String(scope), {
            in: sanitizeCount(v.in),
            out: sanitizeCount(v.out),
            cache: sanitizeCount(v.cache),
            cost: sanitizeCost(v.cost),
            costKnown: v.costKnown !== false,
            requests: sanitizeCount(v.requests !== undefined ? v.requests : v.req),
          });
        }
      }
      if (raw.lastProxyAt && typeof raw.lastProxyAt === 'object' && !Array.isArray(raw.lastProxyAt)) {
        for (const uid of Object.keys(raw.lastProxyAt)) {
          const ts = Number(raw.lastProxyAt[uid]);
          if (!Number.isFinite(ts) || ts <= 0) continue;
          const prev = lastProxyAt.get(uid);
          if (prev === undefined || ts > prev) lastProxyAt.set(uid, ts);
        }
      }
      if (raw.counters && typeof raw.counters === 'object') {
        counters.requests = sanitizeCount(raw.counters.requests);
        counters.errors = sanitizeCount(raw.counters.errors);
        if (raw.counters.byStatus && typeof raw.counters.byStatus === 'object') {
          const byStatus = {};
          for (const code of Object.keys(raw.counters.byStatus)) {
            byStatus[code] = sanitizeCount(raw.counters.byStatus[code]);
          }
          counters.byStatus = byStatus;
        }
      }
      try {
        cleanupBuckets();
      } catch {
        /* 修剪失败不阻断恢复 */
      }
      logger.info('stats_loaded', { scopes: scopeCount, lifetimeScopes: lifetime.size });
    }
    try {
      await refreshKeyPricing();
    } catch {
      /* 定价缓存失败不影响桶恢复 */
    }
  } catch (err) {
    logger.warn('stats_load_failed', { message: err && err.message });
  }
}

// ---- 查询 ----

function resolveWindow(w) {
  const def = typeof w === 'string' ? WINDOWS[w] : undefined;
  if (!def) {
    const err = new Error('invalid_window');
    err.code = 400;
    throw err;
  }
  return def;
}

function scopeLifetime(scopeKey) {
  const v = scopeKey === null ? null : lifetime.get(scopeKey);
  return v
    ? { in: v.in, out: v.out, cache: v.cache, cost: v.cost, costKnown: v.costKnown, requests: v.requests }
    : emptyTotals();
}

// ---- 窗口聚合缓存（2.5.9）----
// aggregate() 每次都要遍历窗口内所有 5 分钟桶做九位分块加法：平台 scope 在 30 天保留期到顶时
// 是 8640 个桶 × 4 个窗口 ≈ 3.5 万次字符串加法 —— 一次 dashboard 轮询就能把事件循环按住几十毫秒。
// 历史桶不可变（只会往当前 5 分钟桶里加），所以把「除当前桶以外的槽位与合计」缓存下来，
// 按当前桶下标失效（每 5 分钟一次），之后每次取值只需要把当前桶加进去。
const aggCache = new Map(); // `${scope}\u0000${window}` -> {bi, slots, totals}
const AGG_CACHE_MAX = 256;

function addEntry(dst, e) {
  dst.in = bignum.addInt(dst.in, e.in);
  dst.out = bignum.addInt(dst.out, e.out);
  dst.cache = bignum.addInt(dst.cache, e.cache);
  dst.cost = bignum.addDecimal(dst.cost, e.cost);
  dst.requests = bignum.addInt(dst.requests, e.req);
  if (e.costKnown === false) dst.costKnown = false;
}

// 计算「不含当前 5 分钟桶」的槽位与合计（每个 scope/窗口/桶下标只算一次）
function computeClosed(scopeKey, w, openStart, now) {
  const slots = new Map();
  const totals = emptyTotals();
  const m = scopeKey === null ? null : buckets.get(scopeKey);
  const rangeStart = w.ms === null ? null : now - w.ms;
  if (m) {
    for (const [bucketStart, e] of m) {
      if (rangeStart !== null && bucketStart < rangeStart) continue;
      if (bucketStart === openStart) continue;
      const slotStart = Math.floor(bucketStart / w.gran) * w.gran;
      let slot = slots.get(slotStart);
      if (!slot) {
        slot = emptyTotals();
        slots.set(slotStart, slot);
      }
      addEntry(slot, e);
      addEntry(totals, e);
    }
  }
  return { slots, totals };
}

// 取「除当前桶以外」的缓存视图（当前桶的增量由调用方补上，见 aggregate/totalsOf）
function closedView(scopeKey, window, w, now) {
  const openStart = Math.floor(now / BUCKET_MS) * BUCKET_MS;
  const cacheKey = String(scopeKey === null ? '' : scopeKey) + '\u0000' + window;
  let hit = aggCache.get(cacheKey);
  if (!hit || hit.bi !== openStart) {
    const closed = computeClosed(scopeKey, w, openStart, now);
    hit = { bi: openStart, slots: closed.slots, totals: closed.totals };
    if (aggCache.size >= AGG_CACHE_MAX) aggCache.clear();
    aggCache.set(cacheKey, hit);
  }
  return hit;
}

function cloneTotals(t) {
  return { in: t.in, out: t.out, cache: t.cache, cost: t.cost, costKnown: t.costKnown, requests: t.requests };
}

// 往「不是当前 5 分钟桶」的桶里写（历史补录 / 时钟回拨）时，缓存里的历史合计就过期了：
// 精确删掉这个 scope 的各级窗口缓存，别等下一个桶边界。
function invalidateAgg(scope) {
  if (aggCache.size === 0) return;
  for (const w of WINDOW_KEYS) aggCache.delete(scope + '\u0000' + w);
}

function currentBucket(scopeKey, openStart) {
  const m = scopeKey === null ? null : buckets.get(scopeKey);
  return m ? m.get(openStart) : undefined;
}

// 单 scope 某窗口的合计（O(1)；dashboard / 管理页用这个，不需要曲线）
function totalsOf(scopeKey, window) {
  const w = resolveWindow(window);
  const now = Date.now();
  const openStart = Math.floor(now / BUCKET_MS) * BUCKET_MS;
  const hit = closedView(scopeKey, window, w, now);
  // 'all' 窗口总量取生命周期，不随保留窗口缩水；lifetime 已含当前桶，不能再加一次
  const totals = w.ms === null ? scopeLifetime(scopeKey) : cloneTotals(hit.totals);
  if (w.ms !== null) {
    const open = currentBucket(scopeKey, openStart);
    if (open) addEntry(totals, open);
  }
  return totals;
}

// 聚合单 scope → {totals, series}
function aggregate(scopeKey, window) {
  const w = resolveWindow(window);
  const now = Date.now();
  const gran = w.gran;

  // 缓存里存的是「不含当前桶」的槽位：这里浅拷贝后只把当前桶加进它自己的槽
  const hit = closedView(scopeKey, window, w, now);
  const slotMap = new Map(hit.slots);
  const totals = w.ms === null ? scopeLifetime(scopeKey) : cloneTotals(hit.totals);
  const open = currentBucket(scopeKey, hit.bi);
  if (open) {
    const slotStart = Math.floor(hit.bi / gran) * gran;
    let slot = slotMap.get(slotStart);
    if (!slot) {
      slot = emptyTotals();
      slotMap.set(slotStart, slot);
    }
    addEntry(slot, open);
    if (w.ms !== null) addEntry(totals, open);
  }

  let firstSlot = null;
  let lastSlot = null;
  if (w.ms === null) {
    if (slotMap.size > 0) {
      let oldest = Infinity;
      for (const s of slotMap.keys()) if (s < oldest) oldest = s;
      const retentionStart = Math.floor((now - RETENTION_MS) / gran) * gran;
      firstSlot = Math.max(Math.floor(oldest / gran) * gran, retentionStart);
      lastSlot = Math.floor(now / gran) * gran;
    }
  } else {
    firstSlot = Math.floor((now - w.ms) / gran) * gran;
    lastSlot = Math.floor(now / gran) * gran;
  }
  const series = [];
  if (firstSlot !== null && lastSlot !== null && firstSlot <= lastSlot) {
    for (let t = firstSlot, guard = 0; t <= lastSlot && guard < MAX_SERIES_POINTS; t += gran, guard += 1) {
      const s = slotMap.get(t);
      series.push(
        s
          ? {
              t,
              in: bignum.toNumber(s.in),
              out: bignum.toNumber(s.out),
              cache: bignum.toNumber(s.cache),
              cost: bignum.toNumber(s.cost),
              costKnown: s.costKnown,
              requests: bignum.toNumber(s.requests),
            }
          : { t, in: 0, out: 0, cache: 0, cost: 0, costKnown: true, requests: 0 }
      );
    }
  }
  return {
    window: typeof window === 'string' ? window : '24h',
    totals: totalsToNumbers(totals),
    series,
  };
}

function scopeOfUser(userId) {
  return typeof userId === 'string' && userId !== '' ? 'u:' + userId : null;
}
function scopeOfKey(keyId) {
  return typeof keyId === 'string' && keyId !== '' ? 'k:' + keyId : null;
}

function getUserStats(userId, window) {
  return aggregate(scopeOfUser(userId), window);
}
function getKeyStats(keyId, window) {
  return aggregate(scopeOfKey(keyId), window);
}
function getPlatformStats(window) {
  return aggregate(PLATFORM_SCOPE, window);
}

// 只取合计（不算曲线）：O(1)，管理页 / dashboard 汇总走这里
function getUserTotals(userId, window) {
  return totalsToNumbers(totalsOf(scopeOfUser(userId), window));
}
function getKeyTotals(keyId, window) {
  return totalsToNumbers(totalsOf(scopeOfKey(keyId), window));
}
function getPlatformTotals(window) {
  return totalsToNumbers(totalsOf(PLATFORM_SCOPE, window));
}

// 签名: getOverview(userId, keyIds) —— 一次返回 dashboard 所需全部窗口数据
function getOverview(userId, keyIds) {
  const keys = {};
  const list = Array.isArray(keyIds) ? keyIds : [];
  for (const wid of list) {
    if (typeof wid !== 'string' || wid === '') continue;
    const entry = {};
    for (const w of WINDOW_KEYS) entry[w] = totalsToNumbers(totalsOf(scopeOfKey(wid), w));
    keys[wid] = entry;
  }
  const me = {};
  for (const w of WINDOW_KEYS) me[w] = totalsToNumbers(totalsOf(scopeOfUser(userId), w));
  const platform = {};
  for (const w of WINDOW_KEYS) platform[w] = totalsToNumbers(totalsOf(PLATFORM_SCOPE, w));
  return { me, keys, platform, windows: WINDOW_KEYS };
}

// 生命周期单 scope 原始视图（字符串；配额判定用，避免精度丢失）
function getKeyLifetimeRaw(keyId) {
  const life = scopeLifetime(scopeOfKey(keyId));
  return {
    in: life.in,
    out: life.out,
    cache: life.cache,
    cost: life.cost,
    costKnown: life.costKnown,
    requests: life.requests,
    tokens: bignum.addIntAll([life.in, life.out, life.cache]),
  };
}

// 生命周期单 scope 展示视图（数字；超出 2^53 只会影响显示精度）
function getKeyLifetime(keyId) {
  const raw = getKeyLifetimeRaw(keyId);
  return {
    in: bignum.toNumber(raw.in),
    out: bignum.toNumber(raw.out),
    cache: bignum.toNumber(raw.cache),
    cost: bignum.toNumber(raw.cost),
    costKnown: raw.costKnown,
    requests: bignum.toNumber(raw.requests),
    tokens: bignum.toNumber(raw.tokens),
  };
}
function getUserLifetime(userId) {
  return totalsToNumbers(scopeLifetime(scopeOfUser(userId)));
}
function getPlatformLifetime() {
  return totalsToNumbers(scopeLifetime(PLATFORM_SCOPE));
}

// 签名: resetKeyLifetime(keyId) —— 清零某个 Key 的累计用量（总量限额重置）。
// 只清 lifetime（配额依据），5 分钟明细桶保留，历史曲线不受影响。
async function resetKeyLifetime(keyId) {
  const scope = scopeOfKey(keyId);
  if (!scope) return false;
  lifetime.set(scope, emptyTotals());
  markLifetimeDirty(scope);
  dirty = true;
  try {
    await flush();
  } catch {
    /* 落盘失败时内存已清零，下一次周期 flush 会补上 */
  }
  return true;
}

// ---- 清除 / 修剪 ----

async function purgeKey(keyId) {
  if (typeof keyId !== 'string' || keyId === '') return;
  buckets.delete('k:' + keyId);
  lifetime.delete('k:' + keyId);
  wipedScopes.add('k:' + keyId);
  dirtyBuckets.delete('k:' + keyId);
  dirtyLifetime.delete('k:' + keyId);
  aggCache.clear();
  dirty = true;
  void flush().catch(() => {});
}

async function purgeUser(userId) {
  if (typeof userId !== 'string' || userId === '') return;
  buckets.delete('u:' + userId);
  lifetime.delete('u:' + userId);
  wipedScopes.add('u:' + userId);
  dirtyBuckets.delete('u:' + userId);
  dirtyLifetime.delete('u:' + userId);
  for (const [cachedId, cached] of pricingCache) {
    if (cached && cached.userId === userId) {
      buckets.delete('k:' + cachedId);
      lifetime.delete('k:' + cachedId);
      wipedScopes.add('k:' + cachedId);
      dirtyBuckets.delete('k:' + cachedId);
      dirtyLifetime.delete('k:' + cachedId);
    }
  }
  lastProxyAt.delete(userId);
  dirtyLastProxy.delete(userId);
  deletedLastProxy.add(userId);
  aggCache.clear(); // 聚合缓存里可能还有这个账号/其 Key 的槽位
  dirty = true;
  void flush().catch(() => {});
}

function cleanupBuckets() {
  const cutoff = Date.now() - RETENTION_MS;
  let removed = 0;
  for (const [scope, m] of buckets) {
    for (const start of Array.from(m.keys())) {
      if (start < cutoff) {
        m.delete(start);
        const set = dirtyBuckets.get(scope);
        if (set) set.delete(start); // 已从内存删掉，不必再写这一桶
        removed += 1;
      }
    }
    if (m.size === 0) buckets.delete(scope);
  }
  if (removed > 0) {
    // 一条 DELETE 清掉保留窗口之前的明细桶，比逐桶删除便宜
    pendingPruneBefore = cutoff;
    aggCache.clear(); // 缓存里可能还留着被剪掉的槽位
    dirty = true;
  }
  return removed;
}

// ---- 定价缓存 ----

// 签名: refreshKeyPricing(): Promise<number>
// Key 未变化时（store 签名相同）直接复用现有定价缓存，避免 30s 周期全量重读+JSON.parse 整张表。
let pricingSig = null;
async function refreshKeyPricing() {
  let sig = null;
  try {
    sig = await store.signature('keys');
  } catch {
    return pricingCache.size;
  }
  if (pricingSig !== null && sig === pricingSig) return pricingCache.size;
  let raw = null;
  try {
    raw = await store.read('keys');
  } catch (err) {
    logger.warn('stats_pricing_read_failed', { message: err && err.message });
    return pricingCache.size;
  }
  let list = null;
  if (Array.isArray(raw)) list = raw;
  else if (raw && typeof raw === 'object' && Array.isArray(raw.keys)) list = raw.keys;
  if (list === null) {
    logger.warn('stats_keys_store_unknown_shape', {});
    return pricingCache.size;
  }
  const next = new Map();
  for (const k of list) {
    if (!k || typeof k !== 'object' || typeof k.id !== 'string' || k.id === '') continue;
    const pricing =
      k.modelPricing && typeof k.modelPricing === 'object' && !Array.isArray(k.modelPricing) ? k.modelPricing : {};
    next.set(k.id, { userId: typeof k.userId === 'string' && k.userId !== '' ? k.userId : null, pricing });
  }
  pricingCache.clear();
  for (const [id, v] of next) pricingCache.set(id, v);
  pricingSig = sig;
  return pricingCache.size;
}

function getLastProxyAt(userId) {
  if (typeof userId !== 'string') return null;
  const ts = lastProxyAt.get(userId);
  return typeof ts === 'number' && Number.isFinite(ts) ? ts : null;
}

function getCounters() {
  const byStatus = {};
  for (const code of Object.keys(counters.byStatus)) byStatus[code] = bignum.toNumber(counters.byStatus[code]);
  return {
    startedAt: counters.startedAt,
    requests: bignum.toNumber(counters.requests),
    errors: bignum.toNumber(counters.errors),
    byStatus,
    lastRequestAt: counters.lastRequestAt,
  };
}

// ---- 周期定时器 ----

function scheduleTick() {
  if (tickTimer !== null) return;
  const interval = Math.max(1, Number(options.flushIntervalMs) || 30000);
  tickTimer = setTimeout(onTick, interval);
  if (typeof tickTimer.unref === 'function') tickTimer.unref();
}

function onTick() {
  tickTimer = null;
  try {
    cleanupBuckets();
  } catch {
    /* 修剪失败不影响 flush */
  }
  void refreshKeyPricing().catch(() => {});
  if (dirty || pendingSinceFlush > 0) void flush().catch(() => {});
  scheduleTick();
}

function start() {
  scheduleTick();
}

function stop() {
  if (tickTimer !== null) {
    clearTimeout(tickTimer);
    tickTimer = null;
  }
}

// ---- 模块初始化：require 即自动恢复 + 启动定时器 ----
void load().catch(() => {});
scheduleTick();

module.exports = {
  recordUsage,
  flush,
  flushAllState,
  load,
  getUserStats,
  getKeyStats,
  getPlatformStats,
  getUserTotals,
  getKeyTotals,
  getPlatformTotals,
  getOverview,
  getKeyLifetime,
  getKeyLifetimeRaw,
  getUserLifetime,
  getPlatformLifetime,
  resetKeyLifetime,
  purgeKey,
  purgeUser,
  cleanupBuckets,
  refreshKeyPricing,
  getLastProxyAt,
  getCounters,
  options,
  start,
  stop,
  WINDOW_KEYS,
};
