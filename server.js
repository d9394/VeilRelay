// VeilRelay · server.js —— HTTP 服务骨架（零 npm 依赖，仅 Node 内置模块）。
//
// 职责：
//   1. http.createServer + 路由分发（按 method + pathname）：
//        /api/*            -> API（body ≤ 1MB 流式限流 + JSON 解析 + IP 限流）
//        /u/:user/:slug/*  -> lib/proxy.handle（四协议中继 + CORS 预检）
//        GET/HEAD 其余路径 -> 静态服务 public/（内存+gzip 缓存 / 无后缀页面路由 / 穿越防护）
//   2. 生命周期：SIGINT/SIGTERM 先关监听、再 flushAll + stats.flush 后 exit(0)（只注册一次）
//   3. 可编程启动：startServer(options)（测试用 PORT=0 取实际端口）
//   4. 安全：CSP / nosniff / Referrer-Policy / X-Frame-Options；令牌只存摘要；错误体不泄露内部细节
'use strict';

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');

const store = require('./lib/store');
const logger = require('./lib/logger');
const cryptoUtil = require('./lib/crypto-util');
const secret = require('./lib/secret');
const auth = require('./lib/auth');
const mailer = require('./lib/mailer');
const keyManager = require('./lib/key-manager');
const keyLookup = require('./lib/key-lookup');
const publicKeys = require('./lib/public-keys');
const redPackets = require('./lib/red-packets');
const stats = require('./lib/stats');
const proxy = require('./lib/proxy');
const maintenance = require('./lib/maintenance');
const ratelimit = require('./lib/ratelimit');
const clientIp = require('./lib/client-ip');
const events = require('./lib/events');
const { parseAcceptGzip } = require('./lib/accept-encoding');

const DEFAULT_PORT = 7301;
const DEFAULT_HOST = '0.0.0.0';
const MAX_BODY_BYTES = 1024 * 1024;
const BODY_LIMIT_DRAIN_GRACE_MS = 1000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const NOT_FOUND_PAGE = path.join(PUBLIC_DIR, '404.html');
const VERSION = '2.6.0';

// /u/:username/:slug/* 通配路由
const U_ROUTE_RE = /^\/u\/([^/]+)\/([^/]+)(\/.*)?$/;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf',
};

const COMPRESSIBLE = new Set(['.html', '.htm', '.css', '.js', '.mjs', '.json', '.txt', '.svg', '.xml']);

function contentTypeFor(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return Object.prototype.hasOwnProperty.call(MIME_TYPES, ext) ? MIME_TYPES[ext] : 'application/octet-stream';
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'SAMEORIGIN',
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; " +
    "script-src 'self' 'unsafe-inline'; connect-src 'self'; font-src 'self'; " +
    "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

// API JSON 响应的 gzip 阈值/开关：密钥列表、用户列表、统计这类响应动辄几十 KB，
// 在 Cloudflare / frp 隧道后面压缩率通常 5–10 倍（省的是真实带宽与首屏时间）。
// 低于阈值不压（压完可能更大，还多一次分配）；VEIL_API_GZIP=0 可整体关掉。
const API_GZIP_ENABLED = process.env.VEIL_API_GZIP !== '0';
const API_GZIP_MIN_BYTES = (() => {
  const n = Number(process.env.VEIL_API_GZIP_MIN_BYTES);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 1024;
})();

// 客户端是否接受 gzip（复用静态资源那套 accept-encoding 解析 + 有界缓存）
function clientAcceptsGzip(res) {
  const req = res && res.req;
  const raw = req && req.headers ? req.headers['accept-encoding'] : '';
  return typeof raw === 'string' && raw !== '' && useGzipFor(raw, true);
}

function sendJson(res, status, payload) {
  if (res.headersSent || res.writableEnded) return;
  // 一次编码：先 byteLength 再 end(string) 会让 Node 把同一份 JSON 编码两遍。
  let body = Buffer.from(JSON.stringify(payload), 'utf8');
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (API_GZIP_ENABLED && body.length >= API_GZIP_MIN_BYTES && clientAcceptsGzip(res)) {
    try {
      body = zlib.gzipSync(body, { level: 5 });
      headers['Content-Encoding'] = 'gzip';
      headers.Vary = 'Accept-Encoding';
    } catch {
      /* 压缩失败就回明文：绝不影响响应本身 */
    }
  }
  headers['Content-Length'] = body.length;
  res.writeHead(status, headers);
  res.end(body);
}

// 跳转：与静态响应共用安全头，且不留缓存（避免 301 把旧规则钉在浏览器里）
function redirect(res, status, location) {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(status, Object.assign({}, SECURITY_HEADERS, {
    Location: location,
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': 0,
    'Cache-Control': 'no-store',
  }));
  res.end();
}

// 日志红线：/u/:username/:slug/... 的 slug 明文绝不能进日志
// 红包授权地址 /u/<用户>/<红包ID>/<slug>/… 的 slug 在第三段，同样要遮掉。
function safeLogPath(u) {
  if (!u) return null;
  const m = U_ROUTE_RE.exec(u.pathname);
  if (!m) return u.pathname;
  const rest = m[3] || '';
  const inner = /^\/[^/]+(\/.*)?$/.exec(rest);
  if (inner && /^[0-9a-f]{16}$/.test(m[2])) {
    return '/u/[MASKED]/[MASKED]/[MASKED]' + (inner[1] || '');
  }
  return '/u/[MASKED]/[MASKED]' + rest;
}

// ---- 请求体读取 ----
function readRequestBody(req, res, maxBytes) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    let settled = false;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        // 先冲刷 413 再 drain（立即 destroy 会让 Windows 回环下的客户端连 413 一起丢掉）
        res.writeHead(413, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength('{"error":"payload_too_large"}'),
        });
        res.end('{"error":"payload_too_large"}', 'utf8', () => {
          const forceDestroy = () => {
            try {
              req.destroy();
            } catch {
              /* socket 已失效 */
            }
          };
          const graceTimer = setTimeout(forceDestroy, BODY_LIMIT_DRAIN_GRACE_MS);
          if (typeof graceTimer.unref === 'function') graceTimer.unref();
          req.on('end', () => {
            clearTimeout(graceTimer);
            forceDestroy();
          });
          req.on('error', () => clearTimeout(graceTimer));
          req.resume();
        });
        settle({ tooLarge: true, buf: null });
        return;
      }
      chunks.push(chunk);
    });
    // 单 chunk 直接复用，避免整块复制；空数组仍走 Buffer.concat([]) 得到空 Buffer。
    req.on('end', () => settle({
      tooLarge: false,
      aborted: false,
      buf: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks),
    }));
    req.on('aborted', () => settle({ tooLarge: false, aborted: true, buf: null }));
    req.on('error', () => settle({ tooLarge: false, aborted: true, buf: null }));
  });
}

// ============================================================================
// IP 限流（内存滑动窗口）
// ============================================================================
const limiters = {
  captcha: ratelimit.create({ name: 'captcha', limit: 30, windowMs: 60000 }),
  register: ratelimit.create({ name: 'register', limit: 10, windowMs: 60000 }),
  login: ratelimit.create({ name: 'login', limit: 10, windowMs: 60000 }),
  loginWide: ratelimit.create({ name: 'login-wide', limit: 40, windowMs: 600000 }),
  checkin: ratelimit.create({ name: 'checkin', limit: 10, windowMs: 60000 }),
  preview: ratelimit.create({ name: 'key-preview', limit: 60, windowMs: 60000 }),
  ticket: ratelimit.create({ name: 'sse-ticket', limit: 60, windowMs: 60000 }),
  invite: ratelimit.create({ name: 'invite-create', limit: 20, windowMs: 60000 }),
  redeem: ratelimit.create({ name: 'points-redeem', limit: 30, windowMs: 60000 }),
  profile: ratelimit.create({ name: 'profile', limit: 20, windowMs: 60000 }),
  mailcode: ratelimit.create({ name: 'email-code', limit: 15, windowMs: 60000 }),
  mailsend: ratelimit.create({ name: 'mail-test', limit: 10, windowMs: 60000 }),
  reset: ratelimit.create({ name: 'password-reset', limit: 10, windowMs: 60000 }),
  write: ratelimit.create({ name: 'api-write', limit: 120, windowMs: 60000 }),
  // 红包：发（登录态，20 积分一次）比领（匿名 + 人机验证）收紧一些
  rpCreate: ratelimit.create({ name: 'red-packet-create', limit: 20, windowMs: 60000 }),
  rpClaim: ratelimit.create({ name: 'red-packet-claim', limit: 20, windowMs: 60000 }),
  // Key 查询：匿名也能查红包授权地址，所以按设备单独限流；正常人手点几下远到不了 30 次/分
  lookup: ratelimit.create({ name: 'key-lookup', limit: 30, windowMs: 60000 }),
};

const ipHashCache = new Map();

// 每个监听端点自带「入口 profile」（见 lib/client-ip.js）：策略由端点决定，业务代码不读头。
function edgeProfileOf(req) {
  return req && typeof req.__edgeProfile === 'string' ? req.__edgeProfile : 'direct';
}

function resolveEdgeIp(req) {
  return clientIp.resolveRequest(req, edgeProfileOf(req));
}

async function ipHashOfValue(ip) {
  const key = ip || 'unknown';
  const cached = ipHashCache.get(key);
  if (cached) return cached;
  let h = 'unknown';
  try {
    h = await logger.ipHash(key);
  } catch {
    h = 'unknown';
  }
  if (ipHashCache.size > 10000) ipHashCache.clear();
  ipHashCache.set(key, h);
  return h;
}

async function ipKeyOf(req) {
  return ipHashOfValue(resolveEdgeIp(req).ip);
}

// ---- 设备指纹（限流分桶用） ----
// 站内所有限流都按「设备」而不是 IP 分桶：同一出口 IP（NAT、公司网、隧道聚合身份）
// 下的不同浏览器互不影响。浏览器侧由 public/js/api.js 在每个请求上带 X-Veil-FP；
// EventSource 不能带请求头，走 ?fp= 查询参数。
// 没有指纹的客户端（脚本、curl、关闭 JS）才退回 IP 桶 —— 否则等于给这类客户端取消限流。
const DEVICE_FP_RE = /^[A-Za-z0-9._-]{8,128}$/;

