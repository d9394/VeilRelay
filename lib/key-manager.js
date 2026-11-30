// VeilRelay · lib/key-manager.js —— Key 生命周期管理（创建 / 解析 / 刷新 / 模型同步 / 定价 /
// 限额 / 过期清理 / 属主清除；零 npm 依赖）。
//
// 导出：
//   assertSafeUrl(url) : Promise<boolean>          SSRF 防护（IP 字面量直接判段；域名走 DNS 任一命中即拒）
//   createKey({user,slug,baseUrl,originalKey,protocolFormat,ttlHours|ttl,ipLimit?,keyLimit?,totalLimit?,note?})
//   resolveKeyByPath(username, slug) : Promise<record|null>   热路径：内存索引 + 派生密钥缓存
//   resolveKeyAnyByPath(username, slug) : Promise<record|null> 同上但不过滤过期（只读查询用）
//   findOwnKeyBySlug(userId, slug) : Promise<record|null>     只在调用者自己的 Key 里按 slug 找
//   listKeysByUser(userId) : Promise<record[]>                安全排序后的原始记录（server 侧做脱敏）
//   countKeysByUser() : Promise<Object<string, number>>       按用户统计 Key 数量（一次扫描）
//   getKeyById(keyId) : Promise<record|null>
//   countKeys() : Promise<{total, permanent, expired}>
//   revealKey({user,keyId,slug}) : Promise<{baseUrl,protocolFormat,relayPath}>   凭 slug 取回上游地址
//   previewSlug(user, keyId, slug) : Promise<{matches}>
//   deleteKey(callerUser, keyId) : Promise<{removed}>
//   refreshKey({user,keyId,slug,ttlHours|ttl}) : Promise<record>
//   updateLimits({user,keyId,slug,ipLimit?,keyLimit?,totalLimit?,note?}) : Promise<record>
//   syncModels({user,keyId,slug}) : Promise<string[]>
//   setPricing({user,keyId,slug,pricing}) : Promise<record>
//   cleanupExpired() : Promise<number>
//   downgradePermanentKeysOfUser(userId, ttlHours=168) : Promise<number>
//   purgeUserKeys(userId) : Promise<number>
//   getQuotaState(record) : {maxTokens,maxCost,usedTokens,usedCost,blocked,reason}
//
// 【落盘形态】data/keys.json 为数组，元素：
//   {
//     id: 'key-<16hex>', userId, username,
//     slugHash,                 // sha256(slug + pepper) —— 绝不存 slug 明文
//     encKey, encBaseUrl,       // {salt,iv,ct,tag} —— 绝不存原始 Key / baseUrl 明文
//     protocolFormat: 'openai'|'anthropic'|'gemini',
//     expiresAt: ISO|null,      // null = 永久（仅 admin/root）
//     createdAt, lastRefreshedAt,
//     ipLimit:  {rpm, tpm},     // 按客户端 IP 限流（0 = 不限）
//     keyLimit: {rpm, tpm},     // 整个 Key 维度限流（0 = 不限）
//     totalLimit: {maxTokens, maxCost},   // 生命周期总量（0 = 不限）
//     modelPricing: {modelId:{in,out}},
//     models: ['…'], note: '',
//     totalUsage: {in,out,cache,cost,costKnown,requests},   // 仅作展示缓存，权威总量在 lib/stats
//   }
//
// 【威胁模型】落盘只有密文与 slugHash：无 slug 明文、无 baseUrl 明文、无原始 Key 明文。
// 【错误约定】业务失败抛 Error 且 err.code = HTTP 状态码（400/403/404/409/500/502）。
// 【并发模型】进程内互斥链 withKeyLock 串行化 keys.json 读-改-写关键段（跨进程无保护）。
'use strict';

const dns = require('dns');
const crypto = require('crypto');
const store = require('./store');
const logger = require('./logger');
const cryptoUtil = require('./crypto-util');
const bignum = require('./bignum');

// ---- 常量 ----
const SLUG_TTL_MIN_HOURS = 1;
const SLUG_TTL_MAX_HOURS = 168; // 7 天硬上限（省储存）
const USERNAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const URL_MAX_LENGTH = 2048;
const SYNC_MODELS_TIMEOUT_MS = 10000;
const DEFAULT_IP_RPM = 60;
const DEFAULT_IP_TPM = 200000;
const DEFAULT_KEY_RPM = 600;
const DEFAULT_KEY_TPM = 2000000;
const DEFAULT_MAX_TOKENS = 5000000; // 默认总额度 5M tokens（0 = 不限）
const DEFAULT_MAX_COST = 50;        // 默认总额度 $50（0 = 不限）
const DEFAULT_MAX_REQUESTS = 0;     // 默认不限调用次数（0 = 不限）
const PROTOCOLS = ['openai', 'anthropic', 'gemini', 'responses'];
const DNS_CACHE_TTL_MS = 60000;
const DNS_CACHE_MAX = 512;
// VEIL_ALLOW_PRIVATE=1 时放行回环/私有地址（自建上游在 LAN 里时很有用）
const ALLOW_PRIVATE = process.env.VEIL_ALLOW_PRIVATE === '1' || process.env.VEIL_ALLOW_PRIVATE === 'true';

// ---- 小工具 ----

function httpError(status, message) {
  const err = new Error(message);
  err.code = status;
  return err;
}

function randomId(prefix) {
  return prefix + '-' + crypto.randomBytes(8).toString('hex');
}

