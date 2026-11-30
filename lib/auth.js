// VeilRelay · lib/auth.js —— 账号 / 令牌 / 验证码 / 邀请码 / 签到（零 npm 依赖）。
//
// 导出：
//   SCOPES_BASE            六项基础 scope 数组（admin/root 令牌额外附加 'admin'）
//   registerAdmin({username,password,confirmPassword})   首启建 root（仅 users 表无 root 时可用）
//   issueCaptcha() / verifyCaptcha(captchaId, answer, env)  无状态 HMAC 人机验证（挑战 + 工作量证明 + 环境指纹，不落盘）
//   registerWithInvite({username,password,confirmPassword,inviteCode,captchaId,captchaAnswer})
//   generateInvite(callerId,{ttlHours,note})              admin/root 发放一次性邀请码
//   deleteInvite(callerId, code)                          管理员直接删除邀请码
//   listInvites() / listMyInvites(userId)
//   checkIn(userId)                                       签到领码（72h 冷却）
//   login({username,password})                            → {token, role, username, scopes, expiresAt}
//   authenticate(req)                                     → {user, scopes, tokenId, tokenTail} | null
//   createToken / listTokens / updateTokenScopes / revokeToken / logout
//   updateProfile(userId,{currentPassword,newPassword,username,confirmPassword})
//   promoteToAdmin / demoteAdmin / deleteUser / cleanupInactiveUsers
//   getUserById / listUsers / countUsers / needsInit / getRootUsername
//   touchLastProxyAt(userId) / flushLastProxyAt()         最近调用时间（内存合并 + 周期落盘）
//
// 令牌安全（会话 18 强化）：
//   * users.json 只存 HMAC-SHA256(pepper, token) 摘要 + 后 4 位 tail，库泄露也无法冒用会话；
//     pepper 在 data/.secret（与库文件分离）。
//   * 旧数据（tokens[].token 明文）由 migrateLegacyTokens() 自动迁移为摘要，幂等。
//   * 口令使用异步 scrypt（不阻塞事件循环），格式 `${saltHex}:${hashHex}`，兼容 base64 历史编码。
//
// 错误约定：业务失败抛 Error 且 err.code = HTTP 状态码（400/401/403/404/409/429/500）。
// 并发模型：进程内互斥链 withStateLock 串行化 users/invites 读-改-写关键段；跨进程无保护
//   （单进程部署假设）。读路径走带签名的内存缓存（store.signature 变化即失效），避免每请求读盘。
'use strict';

const crypto = require('crypto');
const store = require('./store');
const db = require('./db');
const logger = require('./logger');
const cryptoUtil = require('./crypto-util');
const mailer = require('./mailer');

// ---- 常量 ----
const SCOPES_BASE = ['keys:read', 'keys:write', 'stats:read', 'playground', 'profile:write', 'tokens:manage'];
const SCOPES_REQUIRABLE = SCOPES_BASE.slice();
const SCOPE_ADMIN = 'admin';
// 首次初始化时的默认用户名；也可以由创建者在注册页自行指定（不再有固定的内部账号名）。
const ROOT_USERNAME = 'admin';
// 用户名 3–64 位：1–2 个字符太容易撞名/仿冒（中继地址是 /u/<用户名>/...）
const USERNAME_RE = /^[A-Za-z0-9_-]{3,64}$/;
const PASSWORD_MIN_LEN = 8;
const PASSWORD_MAX_LEN = 1024;
const TOKEN_BYTES = 32; // 256-bit 熵
const MAX_TOKENS_PER_USER = 5;        // 脚本/程序用的访问令牌上限（网页登录不占名额）
const MAX_WEB_SESSIONS = 20;          // 网页登录会话单独限额，避免无限堆积
const TOKEN_TTL_HOURS_DEFAULT = 168;  // 7 天
const TOKEN_TTL_HOURS_MAX = 720;      // 30 天
const WEB_SESSION_TTL_HOURS = 720;    // 网页登录保持 30 天
const CAPTCHA_TTL_MS = 300 * 1000;
const INVITE_CODE_BYTES = 12;
const DEFAULT_INVITE_TTL_HOURS = 72;
const MAX_INVITE_TTL_HOURS = 720;
const CHECKIN_COOLDOWN_MS = 24 * 3600 * 1000; // 每日签到（24h 冷却）
const CHECKIN_REWARD_MIN = 10;                // 签到积分下限
const CHECKIN_REWARD_MAX = 30;                // 签到积分上限
const COST_KEY_CREATE = 10;                   // 创建 Key 固定消耗 10 积分（与时长无关）
const COST_INVITE_CREATE = 100;               // 生成邀请码消耗积分
const WELCOME_POINTS = 100;                   // 注册赠送积分（够开 10 个 Key，可改）
const POINTS_LOG_MAX = 100;                   // 积分流水保留条数（省储存）
// 不活跃账号门槛：365 天既没登录、也没调用（签到同理）的普通用户才会被注销。
// 判定要同时看两个变量：账号年龄（createdAt）与最近活动（lastLoginAt / lastProxyAt / lastCheckInAt 取最大）。
// 只数 lastProxyAt 会把「注册后还没调用过 Key」的账号当成「从未活跃」立刻清掉 —— 2026-11-16 注册 30 分钟的
// 账号就是这么被误删的（登录过、签到过，但从没走中转）。自动维护（慢周期）与管理员手动「清理不活跃账号」共用这个常量。
const INACTIVE_DAYS_DEFAULT = 365;
const DEMOTE_KEY_DOWNGRADE_HOURS = 168;
const INVITE_RETENTION_MS = 30 * 24 * 3600 * 1000;      // 过期/撤销码保留 30 天
// 已用码只留一个中周期（10 分钟）就清掉：码一旦被用过就永远失效，留着只会堆在「我的邀请码 / 管理后台」里。
// 需要回看「谁用了这枚码」时看 users 表的 invite_code（注册时已记在账号上），不依赖这条记录。
const USED_INVITE_RETENTION_MS = 10 * 60 * 1000;
const REDEEM_CODE_BYTES = 8;                            // 兑换码 16 位 hex
const REDEEM_DEFAULT_TTL_HOURS = 720;                   // 默认 30 天有效
const REDEEM_MAX_TTL_HOURS = 87600;                     // 最长 10 年（0 = 永不过期）
// 邮箱验证码：只存 HMAC 摘要；10 分钟有效、60 秒重发间隔、每邮箱每小时最多 5 枚、最多试 5 次
const EMAIL_PURPOSES = ['register', 'reset', 'bind', 'login'];
const EMAIL_CODE_LEN = 6;
const EMAIL_CODE_TTL_MS = 10 * 60 * 1000;
const EMAIL_CODE_RESEND_MS = 60 * 1000;
const EMAIL_CODE_MAX_PER_HOUR = 5;
const EMAIL_CODE_MAX_ATTEMPTS = 5;
const EMAIL_CODE_RETENTION_MS = 24 * 3600 * 1000;

// ---- 小工具 ----

function httpError(status, message) {
  const err = new Error(message);
  err.code = status;
  return err;
}

function randomId(prefix) {
  return prefix + '-' + crypto.randomBytes(8).toString('hex');
}

function nowMs() {
  return Date.now();
}