function fingerprintOf(req, u) {
  const header = req && req.headers ? req.headers['x-veil-fp'] : '';
  if (typeof header === 'string' && DEVICE_FP_RE.test(header)) return header;
  let q = '';
  if (u && u.searchParams) q = u.searchParams.get('fp') || '';
  else if (req && typeof req.url === 'string') {
    try {
      q = new URL(req.url, 'http://veilrelay.invalid').searchParams.get('fp') || '';
    } catch {
      q = '';
    }
  }
  return typeof q === 'string' && DEVICE_FP_RE.test(q) ? q : '';
}

// 落库/落桶只存摘要：指纹原文不进日志、不进限流表的键名
function deviceHash(fp) {
  try {
    return cryptoUtil.hashToken(fp).slice(0, 32);
  } catch {
    return '';
  }
}

async function deviceKeyOf(req, u) {
  const fp = fingerprintOf(req, u);
  const h = fp ? deviceHash(fp) : '';
  if (h) return 'fp:' + h;
  return 'ip:' + (await ipKeyOf(req));
}

// 实时推送辅助（失败绝不影响业务）：account = 单个账号的积分/邀请变化，admin = 站点级数据变化
function notifyAccount(userId, action) {
  if (typeof userId !== 'string' || userId === '') return;
  try {
    events.publishAccount(userId, action || 'changed');
  } catch {
    /* ignore */
  }
}

function notifyAdmin(action) {
  try {
    events.publishAdmin(action || 'changed');
  } catch {
    /* ignore */
  }
}

async function limited(req, res, limiter) {
  const info = resolveEdgeIp(req);
  let url = null;
  try {
    url = new URL(req.url, 'http://veilrelay.invalid');
  } catch {
    url = null;
  }
  const fp = fingerprintOf(req, url);
  const h = fp ? deviceHash(fp) : '';
  const key = h ? 'fp:' + h : 'ip:' + (await ipHashOfValue(info.ip));
  const r = limiter.hit(key);
  if (!r.ok) {
    // 只记被拒的一次（含解析策略），排障时能看出「是不是把同一台设备/整条隧道算成一个人」
    let pathForLog = null;
    try {
      pathForLog = safeLogPath(url || new URL(req.url, 'http://veilrelay.invalid'));
    } catch {
      pathForLog = null;
    }
    logger.warn('api_rate_limited', {
      limiter: limiter.name,
      path: pathForLog,
      bucket: h ? 'device' : 'ip',
      edgeProfile: info.profile,
      ipSource: info.source,
      ipDegraded: info.degraded === true,
      retryAfter: r.retryAfterSec,
    });
    sendJson(res, 429, { error: 'rate_limited', retryAfter: r.retryAfterSec });
    return true;
  }
  return false;
}

// ---- 错误映射 ----
function apiError(res, err) {
  const status = err && typeof err.code === 'number' ? err.code : 500;
  const payload = { error: err && err.message ? err.message : 'internal_error' };
  if (err && err.data) payload.detail = err.data;
  if (status >= 500) logger.error('api_handler_error', { message: err && err.message, stack: err && err.stack });
  sendJson(res, status, payload);
}

// ---- 安全视图 ----
function toSafeKey(k) {
  const quota = keyManager.getQuotaState(k);
  const life = stats.getKeyLifetime(k.id);
  return {
    id: k.id,
    userId: k.userId,
    username: k.username,
    slugHash8: String(k.slugHash || '').slice(0, 8),
    protocolFormat: k.protocolFormat,
    expiresAt: k.expiresAt === undefined ? null : k.expiresAt,
    createdAt: k.createdAt,
    lastRefreshedAt: k.lastRefreshedAt === undefined ? null : k.lastRefreshedAt,
    ipLimit: k.ipLimit || null,
    keyLimit: k.keyLimit || null,
    totalLimit: k.totalLimit || null,
    modelPricing: k.modelPricing || {},
    models: k.models || [],
    modelPolicy: k.modelPolicy || { mode: 'blacklist', models: [] },
    autoExtend: k.autoExtend === true,
    autoDeleteOnExhaust: k.autoDeleteOnExhaust === true,
    resetPolicy: k.resetPolicy || { mode: 'none', atMinute: null, hours: null, lastResetAt: null },
    note: k.note || '',
    totalUsage: {
      in: life.in,
      out: life.out,
      cache: life.cache,
      cost: life.cost,
      costKnown: life.costKnown,
      requests: life.requests,
    },
    quota: {
      maxTokens: quota.maxTokens,
      maxCost: quota.maxCost,
      maxRequests: quota.maxRequests,
      usedTokens: quota.usedTokens,
      usedCost: quota.usedCost,
      usedRequests: quota.usedRequests,
      blocked: quota.blocked,
    },
  };
}

function toSafeUserRow(u, keyCount) {
  return {
    id: u.id,
    username: u.username,
    role: u.role,
    email: u.email || null,
    points: u.points || 0,
    createdAt: u.createdAt === undefined ? null : u.createdAt,
    lastProxyAt: u.lastProxyAt === undefined ? null : u.lastProxyAt,
    lastLoginAt: u.lastLoginAt === undefined ? null : u.lastLoginAt,
    lastActiveAt: auth.lastActiveAt(u),
    keyCount: keyCount || 0,
  };
}

