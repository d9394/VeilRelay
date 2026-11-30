// VeilRelay · lib/proxy.js —— /u/:username/:slug/* 反向中继核心（零 npm 依赖）。
//
// 导出：
//   setAssertSafeUrlForTest(fn) / onKeyDeleted(keyId) / handle(req,res,ctx)
//
// 请求全链路：
//   1. 解析 Key（内存索引 + slug 派生密钥缓存，热路径零磁盘、零 scrypt）
//   2. CORS 预检（OPTIONS）
//   3. 限流：只按整个 Key 维度（keyLimit 的 rpm / tpm）；客户端 IP 不再参与限流
//   4. 读取 body（≤1MB）→ JSON 解析
//   5. tpm 预留（ceil(bodyChars/4) + max_tokens||1024）
//   6. 总量配额（totalLimit：maxTokens / maxCost / maxRequests，0 = 不限）
//   7. SSRF 复检（assertSafeUrl 带 60s 结果缓存）
//   8. 协议互译（请求体 + 上游路径）：openai ↔ anthropic ↔ gemini
//   9. 转发（keep-alive agent、连接 10s / 响应头 30s / 响应体 5min、3xx 不跟随）
//  10. 响应互译（JSON 整体 / SSE 逐事件），提取 usage → stats.recordUsage
//  11. lastProxyAt 内存合并（周期落盘，不阻塞请求）
//
// 安全红线：日志与错误体绝不携带 slug / 上游地址 / 上游错误原文。
'use strict';

const http = require('http');
const https = require('https');
const dns = require('dns');
const zlib = require('zlib');
const logger = require('./logger');
const stats = require('./stats');
const auth = require('./auth');
const cryptoUtil = require('./crypto-util');
const keyManager = require('./key-manager');
const redPackets = require('./red-packets');
const ratelimit = require('./ratelimit');
const core = require('./adapters/core');
const clientIpResolver = require('./client-ip');
const { acceptsGzip } = require('./accept-encoding');

// ---- 常量 ----
let MAX_BODY_BYTES = (() => {
  const mb = Number(process.env.VEIL_MAX_BODY_MB);
  const n = Number.isFinite(mb) && mb > 0 ? Math.floor(mb * 1024 * 1024) : 64 * 1024 * 1024;
  return Math.max(1024 * 1024, n);
})(); // 媒体上传/多模态 base64 默认 64MB，可用 VEIL_MAX_BODY_MB 调整

// 测试用：临时收紧请求体上限（传 null 恢复）
function setMaxBodyBytesForTest(bytes) {
  if (bytes === null || bytes === undefined) {
    const mb = Number(process.env.VEIL_MAX_BODY_MB);
    const n = Number.isFinite(mb) && mb > 0 ? Math.floor(mb * 1024 * 1024) : 64 * 1024 * 1024;
    MAX_BODY_BYTES = Math.max(1024 * 1024, n);
    return MAX_BODY_BYTES;
  }
  const n = Math.floor(Number(bytes));
  MAX_BODY_BYTES = Number.isFinite(n) && n > 0 ? n : 1024;
  return MAX_BODY_BYTES;
}
const MAX_RESP_BYTES = 64 * 1024 * 1024;
const CONNECT_TIMEOUT_MS = 10000;
const HEADER_TIMEOUT_MS = 30000;
const BODY_TIMEOUT_MS = 5 * 60 * 1000;
const DRAIN_GRACE_MS = 1000;
const DEFAULT_KEY_RPM = 600;
const DEFAULT_KEY_TPM = 2000000;
const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';

// 非流式 JSON 响应的 gzip：客户端能收就压（隧道后面通常省 5–7 倍带宽）。
// 只作用于「已经整体缓冲在内存里的 JSON」；SSE 与媒体二进制是边收边发，绝不动。
// 上游被强制 accept-encoding: identity（为了解析 usage），所以这里不会出现双重压缩。
const RELAY_GZIP = process.env.VEIL_RELAY_GZIP !== '0';
const RELAY_GZIP_MIN_BYTES = (() => {
  const n = Number(process.env.VEIL_RELAY_GZIP_MIN_BYTES);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 1024;
})();

// 只有聊天类端点才做协议互译；图片/音频/视频/文件等一律原样透传，
// 避免把 TTS/STT/生图请求误当成聊天请求翻译掉。
// 版本命名空间不参与判定：/v1、/v2、/v4、/v1beta 下的同一端点都按聊天端点处理，
// 上游实际用哪个版本由节点 baseUrl 决定（见 resolveUpstreamVersion / translatedVersion）。
// 版本段也可以完全省略（客户端写 /chat/completions、/responses、/messages）：
// 这类裸端点会在发上游前自动补上版本命名空间（见 core.insertVersion），所以同样算聊天端点。
// 路径判定正则都放在模块级：热路径每请求都要跑，避免重复创建 RegExp 对象。
const CHAT_PATH_RE = /^(?:\/v\d+(?:alpha|beta)?)?\/(?:chat\/completions|messages|responses)\/?$/i;
const GEMINI_CHAT_PATH_RE =
  /^(?:\/v\d+(?:alpha|beta)?)?\/(?:.*\/)?models\/[^/:]+:(?:stream)?generateContent\/?$/i;
const MEDIA_PATH_RE = /^\/(?:.*\/)?(?:images|audio|videos?|files|batches)(?:\/|$)/i;
const MODEL_LIST_PATH_RE = /(?:^|\/)models$/;
// 模型相关端点（清单 / 单条详情）：按 Key 创建时的协议决定拉取路径，不含 gemini 的 :generateContent
const MODEL_ONLY_PATH_RE = /^(?:\/v\d+(?:alpha|beta)?)?\/models(?:\/[^/:]+)?\/?$/i;
const MODEL_IN_PATH_RE = /\/models\/([^:?#/]+)/;
const OPENAI_CHAT_PATH_RE = /\/chat\/completions(?:\?|$)/;
// 裸端点自动补版本段的开关（上游是 Azure deployments / Cloudflare AI Gateway 这类
// 「baseUrl 自带完整端点前缀」时拼不进去，可用 VEIL_AUTO_VERSION=0 整体关掉）
const AUTO_VERSION = process.env.VEIL_AUTO_VERSION !== '0';
// 估算输入 token 时跳过的媒体字段（base64 大字段不能算进 TPM）
const INPUT_MEDIA_KEYS = new Set(['image_url', 'inline_data', 'input_audio', 'file_data', 'image', 'b64_json', 'data', 'audio', 'video']);

function isChatPath(restPath) {
  const p = String(restPath || '');
  return CHAT_PATH_RE.test(p) || GEMINI_CHAT_PATH_RE.test(p);
}

// 真正的媒体/二进制端点（没有 token 概念，只能按次计费）。
// 注意：embeddings / responses / completions 等文本接口虽然不做协议互译，但仍会返回 usage，
// 不能当成媒体，否则会被记成 0 token。
function isMediaPath(restPath) {
  return MEDIA_PATH_RE.test(String(restPath || ''));
}

// ---- 托管地址只允许 AI 接口 ----
// 版本命名空间（/v1/、/v2/、/v1beta/、/api/v1/、/openai/v1/...）整体放行，
// 另外放行不带版本前缀的常见 AI 端点（messages / chat / models / images / audio / videos / files ...）。
// 根路径、/admin、任意业务路径一律拒绝，避免把托管地址当成通用代理。
const VERSIONED_AI_PATH_RE = /^\/(?:(?:api|openai)\/)?v\d+(?:(?:alpha|beta)\d*)?\/.+$/i;
const ROOT_AI_PATH_RE =
  /^\/(?:message(?:s)?(?:\/count_tokens)?|complete|chat(?:\/completions)?|completions|responses|embeddings|moderations|rerank|embed|generate|tags|show|models(?:\/.*)?|images\/(?:generations|edits|variations)|audio\/(?:speech|transcriptions|translations)|videos?(?:\/.*)?|files(?:\/.*)?|batches(?:\/.*)?)\/?$/i;
const AZURE_AI_PATH_RE =
  /^\/openai\/deployments\/[^/]+\/(?:chat\/completions|completions|embeddings|responses|images\/generations|audio\/(?:speech|transcriptions|translations))(?:\/.*)?$/i;
const OLLAMA_AI_PATH_RE = /^\/api\/(?:chat|generate|embed|embeddings|tags|show|version)\/?$/i;

function isUnsafeRelayPath(restPath) {
  const p = String(restPath || '');
  if (p.length > 2048) return true;
  if (p.indexOf('\\') !== -1 || p.indexOf('\0') !== -1 || p.indexOf('//') !== -1) return true;
  if (p.indexOf('/./') !== -1 || p.indexOf('/../') !== -1 || p.slice(-3) === '/..') return true;
  return false;
}

function isAiRelayPath(restPath) {
  const p = String(restPath || '');
  if (p === '' || p === '/') return false;
  if (isUnsafeRelayPath(p)) return false;
  if (VERSIONED_AI_PATH_RE.test(p)) return true;
  if (ROOT_AI_PATH_RE.test(p)) return true;
  if (AZURE_AI_PATH_RE.test(p)) return true;
  if (OLLAMA_AI_PATH_RE.test(p)) return true;
  return false;
}

const RELAY_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
// 设备指纹（浏览器侧注入的 X-Veil-FP），用来给「猜 slug」限流分桶
const DEVICE_FP_RE = /^[A-Za-z0-9._-]{8,128}$/;

// 模型清单端点（GET /v1/models、/v1beta/models、Vertex .../models 等）。
function isModelListPath(restPath, method) {
  if (method !== 'GET' && method !== 'HEAD') return false;
  const p = String(restPath || '').replace(/\/+$/, '');
  return MODEL_LIST_PATH_RE.test(p);
}

// 按 Key 的 modelPolicy 过滤模型清单响应：黑名单剔除命中的，白名单只保留命中的。
function filterModelList(payload, policy) {
  if (!payload || typeof payload !== 'object' || !policy) return false;
  let changed = false;
  for (const key of ['data', 'models']) {
    const list = payload[key];
    if (!Array.isArray(list)) continue;
    const out = list.filter((item) => {
      const name = item && (item.id || item.name || item.model || item.slug);
      if (typeof name !== 'string' || name === '') return true;
      const blocked = keyManager.modelBlockedByPolicy({ modelPolicy: policy }, name);
      if (blocked) changed = true;
      return !blocked;
    });
    if (out.length !== list.length) payload[key] = out;
  }
  return changed;
}

const CORS_ENABLED = process.env.VEIL_CORS !== '0';
const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'access-control-allow-headers':
    'authorization, content-type, x-api-key, x-goog-api-key, anthropic-version, anthropic-beta, openai-organization, x-stainless-lang, accept, cache-control',
  'access-control-expose-headers':
    'x-ratelimit-limit, x-ratelimit-remaining, x-ratelimit-reset, retry-after, request-id, x-request-id',
  'access-control-max-age': '86400',
};

const HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'trailers', 'transfer-encoding', 'upgrade',
]);