// 进程内互斥链
let stateChain = Promise.resolve();
function withStateLock(fn) {
  const run = stateChain.then(fn, fn);
  stateChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

// ---- 读取（带签名缓存）----

const cache = {
  users: { sig: null, list: [], index: new Map() },
  invites: { sig: null, list: [] },
};

// 令牌摘要索引：hash → {user, token}，随 users 缓存一起构建/失效（只驻内存，绝不落盘）。
// 构建顺序必须与旧的「先 user、再 token」双层扫描一致：重复 hash 时第一个生效。
function buildTokenIndex(list) {
  const index = new Map();
  if (!Array.isArray(list)) return index;
  for (const user of list) {
    if (!user || !Array.isArray(user.tokens)) continue;
    for (const t of user.tokens) {
      if (!t || typeof t.hash !== 'string' || t.hash === '') continue;
      if (index.has(t.hash)) continue; // 先到先得：保持旧扫描顺序（先前的用户/令牌优先）
      index.set(t.hash, { user, token: t });
    }
  }
  return index;
}

// 取与 list 对应的索引：正常直接复用缓存里已建好的索引；缓存被并发换掉时按本次拿到的 list 现建。
function usersIndex(list) {
  const entry = cache.users;
  if (entry && entry.list === list && entry.index instanceof Map) return entry.index;
  return buildTokenIndex(list);
}

function normalizeList(raw, wrappedKey) {
  if (Array.isArray(raw)) return raw.filter((x) => x && typeof x === 'object' && !Array.isArray(x));
  if (raw && typeof raw === 'object') {
    if (Array.isArray(raw[wrappedKey])) return raw[wrappedKey].filter((x) => x && typeof x === 'object');
    if (Object.keys(raw).length > 0) return null; // 未知非空形态：拒绝覆盖
  }
  return [];
}

async function loadUsers() {
  const sig = await store.signature('users');
  if (cache.users.sig === sig) return cache.users.list;
  const list = normalizeList(await store.read('users'), 'users');
  if (list === null) return null;
  cache.users = { sig, list, index: buildTokenIndex(list) };
  return list;
}

async function loadInvites() {
  const sig = await store.signature('invites');
  if (cache.invites.sig === sig) return cache.invites.list;
  const list = normalizeList(await store.read('invites'), 'invites');
  if (list === null) return null;
  cache.invites = { sig, list };
  return list;
}

async function writeUsers(list) {
  await store.write('users', list);
  cache.users = { sig: await store.signature('users'), list, index: buildTokenIndex(list) };
}

async function writeInvites(list) {
  await store.write('invites', list);
  cache.invites = { sig: await store.signature('invites'), list };
}

// 强制失效（外部改库/测试清场）
function invalidateCache() {
  cache.users = { sig: null, list: [], index: new Map() };
  cache.invites = { sig: null, list: [] };
}

// ---- 视图 / scope ----

function tokenScopes(user) {
  const base = SCOPES_BASE.slice();
  if (user && (user.role === 'admin' || user.role === 'root')) base.push(SCOPE_ADMIN);
  return base;
}

// 用户自选 scope 归一化：普通用户只能选基础能力；管理员/root 额外可以选 'admin'。
// null/undefined → 角色全量（管理员默认带 admin）。
function normalizeScopes(requested, user) {
  if (requested === undefined || requested === null) return tokenScopes(user);
  if (!Array.isArray(requested)) throw httpError(400, 'invalid_scopes');
  const allowed = isPrivileged(user) ? SCOPES_BASE.concat([SCOPE_ADMIN]) : SCOPES_BASE;
  const picked = [];
  for (const item of requested) {
    if (typeof item !== 'string' || allowed.indexOf(item) === -1) throw httpError(400, 'invalid_scopes');
    if (picked.indexOf(item) === -1) picked.push(item);
  }
  return picked;
}

function sanitizeUser(u) {
  return {
    id: u.id,
    username: u.username,
    role: u.role,
    email: typeof u.email === 'string' && u.email !== '' ? u.email : null,
    points: Number.isFinite(Number(u.points)) ? Number(u.points) : 0,
    createdAt: u.createdAt === undefined ? null : u.createdAt,
    lastProxyAt: Number.isFinite(u.lastProxyAt) ? u.lastProxyAt : null,
    lastCheckInAt: Number.isFinite(u.lastCheckInAt) ? u.lastCheckInAt : null,
    lastLoginAt: Number.isFinite(u.lastLoginAt) ? u.lastLoginAt : null,
  };
}

// ---- 积分 ----

function pointsOf(user) {
  const n = Number(user && user.points);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function appendPointsLog(user, entry) {
  const log = Array.isArray(user.pointsLog) ? user.pointsLog.slice(-(POINTS_LOG_MAX - 1)) : [];
  log.push(entry);
  return log;
}

// 签名: getPoints(userId) → {balance, log, costs, checkin}
async function getPoints(userId) {
  const user = await findCaller(userId);
  if (!user) throw httpError(404, 'user_not_found');
  const now = nowMs();
  const last = Number(user.lastCheckInAt);
  return {
    balance: pointsOf(user),
    log: (Array.isArray(user.pointsLog) ? user.pointsLog : []).slice(-30).reverse(),
    costs: { keyCreate: COST_KEY_CREATE, inviteCreate: COST_INVITE_CREATE },
    checkin: {
      rewardMin: CHECKIN_REWARD_MIN,
      rewardMax: CHECKIN_REWARD_MAX,
      cooldownHours: CHECKIN_COOLDOWN_MS / 3600000,
      lastCheckInAt: Number.isFinite(last) ? last : null,
      nextCheckInAt: Number.isFinite(last) && last > 0 ? last + CHECKIN_COOLDOWN_MS : null,
      available: !(Number.isFinite(last) && last > 0 && now - last < CHECKIN_COOLDOWN_MS),
    },
  };
}

// 签名: spendPoints(userId, amount, reason, meta?) → {balance, spent}
//   余额不足抛 402 'insufficient_points'（前端据此引导签到）。
async function spendPoints(userId, amount, reason, meta) {
  const cost = Math.floor(Number(amount));
  if (!Number.isFinite(cost) || cost < 0) throw httpError(400, 'invalid_points');
  if (cost === 0) return { balance: pointsOf(await findCaller(userId)), spent: 0 };
  return withStateLock(async () => {
    const users = await loadUsers();
    if (users === null) throw httpError(500, 'users_store_corrupt');
    const idx = users.findIndex((u) => u && u.id === userId);
    if (idx === -1) throw httpError(404, 'user_not_found');
    const user = users[idx];
    const balance = pointsOf(user);
    if (balance < cost) {
      const err = httpError(402, 'insufficient_points');
      err.data = { balance, required: cost, reason };
      throw err;
    }
    const now = nowMs();
    const nextUser = Object.assign({}, user, {
      points: balance - cost,
      pointsLog: appendPointsLog(user, { ts: now, delta: -cost, reason: String(reason || 'spend'), meta: meta || null }),
    });
    const next = users.slice();
    next[idx] = nextUser;
    await writeUsers(next);
    logger.info('auth_points_spent', { userId, cost, reason, balance: nextUser.points });
    return { balance: nextUser.points, spent: cost };
  });
}

// 签名: grantPoints(userId, amount, reason, meta?) → {balance}
async function grantPoints(userId, amount, reason, meta) {
  const gain = Math.floor(Number(amount));
  if (!Number.isFinite(gain) || gain <= 0) return { balance: 0 };
  return withStateLock(async () => {
    const users = await loadUsers();
    if (users === null) throw httpError(500, 'users_store_corrupt');
    const idx = users.findIndex((u) => u && u.id === userId);
    if (idx === -1) throw httpError(404, 'user_not_found');
    const user = users[idx];
    const nextUser = Object.assign({}, user, {
      points: pointsOf(user) + gain,
      pointsLog: appendPointsLog(user, { ts: nowMs(), delta: gain, reason: String(reason || 'grant'), meta: meta || null }),
    });
    const next = users.slice();
    next[idx] = nextUser;
    await writeUsers(next);
    logger.info('auth_points_granted', { userId, gain, reason, balance: nextUser.points });
    return { balance: nextUser.points };
  });
}

// ---- 积分兑换码 ----
//   管理员生成、普通用户兑换；积分数不设上限（只受 JS 安全整数与 SQLite 64 位限制）。
//   每个兑换码可限定使用次数（0 = 不限）与有效期（0 = 永久）；同一用户对同一码只能兑换一次。

function redeemCodeView(record, now) {
  const code = record && record.code ? record.code : '';
  const maxUses = Number(record && record.maxUses) || 0;
  const uses = Number(record && record.uses) || 0;
  return {
    code,
    amount: Number(record && record.amount) || 0,
    maxUses,
    uses,
    remaining: maxUses === 0 ? null : Math.max(0, maxUses - uses),
    createdAt: record && record.createdAt ? record.createdAt : null,
    expiresAt: record && record.expiresAt ? record.expiresAt : null,
    note: record && record.note ? record.note : '',
    revoked: Boolean(record && record.revoked),
    expired: Boolean(record && record.expiresAt && now > record.expiresAt),
    exhausted: maxUses > 0 && uses >= maxUses,
  };
}

async function requirePrivileged(callerId) {
  const caller = await findCaller(callerId);
  if (!caller || !isPrivileged(caller)) throw httpError(403, 'forbidden');
  return caller;
}

// 签名: createRedeemCode(callerId, {amount, maxUses?, ttlHours?, note?})
async function createRedeemCode(callerId, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  await requirePrivileged(callerId);
  const amount = Number(o.amount);
  if (!Number.isSafeInteger(amount) || amount < 1) throw httpError(400, 'invalid_amount');
  const rawUses = o.maxUses === undefined || o.maxUses === null || o.maxUses === '' ? 1 : Number(o.maxUses);
  if (!Number.isSafeInteger(rawUses) || rawUses < 0) throw httpError(400, 'invalid_max_uses');
  const rawTtl = o.ttlHours === undefined || o.ttlHours === null || o.ttlHours === '' ? REDEEM_DEFAULT_TTL_HOURS : Number(o.ttlHours);
  if (!Number.isInteger(rawTtl) || rawTtl < 0 || rawTtl > REDEEM_MAX_TTL_HOURS) {
    throw httpError(400, 'invalid_ttl_hours');
  }
  const now = nowMs();
  let code = '';
  for (let i = 0; i < 6; i++) {
    const candidate = crypto.randomBytes(REDEEM_CODE_BYTES).toString('hex');
    if (!db.getRedeemCode(candidate)) {
      code = candidate;
      break;
    }
  }
  if (code === '') throw httpError(500, 'redeem_code_generate_failed');
  const record = db.insertRedeemCode({
    code,
    amount,
    createdBy: callerId,
    createdAt: now,
    expiresAt: rawTtl === 0 ? null : now + rawTtl * 3600 * 1000,
    maxUses: rawUses,
    note: typeof o.note === 'string' ? o.note.slice(0, 60) : '',
  });
  logger.info('auth_redeem_code_created', { by: callerId, amount, maxUses: rawUses, ttlHours: rawTtl });
  return redeemCodeView(record, now);
}

async function listRedeemCodes() {
  const now = nowMs();
  return db.listRedeemCodes().map((record) => redeemCodeView(record, now));
}

async function revokeRedeemCode(callerId, code) {
  await requirePrivileged(callerId);
  const key = String(code || '').trim().toLowerCase();
  if (key === '') throw httpError(400, 'invalid_code');
  const existing = db.getRedeemCode(key);
  if (!existing) throw httpError(404, 'redeem_code_not_found');
  db.revokeRedeemCode(key);
  logger.info('auth_redeem_code_revoked', { by: callerId, code: key });
  return { ok: true };
}

// 签名: redeemPoints(userId, code) → {amount, balance, code}
//   在 withStateLock 内完成「校验 → 记账 → 加积分 → 写用户」，避免并发重复兑换。
async function redeemPoints(userId, rawCode) {
  const code = String(rawCode === undefined || rawCode === null ? '' : rawCode).trim().toLowerCase();
  if (!/^[0-9a-f]{8,64}$/.test(code)) throw httpError(404, 'redeem_code_not_found');
  return withStateLock(async () => {
    const users = await loadUsers();
    if (users === null) throw httpError(500, 'users_store_corrupt');
    const idx = users.findIndex((u) => u && u.id === userId);
    if (idx === -1) throw httpError(404, 'user_not_found');
    const record = db.getRedeemCode(code);
    if (!record) throw httpError(404, 'redeem_code_not_found');
    if (record.revoked) throw httpError(400, 'redeem_code_revoked');
    const now = nowMs();
    if (record.expiresAt && now > record.expiresAt) throw httpError(400, 'redeem_code_expired');
    // 先判断「本人是否已兑换」：同一用户重复输入时给出更明确的提示，
    // 再用次数上限区分「被其他人用完」。
    if (db.hasRedeemed(code, userId)) throw httpError(409, 'redeem_already_used');
    if (record.maxUses > 0 && record.uses >= record.maxUses) throw httpError(400, 'redeem_code_used');

    // 先占位（扣减可用次数），再发积分；发积分在同一进程锁内完成。
    db.recordRedemption(code, userId, record.amount, now);
    const user = users[idx];
    const nextUser = Object.assign({}, user, {
      points: pointsOf(user) + record.amount,
      pointsLog: appendPointsLog(user, {
        ts: now,
        delta: record.amount,
        reason: 'redeem',
        meta: { code },
      }),
    });
    const next = users.slice();
    next[idx] = nextUser;
    await writeUsers(next);
    logger.info('auth_points_redeemed', { userId, amount: record.amount, code });
    return { amount: record.amount, balance: nextUser.points, code };
  });
}

// 签名: listMyRedemptions(userId) → [{code, amount, ts}]
async function listMyRedemptions(userId) {
  if (typeof userId !== 'string' || userId === '') return [];
  return db.listRedeemUses(userId).slice(0, 50);
}

// ---- 密码 ----

function validatePasswordPair(password, confirmPassword) {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN_LEN) return 'password_too_short';
  if (password.length > PASSWORD_MAX_LEN) return 'password_too_long';
  if (confirmPassword !== undefined && password !== confirmPassword) return 'password_mismatch';
  return null;
}

// 用户不存在时也执行一次等价 scrypt，抹平「用户不存在 vs 密码错误」的响应时间差。
let dummyHashCache = null;
async function dummyHash() {
  if (dummyHashCache === null) dummyHashCache = await cryptoUtil.hashPassword('timing-equalizer-dummy-account');
  return dummyHashCache;
}

// ---- init / 查询 ----

async function needsInit() {
  const users = await loadUsers();
  if (!users) return false;
  return users.filter((u) => u && u.role === 'root').length === 0;
}

async function getRootUsername() {
  const users = await loadUsers();
  if (!users) return null;
  const root = users.find((u) => u && u.role === 'root');
  return root ? root.username : null;
}

async function getUserById(id) {
  const users = await loadUsers();
  if (!users) return null;
  const user = users.find((u) => u && u.id === id);
  return user ? sanitizeUser(user) : null;
}

async function listUsers() {
  const users = await loadUsers();
  if (!users) return [];
  return users.map((u) => sanitizeUser(u));
}

async function countUsers() {
  const users = await loadUsers();
  if (!users) return { total: 0, admins: 0, roots: 0, users: 0 };
  let admins = 0;
  let roots = 0;
  let normal = 0;
  for (const u of users) {
    if (!u) continue;
    if (u.role === 'admin') admins += 1;
    else if (u.role === 'root') roots += 1;
    else normal += 1;
  }
  return { total: users.length, admins, roots, users: normal };
}

async function findCaller(callerId) {
  const users = await loadUsers();
  if (!users) return null;
  return users.find((u) => u && u.id === callerId) || null;
}

function isPrivileged(user) {
  return Boolean(user && (user.role === 'admin' || user.role === 'root'));
}

// ---- registerAdmin ----

// 签名: registerAdmin({username?,password,confirmPassword}): Promise<sanitizedUser>
//   站点第一个账号即首位管理员；用户名由创建者自选（缺省用 'admin'），不再固定内部账号名。
async function registerAdmin(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const username = o.username === undefined || o.username === null || String(o.username).trim() === ''
    ? ROOT_USERNAME
    : String(o.username).trim();
  if (!USERNAME_RE.test(username)) throw httpError(400, 'invalid_username');
  const pwErr = validatePasswordPair(o.password, o.confirmPassword);
  if (pwErr) throw httpError(400, pwErr);

  const first = await loadUsers();
  if (first === null || first.length > 0) throw httpError(409, 'already_initialized');

  const passwordHash = await cryptoUtil.hashPassword(o.password);
  const user = {
    id: randomId('u'),
    username,                // 创建者自选
    passwordHash,
    role: 'root',            // 服务端强制写入
    tokens: [],
    lastProxyAt: null,
    lastCheckInAt: null,
    lastLoginAt: null,
    createdAt: nowMs(),
  };

  return withStateLock(async () => {
    const fresh = await loadUsers();
    if (fresh === null || fresh.length > 0) throw httpError(409, 'already_initialized');
    await writeUsers(fresh.concat([user]));
    logger.info('auth_root_registered', { userId: user.id });
    return sanitizeUser(user);
  });
}

// ---- captcha（无状态 HMAC + 工作量证明 + 浏览器环境检测）----
//
// 用户只需点一次复选框：浏览器解一个 sha256 前导零难题，同时上报环境指纹；
// 服务端验签、验难题、验环境，全部通过才放行。挑战本身用 HMAC 签名，无需落盘。

function hmacSig(payload) {
  return crypto.createHmac('sha256', cryptoUtil.getPepper()).update(payload, 'utf8').digest('hex');
}

const POW_DIFFICULTY = (() => {
  const raw = Number(process.env.VEIL_POW_DIFFICULTY);
  return Number.isInteger(raw) && raw >= 1 && raw <= 6 ? raw : 3; // 平均 2^12 次 sha256
})();
// 仅测试可用：VEIL_CAPTCHA_ENV_OPTIONAL=1 时跳过环境指纹校验（正常部署不要开）
const CAPTCHA_ENV_OPTIONAL = process.env.VEIL_CAPTCHA_ENV_OPTIONAL === '1';
const POW_NONCE_RE = /^[A-Za-z0-9]{1,32}$/;

// 签名: issueCaptcha(): Promise<{captchaId, challenge, difficulty, algo, expiresAt, question}>
async function issueCaptcha() {
  const challenge = crypto.randomBytes(16).toString('hex');
  const exp = nowMs() + CAPTCHA_TTL_MS;
  const payload = Buffer.from(JSON.stringify({ c: challenge, d: POW_DIFFICULTY, exp }), 'utf8').toString('base64url');
  return {
    captchaId: payload + '.' + hmacSig(payload),
    challenge,
    difficulty: POW_DIFFICULTY,
    algo: 'sha256',
    expiresAt: exp,
    // 兼容旧调用方：question 不再展示给用户，只作为挑战串
    question: challenge,
  };
}

function powSatisfied(challenge, difficulty, nonce) {
  const hash = crypto.createHash('sha256').update(challenge + ':' + nonce, 'utf8').digest('hex');
  return hash.startsWith('0'.repeat(difficulty));
}

// 浏览器环境粗检：无头/自动化特征、UA、语言与并发数。仅作低成本旁路信号，不追求绝对。
function looksLikeBrowser(env) {
  if (!env || typeof env !== 'object' || Array.isArray(env)) return false;
  if (env.webdriver === true || env.headless === true) return false;
  if (typeof env.ua !== 'string' || env.ua.trim().length < 10) return false;
  if (!Array.isArray(env.languages) || env.languages.length === 0) return false;
  if (env.hardwareConcurrency !== undefined && !(Number(env.hardwareConcurrency) > 0)) return false;
  return true;
}

// 签名: verifyCaptcha(captchaId, answer, env?): Promise<boolean> —— 任何失败 false，绝不抛
async function verifyCaptcha(captchaId, answer, env) {
  try {
    if (typeof captchaId !== 'string') return false;
    const dot = captchaId.indexOf('.');
    if (dot <= 0 || captchaId.indexOf('.', dot + 1) !== -1) return false; // 恰好一个 '.'
    const payload = captchaId.slice(0, dot);
    const sig = captchaId.slice(dot + 1);
    if (!payload || !sig) return false;
    const expected = Buffer.from(hmacSig(payload), 'hex');
    const given = Buffer.from(sig, 'hex');
    if (given.length !== expected.length || given.length === 0) return false;
    if (!crypto.timingSafeEqual(given, expected)) return false;
    let obj = null;
    try {
      obj = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
      return false;
    }
    if (!obj || typeof obj !== 'object') return false;
    if (typeof obj.c !== 'string' || !/^[0-9a-f]{16,128}$/i.test(obj.c)) return false;
    if (!Number.isInteger(obj.d) || obj.d < 1 || obj.d > 6) return false;
    if (typeof obj.exp !== 'number' || !Number.isFinite(obj.exp)) return false;
    if (nowMs() > obj.exp) return false;
    if (!CAPTCHA_ENV_OPTIONAL && !looksLikeBrowser(env)) return false;
    const nonce = String(answer === null || answer === undefined ? '' : answer).trim();
    if (!POW_NONCE_RE.test(nonce)) return false;
    return powSatisfied(obj.c, obj.d, nonce);
  } catch {
    return false;
  }
}

// ---- 邮箱验证码（注册 / 找回密码 / 绑定邮箱）----
//
// 流程：先过人机验证 → 点「发送验证码」→ 服务端生成 6 位数字码，
// 只把 HMAC(pepper, purpose|email|code) 落盘，明文只出现在邮件正文里。
// 校验成功即消费（带条件的 UPDATE，并发下只成功一次）。
// SMTP 配置由管理员维护（lib/mailer + /api/admin/mail），未就绪时所有发信接口回 503。

// 签名: isMailEnabled(): Promise<boolean> —— SMTP 是否已配置到「能发信」的状态
async function isMailEnabled() {
  return mailer.isReady(await mailer.getConfig());
}

function emailCodeHash(code, purpose, email) {
  return crypto
    .createHmac('sha256', cryptoUtil.getPepper())
    .update(String(purpose) + '|' + String(email) + '|' + String(code), 'utf8')
    .digest('hex');
}

function emailCodeText(raw) {
  const code = String(raw === undefined || raw === null ? '' : raw).trim();
  return new RegExp('^[0-9]{' + EMAIL_CODE_LEN + '}$').test(code) ? code : '';
}

function emailPurposeOf(raw) {
  const purpose = String(raw === undefined || raw === null ? '' : raw);
  if (EMAIL_PURPOSES.indexOf(purpose) === -1) throw httpError(400, 'invalid_purpose');
  return purpose;
}

// 签名: issueEmailCode({purpose, email, userId, ipHash}) →
//   {ok, sent, email, purpose, expiresAt, resendAfter}
//   sent=false 表示「按安全约定静默跳过」（邮箱不属于任何账号 / 注册邮箱已占用），仍回 200 避免枚举。
async function issueEmailCode(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const purpose = emailPurposeOf(o.purpose);
  const email = mailer.normalizeEmail(o.email);
  if (email === null) throw httpError(400, 'invalid_email');
  if (!(await isMailEnabled())) throw httpError(503, 'mail_not_configured');

  const users = await loadUsers();
  if (users === null) throw httpError(500, 'users_store_corrupt');
  const quiet = { ok: true, sent: false, email, purpose, expiresAt: null, resendAfter: 0 };

  let owner = null;
  if (purpose === 'bind') {
    if (typeof o.userId !== 'string' || o.userId === '') throw httpError(401, 'unauthorized');
    owner = users.find((u) => u && u.id === o.userId) || null;
    if (!owner) throw httpError(404, 'user_not_found');
    if (users.some((u) => u && u.id !== owner.id && u.email === email)) throw httpError(409, 'email_taken');
  } else if (purpose === 'reset' || purpose === 'login') {
    owner = users.find((u) => u && u.email === email) || null;
    if (!owner) return quiet; // 没有账号用这个邮箱：不发信，也不暴露是否存在
  } else if (users.some((u) => u && u.email === email)) {
    return quiet; // 注册时邮箱已被占用：不发信（注册接口会返回 email_taken）
  }

  const now = nowMs();
  const active = db.findActiveEmailCode(email, purpose);
  if (active && now - active.createdAt < EMAIL_CODE_RESEND_MS) {
    const err = httpError(429, 'email_code_cooldown');
    err.data = { retryAfter: Math.max(1, Math.ceil((EMAIL_CODE_RESEND_MS - (now - active.createdAt)) / 1000)) };
    throw err;
  }
  if (db.countEmailCodesSince(email, now - 3600 * 1000) >= EMAIL_CODE_MAX_PER_HOUR) {
    const err = httpError(429, 'too_many_email_codes');
    err.data = { retryAfter: 600 };
    throw err;
  }

  const code = String(crypto.randomInt(0, Math.pow(10, EMAIL_CODE_LEN))).padStart(EMAIL_CODE_LEN, '0');
  const record = db.insertEmailCode({
    id: randomId('ec'),
    purpose,
    email,
    userId: owner ? owner.id : null,
    codeHash: emailCodeHash(code, purpose, email),
    createdAt: now,
    expiresAt: now + EMAIL_CODE_TTL_MS,
    ipHash: typeof o.ipHash === 'string' && o.ipHash !== '' ? o.ipHash : null,
  });

  try {
    await mailer.sendVerificationCode({
      to: email,
      code,
      purpose,
      ttlMinutes: Math.round(EMAIL_CODE_TTL_MS / 60000),
    });
  } catch (err) {
    db.deleteEmailCode(record.id); // 发不出去的码不留（用户重发不受冷却影响）
    logger.warn('auth_email_code_send_failed', { purpose, message: err && err.message });
    throw err;
  }

  logger.info('auth_email_code_issued', { purpose, userId: owner ? owner.id : null });
  return {
    ok: true,
    sent: true,
    email,
    purpose,
    expiresAt: record.expiresAt,
    resendAfter: Math.round(EMAIL_CODE_RESEND_MS / 1000),
  };
}

// 签名: verifyEmailCode({purpose, email, code, userId?}): Promise<true>
//   任何不匹配一律 400 email_code_invalid（不区分「没发过」「过期」「填错」）。
async function verifyEmailCode(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const purpose = emailPurposeOf(o.purpose);
  const email = mailer.normalizeEmail(o.email);
  if (email === null) throw httpError(400, 'invalid_email');
  const code = emailCodeText(o.code);
  if (code === '') throw httpError(400, 'email_code_invalid');

  const record = db.findActiveEmailCode(email, purpose);
  if (!record) throw httpError(400, 'email_code_invalid');
  if (record.expiresAt <= nowMs()) throw httpError(400, 'email_code_invalid');
  if (record.attempts >= EMAIL_CODE_MAX_ATTEMPTS) throw httpError(400, 'email_code_invalid');
  if (typeof o.userId === 'string' && o.userId !== '' && record.userId !== o.userId) {
    throw httpError(400, 'email_code_invalid');
  }

  const expected = Buffer.from(record.codeHash, 'hex');
  const given = Buffer.from(emailCodeHash(code, purpose, email), 'hex');
  if (expected.length === 0 || expected.length !== given.length || !crypto.timingSafeEqual(given, expected)) {
    db.incrementEmailCodeAttempts(record.id);
    throw httpError(400, 'email_code_invalid');
  }
  if (!db.consumeEmailCode(record.id, nowMs())) throw httpError(400, 'email_code_invalid');
  return true;
}

// 签名: bindEmail(userId, {email, code}) → {ok, email} —— 首次绑定与换绑走同一条路径
async function bindEmail(userId, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const email = mailer.normalizeEmail(o.email);
  if (email === null) throw httpError(400, 'invalid_email');
  const users = await loadUsers();
  if (users === null) throw httpError(500, 'users_store_corrupt');
  const me = users.find((u) => u && u.id === userId);
  if (!me) throw httpError(404, 'user_not_found');
  if (users.some((u) => u && u.id !== userId && u.email === email)) throw httpError(409, 'email_taken');

  await verifyEmailCode({ purpose: 'bind', email, code: o.code, userId });

  return withStateLock(async () => {
    const fresh = await loadUsers();
    if (fresh === null) throw httpError(500, 'users_store_corrupt');
    const idx = fresh.findIndex((u) => u && u.id === userId);
    if (idx === -1) throw httpError(404, 'user_not_found');
    if (fresh.some((u) => u && u.id !== userId && u.email === email)) throw httpError(409, 'email_taken');
    const next = fresh.slice();
    next[idx] = Object.assign({}, fresh[idx], { email });
    await writeUsers(next);
    logger.info('auth_email_bound', { userId, replaced: Boolean(fresh[idx].email) });
    return { ok: true, email };
  });
}

// 签名: unbindEmail(userId, {password}) → {ok, email:null}
//   解绑后该账号不能再走邮箱找回密码；需要重新绑定才能恢复。
async function unbindEmail(userId, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const users = await loadUsers();
  if (users === null) throw httpError(500, 'users_store_corrupt');
  const me = users.find((u) => u && u.id === userId);
  if (!me) throw httpError(404, 'user_not_found');
  if (typeof o.password !== 'string' || o.password === '') throw httpError(400, 'current_password_required');
  if (!(await cryptoUtil.verifyPassword(o.password, me.passwordHash))) throw httpError(403, 'invalid_current_password');

  return withStateLock(async () => {
    const fresh = await loadUsers();
    if (fresh === null) throw httpError(500, 'users_store_corrupt');
    const idx = fresh.findIndex((u) => u && u.id === userId);
    if (idx === -1) throw httpError(404, 'user_not_found');
    if (fresh[idx].passwordHash !== me.passwordHash) throw httpError(403, 'invalid_current_password');
    const next = fresh.slice();
    next[idx] = Object.assign({}, fresh[idx], { email: null });
    await writeUsers(next);
    logger.info('auth_email_unbound', { userId });
    return { ok: true, email: null };
  });
}

// 签名: resetPasswordByEmail({email, code, newPassword, confirmPassword}) → {ok, username}
//   成功后该账号所有会话/令牌立即失效（找回密码通常意味着凭据可能已泄露）。
async function resetPasswordByEmail(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const email = mailer.normalizeEmail(o.email);
  if (email === null) throw httpError(400, 'invalid_email');
  const pwErr = validatePasswordPair(o.newPassword, o.confirmPassword);
  if (pwErr) throw httpError(400, pwErr);

  const users = await loadUsers();
  if (users === null) throw httpError(500, 'users_store_corrupt');
  const target = users.find((u) => u && u.email === email);
  if (!target) throw httpError(400, 'email_code_invalid');

  await verifyEmailCode({ purpose: 'reset', email, code: o.code, userId: target.id });
  const passwordHash = await cryptoUtil.hashPassword(o.newPassword);

  return withStateLock(async () => {
    const fresh = await loadUsers();
    if (fresh === null) throw httpError(500, 'users_store_corrupt');
    const idx = fresh.findIndex((u) => u && u.id === target.id);
    if (idx === -1 || fresh[idx].email !== email || fresh[idx].passwordHash !== target.passwordHash) {
      throw httpError(400, 'email_code_invalid');
    }
    const next = fresh.slice();
    next[idx] = Object.assign({}, fresh[idx], { passwordHash, tokens: [] });
    await writeUsers(next);
    logger.info('auth_password_reset', { userId: target.id });
    return { ok: true, username: next[idx].username };
  });
}

// 签名: pruneEmailCodes(): Promise<number> —— 清理已消费/已过期超过 24h 的验证码记录
async function pruneEmailCodes() {
  const removed = db.pruneEmailCodes(nowMs(), EMAIL_CODE_RETENTION_MS);
  if (removed > 0) logger.info('auth_email_codes_pruned', { removed });
  return removed;
}

// ---- invites ----

function inviteUsable(invite) {
  if (!invite || invite.revoked === true) return false;
  if (typeof invite.expiresAt !== 'number' || nowMs() > invite.expiresAt) return false;
  const uses = typeof invite.uses === 'number' ? invite.uses : 0;
  const maxUses = typeof invite.maxUses === 'number' ? invite.maxUses : 1;
  return uses < maxUses;
}

function inviteUsed(invite) {
  if (!invite) return false;
  if (invite.usedBy) return true;
  const uses = Number(invite.uses) || 0;
  const maxUses = Number(invite.maxUses);
  // maxUses <= 0 表示不限次数：这种码永远不算「用尽」（旧实现拿 uses >= maxUses 判断，0 次也会误判成已用）
  if (!Number.isFinite(maxUses) || maxUses <= 0) return false;
  return uses >= maxUses;
}

// 可保留判定：已用码留 10 分钟（一个中周期）、过期码留 30 天、撤销码直接删（撤销已改为删除）
function inviteRetained(invite, now) {
  if (!invite) return false;
  if (invite.revoked === true) return false;
  if (inviteUsed(invite)) {
    const usedAt = Number(invite.usedAt);
    const since = Number.isFinite(usedAt) && usedAt > 0 ? usedAt : Number(invite.createdAt) || 0;
    return now - since <= USED_INVITE_RETENTION_MS;
  }
  const expiresAt = Number(invite.expiresAt);
  if (Number.isFinite(expiresAt) && expiresAt <= now) {
    return now - expiresAt <= INVITE_RETENTION_MS;
  }
  return true;
}

// 签名: generateInvite(callerId, {ttlHours=72, note}): Promise<invite>
//   普通用户发放邀请码需消耗 COST_INVITE_CREATE 积分；admin/root 免费。
//   maxUses 恒为 1（一次性），source 记录 'user' | 'admin'。
async function generateInvite(callerId, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const caller = await findCaller(callerId);
  if (!caller) throw httpError(403, 'forbidden');
  const privileged = isPrivileged(caller);
  const ttlHours = o.ttlHours === undefined || o.ttlHours === null ? DEFAULT_INVITE_TTL_HOURS : o.ttlHours;
  if (!Number.isInteger(ttlHours) || ttlHours < 1 || ttlHours > MAX_INVITE_TTL_HOURS) {
    throw httpError(400, 'invalid_ttl_hours');
  }
  const cost = privileged ? 0 : COST_INVITE_CREATE;
  // 先扣积分（原子）再建码：余额不足直接 402，不留半成品；建码失败则退款
  if (cost > 0) await spendPoints(callerId, cost, 'invite_create');
  const now = nowMs();
  const invite = {
    code: crypto.randomBytes(INVITE_CODE_BYTES).toString('hex'),
    createdBy: callerId,
    source: privileged ? 'admin' : 'user',
    note: typeof o.note === 'string' ? o.note.slice(0, 120) : '',
    createdAt: now,
    expiresAt: now + ttlHours * 3600 * 1000,
    maxUses: 1, // 服务端硬编码：一次性
    uses: 0,
    usedBy: null,
    usedAt: null,
    revoked: false,
  };
  try {
    await withStateLock(async () => {
      const invites = await loadInvites();
      if (invites === null) throw httpError(500, 'invites_store_corrupt');
      // 顺带清理：已用码超 10 分钟、过期或撤销码超 30 天
      const kept = invites.filter((v) => inviteRetained(v, now));
      await writeInvites(kept.concat([invite]));
    });
  } catch (err) {
    if (cost > 0) await grantPoints(callerId, cost, 'invite_create_refund').catch(() => {});
    throw err;
  }
  logger.info('auth_invite_created', { createdBy: callerId, ttlHours, source: invite.source, cost });
  return invite;
}

// 签名: deleteInvite(callerId, code): Promise<{ok:true, deleted:true}>
//   管理员直接删除邀请码（不保留“已撤销”记录）；历史 revoked 记录也会被隐藏并在清理时移除。
async function deleteInvite(callerId, code) {
  const caller = await findCaller(callerId);
  if (!isPrivileged(caller)) throw httpError(403, 'forbidden');
  if (typeof code !== 'string' || code === '') throw httpError(400, 'invalid_code');
  return withStateLock(async () => {
    const invites = await loadInvites();
    if (invites === null) throw httpError(500, 'invites_store_corrupt');
    const idx = invites.findIndex((v) => v && v.code === code);
    if (idx === -1) throw httpError(404, 'invite_not_found');
    // 顺带清掉历史 revoked 记录，避免它们继续占列表和统计
    const next = invites.filter((v) => v && v.code !== code && v.revoked !== true);
    await writeInvites(next);
    logger.info('auth_invite_deleted', { by: callerId });
    return { ok: true, deleted: true };
  });
}

// 兼容旧调用名：撤销语义已改为直接删除
const revokeInvite = deleteInvite;

// 签名: deleteMyInvite(userId, code): Promise<{ok:true, deleted:true}>
//   普通用户撤销自己发出的邀请码（管理员走 deleteInvite，可删任意码）。
//   码一旦被贴到群里/工单里，用户应当能立刻收回，而不是只能等它过期。
async function deleteMyInvite(userId, code) {
  if (typeof code !== 'string' || code === '') throw httpError(400, 'invalid_code');
  return withStateLock(async () => {
    const invites = await loadInvites();
    if (invites === null) throw httpError(500, 'invites_store_corrupt');
    const idx = invites.findIndex((v) => v && v.code === code);
    if (idx === -1) throw httpError(404, 'invite_not_found');
    if (invites[idx].createdBy !== userId) throw httpError(403, 'forbidden');
    const next = invites.filter((v) => v && v.code !== code && v.revoked !== true);
    await writeInvites(next);
    logger.info('auth_invite_deleted', { by: userId, code });
    return { ok: true, deleted: true };
  });
}

// 签名: listInvites(): Promise<invite[]>
async function listInvites() {
  const invites = await loadInvites();
  // 历史 revoked 记录不再展示（下次写入/清理时彻底移除）
  return invites === null ? [] : invites.filter((v) => v && v.revoked !== true);
}

// 签名: listMyInvites(userId): Promise<Array<{code,createdAt,expiresAt,used,usedAt,revoked,expired,source}>>
//   只返回本人发放的邀请码（签到积分制下＝用户攒积分自购的码；admin 的码也在此列）
async function listMyInvites(userId) {
  const invites = await loadInvites();
  if (invites === null) return [];
  const now = nowMs();
  return invites
    .filter((v) => v && v.createdBy === userId && v.revoked !== true)
    .map((v) => ({
      code: v.code,
      source: v.source || 'admin',
      note: v.note || '',
      createdAt: v.createdAt,
      expiresAt: v.expiresAt,
      used: (Number(v.uses) || 0) >= 1,
      usedAt: v.usedAt === undefined ? null : v.usedAt,
      revoked: Boolean(v.revoked),
      expired: Number.isFinite(v.expiresAt) && v.expiresAt <= now,
    }))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

// 签名: registerWithInvite({...}): Promise<sanitizedUser>
//   SMTP 已配置时注册必须同时提交「邮箱 + 邮箱验证码」（人机验证在最前面，先于发信与注册）。
async function registerWithInvite(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  if (!(await verifyCaptcha(o.captchaId, o.captchaAnswer, o.captchaEnv))) throw httpError(400, 'captcha_invalid');
  if (typeof o.inviteCode !== 'string' || o.inviteCode.trim() === '') throw httpError(400, '注册失败');
  const inviteCode = o.inviteCode.trim();
  const invites = await loadInvites();
  if (invites === null) throw httpError(500, 'invites_store_corrupt');
  if (!inviteUsable(invites.find((i) => i && i.code === inviteCode))) throw httpError(400, '注册失败');
  const pwErr = validatePasswordPair(o.password, o.confirmPassword);
  if (pwErr) throw httpError(400, pwErr);
  const username = typeof o.username === 'string' ? o.username.trim() : '';
  if (!USERNAME_RE.test(username)) throw httpError(400, 'invalid_username');
  const users = await loadUsers();
  if (users === null) throw httpError(500, 'users_store_corrupt');
  if (users.some((u) => u && u.username === username)) throw httpError(409, 'username_taken');

  // 邮箱验证：只有 SMTP 真的能发信时才强制（否则没人拿得到验证码，注册会彻底不可用）。
  // 强制时邮箱必填、验证码必填、邮箱唯一；验证码校验同时完成「消费」。
  const mailReady = await isMailEnabled();
  let email = null;
  if (mailReady) {
    email = mailer.normalizeEmail(o.email);
    if (email === null) throw httpError(400, 'email_required');
    if (emailCodeText(o.emailCode) === '') throw httpError(400, 'email_code_required');
    if (users.some((u) => u && u.email === email)) throw httpError(409, 'email_taken');
    await verifyEmailCode({ purpose: 'register', email, code: o.emailCode });
  }

  const passwordHash = await cryptoUtil.hashPassword(o.password);
  const now = nowMs();

  return withStateLock(async () => {
    const freshInvites = await loadInvites();
    if (freshInvites === null) throw httpError(500, 'invites_store_corrupt');
    const freshInvite = freshInvites.find((i) => i && i.code === inviteCode);
    if (!inviteUsable(freshInvite)) throw httpError(400, '注册失败');
    const freshUsers = await loadUsers();
    if (freshUsers === null) throw httpError(500, 'users_store_corrupt');
    if (freshUsers.some((u) => u && u.username === username)) throw httpError(409, 'username_taken');
    if (email !== null && freshUsers.some((u) => u && u.email === email)) throw httpError(409, 'email_taken');

    const user = {
      id: randomId('u'),
      username,
      passwordHash,
      role: 'user',
      tokens: [],
      inviteCode,
      points: WELCOME_POINTS,
      pointsLog: [{ ts: now, delta: WELCOME_POINTS, reason: 'welcome', meta: null }],
      lastProxyAt: null,
      lastCheckInAt: null,
      lastLoginAt: null,
      createdAt: now,
    };
    if (email !== null) user.email = email;
    const nextInvites = freshInvites.map((v) =>
      v && v.code === inviteCode ? Object.assign({}, v, { uses: (Number(v.uses) || 0) + 1, usedBy: user.id, usedAt: now }) : v
    );
    // 【顺序】先 invites 后 users：users 写失败最多多消费一张码，反过来会白送账号
    await writeInvites(nextInvites);
    await writeUsers(freshUsers.concat([user]));
    logger.info('auth_user_registered', { userId: user.id, source: freshInvite.source || 'admin' });
    return sanitizeUser(user);
  });
}

// 签名: checkIn(userId) → {ok:true,data:{points,balance,nextCheckInAt,lastCheckInAt}}
//                        | {ok:false,error:'cooldown',nextAt} | {ok:false,error:'forbidden'}
//   每日签到（24h 冷却）随机获得 CHECKIN_REWARD_MIN..MAX 积分；积分可换 Key（5）与邀请码（100）。
async function checkIn(userId) {
  const user = await findCaller(userId);
  if (!user) return { ok: false, error: 'forbidden' };
  const last = Number(user.lastCheckInAt);
  const now = nowMs();
  if (Number.isFinite(last) && last > 0 && now - last < CHECKIN_COOLDOWN_MS) {
    return { ok: false, error: 'cooldown', nextAt: new Date(last + CHECKIN_COOLDOWN_MS).toISOString() };
  }
  const reward =
    CHECKIN_REWARD_MIN + crypto.randomInt(CHECKIN_REWARD_MAX - CHECKIN_REWARD_MIN + 1); // [10,30] 整数

  return withStateLock(async () => {
    const users = await loadUsers();
    if (users === null) throw httpError(500, 'users_store_corrupt');
    const idx = users.findIndex((u) => u && u.id === userId);
    if (idx === -1) return { ok: false, error: 'forbidden' };
    const fresh = users[idx];
    const freshLast = Number(fresh.lastCheckInAt);
    if (Number.isFinite(freshLast) && freshLast > 0 && now - freshLast < CHECKIN_COOLDOWN_MS) {
      return { ok: false, error: 'cooldown', nextAt: new Date(freshLast + CHECKIN_COOLDOWN_MS).toISOString() };
    }
    const nextUser = Object.assign({}, fresh, {
      lastCheckInAt: now,
      points: pointsOf(fresh) + reward,
      pointsLog: appendPointsLog(fresh, { ts: now, delta: reward, reason: 'checkin', meta: null }),
    });
    const next = users.slice();
    next[idx] = nextUser;
    await writeUsers(next);
    logger.info('auth_checkin', { userId, reward, balance: nextUser.points });
    return {
      ok: true,
      data: {
        points: reward,
        balance: nextUser.points,
        lastCheckInAt: now,
        nextCheckInAt: now + CHECKIN_COOLDOWN_MS,
      },
    };
  });
}

// ---- 登录 / 令牌 ----

function issueTokenRecord(user, scopes, ttlHours, label, channel) {
  const token = cryptoUtil.randomToken(TOKEN_BYTES);
  const now = nowMs();
  return {
    token,
    record: {
      tid: crypto.randomBytes(4).toString('hex'),
      hash: cryptoUtil.hashToken(token),
      tail: token.slice(-4),
      scopes: scopes.slice(),
      label: typeof label === 'string' ? label.slice(0, 40) : '',
      channel: channel === 'web' ? 'web' : 'api',
      createdAt: now,
      expiresAt: now + ttlHours * 3600 * 1000,
      lastUsedAt: null,
    },
  };
}

// 旧数据没有 channel：历史上的登录令牌 label 为 'login'，按网页会话处理，不占访问令牌名额。
function tokenChannel(t) {
  if (!t || typeof t !== 'object') return 'api';
  if (t.channel === 'web' || t.channel === 'api') return t.channel;
  return t.label === 'login' ? 'web' : 'api';
}

// 登录标识：用户名（区分大小写）或已绑定邮箱（不区分大小写）。
// 一个字符串先按用户名精确匹配，匹配不到再按邮箱归一化匹配——同名与同邮箱不会互相抢。
function findUserByIdentifier(users, identifier) {
  const raw = String(identifier === undefined || identifier === null ? '' : identifier).trim();
  if (raw === '') return null;
  const byName = users.find((u) => u && u.username === raw);
  if (byName) return byName;
  const email = mailer.normalizeEmail(raw);
  if (email === null) return null;
  return users.find((u) => u && u.email === email) || null;
}

// 签发网页会话：网页登录是独立会话，不占访问令牌名额，也不出现在「访问令牌」列表里。
async function issueWebSession(userId, verifiedIdentity) {
  return withStateLock(async () => {
    const freshList = await loadUsers();
    if (freshList === null) throw httpError(500, 'users_store_corrupt');
    const idx = freshList.findIndex((u) => u && u.id === userId);
    if (idx === -1) throw httpError(401, 'invalid_credentials');
    const fresh = freshList[idx];
    // scrypt / 验证码校验期间账号凭据可能已被重置或换绑，旧凭据不得签发新会话。
    if (verifiedIdentity && Object.keys(verifiedIdentity).some((key) => fresh[key] !== verifiedIdentity[key])) {
      throw httpError(401, 'invalid_credentials');
    }
    const now = nowMs();
    const alive = (Array.isArray(fresh.tokens) ? fresh.tokens : []).filter((t) => t && Number(t.expiresAt) > now);
    const scopes = tokenScopes(fresh);
    const { token, record } = issueTokenRecord(fresh, scopes, WEB_SESSION_TTL_HOURS, 'login', 'web');
    const apiTokens = alive.filter((t) => tokenChannel(t) === 'api');
    let webTokens = alive.filter((t) => tokenChannel(t) === 'web');
    if (webTokens.length >= MAX_WEB_SESSIONS) {
      webTokens = webTokens
        .slice()
        .sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0))
        .slice(webTokens.length - MAX_WEB_SESSIONS + 1);
    }
    const next = freshList.slice();
    next[idx] = Object.assign({}, fresh, { tokens: apiTokens.concat(webTokens, [record]), lastLoginAt: now });
    await writeUsers(next);
    logger.info('auth_login_ok', { userId: fresh.id, role: fresh.role });
    return {
      token,
      role: fresh.role,
      username: fresh.username,
      email: typeof fresh.email === 'string' && fresh.email !== '' ? fresh.email : null,
      scopes,
      expiresAt: record.expiresAt,
    };
  });
}