// ============================================================================
// API 分发
// ============================================================================
async function dispatchApi(req, res, u, body) {
  const method = req.method;
  const p = u.pathname;

  // ---------- 实时事件（SSE） ----------
  // EventSource 不能带 Authorization：先 POST 取一次性 ticket，再 GET /api/events?ticket=…
  if (p === '/api/events/ticket' && method === 'POST') {
    if (await limited(req, res, limiters.ticket)) return;
    const ctx = await requireAuth(req, res, ['stats:read']);
    if (!ctx) return;
    const issued = events.issueTicket(ctx);
    if (!issued) {
      sendJson(res, 400, { error: 'invalid_session' });
      return;
    }
    sendJson(res, 200, issued);
    return;
  }
  if (p === '/api/events' && method === 'GET') {
    const seat = events.consumeTicket(u.searchParams.get('ticket') || '');
    if (!seat) {
      sendJson(res, 401, { error: 'invalid_ticket' });
      return;
    }
    const sub = events.subscribe(req, res, { userId: seat.userId, isAdmin: seat.isAdmin });
    if (!sub.ok) {
      // 流还没开始写，仍可回普通 JSON 错误
      if (!res.headersSent) sendJson(res, 429, { error: sub.reason || 'too_many_streams' });
      else sub.close && sub.close();
      return;
    }
    return; // 长连接：不再写任何东西，由 lib/events 接管
  }
  // 公开实时流：首页平台统计与公开 Key 目录是匿名可读的，所以这条流不要求登录，
  // 但只推「有变化」的信号（不带用户数据），并按设备（缺指纹时按 IP）+ 全站总量设硬上限。
  if (p === '/api/public/events' && method === 'GET') {
    const bucket = await deviceKeyOf(req, u);
    const sub = events.subscribePublic(req, res, { bucket });
    if (!sub.ok) {
      if (!res.headersSent) sendJson(res, 429, { error: sub.reason || 'too_many_streams' });
      else sub.close && sub.close();
      return;
    }
    return;
  }

  // ---------- 公共 ----------
  if (p === '/api/health' && method === 'GET') {
    // 只回存活信号：不暴露版本号 / Node 版本（便于攻击者挑 CVE）
    sendJson(res, 200, { ok: true, uptime: Math.floor(process.uptime()), ts: Date.now() });
    return;
  }
  if (p === '/api/auth/register-admin' && method === 'GET') {
    // 仅用于前端判断「是否需要初始化」与「注册是否需要邮箱验证」；不返回管理员用户名（避免未授权枚举）
    sendJson(res, 200, { needsInit: await auth.needsInit(), mailEnabled: await auth.isMailEnabled() });
    return;
  }
  if (p === '/api/auth/captcha' && method === 'GET') {
    if (await limited(req, res, limiters.captcha)) return;
    sendJson(res, 200, await auth.issueCaptcha());
    return;
  }
  if (p === '/api/auth/register' && method === 'POST') {
    if (await limited(req, res, limiters.register)) return;
    if (await auth.needsInit()) {
      const created = await auth.registerAdmin(body);
      sendJson(res, 200, { username: created.username, role: created.role });
    } else {
      const created = await auth.registerWithInvite(body);
      sendJson(res, 200, { username: created.username, role: created.role });
    }
    return;
  }
  if (p === '/api/auth/login' && method === 'POST') {
    if (await limited(req, res, limiters.login)) return;
    if (await limited(req, res, limiters.loginWide)) return;
    // 密码登录同样先过人机验证（与注册、发信同一套无状态挑战）：
    // 撞库 / 批量爆破要为每一次尝试付一次工作量证明，配合下面的双档限流。
    if (!(await auth.verifyCaptcha(body.captchaId, body.captchaAnswer, body.captchaEnv))) {
      sendJson(res, 400, { error: 'captcha_invalid' });
      return;
    }
    sendJson(res, 200, await auth.login(body));
    return;
  }
  // 邮箱 + 验证码登录（免密码）：验证码由 /api/auth/email/code 的 purpose='login' 签发，
  // 而发码那一步已经要求人机验证 + 真实收信，所以这一步不再重复要人机验证
  // （否则用户去邮箱取码超过挑战有效期就会白跑一趟）。
  if (p === '/api/auth/login/email' && method === 'POST') {
    if (await limited(req, res, limiters.login)) return;
    if (await limited(req, res, limiters.loginWide)) return;
    sendJson(res, 200, await auth.loginWithEmailCode({ email: body.email, code: body.emailCode === undefined ? body.code : body.emailCode }));
    return;
  }

  // ---------- 邮箱验证码（注册 / 找回密码 / 绑定邮箱）----------
  // 公开用途必须先过人机验证；绑定邮箱需要已登录（profile:write）并与本人绑定。
  if (p === '/api/auth/email/code' && method === 'POST') {
    if (await limited(req, res, limiters.mailcode)) return;
    const purpose = String(body.purpose === undefined ? '' : body.purpose);
    if (purpose === 'bind') {
      const ctx = await requireAuth(req, res, ['profile:write']);
      if (!ctx) return;
      const ipHash = await ipKeyOf(req);
      sendJson(res, 200, await auth.issueEmailCode({ purpose, email: body.email, userId: ctx.user.id, ipHash }));
      return;
    }
    if (!(await auth.verifyCaptcha(body.captchaId, body.captchaAnswer, body.captchaEnv))) {
      sendJson(res, 400, { error: 'captcha_invalid' });
      return;
    }
    const ipHash = await ipKeyOf(req);
    sendJson(res, 200, await auth.issueEmailCode({ purpose, email: body.email, ipHash }));
    return;
  }
  if (p === '/api/auth/email/bind' && method === 'POST') {
    const ctx = await requireAuth(req, res, ['profile:write']);
    if (!ctx) return;
    if (await limited(req, res, limiters.profile)) return;
    sendJson(res, 200, await auth.bindEmail(ctx.user.id, { email: body.email, code: body.emailCode === undefined ? body.code : body.emailCode }));
    return;
  }
  if (p === '/api/auth/email' && method === 'DELETE') {
    const ctx = await requireAuth(req, res, ['profile:write']);
    if (!ctx) return;
    if (await limited(req, res, limiters.profile)) return;
    sendJson(res, 200, await auth.unbindEmail(ctx.user.id, { password: body.password }));
    return;
  }
  if (p === '/api/auth/password/reset' && method === 'POST') {
    if (await limited(req, res, limiters.reset)) return;
    sendJson(res, 200, await auth.resetPasswordByEmail({
      email: body.email,
      code: body.emailCode === undefined ? body.code : body.emailCode,
      newPassword: body.newPassword,
      confirmPassword: body.confirmPassword,
    }));
    return;
  }
  if (p === '/api/public/stats' && method === 'GET') {
    // 首页展示用的平台流量（只含聚合数字，绝无用户/Key 维度信息）
    const life = stats.getPlatformLifetime();
    const day = stats.getPlatformStats('24h').totals;
    sendJson(res, 200, {
      lifetime: { tokens: life.in + life.out + life.cache, in: life.in, out: life.out, cache: life.cache, requests: life.requests },
      last24h: Object.assign({ tokens: day.in + day.out + day.cache }, day),
      counters: stats.getCounters(),
    });
    return;
  }

  // ---------- 公开 Key 目录 ----------
  // 列表对所有人开放（这是「公开」的全部意义）；带有效令牌时额外返回 mine（自己的条目，含已过期）。
  if (p === '/api/public/keys' && method === 'GET') {
    let viewer = null;
    try {
      const ctx = await auth.authenticate(req);
      if (ctx && ctx.user) viewer = ctx.user;
    } catch {
      viewer = null;
    }
    sendJson(res, 200, await publicKeys.list({ viewer }));
    return;
  }
  // 公开 = 凭 slug 确认属主身份后，把「已存在的托管地址」登记进目录（重复提交等于更新，幂等）。
  if (p === '/api/public/keys' && method === 'POST') {
    const ctx = await requireAuth(req, res, ['keys:write']);
    if (!ctx) return;
    if (await limited(req, res, limiters.write)) return;
    const publication = await publicKeys.publish({
      user: ctx.user,
      slug: body.slug,
      note: body.note,
      showQuota: body.showQuota,
    });
    sendJson(res, 200, { publication });
    return;
  }
  const pubk = /^\/api\/public\/keys\/([0-9a-f]{8,64})$/.exec(p);
  if (pubk && method === 'PATCH') {
    const ctx = await requireAuth(req, res, ['keys:write']);
    if (!ctx) return;
    sendJson(res, 200, await publicKeys.update({
      user: ctx.user,
      id: pubk[1],
      note: body.note,
      showQuota: body.showQuota,
    }));
    return;
  }
  if (pubk && method === 'DELETE') {
    const ctx = await requireAuth(req, res, ['keys:write']);
    if (!ctx) return;
    sendJson(res, 200, await publicKeys.unpublish({ user: ctx.user, id: pubk[1] }));
    return;
  }

  // ---------- 红包 ----------
  // 发红包 = 把自己 Key 的一部分额度切成若干份，在限定时限内让人来抢（每份生成一条
  // 独立的授权地址 /u/<发放者>/<红包ID>/<slug>）。入口在密钥页，不进主导航。
  if (p === '/api/red-packets' && method === 'GET') {
    const ctx = await requireAuth(req, res);
    if (!ctx) return;
    const [packets, points] = await Promise.all([
      redPackets.listMine(ctx.user.id),
      auth.getPoints(ctx.user.id).catch(() => null),
    ]);
    sendJson(res, 200, {
      packets,
      cost: redPackets.COST_CREATE,
      free: ctx.user.role === 'admin' || ctx.user.role === 'root',
      balance: points ? points.balance : null,
      maxHours: redPackets.HOURS_MAX,
      minHours: redPackets.HOURS_MIN,
      maxCount: redPackets.COUNT_MAX,
      maxActive: redPackets.MAX_ACTIVE_PER_USER,
      idleHours: await redPackets.idleHours(),
    });
    return;
  }
  if (p === '/api/red-packets' && method === 'POST') {
    const ctx = await requireAuth(req, res, ['keys:write']);
    if (!ctx) return;
    if (await limited(req, res, limiters.rpCreate)) return;
    const packet = await redPackets.create({
      user: ctx.user,
      slug: body.slug,
      type: body.type,
      unit: body.unit,
      count: body.count,
      total: body.total,
      perAmount: body.perAmount,
      claimHours: body.claimHours,
      grantHours: body.grantHours,
      idleHours: body.idleHours,
      note: body.note,
    });
    // 积分在创建成功之后扣：参数不合法、slug 对不上都不该扣分。
    const free = ctx.user.role === 'admin' || ctx.user.role === 'root';
    let balance = null;
    if (free) {
      const pts = await auth.getPoints(ctx.user.id).catch(() => null);
      balance = pts ? pts.balance : null;
    } else {
      try {
        const spent = await auth.spendPoints(ctx.user.id, redPackets.COST_CREATE, 'redpacket', { packetId: packet.id });
        balance = spent.balance;
      } catch (err) {
        // 余额不足：把刚建好的红包撤掉再抛出 402，绝不出现「没扣分却发出红包」
        await redPackets.cancel({ user: ctx.user, id: packet.id }).catch(() => {});
        throw err;
      }
    }
    notifyAccount(ctx.user.id, 'points');
    sendJson(res, 200, { packet, balance, free });
    return;
  }
  const rpRoute = /^\/api\/red-packets\/([0-9a-f]{16})(\/claim|\/status)?$/.exec(p);
  if (rpRoute && rpRoute[2] === '/status' && method === 'GET') {
    // 红包状态页：每一份的使用量（仅属主可见）
    const ctx = await requireAuth(req, res);
    if (!ctx) return;
    sendJson(res, 200, await redPackets.viewStatus({ id: rpRoute[1], viewerId: ctx.user.id }));
    return;
  }
  if (rpRoute && !rpRoute[2] && method === 'GET') {
    // 领取页要能匿名打开（抢红包不该强制注册），属主带令牌才拿到领取明细。
    let viewerId = '';
    try {
      const viewer = await auth.authenticate(req);
      if (viewer && viewer.user) viewerId = viewer.user.id;
    } catch {
      viewerId = '';
    }
    sendJson(res, 200, { packet: await redPackets.getView({ id: rpRoute[1], viewerId }) });
    return;
  }
  if (rpRoute && !rpRoute[2] && method === 'DELETE') {
    const ctx = await requireAuth(req, res);
    if (!ctx) return;
    sendJson(res, 200, await redPackets.cancel({ user: ctx.user, id: rpRoute[1] }));
    return;
  }
  if (rpRoute && rpRoute[2] && method === 'POST') {
    // 领红包：匿名可领，但必须先过人机验证；同一设备指纹 / 同一真实 IP 每个红包只能领一次。
    if (await limited(req, res, limiters.rpClaim)) return;
    if (!(await auth.verifyCaptcha(body.captchaId, body.captchaAnswer, body.captchaEnv))) {
      sendJson(res, 400, { error: 'captcha_invalid' });
      return;
    }
    // IP 走 lib/client-ip：Cloudflare / frp 隧道后面也是真实客户端 IP；
    // 拿不到真实 IP（入口只能给聚合身份）时只按设备指纹去重。
    const ipInfo = resolveEdgeIp(req);
    const ipHash = await ipHashOfValue(ipInfo.ip);
    sendJson(res, 200, await redPackets.claim({
      id: rpRoute[1],
      fp: body.fp,
      ipHash,
      aggregate: ipInfo.source === 'aggregate',
    }));
    return;
  }

  // ---------- 认证区 ----------
  if (p === '/api/auth/me' && method === 'GET') {
    const ctx = await requireAuth(req, res);
    if (!ctx) return;
    // 三个读互相独立（同一份 users 快照，无写副作用），并发执行以省一次串行等待。
    const [me, tokens, points] = await Promise.all([
      auth.getUserById(ctx.user.id),
      auth.listTokens(ctx.user.id, ctx.tokenId),
      // 用户被并发删除时 getPoints 会抛 404 user_not_found；这里吞掉，仍由 me 判定走同一个 404 响应。
      auth.getPoints(ctx.user.id).catch(() => null),
    ]);
    if (!me || !points) {
      sendJson(res, 404, { error: 'user_not_found' });
      return;
    }
    sendJson(res, 200, {
      id: me.id,
      username: me.username,
      role: me.role,
      email: me.email || null,
      points: me.points,
      createdAt: me.createdAt,
      lastProxyAt: me.lastProxyAt,
      lastCheckInAt: me.lastCheckInAt,
      lastLoginAt: me.lastLoginAt,
      scopes: ctx.scopes,
      tokenId: ctx.tokenId,
      tokenTail: ctx.tokenTail,
      tokens,
      checkin: points.checkin,
      costs: points.costs,
    });
    return;
  }
  if (p === '/api/auth/logout' && method === 'POST') {
    const ctx = await requireAuth(req, res);
    if (!ctx) return;
    const header = String(req.headers.authorization || '');
    const m = /^Bearer\s+(.+)$/i.exec(header.trim());
    const r = m ? await auth.logout(ctx.user.id, m[1].trim()) : { revoked: 0 };
    sendJson(res, 200, r);
    return;
  }
  if (p === '/api/auth/profile' && method === 'PUT') {
    const ctx = await requireAuth(req, res, ['profile:write']);
    if (!ctx) return;
    if (await limited(req, res, limiters.profile)) return;
    // keepTokenId：改密码时保留当前会话，吊销其余全部令牌
    sendJson(res, 200, await auth.updateProfile(ctx.user.id, Object.assign({}, body, { keepTokenId: ctx.tokenId })));
    return;
  }
  if (p === '/api/auth/tokens' && method === 'GET') {
    const ctx = await requireAuth(req, res, ['tokens:manage']);
    if (!ctx) return;
    sendJson(res, 200, { tokens: await auth.listTokens(ctx.user.id, ctx.tokenId) });
    return;
  }
  if (p === '/api/auth/tokens' && method === 'POST') {
    const ctx = await requireAuth(req, res, ['tokens:manage']);
    if (!ctx) return;
    const token = await auth.createToken(ctx.user.id, body);
    notifyAccount(ctx.user.id, 'tokens');
    sendJson(res, 200, token);
    return;
  }
  const tm = /^\/api\/auth\/tokens\/([A-Za-z0-9]{4,16})$/.exec(p);
  if (tm && method === 'PATCH') {
    const ctx = await requireAuth(req, res, ['tokens:manage']);
    if (!ctx) return;
    const patched = await auth.updateTokenScopes(ctx.user.id, tm[1], body.scopes);
    notifyAccount(ctx.user.id, 'tokens');
    sendJson(res, 200, patched);
    return;
  }
  if (tm && method === 'DELETE') {
    const ctx = await requireAuth(req, res, ['tokens:manage']);
    if (!ctx) return;
    const revokedToken = await auth.revokeToken(ctx.user.id, tm[1]);
    notifyAccount(ctx.user.id, 'tokens');
    sendJson(res, 200, revokedToken);
    return;
  }

  // ---------- 积分 / 签到 ----------
  if (p === '/api/points' && method === 'GET') {
    const ctx = await requireAuth(req, res);
    if (!ctx) return;
    sendJson(res, 200, await auth.getPoints(ctx.user.id));
    return;
  }
  if (p === '/api/user/checkin' && method === 'POST') {
    const ctx = await requireAuth(req, res, ['profile:write']);
    if (!ctx) return;
    if (await limited(req, res, limiters.checkin)) return;
    const r = await auth.checkIn(ctx.user.id);
    if (r && r.ok) {
      notifyAccount(ctx.user.id, 'points');
      sendJson(res, 200, r.data);
    } else if (r && r.error === 'cooldown') {
      sendJson(res, 429, { error: 'cooldown', nextAt: r.nextAt, nextCheckinAt: r.nextAt });
    } else {
      sendJson(res, 403, { error: (r && r.error) || 'forbidden' });
    }
    return;
  }

  // ---------- 积分兑换码 ----------
  if (p === '/api/points/redeem' && method === 'POST') {
    const ctx = await requireAuth(req, res, ['profile:write']);
    if (!ctx) return;
    if (await limited(req, res, limiters.redeem)) return;
    const redeemed = await auth.redeemPoints(ctx.user.id, body.code);
    notifyAccount(ctx.user.id, 'points');
    sendJson(res, 200, redeemed);
    return;
  }
  if (p === '/api/points/redemptions' && method === 'GET') {
    const ctx = await requireAuth(req, res);
    if (!ctx) return;
    sendJson(res, 200, { redemptions: await auth.listMyRedemptions(ctx.user.id) });
    return;
  }
  if (p === '/api/admin/redeem-codes' && method === 'POST') {
    const ctx = await requireAdmin(req, res);
    if (!ctx) return;
    if (await limited(req, res, limiters.invite)) return;
    const code = await auth.createRedeemCode(ctx.user.id, {
      amount: body.amount,
      maxUses: body.maxUses,
      ttlHours: body.ttlHours,
      note: body.note,
    });
    notifyAdmin('codes');
    sendJson(res, 200, code);
    return;
  }
  if (p === '/api/admin/redeem-codes' && method === 'GET') {
    const ctx = await requireAdmin(req, res);
    if (!ctx) return;
    sendJson(res, 200, { codes: await auth.listRedeemCodes() });
    return;
  }
  const rcv = /^\/api\/admin\/redeem-codes\/([0-9a-fA-F]{8,64})$/.exec(p);
  if (rcv && (method === 'DELETE' || method === 'POST')) {
    const ctx = await requireAdmin(req, res);
    if (!ctx) return;
    const revoked = await auth.revokeRedeemCode(ctx.user.id, rcv[1]);
    notifyAdmin('codes');
    sendJson(res, 200, revoked);
    return;
  }

  // ---------- 邀请码 ----------
  if (p === '/api/invites/mine' && method === 'GET') {
    const ctx = await requireAuth(req, res);
    if (!ctx) return;
    sendJson(res, 200, { invites: await auth.listMyInvites(ctx.user.id) });
    return;
  }
  if (p === '/api/invites' && method === 'POST') {
    const ctx = await requireAuth(req, res, ['profile:write']);
    if (!ctx) return;
    if (await limited(req, res, limiters.invite)) return;
    const invite = await auth.generateInvite(ctx.user.id, {
      ttlHours: body.ttlHours === undefined ? 72 : body.ttlHours,
      note: body.note,
    });
    const points = await auth.getPoints(ctx.user.id);
    notifyAccount(ctx.user.id, 'invites');
    sendJson(res, 200, { invite, balance: points.balance });
    return;
  }
  const im = /^\/api\/invites\/([A-Za-z0-9_-]{4,64})$/.exec(p);
  if (im && method === 'DELETE') {
    const ctx = await requireAuth(req, res, ['profile:write']);
    if (!ctx) return;
    if (await limited(req, res, limiters.invite)) return;
    const removed = await auth.deleteMyInvite(ctx.user.id, im[1]);
    notifyAccount(ctx.user.id, 'invites');
    sendJson(res, 200, removed);
    return;
  }
  if (p === '/api/admin/invites' && method === 'POST') {
    const ctx = await requireAdmin(req, res);
    if (!ctx) return;
    if (await limited(req, res, limiters.invite)) return;
    const invite = await auth.generateInvite(ctx.user.id, {
      ttlHours: body.ttlHours === undefined ? 72 : body.ttlHours,
      note: body.note,
    });
    notifyAdmin('invites');
    notifyAccount(ctx.user.id, 'invites');
    sendJson(res, 200, invite);
    return;
  }
  if (p === '/api/admin/invites' && method === 'GET') {
    const ctx = await requireAdmin(req, res);
    if (!ctx) return;
    const [invites, users] = await Promise.all([auth.listInvites(), auth.listUsers()]);
    // 先建一次 id → username 索引，避免对每个邀请码都 find 一遍 users（O(n²)）。
    const nameById = new Map();
    for (const v of users) {
      if (v && v.id !== undefined && !nameById.has(v.id)) nameById.set(v.id, v.username);
    }
    const nameOf = (id) => (nameById.has(id) ? nameById.get(id) : String(id));
    const now = Date.now();
    sendJson(res, 200, {
      invites: invites.map((v) => ({
        code: v.code,
        source: v.source || 'admin',
        note: v.note || '',
        createdBy: nameOf(v.createdBy),
        createdById: v.createdBy,
        createdAt: v.createdAt,
        expiresAt: v.expiresAt,
        usedBy: v.usedBy === undefined ? null : v.usedBy,
        usedAt: v.usedAt === undefined ? null : v.usedAt,
        revoked: Boolean(v.revoked),
        expired: Number.isFinite(v.expiresAt) && v.expiresAt <= now,
      })),
    });
    return;
  }
  const irv = /^\/api\/admin\/invites\/([0-9a-f]{8,64})(?:\/(?:revoke|delete))?$/.exec(p);
  if (irv && (method === 'DELETE' || method === 'POST')) {
    const ctx = await requireAdmin(req, res);
    if (!ctx) return;
    const result = await auth.deleteInvite(ctx.user.id, irv[1]);
    notifyAdmin('invites');
    sendJson(res, 200, result);
    return;
  }

  // ---------- Keys ----------
  // 查询：粘贴托管地址 / 红包授权地址 / 红包领取链接 → 状态与余额。
  // 登录可选：普通 Key 必须登录且是属主；红包授权地址允许匿名（领取者本来就不注册）。
  // 输入只走 POST body —— slug 是凭据，放进 URL 会留在日志、历史记录与 Referer 里。
  if (p === '/api/keys/lookup' && method === 'POST') {
    if (await limited(req, res, limiters.lookup)) return;
    let viewer = null;
    try {
      const ctx = await auth.authenticate(req);
      if (ctx && ctx.user) viewer = ctx.user;
    } catch {
      viewer = null;
    }
    sendJson(res, 200, await keyLookup.lookup({ input: body.input, viewer }));
    return;
  }
  if (p === '/api/keys' && method === 'GET') {
    const ctx = await requireAuth(req, res, ['keys:read']);
    if (!ctx) return;
    const list = await keyManager.listKeysByUser(ctx.user.id);
    sendJson(res, 200, { keys: list.map(toSafeKey) });
    return;
  }
  if (p === '/api/keys' && method === 'POST') {
    const ctx = await requireAuth(req, res, ['keys:write']);
    if (!ctx) return;
    if (await limited(req, res, limiters.write)) return;

    // 积分计费：普通用户创建 Key 固定消耗 10 积分（与时长无关）；admin/root 豁免
    const privileged = ctx.user.role === 'admin' || ctx.user.role === 'root';
    let charged = 0;
    if (!privileged) charged = (await auth.spendPoints(ctx.user.id, auth.COST_KEY_CREATE, 'key_create')).spent;
    let created = null;
    try {
      created = await keyManager.createKey({
        user: ctx.user,
        slug: body.slug,
        baseUrl: body.baseUrl,
        originalKey: body.originalKey,
        protocolFormat: body.protocolFormat,
        ttlHours: body.ttlHours,
        ttl: body.ttl,
        ipLimit: body.ipLimit,
        keyLimit: body.keyLimit,
        totalLimit: body.totalLimit,
        modelPolicy: body.modelPolicy,
        autoExtend: body.autoExtend === true,
        autoDeleteOnExhaust: body.autoDeleteOnExhaust === true,
        resetPolicy: body.resetPolicy,
        note: body.note,
      });
    } catch (err) {
      if (charged > 0) await auth.grantPoints(ctx.user.id, charged, 'key_create_refund').catch(() => {});
      throw err;
    }
    const points = await auth.getPoints(ctx.user.id);
    sendJson(res, 200, Object.assign({ key: toSafeKey(created) }, { balance: points.balance, charged }));
    return;
  }
  // 创建 Key 前按需拉取模型清单（不落盘；用于创建时选择黑白名单）
  if (p === '/api/keys/preview-models' && method === 'POST') {
    const ctx = await requireAuth(req, res, ['keys:write']);
    if (!ctx) return;
    if (await limited(req, res, limiters.preview)) return;
    const models = await keyManager.previewModels({
      baseUrl: body.baseUrl,
      originalKey: body.originalKey,
      protocolFormat: body.protocolFormat,
    });
    sendJson(res, 200, { models });
    return;
  }
  const kd = /^\/api\/keys\/([A-Za-z0-9_-]+)$/.exec(p);
  if (kd && method === 'GET') {
    const ctx = await requireAuth(req, res, ['keys:read']);
    if (!ctx) return;
    const k = await keyManager.getKeyById(kd[1]);
    if (!k) {
      sendJson(res, 404, { error: 'key_not_found' });
      return;
    }
    if (k.userId !== ctx.user.id) {
      sendJson(res, 403, { error: 'forbidden' });
      return;
    }
    sendJson(res, 200, toSafeKey(k));
    return;
  }
  if (kd && method === 'PATCH') {
    const ctx = await requireAuth(req, res, ['keys:write']);
    if (!ctx) return;
    const updated = await keyManager.updateLimits({
      user: ctx.user,
      keyId: kd[1],
      ipLimit: body.ipLimit,
      keyLimit: body.keyLimit,
      totalLimit: body.totalLimit,
      modelPolicy: body.modelPolicy,
      autoExtend: body.autoExtend,
      autoDeleteOnExhaust: body.autoDeleteOnExhaust,
      resetPolicy: body.resetPolicy,
      note: body.note,
    });
    sendJson(res, 200, toSafeKey(updated));
    return;
  }
  if (kd && method === 'DELETE') {
    const ctx = await requireAuth(req, res, ['keys:write']);
    if (!ctx) return;
    const r = await keyManager.deleteKey(ctx.user, kd[1]);
    proxy.onKeyDeleted(kd[1]);
    // 公开目录里的条目同步摘掉（幂等；失败不影响删除结果）
    await publicKeys.removeForKey(kd[1]).catch(() => {});
    sendJson(res, 200, r);
    return;
  }
  const ka = /^\/api\/keys\/([A-Za-z0-9_-]+)\/(refresh|sync-models|pricing|preview|reveal|reset-usage)$/.exec(p);
  if (ka && (method === 'POST' || method === 'PUT')) {
    const ctx = await requireAuth(req, res, ['keys:write']);
    if (!ctx) return;
    const action = ka[2];
    const keyId = ka[1];
    if (action === 'refresh') {
      sendJson(res, 200, toSafeKey(await keyManager.refreshKey({
        user: ctx.user,
        keyId,
        ttlHours: body.ttlHours,
        ttl: body.ttl,
      })));
      return;
    }
    if (action === 'sync-models') {
      const models = await keyManager.syncModels({ user: ctx.user, keyId, slug: body.slug });
      sendJson(res, 200, { models });
      return;
    }
    if (action === 'pricing') {
      sendJson(res, 200, toSafeKey(await keyManager.setPricing({
        user: ctx.user,
        keyId,
        pricing: body.pricing,
      })));
      return;
    }
    if (action === 'reset-usage') {
      const r = await keyManager.resetUsage({ user: ctx.user, keyId });
      sendJson(res, 200, { ok: true, key: toSafeKey(r.record), quota: r.quota });
      return;
    }
    if (action === 'preview') {
      if (await limited(req, res, limiters.preview)) return;
      sendJson(res, 200, await keyManager.previewSlug(ctx.user, keyId, body.slug));
      return;
    }
    // reveal：凭 slug 取回上游 baseUrl（属主自用）
    if (await limited(req, res, limiters.preview)) return;
    sendJson(res, 200, await keyManager.revealKey({ user: ctx.user, keyId, slug: body.slug }));
    return;
  }

  // ---------- 统计 ----------
  if (p === '/api/stats/me' && method === 'GET') {
    const ctx = await requireAuth(req, res, ['stats:read']);
    if (!ctx) return;
    sendJson(res, 200, stats.getUserStats(ctx.user.id, u.searchParams.get('window') || '24h'));
    return;
  }
  if (p === '/api/stats/overview' && method === 'GET') {
    const ctx = await requireAuth(req, res, ['stats:read']);
    if (!ctx) return;
    const keys = await keyManager.listKeysByUser(ctx.user.id);
    sendJson(res, 200, stats.getOverview(ctx.user.id, keys.map((k) => k.id)));
    return;
  }
  const sk = /^\/api\/stats\/keys\/([A-Za-z0-9_-]+)$/.exec(p);
  if (sk && method === 'GET') {
    const ctx = await requireAuth(req, res, ['stats:read']);
    if (!ctx) return;
    const keys = await keyManager.listKeysByUser(ctx.user.id);
    if (!keys.some((k) => k.id === sk[1])) {
      sendJson(res, 403, { error: 'forbidden' });
      return;
    }
    sendJson(res, 200, stats.getKeyStats(sk[1], u.searchParams.get('window') || '24h'));
    return;
  }
  if (p === '/api/stats/platform' && method === 'GET') {
    const ctx = await requireAuth(req, res, ['stats:read']);
    if (!ctx) return;
    sendJson(res, 200, stats.getPlatformStats(u.searchParams.get('window') || '24h'));
    return;
  }

  // ---------- 管理区 ----------
  if (p === '/api/admin/users' && method === 'GET') {
    const ctx = await requireAdmin(req, res);
    if (!ctx) return;
    // 一次扫描取全部用户的 Key 计数，避免逐用户过滤整张 Key 表（N+1）。
    const [users, allKeys, keyCounts] = await Promise.all([
      auth.listUsers(),
      keyManager.countKeys(),
      keyManager.countKeysByUser(),
    ]);
    const rows = [];
    for (const user of users) {
      const row = toSafeUserRow(user, keyCounts[user.id] || 0);
      row.usage24h = stats.getUserTotals(user.id, '24h'); // 只取合计（不算曲线），避免逐用户全量扫描
      rows.push(row);
    }
    sendJson(res, 200, { users: rows, keyStats: allKeys });
    return;
  }
  if (p === '/api/admin/status' && method === 'GET') {
    const ctx = await requireAdmin(req, res);
    if (!ctx) return;
    const [users, keys, invites, sizes] = await Promise.all([
      auth.countUsers(),
      keyManager.countKeys(),
      auth.listInvites(),
      store.dirSize(),
    ]);
    const mem = process.memoryUsage();
    const life = stats.getPlatformLifetime();
    // 24h 统计只取一次，requests24h 与 platform.last24h 共用同一份 totals（跨桶边界也不会不一致）。
    const day24h = stats.getPlatformTotals('24h');
    sendJson(res, 200, {
      uptimeSec: Math.floor(process.uptime()),
      uptime: Math.floor(process.uptime()),
      node: process.version,
      version: VERSION,
      memory: { rss: mem.rss, heapUsed: mem.heapUsed, heapTotal: mem.heapTotal },
      memoryUsage: mem.rss,
      dataDirSize: sizes,
      counts: {
        users: users.total,
        admins: users.admins,
        roots: users.roots,
        normalUsers: users.users,
        keys: keys.total,
        permanentKeys: keys.permanent,
        expiredKeys: keys.expired,
        invites: invites.length,
        // maxUses <= 0 表示不限次数，不能按「uses < maxUses」算，否则这种码永远显示 0 枚可用
        activeInvites: invites.filter((v) => !v.revoked && (Number(v.maxUses) <= 0 || v.uses < v.maxUses) && v.expiresAt > Date.now()).length,
      },
      users: users.total,
      keys: keys.total,
      invites: invites.length,
      requests24h: day24h.requests,
      platform: {
        lifetime: { in: life.in, out: life.out, cache: life.cache, cost: life.cost, requests: life.requests },
        last24h: day24h,
      },
      counters: stats.getCounters(),
      maintenance: maintenance.status(),
      cryptoCache: cryptoUtil.keyCacheStats(),
      rootUsername: await auth.getRootUsername(),
    });
    return;
  }
  if (p === '/api/admin/maintenance' && method === 'POST') {
    const ctx = await requireAdmin(req, res);
    if (!ctx) return;
    const ran = await maintenance.runOnce(body.task);
    notifyAdmin('users');
    sendJson(res, 200, ran);
    return;
  }
  // 站内设置：红包地址的空闲回收窗口。落盘在 docs 自由文档 `site_settings`，
  // 每次用到时按签名重新读，所以管理页保存后立即生效，不需要重启服务。
  if (p === '/api/admin/settings' && method === 'GET') {
    const ctx = await requireAdmin(req, res);
    if (!ctx) return;
    sendJson(res, 200, { redPacket: await redPackets.idleSettings() });
    return;
  }
  if (p === '/api/admin/settings' && method === 'PUT') {
    const ctx = await requireAdmin(req, res);
    if (!ctx) return;
    const saved = await redPackets.saveIdleHours(body.redPacketIdleHours, ctx.user.id);
    sendJson(res, 200, { redPacket: await redPackets.idleSettings(), saved });
    return;
  }

  // ---------- 发信（第三方 SMTP）----------
  // 只有首位管理员（root）能读写发信配置：它决定整站的注册与找回密码通道，权限高于普通管理员。
  if (p === '/api/admin/mail' && method === 'GET') {
    const ctx = await requireRoot(req, res);
    if (!ctx) return;
    sendJson(res, 200, { mail: await mailer.getPublicConfig() });
    return;
  }
  if (p === '/api/admin/mail' && method === 'PUT') {
    const ctx = await requireRoot(req, res);
    if (!ctx) return;
    sendJson(res, 200, { mail: await mailer.saveConfig(body, ctx.user.id) });
    return;
  }
  if (p === '/api/admin/mail/test' && method === 'POST') {
    const ctx = await requireRoot(req, res);
    if (!ctx) return;
    if (await limited(req, res, limiters.mailsend)) return;
    sendJson(res, 200, await mailer.sendTestMail(body.to));
    return;
  }
  const pr = /^\/api\/admin\/users\/([A-Za-z0-9_-]+)\/(promote|demote)$/.exec(p);
  if (pr && method === 'POST') {
    const ctx = await requireRoot(req, res);
    if (!ctx) return;
    const r = pr[2] === 'promote'
      ? await auth.promoteToAdmin(ctx.user.id, pr[1])
      : await auth.demoteAdmin(ctx.user.id, pr[1]);
    logger.info(pr[2] === 'promote' ? 'role_promoted' : 'role_demoted', { callerId: ctx.user.id, targetId: pr[1] });
    notifyAdmin('users');
    sendJson(res, 200, r);
    return;
  }
  const dr = /^\/api\/admin\/users\/([A-Za-z0-9_-]+)$/.exec(p);
  if (dr && method === 'DELETE') {
    const ctx = await requireRoot(req, res);
    if (!ctx) return;
    const removedUser = await auth.deleteUser(ctx.user.id, dr[1]);
    notifyAdmin('users');
    sendJson(res, 200, removedUser);
    return;
  }

  sendJson(res, 404, { error: 'not_found', path: p });
}