// keep-alive agent：中继场景下复用上游连接，显著降低延迟
const agents = {
  'http:': new http.Agent({ keepAlive: true, maxSockets: 128, keepAliveMsecs: 30000 }),
  'https:': new https.Agent({ keepAlive: true, maxSockets: 128, keepAliveMsecs: 30000 }),
};

// ---- assertSafeUrl 可注入（默认 key-manager.assertSafeUrl）----
let assertSafeUrlFn = keyManager.assertSafeUrl;
function setAssertSafeUrlForTest(fn) {
  assertSafeUrlFn = typeof fn === 'function' ? fn : keyManager.assertSafeUrl;
}

// ---- 限流器（进程内）----
const limiters = {
  keyRpm: ratelimit.create({ name: 'proxy-key-rpm', limit: 0, windowMs: 60000 }),
  keyTpm: ratelimit.create({ name: 'proxy-key-tpm', limit: 0, windowMs: 60000 }),
  // 口令猜测防护：只统计「失败的 slug」（成功请求不计入，正常流量不受影响）
  slugGuess: ratelimit.create({ name: 'proxy-slug-guess', limit: 20, windowMs: 60000 }),
  slugGuessWide: ratelimit.create({ name: 'proxy-slug-guess-wide', limit: 60, windowMs: 600000 }),
};

// 同一 keyId 的窗口需按实际限额动态判定：用「按 key 维度取限额」的记录表代替固定 limit。
// 采用「按 key 分桶」的实现：Map<keyId|ip, {rpmWindow, tpmWindow}>
const windows = new Map(); // bucketKey -> {rpm: [{ts}], tpm: [{ts, w}]}
const WINDOW_MAX_KEYS = 20000;

function bucketFor(bucketKey) {
  let b = windows.get(bucketKey);
  if (!b) {
    if (windows.size >= WINDOW_MAX_KEYS) windows.clear();
    b = { rpm: [], tpm: [], tpmUsed: 0 };
    windows.set(bucketKey, b);
  }
  return b;
}

function pruneWindow(arr, now) {
  const cutoff = now - 60000;
  let drop = 0;
  while (drop < arr.length && arr[drop].ts <= cutoff) drop += 1;
  if (drop > 0) arr.splice(0, drop);
}

// tpm 窗口专用：同时返回被裁掉条目的权重和，供桶内 running sum 扣减（O(1) 判定）。
function pruneTpm(arr, now) {
  const cutoff = now - 60000;
  let drop = 0;
  let dropped = 0;
  while (drop < arr.length && arr[drop].ts <= cutoff) {
    dropped += arr[drop].w;
    drop += 1;
  }
  if (drop > 0) arr.splice(0, drop);
  return dropped;
}

// rpm 判定：limit<=0 表示不限
function hitRpm(bucketKey, limit) {
  if (!Number.isFinite(limit) || limit <= 0) return { ok: true, remaining: -1, retryAfter: 0, limit: 0 };
  const now = Date.now();
  const b = bucketFor(bucketKey);
  pruneWindow(b.rpm, now);
  if (b.rpm.length >= limit) {
    const oldest = b.rpm[0];
    const retryAfter = Math.max(1, Math.ceil((oldest.ts + 60000 - now) / 1000));
    return { ok: false, remaining: 0, retryAfter, limit };
  }
  b.rpm.push({ ts: now });
  return { ok: true, remaining: Math.max(0, limit - b.rpm.length), retryAfter: 0, limit };
}

function hitTpm(bucketKey, limit, weight) {
  if (!Number.isFinite(limit) || limit <= 0) return { ok: true, remaining: -1, retryAfter: 0, limit: 0 };
  const now = Date.now();
  const b = bucketFor(bucketKey);
  // 桶内维护 running sum：每请求不再遍历整个 60s 窗口（w:0 条目再多也不会放大判定成本）。
  b.tpmUsed = (b.tpmUsed || 0) - pruneTpm(b.tpm, now);
  if (b.tpmUsed < 0) b.tpmUsed = 0;
  const used = b.tpmUsed;
  if (used + weight > limit) {
    const oldest = b.tpm[0];
    const retryAfter = oldest ? Math.max(1, Math.ceil((oldest.ts + 60000 - now) / 1000)) : 1;
    return { ok: false, remaining: Math.max(0, limit - used), retryAfter, limit };
  }
  b.tpm.push({ ts: now, w: weight });
  b.tpmUsed = used + weight;
  return { ok: true, remaining: Math.max(0, limit - used - weight), retryAfter: 0, limit };
}

function onKeyDeleted(keyId) {
  const suffix = '|' + keyId;
  for (const k of Array.from(windows.keys())) {
    if (k.indexOf(suffix) !== -1) windows.delete(k);
  }
  plainCache.delete(keyId);
}

// ---- 上游凭据的明文缓存 ----
// 每请求都要把 encKey / encBaseUrl 解出来（AES-256-GCM ×2 + base64 解析）。派生密钥已有缓存，
// 但每次仍要跑两遍 GCM 解密并分配 Buffer；这里按「密文指纹」缓存解出的明文，
// 密文一变（refresh / 重新加密）指纹就变，自然失效。安全级别与已有的派生密钥缓存一致
//（明文只在进程内存里，TTL 15 分钟，LRU 上限 512，可用 VEIL_SCRYPT_CACHE=0 一并关掉）。
const PLAIN_CACHE_MAX = 512;
const PLAIN_CACHE_TTL_MS = 15 * 60 * 1000;
const plainCache = new Map(); // keyId -> {sig, baseUrl, upstreamKey, exp}

