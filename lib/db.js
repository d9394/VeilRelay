// VeilRelay · lib/db.js —— node:sqlite 持久化（零 npm 依赖，Node ≥ 22.5）。
//
// 设计：
//   * 单文件数据库 data/veil.db（WAL 模式），所有业务数据落在真正的表里，不再写 JSON 文件。
//   * 只增不减的统计数字（tokens / 请求数 / 花费）一律用 TEXT 保存十进制字符串，
//     由 lib/bignum.js 做九位分块竖式加法；SQLite 只负责存与取，不参与浮点累计。
//   * 账号里的 tokens / pointsLog、Key 的限额 / 定价 / 模型策略属于「配置或小数组」，
//     以 JSON 文本列保存；调用方拿到的是原来的对象形态，业务层无需感知。
//   * 首次启动自动把旧的 data/*.json 导入数据库，然后把旧文件挪进 data/legacy-json/，
//     之后 JSON 不再是权威数据源。
//   * 进程内单实例，读写全部同步（DatabaseSync），天然串行；跨进程部署仍假设单实例。
//
// 导出（供 lib/store.js 门面与少量模块直接使用）：
//   loadUsers / replaceUsers / loadKeys / replaceKeys / loadInvites / replaceInvites
//   loadStats / replaceStats / loadDocs / writeDocs / removeDocs
//   redeem: listRedeemCodes / getRedeemCode / insertRedeemCode / revokeRedeemCode
//           listRedeemUses / hasRedeemed / recordRedemption
//   signature / remove / exists / dirSize / close
'use strict';

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const bignum = require('./bignum');
const { DATA_DIR } = require('./paths');

const DB_FILE = path.join(DATA_DIR, 'veil.db');
const LEGACY_DIR = path.join(DATA_DIR, 'legacy-json');
const SCHEMA_VERSION = 1;

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id               TEXT PRIMARY KEY,
  username         TEXT NOT NULL UNIQUE,
  password_hash    TEXT NOT NULL,
  role             TEXT NOT NULL,
  points           INTEGER NOT NULL DEFAULT 0,
  invite_code      TEXT,
  created_at       INTEGER,
  last_proxy_at    INTEGER,
  last_check_in_at INTEGER,
  last_login_at    INTEGER,
  email            TEXT,
  tokens           TEXT NOT NULL DEFAULT '[]',
  points_log       TEXT NOT NULL DEFAULT '[]'
);

-- 邮箱验证码（注册 / 找回密码 / 绑定邮箱）。
-- 只存 HMAC 摘要，不存明文验证码；同一 (email, purpose) 同时只保留一条未消费记录。
CREATE TABLE IF NOT EXISTS email_codes (
  id          TEXT PRIMARY KEY,
  purpose     TEXT NOT NULL,
  email       TEXT NOT NULL,
  user_id     TEXT,
  code_hash   TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0,
  consumed_at INTEGER,
  ip_hash     TEXT
);

CREATE INDEX IF NOT EXISTS idx_email_codes_lookup ON email_codes(email, purpose, consumed_at);