async function handleApiRequest(req, res, u) {
  const body = await readRequestBody(req, res, MAX_BODY_BYTES);
  if (body.tooLarge || body.aborted) return;
  let parsed = {};
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const raw = body.buf ? body.buf.toString('utf8') : '';
    if (raw.trim() !== '') {
      try {
        parsed = JSON.parse(raw);
      } catch {
        sendJson(res, 400, { error: 'invalid_json' });
        return;
      }
    }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) parsed = {};
  try {
    await dispatchApi(req, res, u, parsed);
  } catch (err) {
    apiError(res, err);
  }
}

// ---- /u/:username/:slug/* ----
async function handleProxyRequest(req, res, u, m) {
  let username;
  let slug;
  let restPath;
  try {
    username = decodeURIComponent(m[1]);
    slug = decodeURIComponent(m[2]);
    restPath = decodeURIComponent(m[3] || '/');
  } catch {
    sendJson(res, 400, { error: 'invalid_encoding' });
    return;
  }
  await proxy.handle(req, res, { username, slug, restPath, pathname: u.pathname, search: u.search });
}

// ---- 静态服务（内存 + gzip 缓存）----
const staticCache = new Map(); // resolved -> {mtimeMs, size, buf, gz, type}
const STATIC_CACHE_MAX = 120;
const GZIP_MIN_BYTES = 1024;
// 同一文件在 TTL 内不再做 fstat：静态请求（尤其是每次导航都要的 SPA 外壳）原来每请求一次
// stat 系统调用，命中内存缓存后仍然要付这一次。1s 的窗口让「改文件 → 刷新」最多滞后一秒，
// 对开发与运维都够快，同时把静态热路径的系统调用降到「每秒一次/文件」。
// VEIL_STATIC_STAT_TTL_MS=0 可退回「每请求 stat」的旧行为（排障/A-B 对比用）。
const STATIC_STAT_TTL_MS = (() => {
  const raw = Number(process.env.VEIL_STATIC_STAT_TTL_MS);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 1000;
})();