function plainSig(record) {
  const k = record && record.encKey && typeof record.encKey === 'object' ? record.encKey : {};
  const b = record && record.encBaseUrl && typeof record.encBaseUrl === 'object' ? record.encBaseUrl : {};
  return String(k.salt || '') + '|' + String(k.iv || '') + '|' + String(k.tag || '') + '|' +
    String(b.salt || '') + '|' + String(b.iv || '') + '|' + String(b.tag || '');
}

async function plaintextOf(record, slug) {
  const cacheable = process.env.VEIL_SCRYPT_CACHE !== '0';
  const id = record && typeof record.id === 'string' ? record.id : '';
  const sig = plainSig(record);
  if (cacheable && id !== '') {
    const hit = plainCache.get(id);
    if (hit && hit.sig === sig && hit.exp > Date.now()) return hit;
  }
  const [baseUrl, upstreamKey] = await Promise.all([
    cryptoUtil.decryptWithSlugAsync(slug, record.encBaseUrl),
    cryptoUtil.decryptWithSlugAsync(slug, record.encKey),
  ]);
  const entry = { sig, baseUrl, upstreamKey, exp: Date.now() + PLAIN_CACHE_TTL_MS };
  if (cacheable && id !== '' && baseUrl !== null && baseUrl !== '' && upstreamKey !== null && upstreamKey !== '') {
    if (plainCache.size >= PLAIN_CACHE_MAX) plainCache.delete(plainCache.keys().next().value);
    plainCache.set(id, entry);
  }
  return entry;
}

// 周期清理（由 maintenance 调用）
function sweepWindows() {
  const now = Date.now();
  for (const [k, b] of windows) {
    pruneWindow(b.rpm, now);
    b.tpmUsed = (b.tpmUsed || 0) - pruneTpm(b.tpm, now);
    if (b.tpmUsed < 0) b.tpmUsed = 0;
    if (b.rpm.length === 0 && b.tpm.length === 0) windows.delete(k);
  }
}

// ---- 小工具 ----

function corsHeaders(extra) {
  return CORS_ENABLED ? Object.assign({}, CORS_HEADERS, extra || {}) : Object.assign({}, extra || {});
}

function sendJson(res, status, payload, extra) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  // 一次编码：Buffer.byteLength + res.end(string) 会让 Node 把同一份 JSON 编码两遍。
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const headers = corsHeaders(
    Object.assign(
      {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(body.length),
        'cache-control': 'no-store',
      },
      extra || {}
    )
  );
  res.writeHead(status, headers);
  res.end(body);
}

function num0(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// 上游返回的是网页（HTML）而不是 AI 接口响应？
// 典型来源：baseUrl 填成了网站首页、域名停靠页、网关/防火墙错误页、反代的 404 页面。
// 这类响应绝不能透传给访客：它会以 200 的假象出现，调用方按 JSON 解析只会得到莫名其妙的报错，
// 同时也把上游站点的身份/品牌暴露在托管地址后面。
function isHtmlResponseType(ct) {
  const type = String(ct || '').toLowerCase();
  if (type === '') return false;
  return type.indexOf('text/html') !== -1 || type.indexOf('application/xhtml') !== -1;
}

// 限额解析：显式 0 表示「不限」，缺失/非法才回退默认值（否则无法关掉默认限流）
function pickLimit(v, fallback) {
  if (v === 0 || v === '0') return 0;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function extractModel(restPath, bodyJson) {
  if (bodyJson && typeof bodyJson === 'object' && typeof bodyJson.model === 'string' && bodyJson.model !== '') {
    return bodyJson.model;
  }
  const m = MODEL_IN_PATH_RE.exec(String(restPath || ''));
  return m ? m[1] : '';
}

// 从 multipart 文本字段里取 model（生图编辑 / STT / 视频上传等），只解析前 512KB，
// 避免为了一个字段把几十 MB 的音频/图片整体转成字符串。
function extractMultipartModel(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return '';
  const head = buffer.toString('latin1', 0, Math.min(buffer.length, 512 * 1024));
  const at = head.indexOf('name="model"');
  if (at === -1) return '';
  // Content-Disposition 头之后是空行，再之后才是字段值；只取到下一个换行为止，
  // 避免把后面文件内容里的 CRLF 也扫进来。
  const sep = head.indexOf('\r\n\r\n', at);
  const start = sep !== -1 ? sep + 4 : (() => {
    const lf = head.indexOf('\n\n', at);
    return lf !== -1 ? lf + 2 : -1;
  })();
  if (start < 0) return '';
  const end = head.indexOf('\r\n', start);
  const line = end !== -1 ? head.slice(start, end) : head.slice(start, start + 200);
  return line.indexOf('\n') !== -1 ? line.slice(0, line.indexOf('\n')) : line.trim();
}

function maxTokensOf(bodyJson) {
  if (!bodyJson || typeof bodyJson !== 'object') return 0;
  // chat / legacy completions 用 max_tokens，较新接口用 max_completion_tokens，Responses 用 max_output_tokens
  const raw = bodyJson.max_tokens !== undefined ? bodyJson.max_tokens
    : bodyJson.max_completion_tokens !== undefined ? bodyJson.max_completion_tokens
      : bodyJson.max_output_tokens;
  const a = Number(raw);
  if (Number.isFinite(a) && a > 0) return Math.floor(a);
  const g = bodyJson.generationConfig;
  const b = g && typeof g === 'object' ? Number(g.maxOutputTokens) : NaN;
  return Number.isFinite(b) && b > 0 ? Math.floor(b) : 0;
}

// 输入 token 估算：只数文本，跳过图片/音频/视频的 base64 大字符串，
// 否则一张 5MB 图片会被估成上百万 token，直接撞穿 TPM 限流。
function estimateInputTokens(bodyJson) {
  if (!bodyJson || typeof bodyJson !== 'object') return 0;
  let chars = 0;
  let visited = 0;

  function walk(value, key, depth) {
    if (chars >= 200000 || visited > 20000 || depth > 16) return;
    visited += 1;
    if (typeof value === 'string') {
      if (key && INPUT_MEDIA_KEYS.has(key)) return;
      if (value.length > 8192 && value.indexOf(' ') === -1) return; // base64 / data URL 等
      chars += value.length;
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item, key, depth + 1);
      return;
    }
    if (value && typeof value === 'object') {
      for (const k of Object.keys(value)) walk(value[k], k, depth + 1);
    }
  }

  walk(bodyJson, '', 0);
  return Math.min(100000, Math.ceil(chars / 4));
}

function wantsStream(clientProto, restPath, bodyJson) {
  if (bodyJson && bodyJson.stream === true) return true;
  if (String(restPath || '').indexOf(':streamGenerateContent') !== -1) return true;
  return false;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (fn, val) => {
      if (done) return;
      done = true;
      fn(val);
    };
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        finish(resolve, { tooLarge: true, buffer: Buffer.alloc(0), text: '' });
        req.resume();
        const t = setTimeout(() => {
          try {
            req.destroy();
          } catch {
            /* ignore */
          }
        }, DRAIN_GRACE_MS);
        if (typeof t.unref === 'function') t.unref();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      // 单块（小请求的常态）直接复用，省掉一次整段拷贝。
      const buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      finish(resolve, { tooLarge: false, buffer });
    });
    req.on('error', (err) => finish(reject, err));
    req.on('aborted', () => finish(reject, new Error('client_aborted')));
  });
}

// ---- 版本命名空间（/v1、/v2、/v4、/v1beta…）----
//
// 规则：客户端写 /v1 视为「默认别名」，跟随上游节点自己的版本（节点是 /v4 就发 /v4/…）；
// 客户端显式写 /v2、/v4 等则以客户端为准（视为主动指定）；Gemini 的 v1beta 只在节点也是
// beta 命名空间时才跟随，避免把 /v1beta/models/… 改写成 /v4/models/…。
function versionFamily(v) {
  return /beta/i.test(String(v || '')) ? 'beta' : 'stable';
}