// 签名: login({username|identifier|email, password}): Promise<{token, role, username, email, scopes, expiresAt}>
//   username 字段同时接受「用户名」与「已绑定邮箱」（前端把它标成「用户名或邮箱」）。
async function login(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const identifier = typeof o.username === 'string' && o.username !== ''
    ? o.username
    : typeof o.identifier === 'string' && o.identifier !== ''
      ? o.identifier
      : typeof o.email === 'string'
        ? o.email
        : '';
  const password = typeof o.password === 'string' ? o.password : '';
  if (identifier.trim() === '' || password === '') throw httpError(400, 'invalid_credentials');

  const users = await loadUsers();
  if (users === null) throw httpError(500, 'users_store_corrupt');
  const user = findUserByIdentifier(users, identifier);
  const stored = user ? user.passwordHash : await dummyHash();
  const ok = await cryptoUtil.verifyPassword(password, stored);
  if (!user || !ok) {
    logger.warn('auth_login_failed', { identifier: String(identifier).trim().slice(0, 64) });
    throw httpError(401, 'invalid_credentials');
  }
  return issueWebSession(user.id, { passwordHash: stored });
}

// 签名: loginWithEmailCode({email, code}): Promise<{token, role, username, email, scopes, expiresAt}>
//   邮箱 + 验证码登录（无密码）：验证码必须由 /api/auth/email/code 的 purpose='login' 签发，
//   校验成功即消费；账号不存在与验证码错误统一回 401/400，不暴露账号是否存在。
async function loginWithEmailCode(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const email = mailer.normalizeEmail(o.email);
  if (email === null) throw httpError(400, 'invalid_email');
  if (emailCodeText(o.code === undefined ? o.emailCode : o.code) === '') throw httpError(400, 'email_code_invalid');

  const users = await loadUsers();
  if (users === null) throw httpError(500, 'users_store_corrupt');
  const user = users.find((u) => u && u.email === email);
  if (!user) {
    logger.warn('auth_login_email_unknown');
    throw httpError(401, 'invalid_credentials');
  }
  await verifyEmailCode({ purpose: 'login', email, code: o.code === undefined ? o.emailCode : o.code, userId: user.id });
  return issueWebSession(user.id, { email, passwordHash: user.passwordHash });
}