// 命中「新鲜」缓存：不 stat、不读盘、不分配，直接拿预建好的响应头。
function freshStaticEntry(resolved) {
  const entry = staticCache.get(resolved);
  if (entry && entry.statExp > Date.now()) return entry;
  return null;
}

async function loadStatic(resolved, stat) {
  const cached = staticCache.get(resolved);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    cached.statExp = Date.now() + STATIC_STAT_TTL_MS;
    return cached;
  }
  const buf = await fsp.readFile(resolved);
  const type = contentTypeFor(resolved);
  const ext = path.extname(resolved).toLowerCase();
  let gz = null;
  if (COMPRESSIBLE.has(ext) && buf.length >= GZIP_MIN_BYTES) {
    try {
      gz = zlib.gzipSync(buf, { level: 6 });
    } catch {
      gz = null;
    }
  }
  // ETag 与 Last-Modified 只随文件变化：在这里算好，命中缓存时每请求不用再格式化日期、拼字符串。
  // 强 ETag 必须区分压缩与原始字节，否则缓存会把两种实体混用。
  const stamp = stat.size.toString(16) + '-' + Math.floor(stat.mtimeMs).toString(16);
  const etag = '"' + stamp + '"';
  const etagGzip = '"' + stamp + '-gzip"';
  const lastModified = new Date(stat.mtimeMs).toUTCString();
  const base = Object.assign({}, SECURITY_HEADERS, {
    'Content-Type': type,
    'Last-Modified': lastModified,
    'Cache-Control': /\.html?$/i.test(resolved) ? 'no-cache' : 'public, max-age=300',
    Vary: 'Accept-Encoding',
  });
  // 四种响应头组合一次建好（identity / gzip × 200 / 304），热路径直接引用、不再 Object.assign。
  // 304 不带 Content-Length 与 Content-Encoding（与协商语义一致）。
  const head200 = Object.assign({}, base, { ETag: etag, 'Content-Length': buf.length });
  const head304 = Object.assign({}, base, { ETag: etag });
  let headGzip200 = null;
  let headGzip304 = null;
  if (gz !== null) {
    headGzip200 = Object.assign({}, base, { ETag: etagGzip, 'Content-Encoding': 'gzip', 'Content-Length': gz.length });
    headGzip304 = Object.assign({}, base, { ETag: etagGzip });
  }
  const entry = {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    buf,
    gz,
    type,
    etag,
    etagGzip,
    lastModified,
    statExp: Date.now() + STATIC_STAT_TTL_MS,
    head200,
    head304,
    headGzip200,
    headGzip304,
  };
  if (staticCache.size >= STATIC_CACHE_MAX) {
    const first = staticCache.keys().next();
    if (!first.done) staticCache.delete(first.value);
  }
  staticCache.set(resolved, entry);
  return entry;
}