function resolveUpstreamVersion(clientVersion, baseVersion, protocol) {
  const def = core.DEFAULT_VERSION[protocol] || 'v1';
  if (!baseVersion) return clientVersion || def;
  if (protocol === 'gemini') {
    if (versionFamily(baseVersion) !== 'beta') return clientVersion || def;
    return !clientVersion || clientVersion === 'v1' || clientVersion === 'v1beta' ? baseVersion : clientVersion;
  }
  if (versionFamily(baseVersion) === 'beta') return clientVersion || def;
  return !clientVersion || clientVersion === 'v1' ? baseVersion : clientVersion;
}

// 把托管路径里的版本段换成上游该用的版本（同协议透传时用）
function remapPathVersion(restPath, baseVersion, protocol) {
  const p = String(restPath || '');
  const seg = core.findVersionSegment(p);
  if (!seg) return p;
  const effective = resolveUpstreamVersion(seg.version, baseVersion, protocol);
  if (effective === seg.version) return p;
  return p.slice(0, seg.index) + '/' + effective + p.slice(seg.index + seg.length);
}

// 跨协议翻译时目标端点该用哪个版本：节点带版本就跟随，否则用该协议默认版本。
function translatedVersion(baseVersion, protocol) {
  const def = core.DEFAULT_VERSION[protocol] || 'v1';
  if (!baseVersion) return def;
  if (protocol === 'gemini') return versionFamily(baseVersion) === 'beta' ? baseVersion : def;
  return versionFamily(baseVersion) === 'beta' ? def : baseVersion;
}

// 上游 baseUrl 本身就把端点前缀带全了（Azure 的 …/openai/deployments/<x>、Cloudflare
// AI Gateway 的 …/<acct>/<gw>/openai）：这类上游不能再自动补 /vn，否则会拼成
// …/openai/deployments/x/v1/chat/completions 直接 404。
function baseCarriesEndpoint(baseUrl) {
  const raw = String(baseUrl || '');
  if (raw === '') return true;
  if (/gateway\.ai\.cloudflare\.com/i.test(raw)) return true;
  try {
    return /\/deployments\/[^/]+\/?$/i.test(new URL(raw).pathname);
  } catch {
    return false;
  }
}

// 裸端点（客户端没写 /vn）发上游前该用的版本：节点是 /v4 就 /v4，Gemini 默认 /v1beta。
function upstreamPathFor(restPath, baseVersion, protocol, baseUrl) {
  if (!AUTO_VERSION || baseCarriesEndpoint(baseUrl)) return restPath;
  return core.insertVersion(restPath, translatedVersion(baseVersion, protocol), { protocol });
}

// ---- 上游头构造 ----

function buildUpstreamHeaders(reqHeaders, hostHeader, upstreamKey, target) {
  const h = {};
  for (const k of Object.keys(reqHeaders || {})) {
    const lk = String(k).toLowerCase();
    if (
      HOP_HEADERS.has(lk) ||
      lk === 'host' ||
      lk === 'content-length' ||
      lk === 'authorization' ||
      lk === 'x-api-key' ||
      lk === 'x-goog-api-key' ||
      lk === 'accept-encoding' ||
      lk === 'expect' ||
      lk === 'origin' ||
      lk === 'referer'
    ) {
      continue;
    }
    h[lk] = reqHeaders[k];
  }
  h.host = hostHeader; // Host 保留域名（含非默认端口）
  h.authorization = 'Bearer ' + upstreamKey;
  h['x-api-key'] = upstreamKey;
  if (target === 'gemini') h['x-goog-api-key'] = upstreamKey;
  if (target === 'anthropic' && h['anthropic-version'] === undefined) {
    h['anthropic-version'] = DEFAULT_ANTHROPIC_VERSION;
  }
  h['accept-encoding'] = 'identity'; // 保证 usage 可解析、SSE 不被压缩
  return h;
}

function filterResHeaders(headers) {
  const out = {};
  for (const k of Object.keys(headers || {})) {
    const lk = String(k).toLowerCase();
    if (HOP_HEADERS.has(lk) || lk === 'content-length') continue;
    // 上游 CORS 头由本服务统一接管，避免重复/冲突
    if (lk.indexOf('access-control-') === 0) continue;
    out[lk] = headers[k];
  }
  return out;
}

// DNS 结果短缓存：上游域名通常固定，避免每个请求都做一次 lookup。
// 与 key-manager 的 SSRF 判定缓存同口径（60s），IP 变更最多滞后一个窗口。
const PIN_DNS_TTL_MS = 60000;
const PIN_DNS_MAX = 512;
const pinDnsCache = new Map(); // host|family -> {exp, list}

function pinLookup(host, options, callback) {
  const opts = options && typeof options === 'object' ? options : {};
  const family = opts.family === 4 || opts.family === 6 ? opts.family : 0;
  const cacheKey = host + '|' + family;
  const now = Date.now();
  const cached = pinDnsCache.get(cacheKey);
  if (cached && cached.exp > now) {
    if (opts.all) callback(null, cached.list.slice());
    else callback(null, cached.list[0].address, cached.list[0].family);
    return;
  }
  dns.lookup(host, { all: true, family, verbatim: false }, (err, addresses) => {
    if (err) {
      callback(err);
      return;
    }
    const list = Array.isArray(addresses) ? addresses.slice() : [];
    if (list.length === 0) {
      callback(new Error('dns_empty'));
      return;
    }
    // 优先 IPv4：双栈域名常见的 AAAA 记录在部分网络不可达；Node 默认 Happy Eyeballs 能兜底，
    // 但自定义 lookup 只能钉一个地址，所以显式把 IPv4 排到前面。
    list.sort((a, b) => (a.family === 4 ? 0 : 1) - (b.family === 4 ? 0 : 1));
    if (pinDnsCache.size >= PIN_DNS_MAX) pinDnsCache.clear();
    pinDnsCache.set(cacheKey, { exp: now + PIN_DNS_TTL_MS, list });
    if (opts.all) {
      callback(null, list);
      return;
    }
    callback(null, list[0].address, list[0].family);
  });
}

// ---- 转发 ----