// 签名: authenticate(req): Promise<{user, scopes, tokenId, tokenTail} | null>
async function authenticate(req) {
  try {
    const header = req && req.headers ? req.headers.authorization : null;
    if (typeof header !== 'string' || header === '') return null;
    const m = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (!m) return null;
    const token = m[1].trim();
    if (token.length < 16 || token.length > 256) return null;
    const hash = cryptoUtil.hashToken(token);
    const hashBuf = Buffer.from(hash, 'utf8');
    const users = await loadUsers();
    if (!users) return null;
    const now = nowMs();
    // O(1) 摘要索引查找（替代逐 user / 逐 token 的双层扫描）；索引按旧扫描顺序构建，重复 hash 首个生效
    const hit = usersIndex(users).get(hash);
    if (!hit) return null;
    const user = hit.user;
    const t = hit.token;
    // 命中后再做一次等长定时比较：hash 长度不一致的记录视为不匹配（也避免 timingSafeEqual 抛异常）
    if (!t || typeof t.hash !== 'string' || t.hash.length !== hash.length) return null;
    const storedBuf = Buffer.from(t.hash, 'utf8');
    if (storedBuf.length !== hashBuf.length || !crypto.timingSafeEqual(storedBuf, hashBuf)) return null;
    // 命中但 expiresAt 非法或已过期：直接 null（不再继续找同一 hash 的其它记录，保持旧语义）
    if (!Number.isFinite(Number(t.expiresAt)) || Number(t.expiresAt) <= now) return null;
    // lastUsedAt 仅内存节流更新（不落盘，避免每请求写库）
    if (!Number.isFinite(Number(t.lastUsedAt)) || now - Number(t.lastUsedAt) > 60000) t.lastUsedAt = now;
    const scopes = Array.isArray(t.scopes) && t.scopes.length > 0 ? t.scopes.map(String) : tokenScopes(user);
    return {
      user: sanitizeUser(user),
      scopes,
      tokenId: t.tid || '',
      tokenTail: t.tail || '',
    };
  } catch {
    return null;
  }
}

