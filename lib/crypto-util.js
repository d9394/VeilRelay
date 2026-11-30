// VeilRelay · lib/crypto-util.js —— 加密 slug 的 AES-256-GCM 加解密 + 口令/令牌哈希（零 npm 依赖）。
//
// 威胁模型（库/落盘数据泄露场景）：
//   1. 落盘载荷只有 {salt, iv, ct, tag} 与 slugHash(slug)：其中没有 slug 明文，也没有任何
//      「主密钥」。AES-256-GCM 的 32B 密钥每次由 scrypt(slug, salt, 32, {N:16384,r:8,p:1})
//      现场派生，不落盘、不进日志；进程重启后凭 slug + 载荷即可重新派生。
//   2. 管理员读库无法还原原始 Key：解密必须同时持有 slug 本身；库内仅有
//      sha256(slug + pepper) 摘要（pepper 在 data/.secret），哈希不可逆。slug 为 4–60 位
//      [A-Za-z0-9_-]（字符集 64）；随机 slug 的搜索空间随长度指数增长（64^n），
//      离线爆破不可行的前提是上层保证 slug 足够长且随机（限流兜底在线猜测）。
//   3. marker 帧（randomBytes(16).hex，`marker|plaintext|marker`）在 GCM 认证通过后
//      再做一层格式自校验：用同一 slug 加密的任意合法 GCM 密文（无 marker 包裹）会被拒绝。
//   4. 明文约束：明文不得包含 '|'，否则帧解析非 3 段，解密按约定返回 null。
//   5. 日志红线：本模块任何函数不得把 plaintext/marker/key 写入日志或异常消息；
//      decryptWithSlug 对任何失败（GCM 认证失败、字段非法、派生抛错）一律返回 null。
//
// 性能设计（会话 18 新增）：
//   * scrypt 单次 ~200ms，且同步版会**阻塞事件循环**。因此提供 __Async 变体（crypto.scrypt
//     回调版），中继热路径一律使用异步版；同步版仅为兼容遗留调用/测试而保留。
//   * 派生密钥缓存（deriveKeyAsync）：代理每请求都要解密 encKey/encBaseUrl，若不缓存则每请求
//     两次 scrypt ≈ 400ms 延迟 + 事件循环抖动。缓存键 = sha256(slug) 前 16 位 + salt，
//     仅驻留内存（与 slug 明文同级敏感），LRU 上限 512 条、TTL 15 分钟，
//     可用 VEIL_SCRYPT_CACHE=0 关闭。
'use strict';

const crypto = require('crypto');
const secret = require('./secret');

const SALT_BYTES = 16; // → hex 32 字符
const IV_BYTES = 12;   // GCM 推荐 96 位 IV → hex 24 字符
const MARKER_BYTES = 16; // → hex 32 字符
const KEY_BYTES = 32;  // AES-256
const TAG_BYTES = 16;  // GCM 默认 tag 长度
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 }; // 内存 ≈ 128*N*r = 16MB
const MARKER_RE = /^[0-9a-f]{32}$/;
const SLUG_RE = /^[A-Za-z0-9_-]{4,60}$/;

// ---- 派生密钥缓存 ----
const KEY_CACHE_MAX = 512;
const KEY_CACHE_TTL_MS = 15 * 60 * 1000;
const keyCacheEnabled = process.env.VEIL_SCRYPT_CACHE !== '0';
const keyCache = new Map(); // cacheKey -> {key: Buffer, exp: number}
let keyCacheHits = 0;
let keyCacheMisses = 0;

// slug 的短摘要只取决于 slug 本身，代理每请求都要用：缓存避免重复 sha256。
const slugDigestCache = new Map();
const SLUG_DIGEST_CACHE_MAX = 4096;

function slugDigest(slug) {
  const s = String(slug);
  const hit = slugDigestCache.get(s);
  if (hit !== undefined) return hit;
  const out = crypto.createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 16);
  if (slugDigestCache.size >= SLUG_DIGEST_CACHE_MAX) slugDigestCache.clear();
  slugDigestCache.set(s, out);
  return out;
}