// resolve {status, usage, translatedBody?} | {status:0, errCode}（已回 502）| {aborted:true}
function forward(req, res, opts) {
  return new Promise((resolve) => {
    let u;
    try {
      u = new URL(keyManager.joinUpstreamUrl(opts.baseUrl, opts.upstreamPath || ''));
    } catch {
      resolve({ status: 0, usage: null, badUrl: true });
      return;
    }
    const isHttps = u.protocol === 'https:';
    const transport = isHttps ? https : http;
    const headers = buildUpstreamHeaders(req.headers || {}, u.host, opts.upstreamKey, opts.upstreamTarget);
    const bodyBuf = Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(String(opts.body || ''), 'utf8');
    if (opts.method !== 'GET' && opts.method !== 'HEAD') headers['content-length'] = String(bodyBuf.length);
    if (opts.clientAccept) headers.accept = opts.clientAccept;
    if (opts.stream && headers.accept === undefined) headers.accept = 'text/event-stream';

    let settled = false;
    let upReq = null;
    let connectTimer = null;
    let headerTimer = null;
    let bodyTimer = null;
    const clearTimers = () => {
      if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
      if (headerTimer) { clearTimeout(headerTimer); headerTimer = null; }
      if (bodyTimer) { clearTimeout(bodyTimer); bodyTimer = null; }
    };
    const finish = (v) => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolve(v);
    };
    const fail = (code) => {
      finish({ status: 0, usage: null, errCode: code });
      try {
        if (upReq) upReq.destroy();
      } catch {
        /* ignore */
      }
      logger.warn('proxy_upstream_error', { keyId: opts.keyId, stage: code });
      // stage 只是通用故障阶段（timeout / network_error / response_too_large），不含上游地址与正文
      if (!res.headersSent && !res.destroyed) sendJson(res, 502, { error: 'upstream_error', stage: code });
      else {
        try {
          res.end();
        } catch {
          /* ignore */
        }
      }
    };
    res.on('error', () => {});

    connectTimer = setTimeout(() => fail('timeout'), CONNECT_TIMEOUT_MS);
    headerTimer = setTimeout(() => fail('timeout'), HEADER_TIMEOUT_MS);
    upReq = transport.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (isHttps ? 443 : 80),
        path: u.pathname + u.search,
        method: opts.method,
        headers,
        lookup: pinLookup,
        agent: agents[u.protocol],
      },
      onUpstream
    );
    upReq.on('error', () => fail('network_error'));
    upReq.on('socket', (sock) => {
      const clearConnect = () => {
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
      };
      // keep-alive 复用的 socket 不会再次 connect：只在首次连接时挂监听，避免监听器累积
      if (sock.connecting) {
        sock.setMaxListeners(0);
        sock.once('connect', clearConnect);
        sock.once('secureConnect', clearConnect);
      } else {
        clearConnect();
      }
    });
    res.on('close', () => {
      if (!settled) {
        finish({ status: 0, usage: null, aborted: true });
        try {
          if (upReq) upReq.destroy();
        } catch {
          /* ignore */
        }
      }
    });
    if (bodyBuf.length > 0 && opts.method !== 'GET' && opts.method !== 'HEAD') upReq.end(bodyBuf);
    else upReq.end();

    function onUpstream(upRes) {
      if (headerTimer) { clearTimeout(headerTimer); headerTimer = null; }
      bodyTimer = setTimeout(() => fail('timeout'), BODY_TIMEOUT_MS);
      const status = upRes.statusCode || 502;
      const respHeaders = filterResHeaders(upRes.headers);
      const ct = String(upRes.headers['content-type'] || '').toLowerCase();
      upRes.on('error', () => {
        if (!settled) fail('network_error');
        else {
          try {
            res.end();
          } catch {
            /* ignore */
          }
        }
      });

      const isSse = ct.indexOf('text/event-stream') !== -1;

      // HTML 响应一律拦截：不当成接口数据透传，也不做协议互译。
      // 回 404 not_an_ai_endpoint（与「托管地址只放行 AI 路径」同一个错误码），
      // 并在 detail 里带上上游状态码，方便判断到底是「地址填错」还是「上游挂了」。
      if (isHtmlResponseType(ct)) {
        const upstreamStatus = status;
        finish({ status: 404, usage: null });
        logger.warn('proxy_html_response_blocked', { keyId: opts.keyId, upstreamStatus });
        // 先回写再断开上游：destroy 会触发 upRes 的 error/close 兜底分支去 end() 响应
        sendJson(res, 404, {
          error: 'not_an_ai_endpoint',
          message: '上游返回的是 HTML 页面而不是 AI 接口响应；请检查该 Key 的上游地址是否填成了网站地址',
          upstreamStatus,
        });
        try {
          upRes.destroy();
        } catch {
          /* 已断开 */
        }
        return;
      }

      if (isSse && opts.translator) {
        // 流式协议互译：逐事件翻译后写回客户端
        const translator = opts.translator;
        const outHeaders = corsHeaders(
          Object.assign({}, respHeaders, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            'x-accel-buffering': 'no',
          })
        );
        delete outHeaders['content-length'];
        res.writeHead(status, outHeaders);
        upRes.setEncoding('utf8');
        upRes.on('data', (chunk) => {
          let out = '';
          try {
            out = translator.push(chunk);
          } catch {
            out = '';
          }
          if (out !== '' && !res.destroyed) res.write(out);
        });
        upRes.on('end', () => {
          let tail = '';
          try {
            tail = translator.end();
          } catch {
            tail = '';
          }
          if (tail !== '' && !res.destroyed) res.write(tail);
          if (!res.writableEnded) res.end();
          finish({ status, usage: translator.usage() });
        });
        return;
      }

      if (isSse) {
        // 同协议：字节原样 pipe，旁路逐行提取 usage，不保存模型输出正文。
        // 为什么是「字符串 + 游标」而不是「字节扫行」：实测（scratch/bench-sse-usage.js）
        // 整段 Buffer 切行 + 只解码命中行的写法在 240KB/2000 事件的流上反而慢 3–5 倍
        // （每行一个 subarray 视图对象，且 Buffer.indexOf(字符串) 每次都要把参数编码成字节）；
        // StringDecoder 每 chunk 只解码一次、行切分走 V8 的 sliced string，是目前最快的。
        // 唯一的改动是游标 pos（2.2.x 起就有）：避免每行对剩余缓冲整体 slice 造成 O(n²)。
        const { StringDecoder } = require('string_decoder');
        const decoder = new StringDecoder('utf8');
        let pending = '';
        let pos = 0; // 已处理到的下标
        let skippingLine = false;
        const usage = { in: 0, out: 0, cache: 0 };
        let sawUsage = false;
        const consume = (text) => {
          if (skippingLine) {
            const end = text.indexOf('\n');
            if (end === -1) return;
            text = text.slice(end + 1);
            skippingLine = false;
          }
          if (pos > 0) {
            pending = pending.slice(pos);
            pos = 0;
          }
          pending += text;
          let nl;
          while ((nl = pending.indexOf('\n', pos)) !== -1) {
            const line = pending.slice(pos, nl);
            pos = nl + 1;
            // 廉价预筛：整行不含 usage 时逐行解析必然返回 null，跳过 JSON.parse
            if (line.indexOf('usage') === -1) continue;
            const n = mergeSseUsageLine(line, opts.upstreamTarget || 'openai', true);
            if (!n) continue;
            sawUsage = true;
            for (const field of ['in', 'out', 'cache']) {
              if (n[field] !== null) usage[field] = n[field];
            }
          }
          // A huge text-only event must not turn the accounting side channel into
          // an unbounded output buffer. The actual response remains untouched.
          if (pending.length - pos > 1024 * 1024) {
            pending = '';
            pos = 0;
            skippingLine = true;
          }
        };
        upRes.on('data', (chunk) => consume(decoder.write(chunk)));
        res.writeHead(status, corsHeaders(respHeaders));
        upRes.pipe(res);
        upRes.on('end', () => {
          consume(decoder.end() + '\n');
          finish({ status, usage: sawUsage ? usage : null });
        });
        return;
      }

      // 非 JSON 的二进制响应（音频 / 图片 / 视频 / 文件下载）：直接边收边转发，
      // 不再整体缓冲，也不会尝试 UTF-8 解码或 JSON 解析。
      const isJsonResponse = ct.indexOf('json') !== -1;
      if (!opts.responseTranslate && !isJsonResponse) {
        const outHeaders = corsHeaders(respHeaders);
        if (upRes.headers['content-length'] !== undefined) outHeaders['content-length'] = upRes.headers['content-length'];
        res.writeHead(status, outHeaders);
        upRes.pipe(res);
        upRes.on('end', () => {
          finish({
            status,
            usage: opts.media && status >= 200 && status < 300 ? { in: 0, out: 0, cache: 0 } : null,
          });
        });
        return;
      }

      const chunks = [];
      let size = 0;
      upRes.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_RESP_BYTES) {
          try {
            upRes.destroy();
          } catch {
            /* ignore */
          }
          fail('response_too_large');
          return;
        }
        chunks.push(chunk);
      });
      upRes.on('end', () => {
        if (settled) return;
        let buf = Buffer.concat(chunks);
        let outHeaders = respHeaders;
        // 惰性解码：只有确实需要 JSON（usage 提取 / 模型清单过滤 / 响应互译）时才转字符串，
        // 普通大 JSON（例如 /v1/models）不再无条件整包 decode。
        let text = null;
        let textTried = false;
        const bodyText = () => {
          if (textTried) return text;
          textTried = true;
          if (opts.media) return null;
          text = buf.toString('utf8');
          return text;
        };
        let parsed = null;
        let parseTried = false;
        const parsedJson = () => {
          if (parseTried) return parsed;
          parseTried = true;
          const raw = bodyText();
          if (raw === null) return null;
          try {
            parsed = JSON.parse(raw);
          } catch {
            parsed = null;
          }
          return parsed;
        };

        let usage = null;
        // usage 键在 JSON 文本里必然以字面量出现：不含该子串的响应不可能携带 usage，
        // 跳过解码+解析（结果与解析后取不到 usage 完全一致）。
        if (!opts.media && buf.indexOf('usage') !== -1) {
          const body = parsedJson();
          if (body && typeof body === 'object') {
            const u = core.extractUsage(opts.upstreamTarget || 'openai', body);
            if (u.tokensIn || u.tokensOut || u.tokensCache) {
              usage = { in: u.tokensIn, out: u.tokensOut, cache: u.tokensCache };
            }
          }
        }
        // 模型清单按 Key 的黑白名单过滤（黑名单剔除、白名单只留命中项）；
        // 字段形状跟着客户端协议走（gemini {models[]} ↔ openai/anthropic {data[]}）。
        if (opts.modelPath && status >= 200 && status < 300 && isJsonResponse) {
          const body = parsedJson();
          if (body && typeof body === 'object') {
            let changed = opts.modelList ? filterModelList(body, opts.modelPolicy) : false;
            if (core.adaptModelList(body, opts.upstreamTarget || 'openai', opts.clientTarget || 'openai')) changed = true;
            if (changed) {
              buf = Buffer.from(JSON.stringify(body), 'utf8');
              outHeaders = Object.assign({}, respHeaders);
            }
          }
        }
        // 非流式响应互译（仅 2xx 且客户端协议与上游不同）
        if (opts.responseTranslate && status >= 200 && status < 300) {
          const body = parsedJson();
          if (body && typeof body === 'object') {
            try {
              const translated = core.buildResponse(opts.clientTarget, core.parseResponse(opts.upstreamTarget, body));
              const outText = JSON.stringify(translated);
              buf = Buffer.from(outText, 'utf8');
              outHeaders = Object.assign({}, respHeaders, { 'content-type': 'application/json; charset=utf-8' });
              if (translated.usage) {
                const u = core.extractUsage(opts.clientTarget, translated);
                usage = { in: u.tokensIn, out: u.tokensOut, cache: u.tokensCache };
              }
            } catch {
              /* 翻译失败：原样返回上游响应（不破坏可用性） */
            }
          }
        }
        if (!res.headersSent && !res.destroyed) {
          // 大 JSON 响应（非流式 completion、模型清单等）按需 gzip：
          // 客户端明确接受、体积过阈值、上游本身没编码时才压，压不了就原样发。
          let outBuf = buf;
          if (
            RELAY_GZIP &&
            isJsonResponse &&
            opts.method !== 'HEAD' &&
            buf.length >= RELAY_GZIP_MIN_BYTES &&
            outHeaders['content-encoding'] === undefined &&
            acceptsGzip(req.headers ? req.headers['accept-encoding'] : '')
          ) {
            try {
              outBuf = zlib.gzipSync(buf, { level: 4 });
              outHeaders['content-encoding'] = 'gzip';
              outHeaders.vary = 'Accept-Encoding';
            } catch {
              outBuf = buf; // 压缩失败回原字节，绝不影响中继结果
            }
          }
          outHeaders['content-length'] = String(outBuf.length);
          res.writeHead(status, corsHeaders(outHeaders));
          res.end(outBuf);
        }
        // 媒体端点即使上游没给 usage，也记一次请求（按次计费会用到）。
        if (!usage && opts.media && status >= 200 && status < 300) usage = { in: 0, out: 0, cache: 0 };
        finish({ status, usage });
      });
    }
  });
}