// accept-encoding 判定缓存：同一客户端会反复带同一个 header，不必每次都拆分/解析。
// 有界（上限 64 条，超出淘汰最旧），键必须带上「是否有 gzip 实体」这一维度，否则无 gzip 版本的条目会被误判。
// 解析本身在 lib/accept-encoding.js（静态资源 / API JSON / 中继 JSON 共用同一份语义）。
const ACCEPT_ENCODING_CACHE_MAX = 64;
const acceptEncodingCache = new Map(); // `${header}|${entry.gz ? 1 : 0}` -> useGzip

function useGzipFor(acceptEncoding, hasGzip) {
  if (!hasGzip) return false;
  const key = acceptEncoding + '|1';
  const hit = acceptEncodingCache.get(key);
  if (hit !== undefined) return hit;
  const value = parseAcceptGzip(acceptEncoding);
  if (acceptEncodingCache.size >= ACCEPT_ENCODING_CACHE_MAX) {
    const oldest = acceptEncodingCache.keys().next();
    if (!oldest.done) acceptEncodingCache.delete(oldest.value);
  }
  acceptEncodingCache.set(key, value);
  return value;
}

// 统一写出静态条目（200 正常 / 404 页面共用同一套安全头、ETag 与压缩逻辑）。
// 响应头在 loadStatic 里按「identity/gzip × 200/304」预建好：这里只做一次分支选择，
// 不再每请求 Object.assign + 改 headers。
function sendStaticEntry(req, res, hit, entry, status) {
  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  const useGzip = useGzipFor(acceptEncoding, entry.gz !== null);
  if (status === 200 && typeof req.headers['if-none-match'] === 'string') {
    const etag = useGzip ? entry.etagGzip : entry.etag;
    const notModified = req.headers['if-none-match'].split(',').some((tag) => {
      const value = tag.trim();
      return value === '*' || value.replace(/^W\//, '') === etag;
    });
    if (notModified) {
      res.writeHead(304, useGzip ? entry.headGzip304 : entry.head304);
      res.end();
      return;
    }
  }
  res.writeHead(status, useGzip ? entry.headGzip200 : entry.head200);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(useGzip ? entry.gz : entry.buf);
}

// 静态 404：页面类路径回 404.html（状态码仍是 404）；带资源后缀的仍回 JSON，方便开发者排查
async function sendNotFoundPage(req, res, rel) {
  const ext = path.extname(rel || '').toLowerCase();
  if (ext !== '' && ext !== '.html' && ext !== '.htm') {
    sendJson(res, 404, { error: 'not_found' });
    return;
  }
  const cached = freshStaticEntry(NOT_FOUND_PAGE);
  if (cached) {
    sendStaticEntry(req, res, null, cached, 404);
    return;
  }
  let st = null;
  try {
    st = await fsp.stat(NOT_FOUND_PAGE);
  } catch (err) {
    logger.error('not_found_page_missing', { message: err && err.message });
    sendJson(res, 404, { error: 'not_found' });
    return;
  }
  let entry;
  try {
    entry = await loadStatic(NOT_FOUND_PAGE, st);
  } catch (err) {
    logger.error('not_found_page_read_failed', { message: err && err.message });
    sendJson(res, 404, { error: 'not_found' });
    return;
  }
  sendStaticEntry(req, res, null, entry, 404);
}

// SPA 路由表：这些页面路径统一返回应用外壳，由前端 History 路由接管渲染。
// 未知的无后缀路径同样回外壳（状态码 404），由前端显示「页面走丢了」。
// 文档拆成多页后，/docs 下的子页各自占一条（前端 app.js 的 ROUTES 必须同步）。
const SPA_ROUTES = new Set([
  '/', '/login', '/register', '/reset', '/dashboard', '/keys', '/admin', '/admin/users', '/admin/docs',
  '/playground', '/public', '/redpackets', '/query',
  '/docs', '/docs/guide', '/docs/pricing', '/docs/account', '/docs/api', '/docs/security',
]);

// 带参数的路由：红包领取页 /red/<红包ID> 与红包状态页 /redpackets/<红包ID>（均 16 位 hex）。
// 前端 app.js 用 ':id' 声明同一条。
const SPA_DYNAMIC_ROUTES = [/^\/red\/[0-9a-f]{16}$/, /^\/redpackets\/[0-9a-f]{16}$/];

function isSpaPath(p) {
  if (SPA_ROUTES.has(p)) return true;
  return SPA_DYNAMIC_ROUTES.some((re) => re.test(p));
}

// 短地址 → 文档页：/api 与 /api.html 都 301 到 API 参考页。
// 必须在 API 分发与静态服务之前判断，否则 /api 会被当成 API 根路径回 404 JSON。
const API_DOC_PATH = '/docs/api';
function isApiDocAlias(pathname) {
  return pathname === '/api' || pathname === '/api.html';
}

async function sendSpaShell(req, res, status) {
  const file = path.join(PUBLIC_DIR, 'index.html');
  const cached = freshStaticEntry(file);
  if (cached) {
    sendStaticEntry(req, res, null, cached, status || 200);
    return;
  }
  let st = null;
  try {
    st = await fsp.stat(file);
  } catch (err) {
    logger.error('spa_shell_missing', { message: err && err.message });
    sendJson(res, 500, { error: 'shell_missing' });
    return;
  }
  let entry;
  try {
    entry = await loadStatic(file, st);
  } catch (err) {
    logger.error('spa_shell_read_failed', { message: err && err.message });
    sendJson(res, 500, { error: 'internal_error' });
    return;
  }
  sendStaticEntry(req, res, null, entry, status || 200);
}

async function serveStatic(req, res, u) {
  let decoded;
  try {
    decoded = decodeURIComponent(u.pathname);
  } catch {
    sendJson(res, 400, { error: 'invalid_encoding' });
    return;
  }
  if (decoded.indexOf('\0') !== -1) {
    sendJson(res, 400, { error: 'invalid_path' });
    return;
  }
  const rel = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');

  // /login.html → 301 /login（只处理根级页面；/views/*.html 等片段按静态文件直出）
  if (decoded !== '/' && /\.html$/i.test(rel) && rel.indexOf('/') === -1) {
    const base = rel.slice(0, -5);
    const target = path.resolve(PUBLIC_DIR, base + '.html');
    if (target !== PUBLIC_DIR && !target.startsWith(PUBLIC_DIR + path.sep)) {
      sendJson(res, 403, { error: 'forbidden' });
      return;
    }
    if (freshStaticEntry(target) !== null) {
      redirect(res, 301, (base.toLowerCase() === 'index' ? '/' : '/' + base) + (u.search || ''));
      return;
    }
    let st = null;
    try {
      st = await fsp.stat(target);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        await sendSpaShell(req, res, 404);
        return;
      }
      logger.error('static_stat_failed', { message: err && err.message });
      sendJson(res, 500, { error: 'internal_error' });
      return;
    }
    if (!st.isFile()) {
      await sendSpaShell(req, res, 404);
      return;
    }
    redirect(res, 301, (base.toLowerCase() === 'index' ? '/' : '/' + base) + (u.search || ''));
    return;
  }

  // ---- SPA：页面路径（无扩展名）一律回外壳 ----
  // 已知路由 → 200；未知路径 → 仍回外壳但状态码 404（前端渲染 404 视图）。
  if (path.extname(decoded) === '' && (req.method === 'GET' || req.method === 'HEAD')) {
    const spaPath = decoded.replace(/\/+$/, '') || '/';
    await sendSpaShell(req, res, isSpaPath(spaPath) ? 200 : 404);
    return;
  }

  const candidates = [rel];
  if (rel !== '' && path.extname(rel) === '') candidates.push(rel + '.html');
  let hit = null;
  let entry = null;
  for (const cand of candidates) {
    const resolved = path.resolve(PUBLIC_DIR, cand);
    if (resolved !== PUBLIC_DIR && !resolved.startsWith(PUBLIC_DIR + path.sep)) {
      sendJson(res, 403, { error: 'forbidden' });
      return;
    }
    // 新鲜缓存命中：文件在 TTL 内已经 stat 过，直接复用（省掉每请求一次系统调用）
    const cached = freshStaticEntry(resolved);
    if (cached) {
      entry = cached;
      hit = { resolved, stat: null };
      break;
    }
    let st = null;
    try {
      st = await fsp.stat(resolved);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) continue;
      logger.error('static_stat_failed', { message: err && err.message });
      sendJson(res, 500, { error: 'internal_error' });
      return;
    }
    if (st.isFile()) {
      hit = { resolved, stat: st };
      break;
    }
  }
  if (!hit) {
    await sendNotFoundPage(req, res, rel);
    return;
  }

  if (entry === null) {
    try {
      entry = await loadStatic(hit.resolved, hit.stat);
    } catch (err) {
      logger.error('static_read_failed', { message: err && err.message });
      sendJson(res, 500, { error: 'internal_error' });
      return;
    }
  }

  sendStaticEntry(req, res, hit, entry, 200);
}