function cacheKeyFor(slug, saltHex) {
  return slugDigest(slug) + ':' + saltHex;
}

function cacheGet(k) {
  if (!keyCacheEnabled) return null;
  const hit = keyCache.get(k);
  if (!hit) {
    keyCacheMisses += 1;
    return null;
  }
  if (hit.exp <= Date.now()) {
    keyCache.delete(k);
    keyCacheMisses += 1;
    return null;
  }
  // 触碰即移到队尾（LRU）
  keyCache.delete(k);
  keyCache.set(k, hit);
  keyCacheHits += 1;
  return hit.key;
}

function cacheSet(k, key) {
  if (!keyCacheEnabled) return;
  if (keyCache.size >= KEY_CACHE_MAX) {
    const oldest = keyCache.keys().next();
    if (!oldest.done) keyCache.delete(oldest.value);
  }
  keyCache.set(k, { key, exp: Date.now() + KEY_CACHE_TTL_MS });
}

// 清空缓存（测试用；进程内无其它调用点）
function clearKeyCache() {
  keyCache.clear();
}

function keyCacheStats() {
  return { size: keyCache.size, hits: keyCacheHits, misses: keyCacheMisses, enabled: keyCacheEnabled };
}

// ---- 密钥派生 ----

// 内部辅助：由 slug + salt 现场派生 32B 密钥（同步版，仅遗留路径/测试使用）。
function deriveKey(slug, saltBuf) {
  return crypto.scryptSync(slug, saltBuf, KEY_BYTES, SCRYPT_OPTIONS);
}

// 异步派生（不阻塞事件循环）；带 LRU 缓存。
function deriveKeyAsync(slug, saltBuf) {
  const saltHex = saltBuf.toString('hex');
  const ck = cacheKeyFor(slug, saltHex);
  const cached = cacheGet(ck);
  if (cached) return Promise.resolve(cached);
  return new Promise((resolve, reject) => {
    crypto.scrypt(String(slug), saltBuf, KEY_BYTES, SCRYPT_OPTIONS, (err, key) => {
      if (err) reject(err);
      else {
        cacheSet(ck, key);
        resolve(key);
      }
    });
  });
}

// 通用异步 scrypt（口令哈希用）
function scryptAsync(password, salt, keylen) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(String(password), salt, keylen, SCRYPT_OPTIONS, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

// ---- 加解密 ----

function buildPayload(key, plaintext) {
  const marker = crypto.randomBytes(MARKER_BYTES).toString('hex');
  const wrapped = `${marker}|${plaintext}|${marker}`;
  const ivBuf = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, ivBuf);
  const ctBuf = Buffer.concat([cipher.update(wrapped, 'utf8'), cipher.final()]);
  return {
    salt: '',
    iv: ivBuf.toString('hex'),
    ct: ctBuf.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  };
}

// 签名: encryptWithSlug(slug: string, plaintext: string): {salt, iv, ct, tag}
// salt=hex16 / iv=hex12 / ct=base64 / tag=base64。同步版（阻塞事件循环，勿用于热路径）。
function encryptWithSlug(slug, plaintext) {
  const saltBuf = crypto.randomBytes(SALT_BYTES);
  const key = deriveKey(slug, saltBuf);
  const out = buildPayload(key, plaintext);
  out.salt = saltBuf.toString('hex');
  return out;
}

// 签名: encryptWithSlugAsync(slug: string, plaintext: string): Promise<{salt, iv, ct, tag}>
async function encryptWithSlugAsync(slug, plaintext) {
  const saltBuf = crypto.randomBytes(SALT_BYTES);
  const key = await deriveKeyAsync(slug, saltBuf);
  const out = buildPayload(key, plaintext);
  out.salt = saltBuf.toString('hex');
  return out;
}