// SSE（同协议）：逐行 data: JSON，按上游协议只解析本协议的 usage 字段（last-wins）。
// 不能把同一事件里的 OpenAI 与 Anthropic usage 混在一起，否则缓存会被重复计入。
// 单行版本：流式旁路已经按行切好，直接解析这一行，不再 split 出只含自己的单元素数组。
function mergeSseUsageLine(rawLine, protocol, partial = false) {
  const line = String(rawLine).trim();
  if (line.indexOf('data:') !== 0) return null;
  const payload = line.slice(5).trim();
  if (!payload || payload === '[DONE]') return null;
  // 只有带 usage 的事件才需要 JSON.parse：流式正文块逐块解析太贵，这里先做廉价预筛。
  if (payload.indexOf('usage') === -1) return null;
  let obj = null;
  try {
    obj = JSON.parse(payload);
  } catch {
    return null;
  }
  const n = core.eventUsage(protocol, obj);
  if (!n) return null;
  const merged = { in: n.in, out: n.out, cache: n.cache };
  if (partial) return merged;
  return { in: merged.in || 0, out: merged.out || 0, cache: merged.cache || 0 };
}

// 多行版本（保留给非流式/调试调用）：逐行委托给单行版本，语义完全一致。
function mergeSseUsage(text, protocol, partial = false) {
  const merged = { in: null, out: null, cache: null };
  let saw = false;
  for (const rawLine of String(text).split('\n')) {
    const n = mergeSseUsageLine(rawLine, protocol, true);
    if (!n) continue;
    saw = true;
    if (n.in !== null) merged.in = n.in;
    if (n.out !== null) merged.out = n.out;
    if (n.cache !== null) merged.cache = n.cache;
  }
  if (!saw) return null;
  return partial ? merged : { in: merged.in || 0, out: merged.out || 0, cache: merged.cache || 0 };
}

async function logProxy(record, model, status, startedAt, req) {
  try {
    const info = clientIpInfo(req);
    const ipHash16 = await logger.ipHash(info.ip);
    logger.info('proxy', {
      keyId: record.id,
      slugHash8: String(record.slugHash || '').slice(0, 8),
      model: model || '',
      status,
      latencyMs: Date.now() - startedAt,
      ipHash16,
      edgeProfile: info.profile,
      ipSource: info.source,
      ipDegraded: info.degraded === true,
    });
  } catch {
    /* ignore */
  }
}

// 客户端 IP 统一由 lib/client-ip 解析：策略绑定在监听端口上（req.__edgeProfile），
// 业务代码不再各自读 socket / 代理头，避免 Cloudflare 与 frp 的头被混用。
function clientIpInfo(req) {
  return clientIpResolver.resolveRequest(req, req && req.__edgeProfile);
}

function clientIp(req) {
  return clientIpInfo(req).ip;
}

// 429 统一出口：顺带记一条「这个请求被算进了哪个桶」，否则隧道入口误伤时无从排查。
function sendRateLimited(req, res, payload, headers) {
  try {
    const info = clientIpInfo(req);
    logger.warn('proxy_rate_limited', {
      error: payload && payload.error ? payload.error : '',
      scope: payload && payload.scope ? payload.scope : '',
      edgeProfile: info.profile,
      ipSource: info.source,
      ipDegraded: info.degraded === true,
    });
  } catch {
    /* 日志失败不影响限流响应 */
  }
  sendJson(res, 429, payload, headers);
}

// ---- 入口 ----

// 红包授权地址的固定形状：/u/<用户>/<红包ID>/<slug>/…，红包 ID 是 16 位 hex。
// 与常规路径 /u/<用户>/<slug>/… 共存不打架：常规路径的第三段一定是 /v1、/v1beta
// 这类版本段（不可能恰好是 16 位 hex），而且这里先按常规路径解析，命中就不再往下走。
const GRANT_ID_RE = /^[0-9a-f]{16}$/;

// 解析托管地址 → Key 记录（失败返回 null，绝不抛）：
//   1. 常规：第二段就是 Key 的 slug；
//   2. 红包授权：第二段是红包 ID，第三段才是 slug，剥掉红包 ID 后把剩余路径写回 restPath。
async function resolveRecord(username, slug, restPath, setRest) {
  const direct = await keyManager.resolveKeyByPath(username, slug);
  if (direct || !GRANT_ID_RE.test(slug)) return direct;
  const m = /^\/([^/]+)(\/.*)?$/.exec(String(restPath || ''));
  if (!m) return null;
  const granted = await keyManager.resolveKeyByPath(username, m[1]);
  if (!granted || granted.redPacketId !== slug) return null;
  if (typeof setRest === 'function') setRest(m[2] && m[2] !== '' ? m[2] : '/');
  // resolveKeyByPath 返回的是副本，可以安全打标记（只在本请求内使用）
  granted.grantPath = true;
  return granted;
}