// ---- 路由 ----
async function routeRequest(req, res, u) {
  const pathname = u.pathname;
  // /api、/api.html → 301 /docs/api（只认 GET/HEAD，且只匹配这两个精确路径，
  // /api/ 下的真实接口不受影响；301 便于浏览器与爬虫长期记住文档地址）
  if ((req.method === 'GET' || req.method === 'HEAD') && isApiDocAlias(pathname)) {
    redirect(res, 301, API_DOC_PATH + (u.search || ''));
    return;
  }
  if (pathname === '/api' || pathname.startsWith('/api/')) {
    await handleApiRequest(req, res, u);
    return;
  }
  const um = U_ROUTE_RE.exec(pathname);
  if (um) {
    await handleProxyRequest(req, res, u, um);
    return;
  }
  if (req.method === 'GET' || req.method === 'HEAD') {
    await serveStatic(req, res, u);
    return;
  }
  res.setHeader('Allow', 'GET, HEAD');
  sendJson(res, 405, { error: 'method_not_allowed' });
}

async function requestHandler(req, res) {
  res.on('error', () => {});
  let u = null;
  try {
    // cloudflare 入口可选严格模式：缺 CF-Connecting-IP 说明不是从 Cloudflare 进来的（见 lib/client-ip.js）。
    // 只有开了严格模式才在这里解析：静态资源、健康检查等不需要客户端 IP，别为它们付解析成本。
    if (edgeRequireCfHeader && edgeProfileOf(req) !== 'direct') {
      const edge = resolveEdgeIp(req);
      if (edge.reject) {
        logger.warn('edge_header_required', { edgeProfile: edge.profile, reason: edge.reason });
        sendJson(res, 403, { error: 'edge_header_required' });
        return;
      }
    }
    u = new URL(req.url, 'http://veilrelay.invalid');
    await routeRequest(req, res, u);
  } catch (err) {
    logger.error('request_handler_error', { method: req.method, path: safeLogPath(u), message: err && err.message });
    if (!res.headersSent) sendJson(res, 500, { error: 'internal_error' });
    else if (!res.writableEnded) {
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
  }
}

// ============================================================================
// 守卫：返回 null 前必定已写出错误响应（调用方拿到 null 后不得再写响应）
// ============================================================================
async function requireAuth(req, res, scopes) {
  let ctx = null;
  try {
    ctx = await auth.authenticate(req);
  } catch {
    ctx = null;
  }
  if (!ctx || !ctx.user) {
    sendJson(res, 401, { error: 'unauthorized' });
    return null;
  }
  const userScopes = Array.isArray(ctx.scopes) ? ctx.scopes.map(String) : [];
  if (Array.isArray(scopes) && scopes.length > 0) {
    const ok = scopes.every((s) => userScopes.indexOf(String(s)) !== -1);
    if (!ok) {
      sendJson(res, 403, { error: 'forbidden_scope', required: scopes });
      return null;
    }
  }
  return { user: ctx.user, scopes: userScopes, tokenId: ctx.tokenId, tokenTail: ctx.tokenTail };
}

async function requireAdmin(req, res) {
  const ctx = await requireAuth(req, res);
  if (!ctx) return null;
  const role = ctx.user && ctx.user.role;
  if ((role === 'admin' || role === 'root') && ctx.scopes.indexOf('admin') !== -1) return ctx;
  sendJson(res, 403, { error: 'forbidden' });
  return null;
}

async function requireRoot(req, res) {
  const ctx = await requireAuth(req, res);
  if (!ctx) return null;
  if (ctx.user && ctx.user.role === 'root' && ctx.scopes.indexOf('admin') !== -1) return ctx;
  sendJson(res, 403, { error: 'forbidden' });
  return null;
}

// ---- 启动 ----
function printBanner(port, facts) {
  const lines = [
    '============================================================',
    ' VeilRelay relay ready',
    '   version     : ' + VERSION,
    '   initialized : ' + facts.initialized,
    '   firstAdmin  : ' + (facts.rootUsername === null ? '(none)' : facts.rootUsername),
    '   users       : ' + facts.users,
    '   keys        : ' + facts.keys,
    '============================================================',
  ];
  console.log(lines.join('\n'));
  logger.info('server_started', { port, version: VERSION, initialized: facts.initialized, users: facts.users, keys: facts.keys });
}

function ensureSecretFile() {
  try {
    cryptoUtil.getPepper();
    // 内容非法且显式允许恢复时，lib/secret.js 会把原文件备份成 .secret.bak-<时间戳>：
    // 这里必须告警（备份文件名不是机密，pepper 本身绝不进日志）。
    const recovered = secret.getRecovery();
    if (recovered) {
      logger.warn('secret_recovered', {
        backup: path.basename(recovered.backup),
        reason: 'invalid_pepper_file',
      });
    }
    return true;
  } catch (err) {
    // fail-closed：pepper 读不出来（或内容非法且未开恢复）就不要启动。
    // 带着错误的 pepper 起来比不启动更糟 —— 所有 slug 哈希、令牌摘要、
    // 设备指纹都会对不上，对外表现为「全部托管地址 401 / 全部登录失效」，且不可逆。
    logger.error('secret_init_failed', { code: err && err.code, message: err && err.message });
    return false;
  }
}

function resolvePort(optionPort) {
  if (optionPort !== undefined && optionPort !== null && optionPort !== '') {
    const n = Number(optionPort);
    if (Number.isInteger(n) && n >= 0 && n <= 65535) return n;
  }
  const envPort = process.env.PORT;
  if (envPort !== undefined && envPort !== '') {
    const n = Number(envPort);
    if (Number.isInteger(n) && n >= 0 && n <= 65535) return n;
    logger.warn('invalid_port_env', { note: 'PORT ignored, fallback to default' });
  }
  return DEFAULT_PORT;
}

let signalsRegistered = false;
let shuttingDown = false;
let activeServers = [];

function registerSignalHandlers() {
  if (signalsRegistered) return;
  signalsRegistered = true;
  const handle = (signal) => {
    if (shuttingDown) process.exit(0);
    shuttingDown = true;
    logger.info('server_shutdown', { signal });
    try { events.shutdown(); } catch { /* ignore */ }
    const done = () => process.exit(0);
    const flush = Promise.resolve()
      .then(() => Promise.all(activeServers.map((srv) => new Promise((r) => srv.close(() => r())))))
      .then(() => stats.flush().catch(() => {}))
      .then(() => auth.flushLastProxyAt().catch(() => {}))
      .then(() => store.flushAll())
      .catch((err) => logger.error('shutdown_flush_failed', { message: err && err.message }));
    const guard = setTimeout(done, 5000);
    if (typeof guard.unref === 'function') guard.unref();
    flush.then(() => {
      clearTimeout(guard);
      done();
    });
  };
  process.once('SIGINT', () => handle('SIGINT'));
  process.once('SIGTERM', () => handle('SIGTERM'));
}

process.on('uncaughtException', (err) => {
  logger.error('uncaught_exception', { message: err && err.message, stack: err && err.stack });
});
process.on('unhandledRejection', (err) => {
  logger.error('unhandled_rejection', { message: err && (err.message || String(err)) });
});

// ---- 边缘入口（真实客户端 IP）：一个监听端点 = 一个解析策略 ----
// 策略见 lib/client-ip.js；这里只负责「哪个端口用哪个 profile」。
const EDGE_PROFILE_FALLBACK = 'direct';
let edgeRequireCfHeader = false; // 由 startServer 按 VEIL_CF_REQUIRE_HEADER 决定

function normalizeEdgeProfile(value) {
  return clientIp.PROFILES.indexOf(value) === -1 ? EDGE_PROFILE_FALLBACK : value;
}

// 环境变量 VEIL_TRUSTED_EDGE="127.0.0.1/32,::1/128"；非法项忽略，全非法则回落默认。
function edgeTrustedFromEnv() {
  const raw = typeof process.env.VEIL_TRUSTED_EDGE === 'string' ? process.env.VEIL_TRUSTED_EDGE : '';
  if (!raw.trim()) return null;
  const list = raw.split(',').map((s) => s.trim()).filter(Boolean);
  const valid = list.filter((c) => clientIp.isValidCidr(c));
  for (const bad of list) {
    if (valid.indexOf(bad) === -1) logger.warn('edge_trusted_invalid', { cidr: bad.slice(0, 64) });
  }
  return valid.length ? valid : null;
}

// 环境变量 VEIL_EXTRA_LISTENERS="frp@127.0.0.1:7391,cloudflare@127.0.0.1:7390"
function parseExtraListeners(spec) {
  if (typeof spec !== 'string' || !spec.trim()) return [];
  const out = [];
  for (const item of spec.split(',')) {
    const text = item.trim();
    if (!text) continue;
    const at = text.indexOf('@');
    const profileText = at === -1 ? '' : text.slice(0, at).trim();
    const addrText = at === -1 ? text : text.slice(at + 1).trim();
    const m = /^\[([^\]]+)\]:(\d{1,5})$/.exec(addrText) || /^([^:]+):(\d{1,5})$/.exec(addrText);
    const profile = normalizeEdgeProfile(profileText);
    const port = m ? Number(m[2]) : NaN;
    if (!m || !Number.isInteger(port) || port < 0 || port > 65535 || profileText !== profile) {
      logger.warn('edge_listener_invalid', { spec: text.slice(0, 64) });
      continue;
    }
    out.push({ profile, host: m[1], port });
  }
  return out;
}