// 内部：解密载荷 → 明文（失败 null）
function decryptWithKey(key, payload) {
  try {
    const ivBuf = Buffer.from(payload.iv, 'hex');
    const tagBuf = Buffer.from(payload.tag, 'base64');
    if (ivBuf.length !== IV_BYTES || tagBuf.length !== TAG_BYTES) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, ivBuf);
    decipher.setAuthTag(tagBuf); // 必须在 update/final 之前调用
    const ptBuf = Buffer.concat([decipher.update(Buffer.from(payload.ct, 'base64')), decipher.final()]);
    const parts = ptBuf.toString('utf8').split('|');
    if (parts.length !== 3) return null; // plaintext 含 '|' 时必然落到这里（见头部约束 4）
    if (parts[0] !== parts[2]) return null; // 前后 marker 必须严格相等（===）
    if (!MARKER_RE.test(parts[0]) || !MARKER_RE.test(parts[2])) return null; // 两端都须 32 位小写 hex
    return parts[1];
  } catch {
    return null;
  }
}

function validatePayloadShape(payload) {
  return (
    payload !== null &&
    typeof payload === 'object' &&
    typeof payload.salt === 'string' &&
    typeof payload.iv === 'string' &&
    typeof payload.ct === 'string' &&
    typeof payload.tag === 'string'
  );
}

// 签名: decryptWithSlug(slug: string, payload: object): string | null
// 任何失败（GCM 认证失败 / 字段缺失或格式非法 / scrypt 抛错 / 非对象输入）
// 一律 catch 返回 null，绝不 throw；返回值与异常都不携带明文或密钥材料。
function decryptWithSlug(slug, payload) {
  try {
    if (!validatePayloadShape(payload)) return null;
    const saltBuf = Buffer.from(payload.salt, 'hex');
    if (saltBuf.length !== SALT_BYTES) return null;
    const key = deriveKey(slug, saltBuf); // slug 非法导致 scrypt 抛错也由外层 catch 兜底
    return decryptWithKey(key, payload);
  } catch {
    return null; // 吞掉一切异常：解密失败不外抛、不进日志
  }
}

// 签名: decryptWithSlugAsync(slug, payload): Promise<string|null> —— 热路径用（走派生密钥缓存）
async function decryptWithSlugAsync(slug, payload) {
  try {
    if (!validatePayloadShape(payload)) return null;
    const saltBuf = Buffer.from(payload.salt, 'hex');
    if (saltBuf.length !== SALT_BYTES) return null;
    const key = await deriveKeyAsync(slug, saltBuf);
    return decryptWithKey(key, payload);
  } catch {
    return null;
  }
}

// ---- 服务端封装（数据只有服务端自己能解开，例如红包里带着的上游凭据） ----
//
// 与「用 slug 加密」的区别：这里没有 slug 可依赖，密钥由 pepper + scope 派生，
// 因此服务端在需要时可以自行解开（领取红包的人不该看到上游 Key，也不该能自己解）。
// 安全性等价于 lib/mailer.js 的 SMTP 口令封装：库 + data/.secret 一起泄露才会失守。

function serverSealKey(scope) {
  return crypto.createHmac('sha256', getPepper()).update('seal|' + String(scope), 'utf8').digest();
}

// 签名: sealServer(scope, plaintext): {iv, ct, tag} —— 明文不得含 '|'
function sealServer(scope, plaintext) {
  const out = buildPayload(serverSealKey(scope), String(plaintext));
  delete out.salt;
  return out;
}

// 签名: openServer(scope, payload): string|null —— 任何失败返回 null，绝不抛
function openServer(scope, payload) {
  try {
    if (!payload || typeof payload !== 'object') return null;
    if (typeof payload.iv !== 'string' || typeof payload.ct !== 'string' || typeof payload.tag !== 'string') return null;
    return decryptWithKey(serverSealKey(scope), payload);
  } catch {
    return null;
  }
}

// ---- 摘要 / 校验 ----

// 签名: slugHash(slug: string): string  sha256(slug + pepper) 的 64 位 hex。
// 中继每请求都要用（索引键），同一个 slug 会反复出现：有界缓存避免重复 sha256。
const SLUG_HASH_CACHE_MAX = 4096;
const slugHashCache = new Map();
function slugHash(slug) {
  const key = String(slug);
  const hit = slugHashCache.get(key);
  if (hit !== undefined) return hit;
  const out = crypto.createHash('sha256').update(key + getPepper(), 'utf8').digest('hex');
  if (slugHashCache.size >= SLUG_HASH_CACHE_MAX) slugHashCache.clear();
  slugHashCache.set(key, out);
  return out;
}