// 签名: createToken(userId, {scopes, ttlHours, label})
async function createToken(userId, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  return withStateLock(async () => {
    const users = await loadUsers();
    if (users === null) throw httpError(500, 'users_store_corrupt');
    const idx = users.findIndex((u) => u && u.id === userId);
    if (idx === -1) throw httpError(404, 'user_not_found');
    const user = users[idx];
    const now = nowMs();
    const alive = (Array.isArray(user.tokens) ? user.tokens : []).filter((t) => t && Number(t.expiresAt) > now);
    const apiAlive = alive.filter((t) => tokenChannel(t) === 'api');
    if (apiAlive.length >= MAX_TOKENS_PER_USER) throw httpError(429, 'too_many_tokens');
    const scopes = normalizeScopes(o.scopes, user);
    const ttlHours = o.ttlHours === undefined || o.ttlHours === null ? TOKEN_TTL_HOURS_DEFAULT : o.ttlHours;
    if (!Number.isInteger(ttlHours) || ttlHours < 1 || ttlHours > TOKEN_TTL_HOURS_MAX) {
      throw httpError(400, 'invalid_ttl_hours');
    }
    const { token, record } = issueTokenRecord(user, scopes, ttlHours, o.label, 'api');
    const next = users.slice();
    next[idx] = Object.assign({}, user, { tokens: alive.concat([record]) });
    await writeUsers(next);
    logger.info('auth_token_created', { userId, tid: record.tid, scopes: scopes.join(',') });
    return {
      token, // 明文仅此一次返回
      tid: record.tid,
      tail: record.tail,
      scopes,
      label: record.label,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
    };
  });
}