CREATE TABLE IF NOT EXISTS invites (
  code       TEXT PRIMARY KEY,
  created_by TEXT,
  source     TEXT,
  note       TEXT,
  created_at INTEGER,
  expires_at INTEGER,
  max_uses   INTEGER NOT NULL DEFAULT 1,
  uses       INTEGER NOT NULL DEFAULT 0,
  used_by    TEXT,
  used_at    INTEGER,
  revoked    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS app_keys (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL,
  username          TEXT NOT NULL,
  slug_hash         TEXT NOT NULL,
  enc_key           TEXT NOT NULL,
  enc_base_url      TEXT NOT NULL,
  protocol_format   TEXT NOT NULL,
  expires_at        TEXT,
  created_at        TEXT,
  last_refreshed_at TEXT,
  ip_limit          TEXT,
  key_limit         TEXT,
  total_limit       TEXT,
  model_pricing     TEXT NOT NULL DEFAULT '{}',
  models            TEXT NOT NULL DEFAULT '[]',
  model_policy      TEXT NOT NULL DEFAULT '{"mode":"blacklist","models":[]}',
  note              TEXT NOT NULL DEFAULT '',
  auto_extend       INTEGER NOT NULL DEFAULT 0,
  reset_policy      TEXT,
  auto_delete       INTEGER NOT NULL DEFAULT 0,
  red_packet_id     TEXT,
  red_source_key_id TEXT,
  total_usage       TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_app_keys_user ON app_keys(user_id);
CREATE INDEX IF NOT EXISTS idx_app_keys_path ON app_keys(username, slug_hash);

CREATE TABLE IF NOT EXISTS stat_buckets (
  scope        TEXT NOT NULL,
  bucket_start INTEGER NOT NULL,
  tokens_in    TEXT NOT NULL DEFAULT '0',
  tokens_out   TEXT NOT NULL DEFAULT '0',
  tokens_cache TEXT NOT NULL DEFAULT '0',
  cost         TEXT NOT NULL DEFAULT '0',
  cost_known   INTEGER NOT NULL DEFAULT 1,
  requests     TEXT NOT NULL DEFAULT '0',
  PRIMARY KEY (scope, bucket_start)
);

CREATE TABLE IF NOT EXISTS stat_lifetime (
  scope        TEXT PRIMARY KEY,
  tokens_in    TEXT NOT NULL DEFAULT '0',
  tokens_out   TEXT NOT NULL DEFAULT '0',
  tokens_cache TEXT NOT NULL DEFAULT '0',
  cost         TEXT NOT NULL DEFAULT '0',
  cost_known   INTEGER NOT NULL DEFAULT 1,
  requests     TEXT NOT NULL DEFAULT '0'
);

CREATE TABLE IF NOT EXISTS stat_last_proxy (
  user_id TEXT PRIMARY KEY,
  ts      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS stat_counters (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  started_at INTEGER,
  requests   TEXT NOT NULL DEFAULT '0',
  errors     TEXT NOT NULL DEFAULT '0',
  by_status  TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS redeem_codes (
  code       TEXT PRIMARY KEY,
  amount     INTEGER NOT NULL,
  created_by TEXT,
  created_at INTEGER,
  expires_at INTEGER,
  max_uses   INTEGER NOT NULL DEFAULT 1,
  uses       INTEGER NOT NULL DEFAULT 0,
  note       TEXT NOT NULL DEFAULT '',
  revoked    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS redeem_uses (
  code    TEXT NOT NULL,
  user_id TEXT NOT NULL,
  amount  INTEGER NOT NULL,
  ts      INTEGER NOT NULL,
  PRIMARY KEY (code, user_id)
);

CREATE TABLE IF NOT EXISTS docs (
  name TEXT PRIMARY KEY,
  body TEXT NOT NULL
);
`;

let db = null;
let epoch = 0;
const versions = Object.create(null);
const stmtCache = new Map();

function bump(name) {
  versions[name] = (versions[name] || 0) + 1;
}

function versionOf(name) {
  return versions[name] || 0;
}

function ensureDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function prep(sql) {
  let stmt = stmtCache.get(sql);
  if (!stmt) {
    stmt = db.prepare(sql);
    stmtCache.set(sql, stmt);
  }
  return stmt;
}

function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 事务已结束 */
    }
    throw err;
  }
}

function open() {
  if (db) return db;
  ensureDir();
  db = new DatabaseSync(DB_FILE);
  epoch += 1; // 每次建立连接都换一个 epoch，确保关闭/重开后上层缓存一定失效
  db.exec(SCHEMA);
  ensureSchemaUpgrades();
  db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)').run('schema_version', String(SCHEMA_VERSION));
  migrateLegacyJson();
  return db;
}

// 增量模式升级：老库的 users 表由 CREATE TABLE IF NOT EXISTS 建出来时不带 email 列，
// 这里补列并建唯一索引（NULL 在 SQLite 唯一索引里互不冲突，历史账号全为 NULL 可直接通过）。
// 全流程幂等；任何失败都不阻断启动（业务层仍会做邮箱唯一性校验）。
function ensureSchemaUpgrades() {
  try {
    const columns = db.prepare('PRAGMA table_info(users)').all().map((row) => String(row.name));
    if (columns.indexOf('email') === -1) {
      db.exec('ALTER TABLE users ADD COLUMN email TEXT');
    }
  } catch {
    /* 列已存在或表被锁：下次启动重试 */
  }
  try {
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email)');
  } catch {
    /* 历史数据里出现重复邮箱时放弃唯一索引，业务层仍会拒绝重复绑定 */
  }
  // app_keys.auto_extend：旧库补列（幂等）
  try {
    const keyCols = db.prepare('PRAGMA table_info(app_keys)').all().map((row) => String(row.name));
    if (keyCols.indexOf('auto_extend') === -1) {
      db.exec('ALTER TABLE app_keys ADD COLUMN auto_extend INTEGER NOT NULL DEFAULT 0');
    }
    if (keyCols.indexOf('reset_policy') === -1) {
      db.exec('ALTER TABLE app_keys ADD COLUMN reset_policy TEXT');
    }
    if (keyCols.indexOf('auto_delete') === -1) {
      db.exec('ALTER TABLE app_keys ADD COLUMN auto_delete INTEGER NOT NULL DEFAULT 0');
    }
    // 红包授权地址所属的红包 ID（空 = 普通 Key）；见 lib/red-packets.js
    if (keyCols.indexOf('red_packet_id') === -1) {
      db.exec('ALTER TABLE app_keys ADD COLUMN red_packet_id TEXT');
    }
    // 红包授权地址对应的原 Key：用量要归集到这条 Key 上
    if (keyCols.indexOf('red_source_key_id') === -1) {
      db.exec('ALTER TABLE app_keys ADD COLUMN red_source_key_id TEXT');
    }
  } catch {
    /* 列已存在或表被锁：下次启动重试 */
  }
}

function close() {
  if (!db) return;
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch {
    /* 忽略 */
  }
  try {
    db.close();
  } finally {
    db = null;
    stmtCache.clear();
    // 重新打开后所有集合都是空的：把版本号归零，让上层缓存（auth/key-manager）必然失效。
    for (const key of Object.keys(versions)) delete versions[key];
  }
}

// ---- JSON 小工具 ----
function parseJson(text, fallback) {
  if (typeof text !== 'string' || text === '') return fallback;
  try {
    const v = JSON.parse(text);
    return v === null || v === undefined ? fallback : v;
  } catch {
    return fallback;
  }
}

function jsonText(value, fallback) {
  try {
    const text = JSON.stringify(value === undefined ? fallback : value);
    return typeof text === 'string' ? text : JSON.stringify(fallback);
  } catch {
    return JSON.stringify(fallback);
  }
}

function numOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function isoOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? new Date(value).toISOString() : null;
  }
  return String(value);
}

function defaultModelPolicy() {
  return { mode: 'blacklist', models: [] };
}

function defaultTotalUsage() {
  return { in: '0', out: '0', cache: '0', cost: '0', costKnown: true, requests: '0' };
}

// ============================================================================
// users
// ============================================================================
function rowToUser(row) {
  const user = {
    id: String(row.id),
    username: String(row.username),
    passwordHash: String(row.password_hash),
    role: String(row.role),
    points: Number.isFinite(Number(row.points)) ? Number(row.points) : 0,
    tokens: parseJson(row.tokens, []),
    pointsLog: parseJson(row.points_log, []),
  };
  if (row.invite_code !== null && row.invite_code !== undefined) user.inviteCode = String(row.invite_code);
  if (row.email !== null && row.email !== undefined) user.email = String(row.email);
  if (row.created_at !== null && row.created_at !== undefined) user.createdAt = Number(row.created_at);
  if (row.last_proxy_at !== null && row.last_proxy_at !== undefined) user.lastProxyAt = Number(row.last_proxy_at);
  if (row.last_check_in_at !== null && row.last_check_in_at !== undefined) user.lastCheckInAt = Number(row.last_check_in_at);
  if (row.last_login_at !== null && row.last_login_at !== undefined) user.lastLoginAt = Number(row.last_login_at);
  return user;
}

function loadUsers() {
  open();
  return prep('SELECT * FROM users ORDER BY rowid').all().map(rowToUser);
}

function insertUser(stmt, user) {
  if (!user || typeof user !== 'object') return;
  stmt.run(
    String(user.id || ''),
    String(user.username || ''),
    String(user.passwordHash || ''),
    String(user.role || 'user'),
    Math.max(0, Math.floor(Number(user.points) || 0)),
    user.inviteCode === undefined || user.inviteCode === null ? null : String(user.inviteCode),
    numOrNull(user.createdAt),
    numOrNull(user.lastProxyAt),
    numOrNull(user.lastCheckInAt),
    numOrNull(user.lastLoginAt),
    user.email === undefined || user.email === null || user.email === '' ? null : String(user.email),
    jsonText(user.tokens, []),
    jsonText(user.pointsLog, [])
  );
}

function replaceUsers(list) {
  open();
  const rows = Array.isArray(list) ? list : [];
  tx(() => {
    db.exec('DELETE FROM users');
    const stmt = prep(
      'INSERT INTO users(id, username, password_hash, role, points, invite_code, created_at, last_proxy_at, last_check_in_at, last_login_at, email, tokens, points_log) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)'
    );
    for (const user of rows) insertUser(stmt, user);
  });
  bump('users');
}

// ============================================================================
// keys
// ============================================================================
function rowToKey(row) {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    username: String(row.username),
    slugHash: String(row.slug_hash),
    encKey: parseJson(row.enc_key, {}),
    encBaseUrl: parseJson(row.enc_base_url, {}),
    protocolFormat: String(row.protocol_format),
    expiresAt: isoOrNull(row.expires_at),
    createdAt: row.created_at === null ? null : String(row.created_at),
    lastRefreshedAt: row.last_refreshed_at === null ? null : String(row.last_refreshed_at),
    ipLimit: row.ip_limit === null ? null : parseJson(row.ip_limit, {}),
    keyLimit: row.key_limit === null ? null : parseJson(row.key_limit, {}),
    totalLimit: row.total_limit === null ? null : parseJson(row.total_limit, {}),
    modelPricing: parseJson(row.model_pricing, {}),
    models: parseJson(row.models, []),
    modelPolicy: normalizeModelPolicy(parseJson(row.model_policy, defaultModelPolicy())),
    note: row.note === null ? '' : String(row.note),
    autoExtend: Number(row.auto_extend) === 1,
    resetPolicy: row.reset_policy === null || row.reset_policy === undefined
      ? { mode: 'none', atMinute: null, hours: null, lastResetAt: null }
      : parseJson(row.reset_policy, { mode: 'none', atMinute: null, hours: null, lastResetAt: null }),
    autoDeleteOnExhaust: Number(row.auto_delete) === 1,
    redPacketId: row.red_packet_id === null || row.red_packet_id === undefined ? '' : String(row.red_packet_id),
    redSourceKeyId: row.red_source_key_id === null || row.red_source_key_id === undefined
      ? ''
      : String(row.red_source_key_id),
    totalUsage: parseJson(row.total_usage, defaultTotalUsage()),
  };
}

function normalizeModelPolicy(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return defaultModelPolicy();
  const mode = value.mode === 'whitelist' ? 'whitelist' : 'blacklist';
  const models = Array.isArray(value.models)
    ? value.models.filter((m) => typeof m === 'string' && m !== '').slice(0, 2000)
    : [];
  return { mode, models };
}

function loadKeys() {
  open();
  return prep('SELECT * FROM app_keys ORDER BY rowid').all().map(rowToKey);
}

function insertKey(stmt, key) {
  if (!key || typeof key !== 'object') return;
  const policy = normalizeModelPolicy(key.modelPolicy);
  stmt.run(
    String(key.id || ''),
    String(key.userId || ''),
    String(key.username || ''),
    String(key.slugHash || ''),
    jsonText(key.encKey, {}),
    jsonText(key.encBaseUrl, {}),
    String(key.protocolFormat || 'openai'),
    isoOrNull(key.expiresAt),
    isoOrNull(key.createdAt),
    isoOrNull(key.lastRefreshedAt),
    key.ipLimit === undefined || key.ipLimit === null ? null : jsonText(key.ipLimit, {}),
    key.keyLimit === undefined || key.keyLimit === null ? null : jsonText(key.keyLimit, {}),
    key.totalLimit === undefined || key.totalLimit === null ? null : jsonText(key.totalLimit, {}),
    jsonText(key.modelPricing, {}),
    jsonText(key.models, []),
    jsonText(policy, defaultModelPolicy()),
    typeof key.note === 'string' ? key.note : '',
    key.autoExtend === true ? 1 : 0,
    key.resetPolicy === undefined || key.resetPolicy === null ? null : jsonText(key.resetPolicy, { mode: 'none' }),
    key.autoDeleteOnExhaust === true ? 1 : 0,
    typeof key.redPacketId === 'string' && key.redPacketId !== '' ? key.redPacketId : null,
    typeof key.redSourceKeyId === 'string' && key.redSourceKeyId !== '' ? key.redSourceKeyId : null,
    jsonText(key.totalUsage, defaultTotalUsage())
  );
}

function replaceKeys(list) {
  open();
  const rows = Array.isArray(list) ? list : [];
  tx(() => {
    db.exec('DELETE FROM app_keys');
    const stmt = prep(
      'INSERT INTO app_keys(id, user_id, username, slug_hash, enc_key, enc_base_url, protocol_format, expires_at, created_at, last_refreshed_at, ip_limit, key_limit, total_limit, model_pricing, models, model_policy, note, auto_extend, reset_policy, auto_delete, red_packet_id, red_source_key_id, total_usage) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
    );
    for (const key of rows) insertKey(stmt, key);
  });
  bump('keys');
}

// ============================================================================
// invites
// ============================================================================
function rowToInvite(row) {
  return {
    code: String(row.code),
    createdBy: row.created_by === null ? null : String(row.created_by),
    source: row.source === null ? 'admin' : String(row.source),
    note: row.note === null ? '' : String(row.note),
    createdAt: Number(row.created_at) || 0,
    expiresAt: Number(row.expires_at) || 0,
    maxUses: Number(row.max_uses) || 1,
    uses: Number(row.uses) || 0,
    usedBy: row.used_by === null ? null : String(row.used_by),
    usedAt: row.used_at === null ? null : Number(row.used_at),
    revoked: Number(row.revoked) === 1,
  };
}

function loadInvites() {
  open();
  return prep('SELECT * FROM invites ORDER BY rowid').all().map(rowToInvite);
}

function insertInvite(stmt, invite) {
  if (!invite || typeof invite !== 'object') return;
  stmt.run(
    String(invite.code || ''),
    invite.createdBy === undefined || invite.createdBy === null ? null : String(invite.createdBy),
    invite.source === undefined || invite.source === null ? 'admin' : String(invite.source),
    typeof invite.note === 'string' ? invite.note : '',
    numOrNull(invite.createdAt),
    numOrNull(invite.expiresAt),
    Number.isFinite(Number(invite.maxUses)) ? Math.floor(Number(invite.maxUses)) : 1,
    Number.isFinite(Number(invite.uses)) ? Math.floor(Number(invite.uses)) : 0,
    invite.usedBy === undefined || invite.usedBy === null ? null : String(invite.usedBy),
    numOrNull(invite.usedAt),
    invite.revoked === true ? 1 : 0
  );
}

function replaceInvites(list) {
  open();
  const rows = Array.isArray(list) ? list : [];
  tx(() => {
    db.exec('DELETE FROM invites');
    const stmt = prep(
      'INSERT INTO invites(code, created_by, source, note, created_at, expires_at, max_uses, uses, used_by, used_at, revoked) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
    );
    for (const invite of rows) insertInvite(stmt, invite);
  });
  bump('invites');
}

// ============================================================================
// stats（只增数字 → TEXT；这里只做搬运，累加在 lib/stats.js 用 bignum 完成）
// ============================================================================
function countText(value) {
  return bignum.normalizeInt(value);
}

function costText(value) {
  return bignum.normalizeDecimal(value);
}

function loadStats() {
  open();
  const buckets = {};
  for (const row of prep('SELECT * FROM stat_buckets ORDER BY scope, bucket_start').all()) {
    const scope = String(row.scope);
    if (!buckets[scope]) buckets[scope] = {};
    buckets[scope][String(row.bucket_start)] = {
      in: String(row.tokens_in),
      out: String(row.tokens_out),
      cache: String(row.tokens_cache),
      cost: String(row.cost),
      costKnown: Number(row.cost_known) !== 0,
      req: String(row.requests),
    };
  }
  const lifetime = {};
  for (const row of prep('SELECT * FROM stat_lifetime').all()) {
    lifetime[String(row.scope)] = {
      in: String(row.tokens_in),
      out: String(row.tokens_out),
      cache: String(row.tokens_cache),
      cost: String(row.cost),
      costKnown: Number(row.cost_known) !== 0,
      requests: String(row.requests),
    };
  }
  const lastProxyAt = {};
  for (const row of prep('SELECT * FROM stat_last_proxy').all()) {
    lastProxyAt[String(row.user_id)] = Number(row.ts);
  }
  const countersRow = prep('SELECT * FROM stat_counters WHERE id = 1').get();
  const counters = countersRow
    ? {
        startedAt: Number(countersRow.started_at) || 0,
        requests: String(countersRow.requests),
        errors: String(countersRow.errors),
        byStatus: parseJson(countersRow.by_status, {}),
      }
    : { startedAt: 0, requests: '0', errors: '0', byStatus: {} };
  return { version: 2, buckets, lifetime, lastProxyAt, counters };
}

function replaceStats(doc) {
  open();
  const d = doc && typeof doc === 'object' ? doc : {};
  const bucketsIn = d.buckets && typeof d.buckets === 'object' && !Array.isArray(d.buckets) ? d.buckets : {};
  const lifetimeIn = d.lifetime && typeof d.lifetime === 'object' && !Array.isArray(d.lifetime) ? d.lifetime : {};
  const lastProxyIn = d.lastProxyAt && typeof d.lastProxyAt === 'object' && !Array.isArray(d.lastProxyAt) ? d.lastProxyAt : {};
  const countersIn = d.counters && typeof d.counters === 'object' ? d.counters : {};

  tx(() => {
    db.exec('DELETE FROM stat_buckets');
    const bucketStmt = prep(
      'INSERT INTO stat_buckets(scope, bucket_start, tokens_in, tokens_out, tokens_cache, cost, cost_known, requests) VALUES (?,?,?,?,?,?,?,?)'
    );
    for (const scope of Object.keys(bucketsIn)) {
      const inner = bucketsIn[scope];
      if (!inner || typeof inner !== 'object' || Array.isArray(inner)) continue;
      for (const startKey of Object.keys(inner)) {
        const start = Number(startKey);
        if (!Number.isFinite(start)) continue;
        const e = inner[startKey];
        if (!e || typeof e !== 'object') continue;
        bucketStmt.run(
          String(scope),
          Math.floor(start),
          countText(e.in),
          countText(e.out),
          countText(e.cache),
          costText(e.cost),
          e.costKnown === false ? 0 : 1,
          countText(e.req !== undefined ? e.req : e.requests)
        );
      }
    }

    db.exec('DELETE FROM stat_lifetime');
    const lifeStmt = prep(
      'INSERT INTO stat_lifetime(scope, tokens_in, tokens_out, tokens_cache, cost, cost_known, requests) VALUES (?,?,?,?,?,?,?)'
    );
    for (const scope of Object.keys(lifetimeIn)) {
      const e = lifetimeIn[scope];
      if (!e || typeof e !== 'object') continue;
      lifeStmt.run(
        String(scope),
        countText(e.in),
        countText(e.out),
        countText(e.cache),
        costText(e.cost),
        e.costKnown === false ? 0 : 1,
        countText(e.requests !== undefined ? e.requests : e.req)
      );
    }

    db.exec('DELETE FROM stat_last_proxy');
    const lpaStmt = prep('INSERT INTO stat_last_proxy(user_id, ts) VALUES (?,?)');
    for (const uid of Object.keys(lastProxyIn)) {
      const ts = Number(lastProxyIn[uid]);
      if (!Number.isFinite(ts) || ts <= 0) continue;
      lpaStmt.run(String(uid), Math.floor(ts));
    }

    const byStatus = countersIn.byStatus && typeof countersIn.byStatus === 'object' ? countersIn.byStatus : {};
    prep('INSERT OR REPLACE INTO stat_counters(id, started_at, requests, errors, by_status) VALUES (1,?,?,?,?)').run(
      numOrNull(countersIn.startedAt),
      countText(countersIn.requests),
      countText(countersIn.errors),
      jsonText(byStatus, {})
    );
  });
  bump('stats');
}

// ============================================================================
// stats 增量落盘（2.5.9）
//   旧实现每次 flush 都把整份统计（30 天 × 所有 scope 的 5 分钟桶）DELETE 后重写：
//   线上 4389 个桶时一次 flush ≈ 40ms 的同步 SQLite 事务，而 flush 每 30s / 每 200 次
//   调用就触发一次，等于把周期性的 40ms 停顿塞进中继热路径。
//   现在只写「自上次落盘以来变过的桶 / 生命周期 / 最近调用时间」，一条事务内 UPSERT。
//   delta 契约（全部可选）：
//     buckets:       [[scope, bucketStart, {in,out,cache,cost,costKnown,req}]]
//     lifetime:      [[scope, {in,out,cache,cost,costKnown,requests}]]
//     lastProxyAt:   [[userId, ts]]
//     deleteLastProxy: [userId]
//     deleteBuckets: [[scope, bucketStart]]
//     wipeScopes:    [scope]            两者都清（Key / 账号被删除时）
//     pruneBefore:   ts                 清掉更早的明细桶（保留窗口修剪）
//     counters:      {startedAt, requests, errors, byStatus} | null
// ============================================================================
function applyStats(delta) {
  open();
  const d = delta && typeof delta === 'object' ? delta : {};
  const bucketRows = Array.isArray(d.buckets) ? d.buckets : [];
  const lifeRows = Array.isArray(d.lifetime) ? d.lifetime : [];
  const proxyRows = Array.isArray(d.lastProxyAt) ? d.lastProxyAt : [];
  const proxyDeletes = Array.isArray(d.deleteLastProxy) ? d.deleteLastProxy : [];
  const bucketDeletes = Array.isArray(d.deleteBuckets) ? d.deleteBuckets : [];
  const wipeScopes = Array.isArray(d.wipeScopes) ? d.wipeScopes : [];
  const counters = d.counters && typeof d.counters === 'object' ? d.counters : null;
  const pruneBefore = numOrNull(d.pruneBefore);
  if (
    bucketRows.length === 0 && lifeRows.length === 0 && proxyRows.length === 0 &&
    proxyDeletes.length === 0 && bucketDeletes.length === 0 && wipeScopes.length === 0 &&
    counters === null && pruneBefore === null
  ) {
    return false;
  }
  tx(() => {
    if (wipeScopes.length > 0) {
      const delBuckets = prep('DELETE FROM stat_buckets WHERE scope = ?');
      const delLife = prep('DELETE FROM stat_lifetime WHERE scope = ?');
      for (const scope of wipeScopes) {
        delBuckets.run(String(scope));
        delLife.run(String(scope));
      }
    }
    if (pruneBefore !== null) prep('DELETE FROM stat_buckets WHERE bucket_start < ?').run(Math.floor(pruneBefore));
    if (bucketDeletes.length > 0) {
      const stmt = prep('DELETE FROM stat_buckets WHERE scope = ? AND bucket_start = ?');
      for (const row of bucketDeletes) {
        if (!Array.isArray(row) || row.length < 2) continue;
        const start = numOrNull(row[1]);
        if (start === null) continue;
        stmt.run(String(row[0]), Math.floor(start));
      }
    }
    if (bucketRows.length > 0) {
      const stmt = prep(
        'INSERT OR REPLACE INTO stat_buckets(scope, bucket_start, tokens_in, tokens_out, tokens_cache, cost, cost_known, requests) VALUES (?,?,?,?,?,?,?,?)'
      );
      for (const row of bucketRows) {
        if (!Array.isArray(row) || row.length < 3) continue;
        const e = row[2];
        if (!e || typeof e !== 'object') continue;
        const start = numOrNull(row[1]);
        if (start === null) continue;
        stmt.run(
          String(row[0]),
          Math.floor(start),
          countText(e.in),
          countText(e.out),
          countText(e.cache),
          costText(e.cost),
          e.costKnown === false ? 0 : 1,
          countText(e.req !== undefined ? e.req : e.requests)
        );
      }
    }
    if (lifeRows.length > 0) {
      const stmt = prep(
        'INSERT OR REPLACE INTO stat_lifetime(scope, tokens_in, tokens_out, tokens_cache, cost, cost_known, requests) VALUES (?,?,?,?,?,?,?)'
      );
      for (const row of lifeRows) {
        if (!Array.isArray(row) || row.length < 2) continue;
        const e = row[1];
        if (!e || typeof e !== 'object') continue;
        stmt.run(
          String(row[0]),
          countText(e.in),
          countText(e.out),
          countText(e.cache),
          costText(e.cost),
          e.costKnown === false ? 0 : 1,
          countText(e.requests !== undefined ? e.requests : e.req)
        );
      }
    }
    if (proxyRows.length > 0) {
      const stmt = prep('INSERT OR REPLACE INTO stat_last_proxy(user_id, ts) VALUES (?,?)');
      for (const row of proxyRows) {
        if (!Array.isArray(row) || row.length < 2) continue;
        const ts = numOrNull(row[1]);
        if (ts === null || ts <= 0) continue;
        stmt.run(String(row[0]), Math.floor(ts));
      }
    }
    if (proxyDeletes.length > 0) {
      const stmt = prep('DELETE FROM stat_last_proxy WHERE user_id = ?');
      for (const userId of proxyDeletes) stmt.run(String(userId));
    }
    if (counters !== null) {
      const byStatus = counters.byStatus && typeof counters.byStatus === 'object' ? counters.byStatus : {};
      prep('INSERT OR REPLACE INTO stat_counters(id, started_at, requests, errors, by_status) VALUES (1,?,?,?,?)').run(
        numOrNull(counters.startedAt),
        countText(counters.requests),
        countText(counters.errors),
        jsonText(byStatus, {})
      );
    }
  });
  bump('stats');
  return true;
}

// 最近调用时间：只改这一列（旧实现为了 26 个时间戳重写整张 users 表，5ms/次）
function updateLastProxyAt(entries) {
  open();
  const list = Array.isArray(entries) ? entries : [];
  if (list.length === 0) return 0;
  let changed = 0;
  tx(() => {
    const stmt = prep('UPDATE users SET last_proxy_at = ? WHERE id = ?');
    for (const row of list) {
      if (!Array.isArray(row) || row.length < 2) continue;
      const ts = numOrNull(row[1]);
      if (ts === null) continue;
      const r = stmt.run(Math.floor(ts), String(row[0]));
      changed += Number(r && r.changes) || 0;
    }
  });
  if (changed > 0) bump('users');
  return changed;
}

// Key 行级写（增量）：upsert 变更行 + 删除消失的行，避免「整表 DELETE + 重插」
function upsertKeys(list) {
  open();
  const rows = Array.isArray(list) ? list : [];
  if (rows.length === 0) return 0;
  tx(() => {
    const stmt = prep(
      'INSERT OR REPLACE INTO app_keys(id, user_id, username, slug_hash, enc_key, enc_base_url, protocol_format, expires_at, created_at, last_refreshed_at, ip_limit, key_limit, total_limit, model_pricing, models, model_policy, note, auto_extend, reset_policy, auto_delete, red_packet_id, red_source_key_id, total_usage) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
    );
    for (const key of rows) insertKey(stmt, key);
  });
  bump('keys');
  return rows.length;
}

function deleteKeys(ids) {
  open();
  const list = Array.isArray(ids) ? ids : [];
  if (list.length === 0) return 0;
  let removed = 0;
  tx(() => {
    const stmt = prep('DELETE FROM app_keys WHERE id = ?');
    for (const id of list) removed += Number(stmt.run(String(id)).changes) || 0;
  });
  if (removed > 0) bump('keys');
  return removed;
}

// ============================================================================
// docs（兼容极少量非结构化读写：旧接口 store.read('任意名字')）
// ============================================================================
function loadDocs(name) {
  open();
  const row = prep('SELECT body FROM docs WHERE name = ?').get(String(name));
  if (!row) return null;
  return parseJson(row.body, null);
}

function writeDocs(name, value) {
  open();
  prep('INSERT OR REPLACE INTO docs(name, body) VALUES (?,?)').run(String(name), jsonText(value, {}));
  bump(name);
}

function removeDocs(name) {
  open();
  prep('DELETE FROM docs WHERE name = ?').run(String(name));
  bump(name);
}

// ============================================================================
// 积分兑换码
// ============================================================================
function rowToRedeem(row) {
  return {
    code: String(row.code),
    amount: Number(row.amount),
    createdBy: row.created_by === null ? null : String(row.created_by),
    createdAt: Number(row.created_at) || 0,
    expiresAt: row.expires_at === null ? null : Number(row.expires_at),
    maxUses: Number(row.max_uses) || 0,
    uses: Number(row.uses) || 0,
    note: row.note === null ? '' : String(row.note),
    revoked: Number(row.revoked) === 1,
  };
}

function listRedeemCodes() {
  open();
  return prep('SELECT * FROM redeem_codes ORDER BY created_at DESC').all().map(rowToRedeem);
}

function getRedeemCode(code) {
  open();
  const row = prep('SELECT * FROM redeem_codes WHERE code = ?').get(String(code));
  return row ? rowToRedeem(row) : null;
}

function insertRedeemCode(record) {
  open();
  const r = record && typeof record === 'object' ? record : {};
  prep(
    'INSERT INTO redeem_codes(code, amount, created_by, created_at, expires_at, max_uses, uses, note, revoked) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run(
    String(r.code),
    Math.max(1, Math.floor(Number(r.amount) || 0)),
    r.createdBy === undefined || r.createdBy === null ? null : String(r.createdBy),
    numOrNull(r.createdAt),
    r.expiresAt === null || r.expiresAt === undefined ? null : numOrNull(r.expiresAt),
    Number.isFinite(Number(r.maxUses)) ? Math.max(0, Math.floor(Number(r.maxUses))) : 1,
    0,
    typeof r.note === 'string' ? r.note : '',
    r.revoked === true ? 1 : 0
  );
  return getRedeemCode(String(r.code));
}

function revokeRedeemCode(code) {
  open();
  const r = prep('UPDATE redeem_codes SET revoked = 1 WHERE code = ?').run(String(code));
  return Number(r.changes) > 0;
}

// 清理失效兑换码：已撤销、已过期、已用尽；顺带删除指向已不存在兑换码的使用记录。
function pruneRedeemCodes(now) {
  open();
  const ts = Number.isFinite(Number(now)) ? Math.floor(Number(now)) : Date.now();
  return tx(() => {
    const removed = prep(
      'DELETE FROM redeem_codes WHERE revoked = 1 OR (expires_at IS NOT NULL AND expires_at <= ?) OR (max_uses > 0 AND uses >= max_uses)'
    ).run(ts);
    prep('DELETE FROM redeem_uses WHERE code NOT IN (SELECT code FROM redeem_codes)').run();
    return Number(removed.changes) || 0;
  });
}

function listRedeemUses(userId) {
  open();
  return prep('SELECT * FROM redeem_uses WHERE user_id = ? ORDER BY ts DESC')
    .all(String(userId))
    .map((row) => ({ code: String(row.code), amount: Number(row.amount), ts: Number(row.ts) }));
}

function hasRedeemed(code, userId) {
  open();
  const row = prep('SELECT 1 AS hit FROM redeem_uses WHERE code = ? AND user_id = ?').get(String(code), String(userId));
  return Boolean(row);
}

function recordRedemption(code, userId, amount, ts) {
  open();
  prep('INSERT INTO redeem_uses(code, user_id, amount, ts) VALUES (?,?,?,?)').run(
    String(code),
    String(userId),
    Math.max(1, Math.floor(Number(amount) || 0)),
    Math.floor(Number(ts) || Date.now())
  );
  prep('UPDATE redeem_codes SET uses = uses + 1 WHERE code = ?').run(String(code));
}

// ============================================================================
// 邮箱验证码（短信/邮件验证码类一次性凭据）
//   明文验证码只出现在发信内容里；库里存 HMAC 摘要 + 过期时间 + 尝试次数。
//   「消费」用一条带条件的 UPDATE 完成，保证并发下同一枚验证码只成功一次。
// ============================================================================
function rowToEmailCode(row) {
  return {
    id: String(row.id),
    purpose: String(row.purpose),
    email: String(row.email),
    userId: row.user_id === null ? null : String(row.user_id),
    codeHash: String(row.code_hash),
    createdAt: Number(row.created_at) || 0,
    expiresAt: Number(row.expires_at) || 0,
    attempts: Number(row.attempts) || 0,
    consumedAt: row.consumed_at === null ? null : Number(row.consumed_at),
    ipHash: row.ip_hash === null ? null : String(row.ip_hash),
  };
}

// 写入新验证码：同一 (email, purpose) 之前的未消费记录立刻作废（重新发送即覆盖）
function insertEmailCode(record) {
  open();
  const r = record && typeof record === 'object' ? record : {};
  return tx(() => {
    prep('DELETE FROM email_codes WHERE email = ? AND purpose = ? AND consumed_at IS NULL').run(
      String(r.email || ''),
      String(r.purpose || '')
    );
    prep(
      'INSERT INTO email_codes(id, purpose, email, user_id, code_hash, created_at, expires_at, attempts, consumed_at, ip_hash) VALUES (?,?,?,?,?,?,?,?,?,?)'
    ).run(
      String(r.id || ''),
      String(r.purpose || ''),
      String(r.email || ''),
      r.userId === undefined || r.userId === null ? null : String(r.userId),
      String(r.codeHash || ''),
      Math.floor(Number(r.createdAt) || Date.now()),
      Math.floor(Number(r.expiresAt) || 0),
      0,
      null,
      r.ipHash === undefined || r.ipHash === null ? null : String(r.ipHash)
    );
    return findActiveEmailCode(String(r.email || ''), String(r.purpose || ''));
  });
}

function findActiveEmailCode(email, purpose) {
  open();
  const row = prep(
    'SELECT * FROM email_codes WHERE email = ? AND purpose = ? AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1'
  ).get(String(email), String(purpose));
  return row ? rowToEmailCode(row) : null;
}

function getEmailCodeById(id) {
  open();
  const row = prep('SELECT * FROM email_codes WHERE id = ?').get(String(id));
  return row ? rowToEmailCode(row) : null;
}

function incrementEmailCodeAttempts(id) {
  open();
  prep('UPDATE email_codes SET attempts = attempts + 1 WHERE id = ?').run(String(id));
  return getEmailCodeById(id);
}

// 原子消费：只有「未消费」的那次 UPDATE 成功，并发请求里其余全部返回 false
function consumeEmailCode(id, ts) {
  open();
  const now = Number.isFinite(Number(ts)) ? Math.floor(Number(ts)) : Date.now();
  const r = prep('UPDATE email_codes SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL').run(now, String(id));
  return Number(r.changes) > 0;
}

// 统计某个邮箱在 since 之后签发的验证码条数（含已消费，用于小时级配额）
function countEmailCodesSince(email, since) {
  open();
  const row = prep('SELECT COUNT(*) AS n FROM email_codes WHERE email = ? AND created_at >= ?').get(
    String(email),
    Math.floor(Number(since) || 0)
  );
  return Number(row && row.n) || 0;
}

function deleteEmailCode(id) {
  open();
  const r = prep('DELETE FROM email_codes WHERE id = ?').run(String(id));
  return Number(r.changes) > 0;
}

// 清理：已消费或已过期超过 retentionMs 的记录
function pruneEmailCodes(now, retentionMs) {
  open();
  const ts = Number.isFinite(Number(now)) ? Math.floor(Number(now)) : Date.now();
  const keepMs = Number.isFinite(Number(retentionMs)) && Number(retentionMs) > 0 ? Number(retentionMs) : 24 * 3600 * 1000;
  const r = prep('DELETE FROM email_codes WHERE (consumed_at IS NOT NULL AND consumed_at <= ?) OR expires_at <= ?').run(
    ts - keepMs,
    ts - keepMs
  );
  return Number(r.changes) || 0;
}

// ============================================================================
// 门面辅助
// ============================================================================
const COLLECTIONS = {
  users: { load: loadUsers, replace: replaceUsers },
  keys: { load: loadKeys, replace: replaceKeys },
  invites: { load: loadInvites, replace: replaceInvites },
  stats: { load: loadStats, replace: replaceStats },
};

function read(name) {
  open();
  if (name === 'users') return loadUsers();
  if (name === 'keys') return loadKeys();
  if (name === 'invites') return loadInvites();
  if (name === 'stats') return loadStats();
  const doc = loadDocs(name);
  return doc === null ? {} : doc;
}

function write(name, value) {
  open();
  if (name === 'users') return replaceUsers(value);
  if (name === 'keys') return replaceKeys(value);
  if (name === 'invites') return replaceInvites(value);
  if (name === 'stats') return replaceStats(value);
  return writeDocs(name, value);
}

function remove(name) {
  open();
  if (name === 'users') {
    tx(() => db.exec('DELETE FROM users'));
  } else if (name === 'keys') {
    tx(() => db.exec('DELETE FROM app_keys'));
  } else if (name === 'invites') {
    tx(() => db.exec('DELETE FROM invites'));
  } else if (name === 'stats') {
    tx(() => {
      db.exec('DELETE FROM stat_buckets');
      db.exec('DELETE FROM stat_lifetime');
      db.exec('DELETE FROM stat_last_proxy');
      db.exec('DELETE FROM stat_counters');
    });
  } else {
    removeDocs(name);
    return;
  }
  bump(name);
}

function exists(name) {
  open();
  if (name === 'users') return Number(prep('SELECT COUNT(*) AS n FROM users').get().n) > 0;
  if (name === 'keys') return Number(prep('SELECT COUNT(*) AS n FROM app_keys').get().n) > 0;
  if (name === 'invites') return Number(prep('SELECT COUNT(*) AS n FROM invites').get().n) > 0;
  if (name === 'stats') return Number(prep('SELECT COUNT(*) AS n FROM stat_lifetime').get().n) > 0;
  return Boolean(prep('SELECT 1 AS hit FROM docs WHERE name = ?').get(String(name)));
}

function signature(name) {
  open();
  return 'v' + epoch + '.' + versionOf(name) + ':sqlite';
}

// 数据目录占用：readdir + 逐文件 stat 一次约 1.7ms，而管理页会周期性刷新它。
// 结果缓存 5 秒（磁盘占用本来就只用于展示，5 秒延迟无影响），测试只要求「正数」。
const DIR_SIZE_TTL_MS = 5000;
let dirSizeCache = { at: 0, value: 0 };

async function dirSize() {
  const now = Date.now();
  if (dirSizeCache.at > 0 && now - dirSizeCache.at < DIR_SIZE_TTL_MS) return dirSizeCache.value;
  let total = 0;
  try {
    const entries = await fs.promises.readdir(DATA_DIR);
    // 并发 stat：目录里只有几个文件，比逐个 await 少一半往返
    const statted = await Promise.all(
      entries.map((entry) =>
        fs.promises.stat(path.join(DATA_DIR, entry)).then(
          (st) => (st.isFile() ? st.size : 0),
          () => 0 // 文件消失竞态
        )
      )
    );
    for (const size of statted) total += size;
  } catch {
    /* 目录不存在按 0 */
  }
  dirSizeCache = { at: now, value: total };
  return total;
}

// ---- 旧 JSON 一次性迁移 ----
function moveLegacyFile(file) {
  try {
    fs.mkdirSync(LEGACY_DIR, { recursive: true });
    const target = path.join(LEGACY_DIR, path.basename(file));
    try {
      fs.renameSync(file, target);
    } catch {
      fs.copyFileSync(file, target);
      fs.unlinkSync(file);
    }
  } catch {
    /* 挪不动就留在原地，不影响数据库 */
  }
}

function readLegacy(name) {
  const file = path.join(DATA_DIR, name + '.json');
  try {
    // 兼容带 BOM 的旧文件（Windows 编辑器/脚本可能写入 BOM）
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// 迁移完成后，旧服务若再次写出 JSON，下一次启动把残留文件继续归档，避免误以为它们仍是数据源。
function sweepLegacyJson() {
  for (const name of ['users', 'keys', 'invites', 'stats']) {
    for (const suffix of ['', '.bak', '.tmp']) {
      const file = path.join(DATA_DIR, name + '.json' + suffix);
      if (fs.existsSync(file)) moveLegacyFile(file);
    }
  }
}

function hasCollectionData(name) {
  if (name === 'users') return Number(db.prepare('SELECT COUNT(*) AS n FROM users').get().n) > 0;
  if (name === 'keys') return Number(db.prepare('SELECT COUNT(*) AS n FROM app_keys').get().n) > 0;
  if (name === 'invites') return Number(db.prepare('SELECT COUNT(*) AS n FROM invites').get().n) > 0;
  if (name === 'stats') {
    return (
      Number(db.prepare('SELECT COUNT(*) AS n FROM stat_lifetime').get().n) > 0 ||
      Number(db.prepare('SELECT COUNT(*) AS n FROM stat_buckets').get().n) > 0
    );
  }
  return false;
}

function migrateLegacyJson() {
  const done = db.prepare('SELECT value FROM meta WHERE key = ?').get('legacy_json_migrated');
  if (done) {
    sweepLegacyJson();
    return;
  }

  let imported = 0;
  const importers = [
    ['users', replaceUsers, (raw) => (Array.isArray(raw) ? raw : raw && Array.isArray(raw.users) ? raw.users : null)],
    ['keys', replaceKeys, (raw) => (Array.isArray(raw) ? raw : raw && Array.isArray(raw.keys) ? raw.keys : null)],
    ['invites', replaceInvites, (raw) => (Array.isArray(raw) ? raw : raw && Array.isArray(raw.invites) ? raw.invites : null)],
    ['stats', replaceStats, (raw) => (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null)],
  ];

  for (const [name, replace, pick] of importers) {
    const file = path.join(DATA_DIR, name + '.json');
    if (!fs.existsSync(file)) continue;
    const raw = readLegacy(name);
    if (raw === null) continue;
    const data = pick(raw);
    if (data === null) continue;
    if (hasCollectionData(name)) continue;
    try {
      replace(data);
      imported += 1;
    } catch {
      /* 单个库导入失败：保留 JSON，下次启动重试 */
      continue;
    }
    for (const suffix of ['', '.bak', '.tmp']) {
      const f = file + suffix;
      if (fs.existsSync(f)) moveLegacyFile(f);
    }
  }

  if (imported > 0 || !fs.existsSync(path.join(DATA_DIR, 'users.json'))) {
    db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('legacy_json_migrated', String(Date.now()));
    // 导入成功后把可能残留的 .bak/.tmp 一并归档
    sweepLegacyJson();
  }
}

module.exports = {
  DB_FILE,
  open,
  close,
  loadUsers,
  replaceUsers,
  loadKeys,
  replaceKeys,
  loadInvites,
  replaceInvites,
  loadStats,
  replaceStats,
  applyStats,
  updateLastProxyAt,
  upsertKeys,
  deleteKeys,
  read,
  write,
  remove,
  exists,
  signature,
  dirSize,
  listRedeemCodes,
  getRedeemCode,
  insertRedeemCode,
  revokeRedeemCode,
  pruneRedeemCodes,
  listRedeemUses,
  hasRedeemed,
  recordRedemption,
  insertEmailCode,
  findActiveEmailCode,
  getEmailCodeById,
  incrementEmailCodeAttempts,
  consumeEmailCode,
  countEmailCodesSince,
  deleteEmailCode,
  pruneEmailCodes,
  normalizeModelPolicy,
  DEFAULT_TOTAL_USAGE: defaultTotalUsage,
};