// 签名: hashToken(token: string): string  HMAC-SHA256(pepper, token) —— 令牌只存摘要，库泄露不可冒用。
// 同一个会话令牌 / 设备指纹会被反复用来鉴权：有界缓存避免每请求一次 HMAC。
const HASH_TOKEN_CACHE_MAX = 4096;
const hashTokenCache = new Map();
function hashToken(token) {
  const key = String(token);
  const hit = hashTokenCache.get(key);
  if (hit !== undefined) return hit;
  const out = crypto.createHmac('sha256', getPepper()).update(key, 'utf8').digest('hex');
  if (hashTokenCache.size >= HASH_TOKEN_CACHE_MAX) hashTokenCache.clear();
  hashTokenCache.set(key, out);
  return out;
}

// 清空摘要缓存（pepper 变更 / 测试用）
function clearHashCaches() {
  slugHashCache.clear();
  hashTokenCache.clear();
}

// 签名: randomToken(bytes?: number): string —— hex 令牌（默认 32B → 64 hex）
function randomToken(bytes) {
  const n = Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes) : 32;
  return crypto.randomBytes(n).toString('hex');
}

// 签名: validateSlug(slug: string): boolean  4–60 位，字母数字及 - _。
//   用于校验既有 Key 的 slug（老 Key 更短也继续可用）。
function validateSlug(slug) {
  return typeof slug === 'string' && SLUG_RE.test(slug);
}

// 签名: validateNewSlug(slug: string): boolean  4–60 位。
//   新建 Key 同样用 4–60 位；口令空间靠「失败 slug 限流」兜底，建议随机生成 ≥16 位。
const NEW_SLUG_RE = /^[A-Za-z0-9_-]{4,60}$/;
function validateNewSlug(slug) {
  return typeof slug === 'string' && NEW_SLUG_RE.test(slug);
}

// ---- 口令哈希 ----

// 签名: hashPassword(password: string): Promise<string>  形如 `saltHex:hashHex`（salt 16B / hash 64B）
async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const key = await scryptAsync(password, salt, 64);
  return salt + ':' + key.toString('hex');
}

// 签名: verifyPassword(password: string, stored: string): Promise<boolean>
// 兼容 hex（128 字符）与 base64 两种历史编码；任何异常 → false，绝不抛。
async function verifyPassword(password, stored) {
  try {
    if (typeof stored !== 'string') return false;
    const idx = stored.indexOf(':');
    if (idx <= 0) return false;
    const salt = stored.slice(0, idx);
    const hashText = stored.slice(idx + 1);
    if (salt === '' || hashText === '') return false;
    // 长度推断编码：128 → hex(64B)；88 → base64(64B)
    const isHex = /^[0-9a-f]+$/i.test(hashText) && hashText.length % 2 === 0;
    const expected = isHex ? Buffer.from(hashText, 'hex') : Buffer.from(hashText, 'base64');
    if (expected.length === 0) return false;
    const actual = await scryptAsync(password, salt, expected.length);
    if (actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

// ---- pepper（slugHash / tokenHash 用）----
// 唯一读取入口在 lib/secret.js：进程内单例、原子写、内容非法时 fail-closed（不覆盖），
// 与 logger.ipHash 共用同一份缓存，避免两处各读一遍时出现分叉。

// 签名: getPepper(): string  读 data/.secret（32B hex）
function getPepper() {
  return secret.getPepper();
}

module.exports = {
  encryptWithSlug,
  encryptWithSlugAsync,
  decryptWithSlug,
  decryptWithSlugAsync,
  sealServer,
  openServer,
  slugHash,
  hashToken,
  hashPassword,
  verifyPassword,
  randomToken,
  validateSlug,
  validateNewSlug,
  getPepper,
  clearKeyCache,
  clearHashCaches,
  keyCacheStats,
  SALT_BYTES,
  IV_BYTES,
  KEY_BYTES,
  TAG_BYTES,
};