let keyChain = Promise.resolve();
function withKeyLock(fn) {
  const run = keyChain.then(fn, fn);
  keyChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function normalizeKeyList(raw) {
  if (Array.isArray(raw)) return raw.filter((x) => x && typeof x === 'object' && !Array.isArray(x));
  if (raw && typeof raw === 'object') {
    if (Array.isArray(raw.keys)) return raw.keys.filter((x) => x && typeof x === 'object');
    if (Object.keys(raw).length > 0) return null; // 未知非空形态 → 视作损坏库，绝不覆盖写
  }
  return [];
}

// ---- 内存索引（按 store 签名失效） ----
// byUser：userId -> 记录数组（保持 list 顺序，避免 listKeysByUser 每次过滤整表）。
let idx = { sig: null, list: [], corrupt: false, byId: new Map(), byPath: new Map(), byUser: new Map() };

function emptyIndex(sig, corrupt) {
  return {
    sig: sig === undefined ? null : sig,
    list: [],
    corrupt: corrupt === true,
    byId: new Map(),
    byPath: new Map(),
    byUser: new Map(),
  };
}

async function getIndex() {
  const sig = await store.signature('keys');
  if (idx.sig === sig) return idx;
  const list = normalizeKeyList(await store.read('keys'));
  if (list === null) {
    idx = emptyIndex(sig, true);
    return idx;
  }
  idx = buildIndex(sig, list);
  return idx;
}

function buildIndex(sig, list) {
  const byId = new Map();
  const byPath = new Map();
  const byUser = new Map();
  for (const k of list) {
    if (!k || typeof k !== 'object') continue;
    if (typeof k.id === 'string') byId.set(k.id, k);
    if (typeof k.username === 'string' && typeof k.slugHash === 'string') {
      byPath.set(k.username + '\u0000' + k.slugHash, k);
    }
    if (typeof k.userId === 'string' && k.userId !== '') {
      const bucket = byUser.get(k.userId);
      if (bucket) bucket.push(k);
      else byUser.set(k.userId, [k]);
    }
  }
  return { sig, list, corrupt: false, byId, byPath, byUser };
}

function invalidateIndex() {
  idx = emptyIndex();
}

// 写 Key 表：只写真正变化的行（行为约定：记录对象是不可变的，改动一定产生新对象），
// 写完直接用新 list 重建内存索引 —— 旧实现每次都 DELETE + 重插整表，然后下一次读取
// 再把整表读回来并 JSON.parse 一遍（42 条 Key 时约 2ms/次改限额，Key 越多越慢）。
async function commitKeys(list) {
  const next = Array.isArray(list) ? list : [];
  const prev = idx.sig !== null && !idx.corrupt ? idx.byId : null;
  if (prev === null) {
    await store.write('keys', next);
    invalidateIndex();
    return;
  }
  const upserts = [];
  const nextIds = new Set();
  for (const k of next) {
    if (!k || typeof k !== 'object' || typeof k.id !== 'string') continue;
    nextIds.add(k.id);
    if (prev.get(k.id) !== k) upserts.push(k); // 同一对象引用 = 这一行没改
  }
  const deletes = [];
  for (const id of prev.keys()) {
    if (!nextIds.has(id)) deletes.push(id);
  }
  if (upserts.length > 0) await store.upsertKeys(upserts);
  if (deletes.length > 0) await store.deleteKeys(deletes);
  idx = buildIndex(await store.signature('keys'), next);
}

// ---- assertSafeUrl：IP 段判定 ----

function parseIPv4(host) {
  if (typeof host !== 'string') return null;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  let value = 0;
  for (let i = 1; i <= 4; i++) {
    const part = Number(m[i]);
    if (part > 255) return null;
    value = value * 256 + part;
  }
  return value >>> 0;
}

function isForbiddenIPv4(value) {
  if ((((value >>> 0) & 0xff000000) >>> 0) === 0x7f000000) return true; // 127/8 loopback
  if ((((value >>> 0) & 0xff000000) >>> 0) === 0x0a000000) return true; // 10/8
  if ((((value >>> 0) & 0xfff00000) >>> 0) === 0xac100000) return true; // 172.16/12
  if ((((value >>> 0) & 0xffff0000) >>> 0) === 0xc0a80000) return true; // 192.168/16
  if ((((value >>> 0) & 0xffff0000) >>> 0) === 0xa9fe0000) return true; // 169.254/16
  if ((((value >>> 0) & 0xff000000) >>> 0) === 0x00000000) return true; // 0.0.0.0/8
  if ((((value >>> 0) & 0xffc00000) >>> 0) === 0x64400000) return true; // 100.64/10 CGNAT
  return false;
}

function isForbiddenIPv6(addr) {
  if (addr === '::1' || addr === '::') return true;
  if (addr.startsWith('::ffff:')) {
    const tail = addr.slice(7);
    const v4 = parseIPv4(tail);
    if (v4 !== null) return isForbiddenIPv4(v4);
    const hexPair = /^([0-9a-f]{1,4})(?::([0-9a-f]{1,4}))?$/.exec(tail);
    if (hexPair) {
      const hi = parseInt(hexPair[1], 16);
      const lo = hexPair[2] !== undefined ? parseInt(hexPair[2], 16) : 0;
      return isForbiddenIPv4((((hi << 16) >>> 0) | (lo >>> 0)) >>> 0);
    }
  }
  const head = addr.split(':')[0];
  if (/^[0-9a-f]{1,4}$/.test(head)) {
    const h = parseInt(head, 16);
    if ((h & 0xfe00) === 0xfc00) return true; // fc00::/7
    if ((h & 0xffc0) === 0xfe80) return true; // fe80::/10
  }
  return false;
}

// 签名: assertSafeUrl(url: string): Promise<boolean>
// http(s) only；IP 字面量直接判段；主机名走 DNS（带 60s 结果缓存），任一地址命中禁用段 → false；
// localhost（含 *.localhost）→ false；解析失败 → false（fail-closed）。
// 测试可用 setAssertSafeUrlForTest(fn) 注入（传入非函数即恢复真实实现）。
let safeUrlOverride = null;
function setAssertSafeUrlForTest(fn) {
  safeUrlOverride = typeof fn === 'function' ? fn : null;
}

async function assertSafeUrl(url) {
  if (safeUrlOverride !== null) {
    try {
      return Boolean(await safeUrlOverride(url));
    } catch {
      return false;
    }
  }
  return assertSafeUrlReal(url);
}

async function assertSafeUrlReal(url) {
  try {
    if (typeof url !== 'string' || url.length === 0 || url.length > URL_MAX_LENGTH) return false;
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    let host = parsed.hostname.toLowerCase();
    if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
    if (host === '') return false;
    if (ALLOW_PRIVATE) return true; // 显式放行：只要协议与主机名合法就通过
    if (host === 'localhost' || host.endsWith('.localhost')) return false;
    const v4 = parseIPv4(host);
    if (v4 !== null) return !isForbiddenIPv4(v4);
    if (host.indexOf(':') !== -1) return !isForbiddenIPv6(host);

    const cached = dnsCache.get(host);
    if (cached && cached.exp > Date.now()) return cached.ok;

    let results;
    try {
      results = await dns.promises.lookup(host, { all: true });
    } catch {
      setDnsCache(host, false);
      return false; // DNS 失败无法证明安全 → fail-closed
    }
    let ok = Array.isArray(results) && results.length > 0;
    if (ok) {
      for (const r of results) {
        const address = String((r && r.address) || '').toLowerCase();
        if (address === '') {
          ok = false;
          break;
        }
        const a4 = parseIPv4(address);
        if (a4 !== null ? isForbiddenIPv4(a4) : isForbiddenIPv6(address)) {
          ok = false;
          break;
        }
      }
    }
    setDnsCache(host, ok);
    return ok;
  } catch {
    return false;
  }
}

const dnsCache = new Map(); // host -> {ok, exp}
function setDnsCache(host, ok) {
  if (dnsCache.size >= DNS_CACHE_MAX) dnsCache.clear();
  dnsCache.set(host, { ok, exp: Date.now() + DNS_CACHE_TTL_MS });
}

// ---- 限额归一化 ----

// 0 / null / undefined → 不限（0）；正整数原样；其它 → null（→400）
function coerceRateInt(v, fallback) {
  if (v === undefined || v === null || v === '') return fallback;
  const n = typeof v === 'number' ? v : parseInt(String(v).trim(), 10);
  if (n === 0) return 0; // 显式 0：不限制
  if (!Number.isInteger(n) || n < 1 || n > 100000000) return null;
  return n;
}

// 金额/数量：0 表示不限，保留 0；undefined/null/'' → 默认值
function coerceAmount(v, fallback) {
  if (v === undefined || v === null || v === '') return fallback;
  const n = typeof v === 'number' ? v : Number(String(v).trim());
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

function buildRateLimit(provided, defaults) {
  const p = provided && typeof provided === 'object' && !Array.isArray(provided) ? provided : {};
  const rpm = coerceRateInt(p.rpm, defaults.rpm);
  const tpm = coerceRateInt(p.tpm, defaults.tpm);
  if (rpm === null || tpm === null) throw httpError(400, 'invalid_rate_limit');
  return { rpm, tpm };
}

function buildTotalLimit(provided) {
  const p = provided && typeof provided === 'object' && !Array.isArray(provided) ? provided : {};
  const maxTokens = coerceAmount(p.maxTokens, DEFAULT_MAX_TOKENS);
  const maxCost = coerceAmount(p.maxCost, DEFAULT_MAX_COST);
  const maxRequests = coerceAmount(p.maxRequests, DEFAULT_MAX_REQUESTS);
  if (maxTokens === null || maxCost === null || maxRequests === null) throw httpError(400, 'invalid_total_limit');
  // 调用次数是整数：0.5 这种值向下取整，避免「永远差一次」的怪异语义
  return { maxTokens, maxCost, maxRequests: Math.floor(maxRequests) };
}
// ---- 定期重置额度 ----
// resetPolicy: { mode:'none'|'daily'|'interval', atMinute:0..1439, hours:1..168, lastResetAt:ISO|null }
//   daily    = 每天本地时间 HH:MM 重置一次（atMinute = HH*60+MM）
//   interval = 距上次重置满 N 小时重置一次
// lastResetAt 由服务端维护：首次启用记为「现在」，因此不会一创建就立刻清零。
const RESET_MODES = ['none', 'daily', 'interval'];
const RESET_HOURS_MIN = 1;
const RESET_HOURS_MAX = 168;

function normalizeResetPolicy(provided, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const p = provided && typeof provided === 'object' && !Array.isArray(provided) ? provided : {};
  const mode = typeof p.mode === 'string' && p.mode !== '' ? p.mode : 'none';
  if (RESET_MODES.indexOf(mode) === -1) throw httpError(400, 'invalid_reset_policy');
  const prev = o.previous && typeof o.previous === 'object' ? o.previous : {};
  const out = {
    mode,
    atMinute: null,
    hours: null,
    lastResetAt: typeof prev.lastResetAt === 'string' && prev.lastResetAt !== '' ? prev.lastResetAt : null,
  };
  if (mode === 'none') return out;
  if (mode === 'daily') {
    const raw = p.atMinute === undefined || p.atMinute === null || p.atMinute === ''
      ? (Number.isInteger(prev.atMinute) ? prev.atMinute : 0)
      : Number(p.atMinute);
    if (!Number.isInteger(raw) || raw < 0 || raw > 1439) throw httpError(400, 'invalid_reset_policy');
    out.atMinute = raw;
  } else {
    const raw = p.hours === undefined || p.hours === null || p.hours === ''
      ? (Number.isInteger(prev.hours) ? prev.hours : 24)
      : Number(p.hours);
    if (!Number.isInteger(raw) || raw < RESET_HOURS_MIN || raw > RESET_HOURS_MAX) {
      throw httpError(400, 'invalid_reset_policy');
    }
    out.hours = raw;
  }
  // 首次启用或切换模式：从现在开始计时，避免「刚建就重置」
  if (out.lastResetAt === null || prev.mode !== mode) {
    out.lastResetAt = typeof o.nowIso === 'string' && o.nowIso !== '' ? o.nowIso : new Date().toISOString();
  }
  return out;
}

// 该 Key 此刻是否到了重置时间（now 为毫秒；daily 按服务器本地时区）
function isResetDue(policy, now) {
  if (!policy || typeof policy !== 'object') return false;
  if (policy.mode !== 'daily' && policy.mode !== 'interval') return false;
  const last = Date.parse(policy.lastResetAt);
  if (policy.mode === 'interval') {
    const hours = Number(policy.hours);
    if (!Number.isInteger(hours) || hours < RESET_HOURS_MIN || hours > RESET_HOURS_MAX) return false;
    return !Number.isFinite(last) || now - last >= hours * 3600 * 1000;
  }
  const at = Number(policy.atMinute);
  if (!Number.isInteger(at) || at < 0 || at > 1439) return false;
  const d = new Date(now);
  const todayAt = new Date(d.getFullYear(), d.getMonth(), d.getDate(), Math.floor(at / 60), at % 60, 0, 0).getTime();
  if (now < todayAt) return false;
  return !Number.isFinite(last) || last < todayAt;
}

// 模型黑/白名单：
//   mode='blacklist'（默认）→ models 里的模型被拒绝；
//   mode='whitelist'         → 只有 models 里的模型被允许。
//   models 为空时：黑名单 = 全部允许；白名单 = 全部拒绝（前端会提示）。
function normalizeModelPolicy(value) {
  if (value === undefined || value === null) return { mode: 'blacklist', models: [] };
  if (typeof value !== 'object' || Array.isArray(value)) throw httpError(400, 'invalid_model_policy');
  const mode = value.mode === undefined ? 'blacklist' : value.mode;
  if (mode !== 'blacklist' && mode !== 'whitelist') throw httpError(400, 'invalid_model_policy');
  const rawModels = value.models === undefined ? [] : value.models;
  if (!Array.isArray(rawModels)) throw httpError(400, 'invalid_model_policy');
  const models = [];
  const seen = new Set();
  for (const item of rawModels) {
    if (typeof item !== 'string') throw httpError(400, 'invalid_model_policy');
    const m = item.trim();
    if (m === '' || m.length > 200) throw httpError(400, 'invalid_model_policy');
    if (seen.has(m)) continue;
    seen.add(m);
    models.push(m);
    if (models.length > 2000) throw httpError(400, 'invalid_model_policy');
  }
  return { mode, models };
}

// 模型是否被这个 Key 的策略禁止；不传 model（如 /v1/models 列表）一律放行。
function modelBlockedByPolicy(record, model) {
  if (typeof model !== 'string' || model === '') return false;
  const raw = record && record.modelPolicy;
  if (!raw || typeof raw !== 'object') return false;
  const policy = {
    mode: raw.mode === 'whitelist' ? 'whitelist' : 'blacklist',
    models: Array.isArray(raw.models) ? raw.models : [],
  };
  const name = model.indexOf('models/') === 0 ? model.slice('models/'.length) : model;
  let listed = policy.models.indexOf(name) !== -1 || policy.models.indexOf(model) !== -1;
  if (!listed) {
    // 兼容带前缀/不带的两种写法
    for (const item of policy.models) {
      if (typeof item !== 'string') continue;
      const bare = item.indexOf('models/') === 0 ? item.slice('models/'.length) : item;
      if (bare === name) {
        listed = true;
        break;
      }
    }
  }
  if (policy.mode === 'whitelist') return !listed;
  return listed;
}

// ttl 归一化：'forever' | 1..168 整数小时（字符串数字兼容）
function parseTtl(raw) {
  if (raw === 'forever') return 'forever';
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? parseInt(raw, 10) : NaN;
  if (!Number.isInteger(n) || n < SLUG_TTL_MIN_HOURS || n > SLUG_TTL_MAX_HOURS) return null;
  return n;
}

function assertCallerUser(user) {
  if (
    !user ||
    typeof user !== 'object' ||
    typeof user.id !== 'string' ||
    user.id === '' ||
    typeof user.username !== 'string' ||
    !USERNAME_RE.test(user.username)
  ) {
    throw httpError(400, 'invalid_user');
  }
}

function isPrivilegedRole(user) {
  return Boolean(user && (user.role === 'admin' || user.role === 'root'));
}

// ---- createKey ----

// 签名: createKey({user, slug, baseUrl, originalKey, protocolFormat, ttlHours|ttl,
//                  ipLimit?, keyLimit?, totalLimit?, note?}): Promise<record>
async function createKey(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const user = o.user;
  assertCallerUser(user);
  // 新建与既有 Key 统一按 4–60 位校验 slug
  if (!cryptoUtil.validateNewSlug(o.slug)) throw httpError(400, 'invalid_slug');
  // 明文约束：非空且不得含 '|'（marker 帧以 '|' 分段）
  if (typeof o.baseUrl !== 'string' || o.baseUrl === '' || o.baseUrl.indexOf('|') !== -1) {
    throw httpError(400, 'invalid_base_url');
  }
  if (typeof o.originalKey !== 'string' || o.originalKey === '' || o.originalKey.indexOf('|') !== -1) {
    throw httpError(400, 'invalid_original_key');
  }
  const protocolFormat = typeof o.protocolFormat === 'string' ? o.protocolFormat.toLowerCase() : '';
  if (PROTOCOLS.indexOf(protocolFormat) === -1) throw httpError(400, 'invalid_protocol_format');

  if (!(await assertSafeUrl(o.baseUrl))) throw httpError(400, 'unsafe_base_url');

  // 到期时间两条入口：expiresAt（ISO，精确到毫秒，红包授权地址用）优先，
  // 否则按 ttlHours / ttl 计算。expiresAt 同样受 168h 硬上限约束，超范围一律忽略。
  const rawExpires = typeof o.expiresAt === 'string' ? o.expiresAt : '';
  const nowMs0 = Date.now();
  let expiryMs = NaN;
  if (rawExpires !== '') {
    const ms = Date.parse(rawExpires);
    if (Number.isFinite(ms) && ms > nowMs0 && ms <= nowMs0 + SLUG_TTL_MAX_HOURS * 3600 * 1000) expiryMs = ms;
  }
  const rawTtl = o.ttlHours !== undefined ? o.ttlHours : o.ttl;
  const ttl = Number.isFinite(expiryMs)
    ? Math.max(1, Math.ceil((expiryMs - nowMs0) / 3600000))
    : parseTtl(rawTtl === undefined || rawTtl === null || rawTtl === '' ? SLUG_TTL_MAX_HOURS : rawTtl);
  let expiresAt;
  if (Number.isFinite(expiryMs)) {
    expiresAt = new Date(expiryMs).toISOString();
  } else if (ttl === 'forever') {
    if (!isPrivilegedRole(user)) throw httpError(403, 'forbidden_permanent_key');
    expiresAt = null;
  } else {
    if (ttl === null) throw httpError(400, 'invalid_ttl_hours');
    expiresAt = new Date(Date.now() + ttl * 3600 * 1000).toISOString();
  }

  const ipLimit = buildRateLimit(o.ipLimit, { rpm: DEFAULT_IP_RPM, tpm: DEFAULT_IP_TPM });
  const keyLimit = buildRateLimit(o.keyLimit, { rpm: DEFAULT_KEY_RPM, tpm: DEFAULT_KEY_TPM });
  const totalLimit = buildTotalLimit(o.totalLimit);
  const modelPolicy = normalizeModelPolicy(o.modelPolicy);
  const resetPolicy = normalizeResetPolicy(o.resetPolicy || { mode: 'none' });

  // 先加密全部成功，才进入写库段
  const [encKey, encBaseUrl] = await Promise.all([
    cryptoUtil.encryptWithSlugAsync(o.slug, o.originalKey),
    cryptoUtil.encryptWithSlugAsync(o.slug, o.baseUrl),
  ]);

  const nowIso = new Date().toISOString();
  const record = {
    id: randomId('key'),
    userId: user.id,
    username: user.username,
    slugHash: cryptoUtil.slugHash(o.slug),
    encKey,
    encBaseUrl,
    protocolFormat,
    expiresAt,
    createdAt: nowIso,
    lastRefreshedAt: nowIso,
    ipLimit,
    keyLimit,
    totalLimit,
    modelPricing: {},
    models: [],
    modelPolicy,
    resetPolicy,
    note: typeof o.note === 'string' ? o.note.slice(0, 120) : '',
    autoExtend: o.autoExtend === true,
    autoDeleteOnExhaust: o.autoDeleteOnExhaust === true,
    // 红包授权地址：非空表示这条 Key 是某个红包发出的临时授权（只能从
    // /u/<用户>/<红包ID>/<slug>/… 进入，并且不出现在任何密钥列表里）。
    redPacketId: typeof o.redPacketId === 'string' ? o.redPacketId : '',
    // 授权 Key 对应的原 Key：它的用量会同时累计到原 Key（见 lib/stats 的 rollupKeyId），
    // 这样 /keys 里这条 Key 的总消耗与总额度反映的是「自己用 + 红包发出去」的真实用量。
    redSourceKeyId: typeof o.redSourceKeyId === 'string' ? o.redSourceKeyId : '',
    totalUsage: { in: '0', out: '0', cache: '0', cost: '0', costKnown: true, requests: '0' },
  };

  return withKeyLock(async () => {
    const cur = await getIndex();
    if (cur.corrupt) throw httpError(500, 'keys_store_corrupt');
    const duplicated = cur.list.some((k) => k && k.userId === user.id && k.slugHash === record.slugHash);
    if (duplicated) throw httpError(400, 'slug_already_exists');
    await commitKeys(cur.list.concat([record]));
    logger.info('key_created', {
      keyId: record.id,
      userId: user.id,
      protocolFormat,
      permanent: expiresAt === null,
      ttlHours: ttl === 'forever' ? 'forever' : ttl,
    });
    notifyKeys(user.id, 'created', record.id);
    return record;
  });
}

// ---- 解析 ----

// 按 username + slug 取记录。allowExpired = true 时不过滤过期：
// 中继（热路径）必须把过期当成不存在；查询页要能回答「已过期」而不是「找不到」。
async function resolveByPath(username, slug, allowExpired) {
  try {
    if (typeof username !== 'string' || username === '' || !cryptoUtil.validateSlug(slug)) return null;
    const cur = await getIndex();
    if (cur.corrupt) return null;
    const entry = cur.byPath.get(username + '\u0000' + cryptoUtil.slugHash(slug));
    if (!entry) return null;
    if (!allowExpired && entry.expiresAt !== null) {
      const expMs = Date.parse(entry.expiresAt);
      if (!Number.isFinite(expMs) || expMs <= Date.now()) return null;
    }
    return Object.assign({}, entry, { slug });
  } catch {
    return null;
  }
}

// 签名: resolveKeyByPath(username, slug): Promise<record|null> —— 热路径，失败一律 null
function resolveKeyByPath(username, slug) {
  return resolveByPath(username, slug, false);
}

// 签名: resolveKeyAnyByPath(username, slug): Promise<record|null>
//   与上者同一套索引，但不过滤过期 —— 只给「查询」这类只读展示用，绝不能用于中继鉴权。
function resolveKeyAnyByPath(username, slug) {
  return resolveByPath(username, slug, true);
}

// 签名: findOwnKeyBySlug(userId, slug): Promise<record|null>
//   只在调用者自己的 Key 里按 slugHash 找（slug 是口令，不是身份：跨用户永远查不到）。
//   红包授权地址（redPacketId）不在结果里 —— 它不是用户自己的 Key，只能凭完整授权路径查。
async function findOwnKeyBySlug(userId, slug) {
  try {
    if (typeof userId !== 'string' || userId === '' || !cryptoUtil.validateSlug(slug)) return null;
    const cur = await getIndex();
    if (cur.corrupt) return null;
    const owned = cur.byUser.get(userId);
    if (!owned || owned.length === 0) return null;
    const hash = cryptoUtil.slugHash(slug);
    const hit = owned.find((k) => k && !k.redPacketId && k.slugHash === hash);
    return hit ? Object.assign({}, hit, { slug }) : null;
  } catch {
    return null;
  }
}

// 签名: getKeyById(keyId): Promise<record|null>
async function getKeyById(keyId) {
  if (typeof keyId !== 'string' || keyId === '') return null;
  const cur = await getIndex();
  if (cur.corrupt) return null;
  const entry = cur.byId.get(keyId);
  return entry ? Object.assign({}, entry) : null;
}

// 签名: listKeysByUser(userId): Promise<record[]> —— 新建在前
async function listKeysByUser(userId) {
  if (typeof userId !== 'string' || userId === '') return [];
  const cur = await getIndex();
  if (cur.corrupt) return [];
  const owned = cur.byUser.get(userId);
  if (!owned || owned.length === 0) return [];
  return owned
    // 红包授权地址（redPacketId）不在密钥页出现：它不是用户自己的 Key，
    // 只是红包发出去的一份临时凭证（见 lib/red-packets.js）。
    .filter((k) => k && !k.redPacketId)
    .map((k) => Object.assign({}, k))
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

// 签名: countKeysByUser(): Promise<Object<string, number>> —— 管理页一次取全部计数，避免逐用户过滤整表
async function countKeysByUser() {
  const cur = await getIndex();
  const out = Object.create(null);
  if (cur.corrupt) return out;
  for (const [userId, owned] of cur.byUser) {
    // 与 listKeysByUser 同口径：红包授权地址不计入用户的 Key 数
    const n = owned.filter((k) => k && !k.redPacketId).length;
    if (n > 0) out[userId] = n;
  }
  return out;
}

// 签名: countKeys(): Promise<{total, permanent, expired}>
async function countKeys() {
  const cur = await getIndex();
  if (cur.corrupt) return { total: 0, permanent: 0, expired: 0 };
  const now = Date.now();
  let permanent = 0;
  let expired = 0;
  let total = 0;
  for (const k of cur.list) {
    if (!k || k.redPacketId) continue; // 红包授权地址不计入站点 Key 数
    total += 1;
    if (k.expiresAt === null) permanent += 1;
    else if (!Number.isFinite(Date.parse(k.expiresAt)) || Date.parse(k.expiresAt) <= now) expired += 1;
  }
  return { total, permanent, expired };
}

// 签名: listKeyIds(): Promise<Set<string>|null>
//   给「公开 Key」目录做孤儿清理用：索引损坏时返回 null，调用方必须据此放弃清理，
//   绝不能把「一次读失败」当成「所有 Key 都没了」。
async function listKeyIds() {
  const cur = await getIndex();
  if (cur.corrupt) return null;
  return new Set(cur.byId.keys());
}

// ---- 凭 slug 的操作（slug 是口令，不是身份） ----
//
// 安全模型：调用方必须「已登录 + 是该 Key 的属主 + 知道 slug」，三者缺一不可。
// 早期实现只校验 slug，导致任何登录用户只要拿到别人的 slug 就能改别人的 Key；
// 现在把属主校验放在解密之前，非属主一律 403（也避免把「slug 是否正确」变成预言机）。
async function locateBySlug(keyId, slug, callerUser) {
  if (typeof keyId !== 'string' || keyId === '') throw httpError(400, 'invalid_key_id');
  if (!cryptoUtil.validateSlug(slug)) throw httpError(400, 'invalid_slug');
  const cur = await getIndex();
  if (cur.corrupt) throw httpError(500, 'keys_store_corrupt');
  const record = cur.byId.get(keyId);
  if (!record) throw httpError(404, 'key_not_found');
  if (callerUser && record.userId !== callerUser.id) throw httpError(403, 'forbidden');
  const [baseUrl, originalKey] = await Promise.all([
    cryptoUtil.decryptWithSlugAsync(slug, record.encBaseUrl),
    cryptoUtil.decryptWithSlugAsync(slug, record.encKey),
  ]);
  if (baseUrl === null || baseUrl === '') throw httpError(403, 'forbidden'); // 错 slug：403，不泄露语义
  return { record, baseUrl, originalKey };
}

// 只按「属主」定位：用于不需要解密上游凭据的操作（改限额/模型范围/续期/改价/删除/重置用量）。
async function locateOwned(keyId, callerUser) {
  if (typeof keyId !== 'string' || keyId === '') throw httpError(400, 'invalid_key_id');
  const cur = await getIndex();
  if (cur.corrupt) throw httpError(500, 'keys_store_corrupt');
  const record = cur.byId.get(keyId);
  if (!record) throw httpError(404, 'key_not_found');
  if (callerUser && record.userId !== callerUser.id) throw httpError(403, 'forbidden');
  return record;
}

// 签名: previewSlug(callerUser, keyId, slug) → {matches}
async function previewSlug(callerUser, keyId, slug) {
  assertCallerUser(callerUser);
  if (!cryptoUtil.validateSlug(slug)) throw httpError(400, 'invalid_slug');
  const cur = await getIndex();
  if (cur.corrupt) throw httpError(500, 'keys_store_corrupt');
  const target = cur.byId.get(keyId);
  if (!target) throw httpError(404, 'key_not_found');
  if (target.userId !== callerUser.id) throw httpError(403, 'forbidden');
  return { matches: cryptoUtil.slugHash(slug) === target.slugHash };
}

// 签名: revealKey({user, keyId, slug}) → {baseUrl, protocolFormat, relayPath, models}
//   凭 slug 取回上游 baseUrl（属主自用；明文绝不落盘、绝不进日志）
async function revealKey(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  assertCallerUser(o.user);
  const { record, baseUrl } = await locateBySlug(o.keyId, o.slug, o.user);
  if (record.userId !== o.user.id) throw httpError(403, 'forbidden');
  return {
    baseUrl,
    protocolFormat: record.protocolFormat,
    relayPath: '/u/' + encodeURIComponent(record.username) + '/' + encodeURIComponent(String(o.slug)),
    models: Array.isArray(record.models) ? record.models : [],
  };
}

// 签名: deleteKey(callerUser, keyId) → {removed:1}
async function deleteKey(callerUser, keyId) {
  assertCallerUser(callerUser);
  if (typeof keyId !== 'string' || keyId === '') throw httpError(400, 'invalid_key_id');
  return withKeyLock(async () => {
    const cur = await getIndex();
    if (cur.corrupt) throw httpError(500, 'keys_store_corrupt');
    const target = cur.byId.get(keyId);
    if (!target) throw httpError(404, 'key_not_found');
    if (target.userId !== callerUser.id) throw httpError(403, 'forbidden');
    await commitKeys(cur.list.filter((k) => !(k && k.id === keyId)));
    logger.info('key_deleted', { keyId, userId: callerUser.id });
    notifyKeys(callerUser.id, 'deleted', keyId);
    // 故意不调用 stats.purgeKey：Key 删了，但它历史产生的请求数 / token / 花费要留在
    // k:<id> scope 里——平台与用户的累计统计、账单核对、滥用追溯都依赖这些数字。
    // 托管地址立刻失效（Key 记录已移除、索引重建），历史统计只在库里，没有对外暴露入口
    // （/api/stats/keys/:id 仍要求 Key 存在才返回）。
    return { removed: 1 };
  });
}

// 签名: destroyKey(keyId, reason?) → {removed:0|1}
//   系统级删除（额度用尽自毁等），不校验属主；幂等（Key 已不存在返回 0）。
//   与 deleteKey 一样保留 k:<id> 的历史统计，只移除 Key 记录本身。
async function destroyKey(keyId, reason) {
  if (typeof keyId !== 'string' || keyId === '') return { removed: 0 };
  return withKeyLock(async () => {
    const cur = await getIndex();
    if (cur.corrupt) return { removed: 0 };
    const target = cur.byId.get(keyId);
    if (!target) return { removed: 0 };
    await commitKeys(cur.list.filter((k) => !(k && k.id === keyId)));
    logger.warn('key_auto_destroyed', { keyId, userId: target.userId, reason: String(reason || 'quota_exhausted') });
    notifyKeys(target.userId, 'destroyed', keyId);
    try {
      const proxy = require('./proxy');
      if (proxy && typeof proxy.onKeyDeleted === 'function') proxy.onKeyDeleted(keyId);
    } catch {
      /* 限流窗口清理失败不影响删除 */
    }
    return { removed: 1 };
  });
}
// 签名: destroyKeys(ids, reason?) → {removed:N}
//   批量系统级删除：一次写库（红包里空闲的授权地址会成批回收），同样保留 k:<id> 历史统计。
async function destroyKeys(ids, reason) {
  const list = Array.isArray(ids) ? ids.filter((id) => typeof id === 'string' && id !== '') : [];
  if (list.length === 0) return { removed: 0 };
  const targets = new Set(list);
  return withKeyLock(async () => {
    const cur = await getIndex();
    if (cur.corrupt) return { removed: 0 };
    const keep = [];
    const owners = new Set();
    let removed = 0;
    for (const k of cur.list) {
      if (k && targets.has(k.id)) {
        removed += 1;
        if (typeof k.userId === 'string') owners.add(k.userId);
        continue;
      }
      keep.push(k);
    }
    if (removed === 0) return { removed: 0 };
    await commitKeys(keep);
    logger.warn('key_auto_destroyed', { count: removed, reason: String(reason || 'cleanup') });
    for (const userId of owners) notifyKeys(userId, 'destroyed', '');
    try {
      const proxy = require('./proxy');
      if (proxy && typeof proxy.onKeyDeleted === 'function') {
        for (const id of targets) proxy.onKeyDeleted(id);
      }
    } catch {
      /* 限流窗口清理失败不影响删除 */
    }
    return { removed };
  });
}

// 签名: refreshKey({user, keyId, slug, ttlHours|ttl}): Promise<record>
async function refreshKey(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  assertCallerUser(o.user);
  await locateOwned(o.keyId, o.user);
  const ttl = parseTtl(o.ttlHours !== undefined ? o.ttlHours : o.ttl);

  return withKeyLock(async () => {
    const cur = await getIndex();
    if (cur.corrupt) throw httpError(500, 'keys_store_corrupt');
    const i = cur.list.findIndex((k) => k && k.id === o.keyId);
    if (i === -1) throw httpError(404, 'key_not_found');
    const current = cur.list[i];
    const now = Date.now();
    let expiresAt;
    if (current.expiresAt === null) {
      // 永久 Key：仅 admin/root 可动；'forever' 保持 null，数值则降级
      if (!isPrivilegedRole(o.user)) throw httpError(403, 'forbidden_permanent_key');
      if (ttl === 'forever') {
        expiresAt = null;
      } else {
        if (ttl === null) throw httpError(400, 'invalid_ttl_hours');
        expiresAt = new Date(now + ttl * 3600 * 1000).toISOString();
      }
    } else if (ttl === 'forever') {
      if (!isPrivilegedRole(o.user)) throw httpError(403, 'forbidden_permanent_key');
      expiresAt = null;
    } else {
      if (ttl === null) throw httpError(400, 'invalid_ttl_hours');
      // 定时 Key 续期封顶 now+7d
      const cap = now + SLUG_TTL_MAX_HOURS * 3600 * 1000;
      expiresAt = new Date(Math.min(now + ttl * 3600 * 1000, cap)).toISOString();
    }
    const updated = Object.assign({}, current, { expiresAt, lastRefreshedAt: new Date(now).toISOString() });
    const next = cur.list.slice();
    next[i] = updated;
    await commitKeys(next);
    logger.info('key_refreshed', { keyId: current.id, userId: current.userId, permanent: expiresAt === null });
    return updated;
  });
}

// 签名: updateLimits({user, keyId, ipLimit?, keyLimit?, totalLimit?, modelPolicy?, autoExtend?, note?}) → record
async function updateLimits(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  assertCallerUser(o.user);
  await locateOwned(o.keyId, o.user);
  return withKeyLock(async () => {
    const cur = await getIndex();
    if (cur.corrupt) throw httpError(500, 'keys_store_corrupt');
    const i = cur.list.findIndex((k) => k && k.id === o.keyId);
    if (i === -1) throw httpError(404, 'key_not_found');
    const current = cur.list[i];
    const patch = {};
    if (o.ipLimit !== undefined) patch.ipLimit = buildRateLimit(o.ipLimit, { rpm: DEFAULT_IP_RPM, tpm: DEFAULT_IP_TPM });
    if (o.keyLimit !== undefined) patch.keyLimit = buildRateLimit(o.keyLimit, { rpm: DEFAULT_KEY_RPM, tpm: DEFAULT_KEY_TPM });
    if (o.totalLimit !== undefined) patch.totalLimit = buildTotalLimit(o.totalLimit);
    if (o.resetPolicy !== undefined) patch.resetPolicy = normalizeResetPolicy(o.resetPolicy, { previous: current.resetPolicy });
    if (o.modelPolicy !== undefined) patch.modelPolicy = normalizeModelPolicy(o.modelPolicy);
    if (o.autoExtend !== undefined) patch.autoExtend = o.autoExtend === true;
    if (o.autoDeleteOnExhaust !== undefined) patch.autoDeleteOnExhaust = o.autoDeleteOnExhaust === true;
    if (o.note !== undefined) patch.note = typeof o.note === 'string' ? o.note.slice(0, 120) : '';
    if (Object.keys(patch).length === 0) throw httpError(400, 'nothing_to_update');
    const updated = Object.assign({}, current, patch);
    const next = cur.list.slice();
    next[i] = updated;
    await commitKeys(next);
    logger.info('key_limits_updated', { keyId: o.keyId, fields: Object.keys(patch).join(',') });
    notifyKeys(current.userId, 'limits', o.keyId);
    return updated;
  });
}

// ---- 重置累计用量 ----

// 签名: resetUsage({user, keyId, slug}) → {record, quota}
//   把该 Key 的累计 token / 花费清零，让总量限额重新开始计算；明细曲线保留。
async function resetUsage(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  assertCallerUser(o.user);
  await locateOwned(o.keyId, o.user);
  const record = await withKeyLock(async () => {
    const cur = await getIndex();
    if (cur.corrupt) throw httpError(500, 'keys_store_corrupt');
    const i = cur.list.findIndex((k) => k && k.id === o.keyId);
    if (i === -1) throw httpError(404, 'key_not_found');
    const current = cur.list[i];
    if (current.userId !== o.user.id) throw httpError(403, 'forbidden');
    const updated = Object.assign({}, current, {
      totalUsage: { in: '0', out: '0', cache: '0', cost: '0', costKnown: true, requests: '0' },
      // 手动重置也算一次重置：定期重置的计时从现在重新开始，避免刚点完就被定时任务再清一次
      resetPolicy: current.resetPolicy
        ? Object.assign({}, current.resetPolicy, { lastResetAt: new Date().toISOString() })
        : current.resetPolicy,
    });
    const next = cur.list.slice();
    next[i] = updated;
    await commitKeys(next);
    return updated;
  });
  try {
    const stats = require('./stats');
    if (stats && typeof stats.resetKeyLifetime === 'function') await stats.resetKeyLifetime(o.keyId);
  } catch {
    /* 统计缺席：记录内的快照已清零 */
  }
  logger.info('key_usage_reset', { keyId: o.keyId, userId: o.user.id });
  return { record, quota: getQuotaState(record) };
}

// ---- syncModels ----

// 拼接上游地址：路径自带版本段（/v1、/v2、/v4、/v1beta…）时，先去掉 baseUrl 尾部的版本段，
// 避免把 https://host/v4 拼成 /v4/v1/chat/completions，也避免 /v4/v2/… 这种叠加。
// baseUrl 的其余路径前缀保留（如 https://host/openai/v1）。
const VERSION_LEAD_RE = /^(v\d+(?:alpha|beta)?)(?=$|[\/?])/i;
const VERSION_TAIL_RE = /\/(v\d+(?:alpha|beta)?)$/i;

// 完整端点后缀：不少 A 社（Anthropic）协议的上游地址会被直接填成 https://host/v1/messages，
// OpenAI 兼容站也常被填成 /v1/chat/completions 或 /v1/responses。这里先剥掉端点后缀，
// 再交给 joinUpstreamUrl 拼接，否则会拼出 /v1/messages/v1/messages。
const ENDPOINT_SUFFIX_RE =
  /\/(?:chat\/completions|messages(?:\/count_tokens)?|responses|completions|models(?:\/[^/:]+:(?:stream)?generateContent)?)\/?$/i;

function stripEndpointSuffix(baseUrl) {
  const base = String(baseUrl || '').trim();
  if (base === '') return base;
  // 端点后面可能带查询串（如 Anthropic 的 ?beta=true）；去掉端点时一并丢弃
  const q = base.indexOf('?');
  const path = q === -1 ? base : base.slice(0, q);
  if (!ENDPOINT_SUFFIX_RE.test(path)) return base;
  const stripped = path.replace(ENDPOINT_SUFFIX_RE, '');
  return stripped === '' || stripped === path ? base : stripped;
}

function joinUpstreamUrl(baseUrl, suffixPath) {
  let base = stripEndpointSuffix(baseUrl).replace(/\/+$/, '');
  const rel = String(suffixPath || '').replace(/^\/+/, '');
  if (VERSION_LEAD_RE.test(rel)) {
    const tail = VERSION_TAIL_RE.exec(base);
    if (tail) base = base.slice(0, -tail[0].length);
  }
  return base + '/' + rel;
}

// 节点自己的版本命名空间：baseUrl 尾部是 /v1、/v2、/v4、/v1beta… 时返回该段（小写），否则空串。
// 中继据此把客户端写死的 /v1 自动改写成节点实际使用的版本。完整端点形式（/v4/messages）也认。
function detectUrlVersion(baseUrl) {
  try {
    const u = new URL(stripEndpointSuffix(String(baseUrl || '')));
    const m = /\/(v\d+(?:alpha|beta)?)\/?$/i.exec(u.pathname);
    return m ? m[1].toLowerCase() : '';
  } catch {
    return '';
  }
}

function parseModelsPayload(protocolFormat, body) {
  if (protocolFormat === 'gemini') {
    if (!body || typeof body !== 'object' || !Array.isArray(body.models)) return null;
    const names = [];
    for (const item of body.models) {
      const name = item && typeof item === 'object' ? item.name : undefined;
      if (typeof name !== 'string' || name === '') continue;
      names.push(name.indexOf('models/') === 0 ? name.slice('models/'.length) : name);
    }
    return names;
  }
  if (!body || typeof body !== 'object' || !Array.isArray(body.data)) return null;
  const ids = [];
  for (const item of body.data) {
    const id = item && typeof item === 'object' ? item.id : undefined;
    if (typeof id === 'string' && id !== '') ids.push(id);
  }
  return ids;
}

async function fetchUpstreamModels(baseUrl, protocolFormat, originalKey) {
  // 节点自带版本段（/v4、/v2…）时模型清单也在同一命名空间下；否则用该协议默认版本。
  const version = detectUrlVersion(baseUrl) || (protocolFormat === 'gemini' ? 'v1beta' : 'v1');
  const url = joinUpstreamUrl(baseUrl, '/' + version + '/models');
  const headers = { accept: 'application/json' };
  if (typeof originalKey === 'string' && originalKey !== '') {
    if (protocolFormat === 'gemini') headers['x-goog-api-key'] = originalKey;
    else headers.authorization = 'Bearer ' + originalKey;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SYNC_MODELS_TIMEOUT_MS);
  try {
    let res;
    try {
      res = await fetch(url, { method: 'GET', headers, signal: controller.signal, redirect: 'error' });
    } catch (err) {
      if (err && (err.name === 'AbortError' || err.name === 'TimeoutError')) throw httpError(502, 'sync_models_timeout');
      throw httpError(502, 'sync_models_network_error');
    }
    if (!res.ok) throw httpError(502, 'sync_models_upstream_status_' + res.status);
    let body;
    try {
      body = await res.json();
    } catch (err) {
      if (err && (err.name === 'AbortError' || err.name === 'TimeoutError')) throw httpError(502, 'sync_models_timeout');
      throw httpError(502, 'sync_models_bad_json');
    }
    const models = parseModelsPayload(protocolFormat, body);
    if (models === null) throw httpError(502, 'sync_models_bad_payload');
    return models;
  } finally {
    clearTimeout(timer);
  }
}

// 签名: syncModels({user, keyId, slug}): Promise<string[]>
async function syncModels(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  assertCallerUser(o.user);
  const { record, baseUrl, originalKey } = await locateBySlug(o.keyId, o.slug, o.user);
  const format = PROTOCOLS.indexOf(record.protocolFormat) !== -1 ? record.protocolFormat : 'openai';
  // anthropic 无公开 list-models 约定：直接用定价表 / 空清单，不发起网络请求
  const models = format === 'anthropic' ? [] : await fetchUpstreamModels(baseUrl, format, originalKey);

  return withKeyLock(async () => {
    const cur = await getIndex();
    if (cur.corrupt) throw httpError(500, 'keys_store_corrupt');
    const i = cur.list.findIndex((k) => k && k.id === o.keyId);
    if (i === -1) throw httpError(404, 'key_not_found');
    const updated = Object.assign({}, cur.list[i], { models });
    const next = cur.list.slice();
    next[i] = updated;
    await commitKeys(next);
    logger.info('key_models_synced', { keyId: o.keyId, count: models.length, format });
    return models;
  });
}

// ---- setPricing ----

function normalizePricing(pricing) {
  if (!pricing || typeof pricing !== 'object' || Array.isArray(pricing)) return null;
  const result = {};
  const readNumber = (v) => {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : NaN;
  };
  for (const modelId of Object.keys(pricing)) {
    if (modelId === '' || modelId.length > 200) return null;
    const entry = pricing[modelId];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    // 单位：美元 / 1,000,000 tokens；perRequest：美元 / 次。未填的项按 0 处理；
    // cache 未填时默认与输入同价（显式写 0 才是缓存免费）。
    const priceIn = readNumber(entry.in);
    const priceOut = readNumber(entry.out);
    const priceCache = readNumber(entry.cache);
    const perRequest = readNumber(entry.perRequest !== undefined ? entry.perRequest : entry.perCall);
    if (Number.isNaN(priceIn) || Number.isNaN(priceOut) || Number.isNaN(priceCache) || Number.isNaN(perRequest)) return null;
    const inP = priceIn === null ? 0 : priceIn;
    result[modelId] = {
      in: inP,
      out: priceOut === null ? 0 : priceOut,
      cache: priceCache === null ? inP : priceCache,
      perRequest: perRequest === null ? 0 : perRequest,
    };
  }
  return result;
}

// 签名: setPricing({user, keyId, pricing}): Promise<record>
async function setPricing(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  assertCallerUser(o.user);
  await locateOwned(o.keyId, o.user);
  const pricing = normalizePricing(o.pricing);
  if (pricing === null) throw httpError(400, 'invalid_pricing');

  const updated = await withKeyLock(async () => {
    const cur = await getIndex();
    if (cur.corrupt) throw httpError(500, 'keys_store_corrupt');
    const i = cur.list.findIndex((k) => k && k.id === o.keyId);
    if (i === -1) throw httpError(404, 'key_not_found');
    const nextRecord = Object.assign({}, cur.list[i], { modelPricing: pricing });
    const next = cur.list.slice();
    next[i] = nextRecord;
    await commitKeys(next);
    return nextRecord;
  });
  try {
    const stats = require('./stats');
    if (stats && typeof stats.refreshKeyPricing === 'function') await stats.refreshKeyPricing();
  } catch {
    /* stats 缺席：跳过 */
  }
  logger.info('key_pricing_set', { keyId: o.keyId, models: Object.keys(pricing).length });
  return updated;
}

// ---- 调用后自动延期 ----
// 语义：每次成功调用把到期时间「重置为 now + Key 自己的有效期」。
// 有效期 = expiresAt - lastRefreshedAt（创建/续期/上次自动延期都会同时写这两个字段），
// 所以 1h 的 Key 续期到 1 小时后、168h 的 Key 续期到 168 小时后；绝不在当前到期时间上继续累加。
// 字段缺失/异常时回退 24h。为避免每个请求都写库，10 分钟内不重复延长。
const AUTO_EXTEND_FALLBACK_MS = 24 * 3600 * 1000;
const AUTO_EXTEND_MIN_SPAN_MS = 1 * 3600 * 1000;
const AUTO_EXTEND_MAX_SPAN_MS = SLUG_TTL_MAX_HOURS * 3600 * 1000;
const AUTO_EXTEND_MIN_DELTA_MS = 10 * 60 * 1000;

// 该 Key 配置的有效期（毫秒）：到期时间与最近一次签发时间之差。
function autoExtendSpanMs(record) {
  const exp = Date.parse(record && record.expiresAt);
  const base = Date.parse(record && record.lastRefreshedAt);
  if (Number.isFinite(exp) && Number.isFinite(base)) {
    const span = exp - base;
    if (span >= AUTO_EXTEND_MIN_SPAN_MS && span <= AUTO_EXTEND_MAX_SPAN_MS) return span;
  }
  return AUTO_EXTEND_FALLBACK_MS;
}

async function touchAutoExtend(record) {
  if (!record || record.autoExtend !== true) return false;
  if (record.expiresAt === null || record.expiresAt === undefined) return false;
  const now = Date.now();
  const current = Date.parse(record.expiresAt);
  if (!Number.isFinite(current) || current <= now) return false; // 已过期不复活
  const span = autoExtendSpanMs(record);
  if (now + span - current < AUTO_EXTEND_MIN_DELTA_MS) return false;
  return withKeyLock(async () => {
    const cur = await getIndex();
    if (cur.corrupt) return false;
    const i = cur.list.findIndex((k) => k && k.id === record.id);
    if (i === -1) return false;
    const target = cur.list[i];
    if (target.autoExtend !== true || target.expiresAt === null) return false;
    const curExp = Date.parse(target.expiresAt);
    if (!Number.isFinite(curExp) || curExp <= now) return false;
    const targetSpan = autoExtendSpanMs(target);
    const next = now + targetSpan;
    if (next - curExp < AUTO_EXTEND_MIN_DELTA_MS) return false;
    const updated = Object.assign({}, target, {
      expiresAt: new Date(next).toISOString(),
      lastRefreshedAt: new Date(now).toISOString(),
    });
    const list = cur.list.slice();
    list[i] = updated;
    await commitKeys(list);
    return true;
  });
}

// ---- 模型清单预览（创建 Key 前按需拉取，不落盘、不保存明文）----
async function previewModels(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const protocolFormat = typeof o.protocolFormat === 'string' ? o.protocolFormat.toLowerCase() : '';
  if (PROTOCOLS.indexOf(protocolFormat) === -1) throw httpError(400, 'invalid_protocol_format');
  if (typeof o.baseUrl !== 'string' || o.baseUrl === '' || o.baseUrl.indexOf('|') !== -1) {
    throw httpError(400, 'invalid_base_url');
  }
  if (typeof o.originalKey !== 'string' || o.originalKey === '' || o.originalKey.indexOf('|') !== -1) {
    throw httpError(400, 'invalid_original_key');
  }
  if (!(await assertSafeUrl(o.baseUrl))) throw httpError(400, 'unsafe_base_url');
  // Anthropic 没有公开 list-models 约定
  if (protocolFormat === 'anthropic') return [];
  return fetchUpstreamModels(o.baseUrl, protocolFormat, o.originalKey);
}

// ---- 清理 ----


// ---- 定期重置额度：由 maintenance 的快周期（60s）调用 ----
//   到点的 Key：清零 stats 的 lifetime（token/花费/请求数）与记录内 totalUsage 快照，
//   明细桶保留（历史曲线不变），并把 lastResetAt 记为本次时间（天然幂等）。
function notifyKeys(userId, action, keyId) {
  if (typeof userId !== 'string' || userId === '') return;
  try {
    const events = require('./events');
    events.publishKeys(userId, action, keyId);
    // 管理后台的 KPI 与用户列表也要跟着刷新
    events.publishAdmin('keys');
  } catch {
    /* 推送失败不影响业务 */
  }
}

// 签名: applyScheduledResets(now?: number): Promise<number>
async function applyScheduledResets(nowArg) {
  const now = Number.isFinite(nowArg) && nowArg > 0 ? Math.floor(nowArg) : Date.now();
  return withKeyLock(async () => {
    const cur = await getIndex();
    if (cur.corrupt || cur.list.length === 0) return 0;
    const due = [];
    for (const key of cur.list) {
      if (!key || !key.resetPolicy) continue;
      if (isResetDue(key.resetPolicy, now)) due.push(key);
    }
    if (due.length === 0) return 0;

    const stats = require('./stats');
    const iso = new Date(now).toISOString();
    const dueIds = new Set(due.map((k) => k.id));
    for (const key of due) {
      try {
        await stats.resetKeyLifetime(key.id);
      } catch {
        /* 清零失败：下一轮再试，lastResetAt 不推进 */
        dueIds.delete(key.id);
      }
    }
    if (dueIds.size === 0) return 0;

    const next = cur.list.map((k) => {
      if (!k || !dueIds.has(k.id)) return k;
      return Object.assign({}, k, {
        totalUsage: { in: '0', out: '0', cache: '0', cost: '0', costKnown: true, requests: '0' },
        resetPolicy: Object.assign({}, k.resetPolicy, { lastResetAt: iso }),
      });
    });
    await commitKeys(next);
    logger.info('key_quota_reset_scheduled', { count: dueIds.size });
    const owners = new Set();
    for (const key of due) if (dueIds.has(key.id) && key.userId) owners.add(key.userId);
    for (const uid of owners) notifyKeys(uid, 'quota-reset', '');
    return dueIds.size;
  });
}
// 签名: cleanupExpired(): Promise<number> —— 删除所有已过期的临时 Key（永久 Key 不动）
async function cleanupExpired() {
  return withKeyLock(async () => {
    const cur = await getIndex();
    if (cur.corrupt || cur.list.length === 0) return 0;
    const now = Date.now();
    const kept = [];
    const removedIds = [];
    for (const key of cur.list) {
      if (!key) continue;
      if (key.expiresAt === null) {
        kept.push(key);
        continue;
      }
      const expMs = Date.parse(key.expiresAt);
      if (Number.isFinite(expMs) && expMs > now) {
        kept.push(key);
        continue;
      }
      removedIds.push(key.id);
    }
    if (removedIds.length === 0) return 0;
    await commitKeys(kept);
    // 过期清理同样保留历史用量（见 deleteKey 的说明）：只删 Key 记录，不动 stats。
    for (const keyId of removedIds) {
      try {
        const proxy = require('./proxy');
        if (proxy && typeof proxy.onKeyDeleted === 'function') proxy.onKeyDeleted(keyId);
      } catch {
        /* 跳过 */
      }
    }
    logger.info('key_cleanup_expired', { removed: removedIds.length, kept: kept.length });
    return removedIds.length;
  });
}

// 签名: purgeUserKeys(userId): Promise<number>
async function purgeUserKeys(userId) {
  if (typeof userId !== 'string' || userId === '') return 0;
  return withKeyLock(async () => {
    const cur = await getIndex();
    if (cur.corrupt) return 0;
    const kept = cur.list.filter((k) => !(k && k.userId === userId));
    const removed = cur.list.length - kept.length;
    if (removed > 0) await commitKeys(kept);
    if (removed > 0) logger.info('key_purged_for_user', { userId, removed });
    return removed;
  });
}

// 签名: downgradePermanentKeysOfUser(userId, ttlHours=168): Promise<number>
async function downgradePermanentKeysOfUser(userId, ttlHours) {
  if (typeof userId !== 'string' || userId === '') return 0;
  const raw = ttlHours === undefined || ttlHours === null ? SLUG_TTL_MAX_HOURS : ttlHours;
  const parsed = typeof raw === 'number' ? raw : parseInt(raw, 10);
  const hours = Number.isFinite(parsed) && parsed >= 1 ? Math.min(parsed, SLUG_TTL_MAX_HOURS) : SLUG_TTL_MAX_HOURS;
  const expiresAt = new Date(Date.now() + hours * 3600 * 1000).toISOString();
  return withKeyLock(async () => {
    const cur = await getIndex();
    if (cur.corrupt) return 0;
    let downgraded = 0;
    const next = cur.list.map((key) => {
      if (key && key.userId === userId && key.expiresAt === null) {
        downgraded += 1;
        return Object.assign({}, key, { expiresAt });
      }
      return key;
    });
    if (downgraded > 0) {
      await commitKeys(next);
      logger.info('key_permanent_downgraded', { userId, count: downgraded, hours });
    }
    return downgraded;
  });
}

// ---- 配额 ----

// totalLimit 归一化结果按「对象身份」缓存：同一个 Key 的记录副本共享同一个 totalLimit 引用，
// 因此代理每请求不必重复做 Number 转换 + 正则归一化。updateLimits 写入新对象后自然换新缓存。
const quotaLimitCache = new WeakMap();

// stats 引用：中继每请求都会调 getQuotaState，以前在函数体里 require('./stats')，
// 等于每请求一次模块解析。stats 不反向依赖本模块，直接记住引用即可（惰性 + 失败降级）。
let statsRef;
function statsModule() {
  if (statsRef === undefined) {
    try {
      statsRef = require('./stats');
    } catch {
      statsRef = null;
    }
  }
  return statsRef;
}

function quotaLimits(limit) {
  const cached = quotaLimitCache.get(limit);
  if (cached !== undefined) return cached;
  const maxTokens = Number(limit.maxTokens) > 0 ? Number(limit.maxTokens) : 0;
  const maxCost = Number(limit.maxCost) > 0 ? Number(limit.maxCost) : 0;
  const maxRequests = Number(limit.maxRequests) > 0 ? Math.floor(Number(limit.maxRequests)) : 0;
  const out = {
    maxTokens,
    maxCost,
    maxRequests,
    maxTokensStr: maxTokens > 0 ? bignum.normalizeInt(Math.floor(maxTokens)) : '0',
    maxCostStr: maxCost > 0 ? bignum.normalizeDecimal(maxCost) : '0',
    maxRequestsStr: maxRequests > 0 ? bignum.normalizeInt(maxRequests) : '0',
  };
  quotaLimitCache.set(limit, out);
  return out;
}

// 签名: getQuotaState(record) → {maxTokens,maxCost,maxRequests,usedTokens,usedCost,usedRequests,blocked}
//   权威用量来自 lib/stats 的生命周期计数（只增数字以字符串保存）；判定用九位分块比较，
//   不会在超大累计值上丢精度。缺失时回退记录内快照。
function getQuotaState(record) {
  const limit = record && record.totalLimit && typeof record.totalLimit === 'object' ? record.totalLimit : {};
  const lim = quotaLimits(limit);
  const maxTokens = lim.maxTokens;
  const maxCost = lim.maxCost;
  const maxRequests = lim.maxRequests;
  let raw = null;
  try {
    const stats = statsModule();
    if (stats && typeof stats.getKeyLifetimeRaw === 'function') raw = stats.getKeyLifetimeRaw(record.id);
  } catch {
    raw = null;
  }
  if (!raw) {
    const snap = record && record.totalUsage && typeof record.totalUsage === 'object' ? record.totalUsage : {};
    raw = {
      in: bignum.normalizeInt(snap.in),
      out: bignum.normalizeInt(snap.out),
      cache: bignum.normalizeInt(snap.cache),
      cost: bignum.normalizeDecimal(snap.cost),
      requests: bignum.normalizeInt(snap.requests),
    };
  }
  const usedTokensStr = bignum.addIntAll([raw.in, raw.out, raw.cache]);
  const usedCostStr = bignum.normalizeDecimal(raw.cost);
  const usedRequestsStr = bignum.normalizeInt(raw.requests);
  const usedTokens = bignum.toNumber(usedTokensStr);
  const usedCost = bignum.toNumber(usedCostStr);
  const usedRequests = bignum.toNumber(usedRequestsStr);
  let blocked = null;
  if (maxTokens > 0 && bignum.cmpInt(usedTokensStr, lim.maxTokensStr) >= 0) {
    blocked = 'total_token_limit_exceeded';
  } else if (maxCost > 0 && bignum.cmpDecimal(usedCostStr, lim.maxCostStr) >= 0) {
    blocked = 'total_cost_limit_exceeded';
  } else if (maxRequests > 0 && bignum.cmpInt(usedRequestsStr, lim.maxRequestsStr) >= 0) {
    blocked = 'total_request_limit_exceeded';
  }
  return { maxTokens, maxCost, maxRequests, usedTokens, usedCost, usedRequests, blocked };
}

module.exports = {
  assertSafeUrl,
  setAssertSafeUrlForTest,
  createKey,
  resolveKeyByPath,
  resolveKeyAnyByPath,
  findOwnKeyBySlug,
  getKeyById,
  listKeysByUser,
  countKeysByUser,
  countKeys,
  listKeyIds,
  revealKey,
  previewSlug,
  deleteKey,
  destroyKey,
  destroyKeys,
  applyScheduledResets,
  normalizeResetPolicy,
  isResetDue,
  refreshKey,
  touchAutoExtend,
  previewModels,
  updateLimits,
  resetUsage,
  normalizeModelPolicy,
  modelBlockedByPolicy,
  syncModels,
  setPricing,
  joinUpstreamUrl,
  detectUrlVersion,
  cleanupExpired,
  downgradePermanentKeysOfUser,
  purgeUserKeys,
  getQuotaState,
  invalidateIndex,
  PROTOCOLS,
  SLUG_TTL_MIN_HOURS,
  SLUG_TTL_MAX_HOURS,
};