async function handle(req, res, ctx) {
  const startedAt = Date.now();
  const c = ctx && typeof ctx === 'object' ? ctx : {};
  const username = typeof c.username === 'string' ? c.username : '';
  const slug = typeof c.slug === 'string' ? c.slug : '';
  const restPathIn = typeof c.restPath === 'string' && c.restPath !== '' ? c.restPath : '/';
  let restPath = restPathIn;
  const method = String(c.method || req.method || 'GET').toUpperCase();
  const search = typeof c.search === 'string' && c.search !== '' && restPath.indexOf('?') === -1 ? c.search : '';

  try {
    // CORS 预检：不校验 slug（浏览器预检不带鉴权头）
    if (method === 'OPTIONS') {
      res.writeHead(204, corsHeaders({ 'content-length': '0' }));
      res.end();
      return;
    }

    if (!RELAY_METHODS.has(method)) {
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    if (isUnsafeRelayPath(restPath)) {
      sendJson(res, 400, { error: 'invalid_relay_path' });
      return;
    }
    // AI 端点判定：红包授权地址多一段红包 ID（/u/<用户>/<红包ID>/<slug>/v1/…），
    // 要先剥掉才谈得上判定端点，所以「看起来像授权地址」时把判定推迟到解析之后。
    // 其余情况维持原行为：非 AI 路径直接 404（不解析 Key、不触上游、也不计入猜 slug）。
    const looksLikeGrant = GRANT_ID_RE.test(slug) && /^\/[^/]+(\/.*)?$/.test(restPath);
    if (!looksLikeGrant && !isAiRelayPath(restPath)) {
      sendJson(res, 404, {
        error: 'not_an_ai_endpoint',
        message: '托管地址只接受 AI 接口路径（chat / messages / models / images / audio / videos / files 等）',
      });
      return;
    }

    // 口令暴力破解防护：按 IP 统计「失败的 slug」；超阈值直接 429，不再做解密与上游请求。
    // 成功的请求不计数，因此不影响正常租户流量。
    // 只在「解析到真实客户端 IP」时启用：聚合身份（拿不到客户端 IP 的入口）一旦计数，
    // 任何一个攻击者就能把整个入口的用户一起打到 429。
    const ipInfo = clientIpInfo(req);
    const ip = ipInfo.ip;
    // 暴力猜 slug 的限流同样按「设备」分桶：浏览器会带 X-Veil-FP（api.js 全局注入），
    // 脚本/curl 没有指纹就还按 IP —— 否则等于把这道防护关掉。
    const fpHeader = String((req.headers && req.headers['x-veil-fp']) || '');
    const fp = DEVICE_FP_RE.test(fpHeader) ? fpHeader : '';
    const guessKey = 'guess|' + (fp ? 'fp:' + cryptoUtil.hashToken(fp).slice(0, 32) : ip);
    const guessEnforced = fp !== '' || ipInfo.source !== 'aggregate';
    if (
      guessEnforced &&
      (limiters.slugGuess.peek(guessKey).used >= limiters.slugGuess.limit ||
        limiters.slugGuessWide.peek(guessKey).used >= limiters.slugGuessWide.limit)
    ) {
      const retryAfter = 60;
      sendRateLimited(req, res, { error: 'rate_limited', scope: 'slug', retryAfter }, { 'retry-after': String(retryAfter) });
      return;
    }

    const record = await resolveRecord(username, slug, restPath, (effRest) => {
      restPath = effRest;
    });
    if (!record) {
      if (guessEnforced) {
        limiters.slugGuess.hit(guessKey);
        limiters.slugGuessWide.hit(guessKey);
      }
      sendJson(res, 401, { error: 'unauthorized', message: '无效或已过期的托管地址' });
      return;
    }
    // 红包授权地址（record.redPacketId）只能从 /u/<用户>/<红包ID>/<slug>/… 进入：
    // 拿着授权 slug 拼短地址没用，避免它被当成一条普通 Key 到处转发。
    if (record.redPacketId && !record.grantPath) {
      sendJson(res, 401, { error: 'unauthorized', message: '无效或已过期的托管地址' });
      return;
    }
    if (!isAiRelayPath(restPath)) {
      sendJson(res, 404, {
        error: 'not_an_ai_endpoint',
        message: '托管地址只接受 AI 接口路径（chat / messages / models / images / audio / videos / files 等）',
      });
      return;
    }

    // 解密（派生密钥与明文都有缓存，命中时零开销）—— 用记录自己的 slug：红包授权地址的
    // 第二段是红包 ID，真正的解密凭据是第三段。
    const decryptSlug = record.slug || slug;
    const plain = await plaintextOf(record, decryptSlug);
    const baseUrl = plain.baseUrl;
    const upstreamKey = plain.upstreamKey;
    if (baseUrl === null || baseUrl === '' || upstreamKey === null || upstreamKey === '') {
      sendJson(res, 502, { error: 'key_record_corrupted' });
      return;
    }

    const keyLimit = record.keyLimit && typeof record.keyLimit === 'object' ? record.keyLimit : {};

    // 限流：只按 Key 维度（rpm / tpm）+ 总量配额；不再按客户端 IP 限流
    // （两条隧道后面的 IP 不可靠，按 IP 分桶只会把整条隧道算成一个人）。
    const keyRpm = pickLimit(keyLimit.rpm, DEFAULT_KEY_RPM);
    const keyTpm = pickLimit(keyLimit.tpm, DEFAULT_KEY_TPM);
    const keyBucketKey = 'key|' + record.id;

    const keyRpmRes = hitRpm(keyBucketKey, keyRpm);
    if (!keyRpmRes.ok) {
      sendRateLimited(
        req,
        res,
        { error: 'rate_limited_rpm', scope: 'key', retryAfter: keyRpmRes.retryAfter },
        { 'retry-after': String(keyRpmRes.retryAfter), 'x-ratelimit-limit': String(keyRpmRes.limit), 'x-ratelimit-remaining': '0' }
      );
      return;
    }

    // 读 body（二进制安全）：媒体上传/多模态 base64 可能是几十 MB，不能按文本解码。
    let bodyBuf = Buffer.alloc(0);
    let bodyText = '';
    const reqCt = String((req.headers && req.headers['content-type']) || '').toLowerCase();
    if (method !== 'GET' && method !== 'HEAD') {
      try {
        const rb = await readBody(req, MAX_BODY_BYTES);
        if (rb.tooLarge) {
          sendJson(res, 413, { error: 'payload_too_large' });
          return;
        }
        bodyBuf = rb.buffer;
        // 只对可能是文本的请求体做 UTF-8 解码；multipart / 二进制原样保留。
        if (
          bodyBuf.length > 0 &&
          (reqCt.indexOf('json') !== -1 ||
            reqCt.indexOf('text/') === 0 ||
            reqCt.indexOf('x-www-form-urlencoded') !== -1 ||
            reqCt === '')
        ) {
          bodyText = bodyBuf.toString('utf8');
        }
      } catch {
        sendJson(res, 400, { error: 'body_read_failed' });
        return;
      }
    }
    let bodyJson = null;
    if (bodyText !== '') {
      const looksJson = /^[\s]*[{[]/.test(bodyText.slice(0, 64));
      if (reqCt.indexOf('json') !== -1 || reqCt.indexOf('multipart/form-data') === -1 && looksJson) {
        try {
          bodyJson = JSON.parse(bodyText);
        } catch {
          bodyJson = null;
        }
      }
    }

    // tpm 预留：只数文本（跳过图片/音频 base64），再加上 max_tokens。
    // 媒体/二进制请求没有可估算的文本时按 0 预留，不因为文件大而误触 TPM。
    // 只有真的设了 tpm 上限才算：0 = 不限（默认长这样）时 hitTpm 直接放行，
    // 估算（遍历整个请求体 JSON）纯属白烧 CPU —— 大上下文（几十万字符）下能省掉一次全量遍历。
    let reserve = 0;
    if (keyTpm > 0) reserve = estimateInputTokens(bodyJson) + (bodyJson ? maxTokensOf(bodyJson) || 1024 : 0);
    const keyTpmRes = hitTpm(keyBucketKey, keyTpm, reserve);
    if (!keyTpmRes.ok) {
      sendRateLimited(
        req,
        res,
        { error: 'rate_limited_tpm', scope: 'key', retryAfter: keyTpmRes.retryAfter },
        { 'retry-after': String(keyTpmRes.retryAfter), 'x-ratelimit-remaining': '0' }
      );
      return;
    }

    // 总量配额（累计 token / 累计金额 / 累计调用次数，0 = 不限）
    const quota = keyManager.getQuotaState(record);
    if (quota.blocked) {
      sendJson(res, 403, {
        error: quota.blocked,
        usedTokens: quota.usedTokens,
        maxTokens: quota.maxTokens,
        usedCost: quota.usedCost,
        maxCost: quota.maxCost,
        usedRequests: quota.usedRequests,
        maxRequests: quota.maxRequests,
      });
      // 额度用尽自毁：先把 403 回出去，再在后台删掉这条 Key（destroyKey 幂等、幂等失败不影响响应）
      if (record.autoDeleteOnExhaust === true) {
        void keyManager.destroyKey(record.id, quota.blocked).catch(() => {});
      }
      return;
    }

    // 协议探测与互译
    const clientTarget = core.detectFromPath(restPath);
    const upstreamTarget = core.PROTOCOLS.indexOf(record.protocolFormat) !== -1 ? record.protocolFormat : 'openai';
    // 节点自己的版本命名空间（baseUrl 尾部 /v1 /v2 /v4 /v1beta…）；客户端写 /v1 时跟它走。
    const baseVersion = keyManager.detectUrlVersion(baseUrl);
    // 只有聊天端点（且是写请求）才做协议互译；生图/音频/视频/文件等媒体端点直接透传。
    const translatable = isChatPath(restPath) && (method === 'POST' || method === 'PUT' || method === 'PATCH');
    const needTranslate = translatable && clientTarget !== upstreamTarget;
    const media = !translatable && isMediaPath(restPath) && (method === 'POST' || method === 'PUT' || method === 'PATCH');
    const modelList = isModelListPath(restPath, method);
    // 模型相关端点（/models、/models/<id>）：拉取路径由 Key 创建时的协议决定
    // （gemini → /v1beta/models，其余 → /v1/models；节点自带 /v4 这类命名空间时跟随节点）。
    const modelPath = MODEL_ONLY_PATH_RE.test(restPath);
    const stream = translatable && wantsStream(clientTarget, restPath, bodyJson);

    // 同协议透传同样要把 /v1 这类默认版本段映射到节点自己的版本（例如节点是 /v4 就发 /v4/…）。
    // 客户端完全没写版本段（/chat/completions、/responses、/models…）时自动补上 /vn。
    let upstreamPath = modelPath
      ? core.withVersion(restPath, translatedVersion(baseVersion, upstreamTarget), { protocol: upstreamTarget })
      : upstreamPathFor(remapPathVersion(restPath, baseVersion, clientTarget), baseVersion, clientTarget, baseUrl);
    upstreamPath += search;
    let forwardBody = bodyBuf;
    let translator = null;
    const model = extractModel(restPath, bodyJson) || (bodyJson && typeof bodyJson.model === 'string' ? bodyJson.model : '') ||
      (reqCt.indexOf('multipart/form-data') !== -1 ? extractMultipartModel(bodyBuf) : '');

    // 同协议 OpenAI 流式：默认上游不返回 usage，补 stream_options.include_usage，
    // 否则这条请求既不会进 token 流水，也不会按次计费。
    const isOpenAiChat = upstreamTarget === 'openai' && OPENAI_CHAT_PATH_RE.test(restPath);
    if (stream && isOpenAiChat && bodyJson && typeof bodyJson === 'object' && !Array.isArray(bodyJson)) {
      const so = bodyJson.stream_options && typeof bodyJson.stream_options === 'object' ? bodyJson.stream_options : {};
      if (so.include_usage !== true) {
        bodyJson.stream_options = Object.assign({}, so, { include_usage: true });
        forwardBody = Buffer.from(JSON.stringify(bodyJson), 'utf8');
      }
    }

    // 模型黑/白名单：黑名单命中 → model_blocked；白名单未命中 → model_not_allowed。
    if (model && keyManager.modelBlockedByPolicy(record, model)) {
      const policyMode = record.modelPolicy && record.modelPolicy.mode === 'whitelist' ? 'whitelist' : 'blacklist';
      sendJson(res, 403, {
        error: policyMode === 'whitelist' ? 'model_not_allowed' : 'model_blocked',
        model,
      });
      return;
    }

    if (needTranslate) {
      if (bodyJson === null) {
        sendJson(res, 400, {
          error: 'translation_requires_json',
          message: '跨协议中继需要 JSON 请求体（' + clientTarget + ' → ' + upstreamTarget + '）',
        });
        return;
      }
      let ir = null;
      try {
        ir = core.parseRequest(clientTarget, bodyJson);
      } catch {
        ir = null;
      }
      if (!ir) {
        sendJson(res, 400, { error: 'translation_failed' });
        return;
      }
      if (!ir.model && model) ir.model = model;
      if (!ir.model) {
        sendJson(res, 400, { error: 'model_required', message: '跨协议中继必须指定 model' });
        return;
      }
      ir.stream = stream;
      const upstreamBody = core.buildRequest(upstreamTarget, ir);
      // 翻译后落到 OpenAI 上游的流式请求，同样要求上游返回 usage
      if (stream && upstreamTarget === 'openai') {
        const so = upstreamBody.stream_options && typeof upstreamBody.stream_options === 'object' ? upstreamBody.stream_options : {};
        upstreamBody.stream_options = Object.assign({}, so, { include_usage: true });
      }
      forwardBody = Buffer.from(JSON.stringify(upstreamBody), 'utf8');
      upstreamPath = core.entryPath(upstreamTarget, {
        model: ir.model,
        stream,
        version: translatedVersion(baseVersion, upstreamTarget),
      });
      if (stream) {
        translator = core.createStreamTranslator(upstreamTarget, clientTarget, { model: ir.model });
      }
    }

    // SSRF 复检（key-manager 内有 60s 结果缓存）
    let safe = false;
    try {
      safe = await assertSafeUrlFn(baseUrl);
    } catch {
      safe = false;
    }
    if (!safe) {
      sendJson(res, 403, { error: 'unsafe_base_url' });
      return;
    }

    const acceptHeader = req.headers && typeof req.headers.accept === 'string' ? req.headers.accept : '';
    const result = await forward(req, res, {
      baseUrl,
      upstreamPath,
      upstreamKey,
      method: method === 'HEAD' ? 'HEAD' : method,
      body: forwardBody,
      upstreamTarget,
      clientTarget,
      responseTranslate: needTranslate,
      translator,
      media,
      modelList,
      modelPath,
      modelPolicy: record.modelPolicy,
      stream,
      keyId: record.id,
      clientAccept: acceptHeader,
    });

    if (result && result.badUrl) {
      sendJson(res, 502, { error: 'bad_upstream_url' });
      return;
    }
    if (result && !result.aborted && result.status > 0) {
      let usage = result.usage;
      // 上游成功但没回 usage（部分网关/流式上游会省略）：至少把请求计数与按次价记上，
      // token 记 0、金额标记为「未知」，不要整条请求丢失。
      if (!usage && result.status >= 200 && result.status < 300 && model &&
        method !== 'GET' && method !== 'HEAD') {
        usage = { in: 0, out: 0, cache: 0 };
      }
      if (usage) {
        try {
          stats.recordUsage({
            keyId: record.id,
            userId: record.userId,
            model,
            tokensIn: usage.in,
            tokensOut: usage.out,
            tokensCache: usage.cache,
            status: result.status,
            // 红包授权地址的用量归集到发放它的原 Key：原 Key 的「总消耗」与总额度
            // 反映的是自己用 + 红包发出去的真实用量。
            rollupKeyId: record.redSourceKeyId || '',
          });
        } catch {
          /* 统计失败不影响中继 */
        }
        // 红包授权地址的「空闲回收」计时：只有真正计入调用的请求才算
        // （拉取模型清单是 GET、不产生 usage，因此不刷新空闲计时）。
        if (record.redPacketId) {
          try {
            redPackets.noteGrantUse(record.id);
          } catch {
            /* 计时失败不影响中继 */
          }
        }
      }
      auth.touchLastProxyAt(record.userId); // 内存合并，周期落盘
      // 调用后自动延期：每 10 分钟最多写一次库（异步，不阻塞响应）
      void keyManager.touchAutoExtend(record).catch(() => {});
      void logProxy(record, model, result.status, startedAt, req);
    }
  } catch {
    sendJson(res, 502, { error: 'proxy_internal_error' });
  }
}

module.exports = {
  setAssertSafeUrlForTest,
  setMaxBodyBytesForTest,
  isAiRelayPath,
  onKeyDeleted,
  handle,
  sweepWindows,
  MAX_BODY_BYTES,
};