function findTokenIndex(user, tidOrTail) {
  const tokens = Array.isArray(user.tokens) ? user.tokens : [];
  const key = String(tidOrTail || '');
  if (key === '') return -1;
  let idx = tokens.findIndex((t) => t && t.tid === key);
  if (idx === -1 && /^[0-9a-f]{4}$/i.test(key)) idx = tokens.findIndex((t) => t && t.tail === key);
  return idx;
}

// 签名: listTokens(userId, currentTid)
//   只返回「访问令牌」（给脚本/程序用的 API 令牌）；网页登录会话不占名额、不出现在这里。
async function listTokens(userId, currentTid) {
  const users = await loadUsers();
  if (!users) return [];
  const user = users.find((u) => u && u.id === userId);
  if (!user) return [];
  const now = nowMs();
  return (Array.isArray(user.tokens) ? user.tokens : [])
    .filter((t) => t && typeof t.hash === 'string' && tokenChannel(t) === 'api')
    .map((t) => ({
      tid: t.tid || '',
      tail: t.tail || '',
      scopes: Array.isArray(t.scopes) ? t.scopes : [],
      label: t.label || '',
      channel: 'api',
      createdAt: t.createdAt || null,
      expiresAt: t.expiresAt || null,
      lastUsedAt: t.lastUsedAt || null,
      expired: !Number.isFinite(Number(t.expiresAt)) || Number(t.expiresAt) <= now,
      current: Boolean(currentTid) && t.tid === currentTid,
    }))
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

// 签名: updateTokenScopes(userId, tidOrTail, scopes)
async function updateTokenScopes(userId, tidOrTail, scopes) {
  return withStateLock(async () => {
    const users = await loadUsers();
    if (users === null) throw httpError(500, 'users_store_corrupt');
    const idx = users.findIndex((u) => u && u.id === userId);
    if (idx === -1) throw httpError(404, 'user_not_found');
    const user = users[idx];
    const tokens = Array.isArray(user.tokens) ? user.tokens : [];
    const ti = findTokenIndex(user, tidOrTail);
    if (ti === -1) throw httpError(404, 'token_not_found');
    const nextScopes = normalizeScopes(scopes, user);
    const nextTokens = tokens.slice();
    nextTokens[ti] = Object.assign({}, tokens[ti], { scopes: nextScopes });
    const next = users.slice();
    next[idx] = Object.assign({}, user, { tokens: nextTokens });
    await writeUsers(next);
    logger.info('auth_token_scopes_updated', { userId, tid: nextTokens[ti].tid });
    return { tid: nextTokens[ti].tid, tail: nextTokens[ti].tail, scopes: nextScopes };
  });
}

// 签名: revokeToken(userId, tidOrTail): Promise<{revoked:number}>
async function revokeToken(userId, tidOrTail) {
  return withStateLock(async () => {
    const users = await loadUsers();
    if (users === null) throw httpError(500, 'users_store_corrupt');
    const idx = users.findIndex((u) => u && u.id === userId);
    if (idx === -1) throw httpError(404, 'user_not_found');
    const user = users[idx];
    const tokens = Array.isArray(user.tokens) ? user.tokens : [];
    const ti = findTokenIndex(user, tidOrTail);
    if (ti === -1) throw httpError(404, 'token_not_found');
    const nextTokens = tokens.filter((_, i) => i !== ti);
    const next = users.slice();
    next[idx] = Object.assign({}, user, { tokens: nextTokens });
    await writeUsers(next);
    logger.info('auth_token_revoked', { userId, tid: tokens[ti].tid });
    return { revoked: 1 };
  });
}

// 签名: logout(userId, plainToken): Promise<{revoked:number}> —— 撤销当前会话令牌
async function logout(userId, plainToken) {
  if (typeof plainToken !== 'string' || plainToken === '') return { revoked: 0 };
  const hash = cryptoUtil.hashToken(plainToken);
  return withStateLock(async () => {
    const users = await loadUsers();
    if (users === null) throw httpError(500, 'users_store_corrupt');
    const idx = users.findIndex((u) => u && u.id === userId);
    if (idx === -1) return { revoked: 0 };
    const user = users[idx];
    const tokens = Array.isArray(user.tokens) ? user.tokens : [];
    const nextTokens = tokens.filter((t) => !t || t.hash !== hash);
    if (nextTokens.length === tokens.length) return { revoked: 0 };
    const next = users.slice();
    next[idx] = Object.assign({}, user, { tokens: nextTokens });
    await writeUsers(next);
    return { revoked: tokens.length - nextTokens.length };
  });
}

// 签名: updateProfile(userId, {currentPassword,newPassword,confirmPassword,username})
async function updateProfile(userId, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const users = await loadUsers();
  if (users === null) throw httpError(500, 'users_store_corrupt');
  const user = users.find((u) => u && u.id === userId);
  if (!user) throw httpError(404, 'user_not_found');

  const wantsChange = o.newPassword !== undefined || o.username !== undefined;
  if (!wantsChange) throw httpError(400, 'nothing_to_update');
  if (typeof o.currentPassword !== 'string' || o.currentPassword === '') throw httpError(400, 'current_password_required');
  const ok = await cryptoUtil.verifyPassword(o.currentPassword, user.passwordHash);
  if (!ok) throw httpError(403, 'invalid_current_password');

  const patch = {};
  if (o.newPassword !== undefined && o.newPassword !== null) {
    const pwErr = validatePasswordPair(o.newPassword, o.confirmPassword);
    if (pwErr) throw httpError(400, pwErr);
    patch.passwordHash = await cryptoUtil.hashPassword(o.newPassword);
  }
  if (o.username !== undefined && o.username !== null) {
    if (user.role === 'root') throw httpError(403, 'cannot_rename_root');
    const nextName = String(o.username).trim();
    if (!USERNAME_RE.test(nextName)) throw httpError(400, 'invalid_username');
    patch.username = nextName;
  }

  return withStateLock(async () => {
    const freshList = await loadUsers();
    if (freshList === null) throw httpError(500, 'users_store_corrupt');
    if (patch.username && freshList.some((u) => u && u.id !== userId && u.username === patch.username)) {
      throw httpError(409, 'username_taken');
    }
    const idx = freshList.findIndex((u) => u && u.id === userId);
    if (idx === -1) throw httpError(404, 'user_not_found');
    if (freshList[idx].passwordHash !== user.passwordHash) throw httpError(403, 'invalid_current_password');
    const merged = Object.assign({}, freshList[idx], patch);
    // 【改密即吊销】密码变更后，该账号此前签发的所有会话/API 令牌立即失效；
    // 只保留调用者当前正在使用的这一枚（o.keepTokenId），避免改完就被踢下线。
    let revokedTokens = 0;
    if (patch.passwordHash) {
      const keep = typeof o.keepTokenId === 'string' ? o.keepTokenId : '';
      const tokens = Array.isArray(merged.tokens) ? merged.tokens : [];
      const kept = keep === '' ? [] : tokens.filter((t) => t && t.tid === keep);
      revokedTokens = tokens.length - kept.length;
      merged.tokens = kept;
    }
    const next = freshList.slice();
    next[idx] = merged;
    await writeUsers(next);
    logger.info('auth_profile_updated', {
      userId,
      fields: Object.keys(patch).join(','),
      tokensRevoked: revokedTokens,
    });
    return sanitizeUser(next[idx]);
  });
}

// ---- 角色管理 ----

// 签名: promoteToAdmin(callerId, targetId)
async function promoteToAdmin(callerId, targetId) {
  return withStateLock(async () => {
    const users = await loadUsers();
    if (users === null) throw httpError(500, 'users_store_corrupt');
    const caller = users.find((u) => u && u.id === callerId);
    if (!caller || caller.role !== 'root') throw httpError(403, 'forbidden');
    const idx = users.findIndex((u) => u && u.id === targetId);
    if (idx === -1) throw httpError(404, 'user_not_found');
    const target = users[idx];
    if (target.role === 'root') throw httpError(400, 'already_root');
    if (target.role === 'admin') throw httpError(400, 'already_admin');
    const tokens = (Array.isArray(target.tokens) ? target.tokens : []).map((t) =>
      t && Array.isArray(t.scopes) && t.scopes.indexOf(SCOPE_ADMIN) === -1
        ? Object.assign({}, t, { scopes: t.scopes.concat([SCOPE_ADMIN]) })
        : t
    );
    const next = users.slice();
    next[idx] = Object.assign({}, target, { role: 'admin', tokens });
    await writeUsers(next);
    logger.info('auth_role_promoted', { by: callerId, targetId });
    return sanitizeUser(next[idx]);
  });
}

// 签名: demoteAdmin(callerId, targetId): Promise<{target, downgradedKeys}>
async function demoteAdmin(callerId, targetId) {
  const users = await loadUsers();
  if (users === null) throw httpError(500, 'users_store_corrupt');
  const caller = users.find((u) => u && u.id === callerId);
  if (!caller || caller.role !== 'root') throw httpError(403, 'forbidden');
  const target = users.find((u) => u && u.id === targetId);
  if (!target) throw httpError(404, 'user_not_found');
  if (target.role === 'root') throw httpError(403, 'cannot_demote_root');
  if (target.role !== 'admin') throw httpError(400, 'not_admin');

  // 【先降 Key 再改 role】Key 降级失败不阻断角色变更（容错计 0）
  let downgradedKeys = 0;
  try {
    const km = require('./key-manager');
    if (km && typeof km.downgradePermanentKeysOfUser === 'function') {
      downgradedKeys = await km.downgradePermanentKeysOfUser(targetId, DEMOTE_KEY_DOWNGRADE_HOURS);
    }
  } catch (err) {
    logger.warn('auth_demote_key_downgrade_failed', { targetId, message: err && err.message });
  }

  const updated = await withStateLock(async () => {
    const fresh = await loadUsers();
    if (fresh === null) throw httpError(500, 'users_store_corrupt');
    const idx = fresh.findIndex((u) => u && u.id === targetId);
    if (idx === -1) throw httpError(404, 'user_not_found');
    const current = fresh[idx];
    if (current.role === 'root') throw httpError(403, 'cannot_demote_root');
    const tokens = (Array.isArray(current.tokens) ? current.tokens : []).map((t) =>
      t && Array.isArray(t.scopes) ? Object.assign({}, t, { scopes: t.scopes.filter((s) => s !== SCOPE_ADMIN) }) : t
    );
    const next = fresh.slice();
    next[idx] = Object.assign({}, current, { role: 'user', tokens });
    await writeUsers(next);
    return sanitizeUser(next[idx]);
  });
  logger.info('auth_role_demoted', { targetId, downgradedKeys });
  return { target: updated, downgradedKeys };
}

// ---- 删除用户（级联 keys / stats / invites）----

async function cascadeDelete(userId) {
  let keysRemoved = 0;
  try {
    const km = require('./key-manager');
    if (km && typeof km.purgeUserKeys === 'function') keysRemoved = await km.purgeUserKeys(userId);
  } catch (err) {
    logger.warn('auth_delete_user_keys_failed', { userId, message: err && err.message });
  }
  try {
    const stats = require('./stats');
    if (stats && typeof stats.purgeUser === 'function') await stats.purgeUser(userId);
  } catch (err) {
    logger.warn('auth_delete_user_stats_failed', { userId, message: err && err.message });
  }
  try {
    const invites = await loadInvites();
    if (invites) {
      const kept = invites.filter((v) => v && v.createdBy !== userId);
      if (kept.length !== invites.length) await writeInvites(kept);
    }
  } catch (err) {
    logger.warn('auth_delete_user_invites_failed', { userId, message: err && err.message });
  }
  return keysRemoved;
}

// 签名: deleteUser(callerId, targetId): Promise<{removed, keysRemoved}>
async function deleteUser(callerId, targetId) {
  return withStateLock(async () => {
    const users = await loadUsers();
    if (users === null) throw httpError(500, 'users_store_corrupt');
    const caller = users.find((u) => u && u.id === callerId);
    if (!caller || (caller.role !== 'admin' && caller.role !== 'root')) throw httpError(403, 'forbidden');
    const idx = users.findIndex((u) => u && u.id === targetId);
    if (idx === -1) throw httpError(404, 'user_not_found');
    const target = users[idx];
    if (target.role === 'root') throw httpError(403, 'cannot_delete_root');
    if (caller.role !== 'root' && target.role !== 'user') throw httpError(403, 'forbidden');
    if (caller.id === target.id) throw httpError(400, 'cannot_delete_self');
    await writeUsers(users.filter((u) => u && u.id !== targetId)); // 令牌随记录一并消失
    const keysRemoved = await cascadeDelete(targetId);
    logger.info('auth_user_deleted', { by: callerId, targetId, keysRemoved });
    return { removed: 1, keysRemoved };
  });
}

// 签名: lastActiveAt(user) → number
//   账号「最后一次有意义的动作」：注册、登录、调用中转、签到，四者取最大。
//   为什么必须带上 createdAt：新账号的 lastProxyAt 是 0，只看它等于「从未活跃」，
//   会在下一次慢周期（或管理员手动清理）被立刻误删。
function lastActiveAt(u) {
  if (!u || typeof u !== 'object' || Array.isArray(u)) return 0;
  let last = 0;
  for (const key of ['createdAt', 'lastLoginAt', 'lastProxyAt', 'lastCheckInAt']) {
    const n = Number(u[key]);
    if (Number.isFinite(n) && n > last) last = n;
  }
  return last;
}

// 签名: cleanupInactiveUsers({maxIdleDays}) → {removed, ids}
//   缺省门槛是 INACTIVE_DAYS_DEFAULT（365 天）：自动维护与管理员手动清理共用。
//   判定 = 账号年龄 + 最近活动，两个变量都超过门槛才删（见 lastActiveAt）。
async function cleanupInactiveUsers(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const days = Number.isFinite(o.maxIdleDays) && o.maxIdleDays > 0 ? o.maxIdleDays : INACTIVE_DAYS_DEFAULT;
  const cutoff = nowMs() - days * 24 * 3600 * 1000;
  const users = await loadUsers();
  if (users === null) return { removed: 0, ids: [] };
  // 先合并内存中的最近调用时间，避免误删刚被调用的账号
  for (const u of users) {
    const pending = lastProxyDirty.get(u.id);
    if (Number.isFinite(pending) && pending > Number(u.lastProxyAt || 0)) u.lastProxyAt = pending;
  }
  const victims = users.filter((u) => {
    if (!u || u.role !== 'user') return false; // 绝不误删 admin/root
    const last = lastActiveAt(u);
    if (last <= 0) return false;               // 一个时间戳都没有：无从判断，留给人工，不擅自删
    return last < cutoff;
  });
  if (victims.length === 0) return { removed: 0, ids: [] };
  const ids = victims.map((u) => u.id);
  await withStateLock(async () => {
    const fresh = await loadUsers();
    if (!fresh) return;
    await writeUsers(fresh.filter((u) => u && ids.indexOf(u.id) === -1));
  });
  for (const id of ids) await cascadeDelete(id);
  // 记下 id（而不是只记条数）：2026-11-16 那次误删就是靠日志里的 id 才把账号捞回来的。
  logger.info('auth_inactive_users_removed', { removed: ids.length, days, ids: ids.slice(0, 50) });
  return { removed: ids.length, ids };
}

// ---- lastProxyAt（内存合并 + 周期落盘，避免每请求写库）----

const lastProxyDirty = new Map(); // userId -> ts

function touchLastProxyAt(userId) {
  if (typeof userId !== 'string' || userId === '') return;
  lastProxyDirty.set(userId, nowMs());
}

// 签名: flushLastProxyAt(): Promise<number> —— 把内存里的最近调用时间落盘。
// 只改 users.last_proxy_at 一列（旧实现为了几个时间戳重写整张 users 表：
// 26 个账号时约 5ms/次，账号越多越慢，而且每分钟都跑）。
async function flushLastProxyAt() {
  if (lastProxyDirty.size === 0) return 0;
  const snapshot = new Map(lastProxyDirty);
  lastProxyDirty.clear();
  try {
    await withStateLock(async () => {
      const users = await loadUsers();
      if (users === null) return;
      const rows = [];
      for (const u of users) {
        if (!u || !snapshot.has(u.id)) continue;
        const ts = snapshot.get(u.id);
        if (!Number.isFinite(ts) || Number(u.lastProxyAt) >= ts) continue;
        u.lastProxyAt = ts; // 内存副本同步更新（接口读的就是这份）
        rows.push([u.id, ts]);
      }
      if (rows.length > 0) await store.updateLastProxyAt(rows);
    });
    return snapshot.size;
  } catch (err) {
    for (const [k, v] of snapshot) {
      const prev = lastProxyDirty.get(k);
      if (!Number.isFinite(prev) || prev < v) lastProxyDirty.set(k, v);
    }
    logger.warn('auth_flush_last_proxy_failed', { message: err && err.message });
    return 0;
  }
}

// 签名: pruneInvites(): Promise<number> —— 清理已使用（超 10 分钟）、过期（超 30 天）与历史撤销记录
async function pruneInvites() {
  let removed = 0;
  await withStateLock(async () => {
    const invites = await loadInvites();
    if (invites === null) return;
    const now = nowMs();
    const kept = invites.filter((v) => inviteRetained(v, now));
    removed = invites.length - kept.length;
    if (removed > 0) await writeInvites(kept);
  });
  if (removed > 0) logger.info('auth_invites_pruned', { removed });
  return removed;
}

// 签名: pruneRedeemCodes(): Promise<number> —— 清理已撤销、已过期、已用尽的积分兑换码
//   顺带删除指向已不存在兑换码的使用记录；有效码（未过期且未用尽）一律保留。
async function pruneRedeemCodes() {
  const removed = db.pruneRedeemCodes(nowMs());
  if (removed > 0) logger.info('auth_redeem_codes_pruned', { removed });
  return removed;
}

// 签名: pruneExpiredTokens(): Promise<number> —— 清除过期令牌（省储存；不影响有效会话）
async function pruneExpiredTokens() {
  let removed = 0;
  await withStateLock(async () => {
    const users = await loadUsers();
    if (users === null) return;
    const now = nowMs();
    const next = users.map((u) => {
      if (!u || !Array.isArray(u.tokens)) return u;
      const alive = u.tokens.filter((t) => t && Number(t.expiresAt) > now);
      if (alive.length === u.tokens.length) return u;
      removed += u.tokens.length - alive.length;
      return Object.assign({}, u, { tokens: alive });
    });
    if (removed > 0) await writeUsers(next);
  });
  if (removed > 0) logger.info('auth_tokens_pruned', { removed });
  return removed;
}

// ---- 旧数据迁移：明文 token → HMAC 摘要 ----

let migrationPromise = null;

// 签名: migrateLegacyTokens(): Promise<number> —— 幂等
function migrateLegacyTokens() {
  if (migrationPromise) return migrationPromise;
  migrationPromise = withStateLock(async () => {
    const users = await loadUsers();
    if (!users) return 0;
    let migrated = 0;
    const next = users.map((u) => {
      if (!u || !Array.isArray(u.tokens)) return u;
      let touched = false;
      const tokens = u.tokens
        .map((t) => {
          if (!t || typeof t.hash === 'string') return t;
          if (typeof t.token !== 'string' || t.token === '') return null;
          touched = true;
          migrated += 1;
          return {
            tid: t.tid || crypto.randomBytes(4).toString('hex'),
            hash: cryptoUtil.hashToken(t.token),
            tail: t.token.slice(-4),
            scopes: Array.isArray(t.scopes) ? t.scopes : SCOPES_BASE.slice(),
            label: t.label || '',
            channel: t.channel === 'web' || t.label === 'login' ? 'web' : 'api',
            createdAt: t.createdAt || nowMs(),
            expiresAt: t.expiresAt || nowMs() + TOKEN_TTL_HOURS_DEFAULT * 3600 * 1000,
            lastUsedAt: t.lastUsedAt || null,
          };
        })
        .filter(Boolean);
      if (!touched) return u;
      return Object.assign({}, u, { tokens });
    });
    if (migrated > 0) {
      await writeUsers(next);
      logger.info('auth_legacy_tokens_migrated', { count: migrated });
    }
    return migrated;
  }).catch((err) => {
    migrationPromise = null;
    logger.warn('auth_legacy_token_migration_failed', { message: err && err.message });
    return 0;
  });
  return migrationPromise;
}

module.exports = {
  SCOPES_BASE,
  SCOPES_REQUIRABLE,
  SCOPE_ADMIN,
  MAX_TOKENS_PER_USER,
  TOKEN_TTL_HOURS_DEFAULT,
  TOKEN_TTL_HOURS_MAX,
  INACTIVE_DAYS_DEFAULT,
  USED_INVITE_RETENTION_MS,
  CHECKIN_COOLDOWN_MS,
  registerAdmin,
  issueCaptcha,
  verifyCaptcha,
  registerWithInvite,
  isMailEnabled,
  issueEmailCode,
  verifyEmailCode,
  bindEmail,
  unbindEmail,
  resetPasswordByEmail,
  pruneEmailCodes,
  EMAIL_CODE_TTL_MS,
  EMAIL_CODE_RESEND_MS,
  EMAIL_CODE_MAX_ATTEMPTS,
  EMAIL_PURPOSES,
  generateInvite,
  revokeInvite,
  deleteInvite,
  deleteMyInvite,
  listInvites,
  listMyInvites,
  checkIn,
  getPoints,
  spendPoints,
  grantPoints,
  createRedeemCode,
  listRedeemCodes,
  revokeRedeemCode,
  redeemPoints,
  listMyRedemptions,
  REDEEM_DEFAULT_TTL_HOURS,
  REDEEM_MAX_TTL_HOURS,
  COST_KEY_CREATE,
  COST_INVITE_CREATE,
  CHECKIN_REWARD_MIN,
  CHECKIN_REWARD_MAX,
  login,
  loginWithEmailCode,
  authenticate,
  createToken,
  listTokens,
  updateTokenScopes,
  revokeToken,
  logout,
  updateProfile,
  promoteToAdmin,
  demoteAdmin,
  deleteUser,
  cleanupInactiveUsers,
  lastActiveAt,
  getUserById,
  listUsers,
  countUsers,
  needsInit,
  getRootUsername,
  touchLastProxyAt,
  flushLastProxyAt,
  pruneExpiredTokens,
  pruneInvites,
  pruneRedeemCodes,
  migrateLegacyTokens,
  invalidateCache,
  tokenScopes,
};