function createEdgeServer(profile) {
  const handler = (req, res) => {
    req.__edgeProfile = profile;
    return requestHandler(req, res);
  };
  const srv = http.createServer(handler);
  srv.keepAliveTimeout = 65000;
  srv.headersTimeout = 66000;
  srv.requestTimeout = 300000;
  srv.on('error', (err) => logger.error('server_error', { message: err && err.message, code: err && err.code }));
  srv.on('clientError', (err, socket) => {
    try {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    } catch {
      /* ignore */
    }
  });
  return srv;
}

function listenServer(srv, port, host) {
  return new Promise((resolve, reject) => {
    const onListen = () => {
      srv.removeListener('error', onError);
      resolve();
    };
    const onError = (err) => {
      srv.removeListener('error', onError);
      srv.removeListener('listening', onListen);
      reject(err);
    };
    srv.once('error', onError);
    srv.once('listening', onListen);
    srv.listen(port, host);
  });
}

// 签名: startServer(options?: {
//   port?, host?, maintenance?, profile?, extraListeners?: [{profile, host, port}]
// }): Promise<http.Server>
//   profile        主监听的入口类型（默认取 VEIL_EDGE_PROFILE，再缺省 direct）
//   extraListeners 额外的边缘监听（默认取 VEIL_EXTRA_LISTENERS），与主监听共享同一进程/同一份限流状态
async function startServer(options) {
  const opts = options && typeof options === 'object' ? options : {};
  if (!ensureSecretFile()) {
    const err = new Error(
      'secret_unavailable: data/.secret 无法读取或内容非法；请先从备份恢复该文件；' +
      '确认要重建（会让既有 slug 哈希与令牌摘要全部失效）时设置 VEIL_SECRET_RECOVER=1 再启动'
    );
    err.code = 'secret_unavailable';
    throw err;
  }
  registerSignalHandlers();
  ratelimit.startSweeper(120000);
  try {
    await auth.migrateLegacyTokens();
  } catch {
    /* 迁移失败不阻断启动 */
  }
  try {
    await stats.load();
  } catch {
    /* stats 恢复失败不阻断启动 */
  }

  // 可信代理与严格模式：进程级配置，server 与 proxy 共用（lib/client-ip.js 内部单例）
  const edgeConf = clientIp.configure({
    trusted: edgeTrustedFromEnv() || undefined,
    requireCfHeader: process.env.VEIL_CF_REQUIRE_HEADER === '1',
  });
  edgeRequireCfHeader = edgeConf.requireCfHeader === true;

  const primaryProfile = normalizeEdgeProfile(
    (typeof opts.profile === 'string' && opts.profile) || process.env.VEIL_EDGE_PROFILE || EDGE_PROFILE_FALLBACK
  );
  const host = typeof opts.host === 'string' && opts.host ? opts.host : DEFAULT_HOST;
  const port = resolvePort(opts.port);
  const extraSpecs = Array.isArray(opts.extraListeners)
    ? opts.extraListeners
    : parseExtraListeners(process.env.VEIL_EXTRA_LISTENERS);

  const server = createEdgeServer(primaryProfile);
  await listenServer(server, port, host);
  activeServers.push(server);
  const mainAddr = server.address();
  const listeners = [{ profile: primaryProfile, server, address: mainAddr }];

  for (const spec of extraSpecs) {
    const profile = normalizeEdgeProfile(spec && spec.profile);
    const extraHost = spec && typeof spec.host === 'string' && spec.host ? spec.host : '127.0.0.1';
    const extraPort = spec ? Number(spec.port) : NaN;
    if (!Number.isInteger(extraPort) || extraPort < 0 || extraPort > 65535) {
      logger.warn('edge_listener_invalid', { profile, port: String(spec && spec.port) });
      continue;
    }
    const srv = createEdgeServer(profile);
    try {
      await listenServer(srv, extraPort, extraHost);
    } catch (err) {
      // 额外入口起不来不应拖垮主站
      logger.error('edge_listener_failed', { profile, host: extraHost, port: extraPort, message: err && err.message });
      continue;
    }
    activeServers.push(srv);
    listeners.push({ profile, server: srv, address: srv.address() });
    const bound = srv.address();
    logger.info('edge_listener', {
      profile, host: extraHost, port: bound && typeof bound === 'object' ? bound.port : extraPort,
    });
  }
  // 测试与排障用：列出全部入口（主监听在最前）
  server.edgeListeners = listeners;
  server.extraServers = listeners.slice(1).map((l) => l.server);

  if (opts.maintenance !== false) maintenance.start();
  const actualPort = mainAddr && typeof mainAddr === 'object' ? mainAddr.port : port;
  const counts = await auth.countUsers().catch(() => ({ total: 0 }));
  const keys = await keyManager.countKeys().catch(() => ({ total: 0 }));
  printBanner(actualPort, {
    initialized: !(await auth.needsInit().catch(() => true)),
    rootUsername: await auth.getRootUsername().catch(() => null),
    users: counts.total,
    keys: keys.total,
  });
  return server;
}

module.exports = {
  startServer,
  requireAuth,
  requireAdmin,
  requireRoot,
  DEFAULT_PORT,
  MAX_BODY_BYTES,
  VERSION,
};

// ---- 直接运行自启（node server.js）----
if (require.main === module) {
  startServer().catch((err) => {
    logger.error('server_start_failed', { message: err && err.message, code: err && err.code });
    console.error('启动失败：' + (err && err.message ? err.message : err));
    process.exitCode = 1;
  });
}
