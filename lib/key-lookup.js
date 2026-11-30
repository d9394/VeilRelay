// VeilRelay · lib/key-lookup.js —— 「Key 查询」（零 npm 依赖）。
//
// 语义：把用户粘贴的一段内容解析成一条可查询的地址，再按这条地址**实际能做什么**
// 给出状态与余额。支持三种来源：
//
//   key     /u/<用户名>/<slug>              普通托管地址（只有属主能查）
//   grant   /u/<用户名>/<红包ID>/<slug>     红包授权地址（持有完整地址就能查）
//   packet  /red/<红包ID>                   红包领取链接（公开状态，不含 Key）
//
// 解析顺序与 lib/proxy 完全一致：**先按普通 Key 解析第二段**（slug 恰好是 16 位 hex 也合法），
// 解析不到、且第二段是 16 位 hex 时，才把第三段当授权 slug、第二段当红包 ID。
// 否则一条正常地址 /u/alice/abcdef0123456789/chat 会被误判成红包授权。
//
// 安全边界：
//   1. 普通 Key 走「登录 + 属主」双重校验（与 /api/keys/:id 同口径）：两段式地址在解析之前
//      就要求登录，未登录一律 401，不拿「存不存在」当区分。
//   2. 红包授权地址的 slug 本身就是凭据（拿到就能调用），所以允许匿名查询它自己的状态与额度；
//      返回体里没有别的 Key、没有上游 baseUrl / 原始 Key、没有 slug / 哈希 / 用户 id。
//   3. 输入只走 POST body：slug 是口令，不能进 URL（会留在日志、历史记录与 Referer 里）。
'use strict';

const keyManager = require('./key-manager');
const redPackets = require('./red-packets');
const publicKeys = require('./public-keys');
const stats = require('./stats');

const INPUT_MAX = 2048;
const SLUG_RE = /^[A-Za-z0-9_-]{4,60}$/;
const RP_ID_RE = /^[0-9a-f]{16}$/;
const USER_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MODELS_PREVIEW = 12;
const USAGE_REASON = {
  total_token_limit_exceeded: 'token 总额度已用完',
  total_cost_limit_exceeded: '金额总额度已用完',
  total_request_limit_exceeded: '调用次数额度已用完',
};

function httpError(status, message) {
  const err = new Error(message);
  err.code = status;
  return err;
}

function decodeSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return '';
  }
}

// ---- 解析 ----

// 把「用户可能粘贴的任何东西」归一成 { kind, ... }；认不出来返回 null。
//   完整地址  https://host/u/alice/slug/v1/chat/completions
//   站内路径  /u/alice/slug
//   用户名/  alice/slug（红包：alice/<16hex>/slug）
//   纯 slug   slug（只能查自己的 Key）
function parse(input) {
  if (typeof input !== 'string') return null;
  const raw = input.trim();
  if (raw === '' || raw.length > INPUT_MAX) return null;
  // 从聊天窗口复制时常带着引号 / 尖括号 / 中文括号，一并剥掉
  const s = raw.replace(/^[<"'`（(【[]+/, '').replace(/[>"'`）)】\]]+$/, '').trim();
  if (s === '' || s.length > INPUT_MAX) return null;

  let pathname = null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    try {
      pathname = new URL(s).pathname;
    } catch {
      return null;
    }
  } else if (s.charAt(0) === '/') {
    pathname = s;
  } else if (/^[^/\s]+\.[^/\s]+\//.test(s)) {
    // 没写协议的整条地址：example.com/u/alice/slug
    try {
      pathname = new URL('https://' + s).pathname;
    } catch {
      return null;
    }
  }

  if (pathname !== null) return parsePath(pathname);

  const slash = s.indexOf('/');
  if (slash > 0) {
    // 没有 /u/ 前缀的「用户名/…」：去掉查询串后按同样的分段规则处理
    const clean = s.split(/[?#]/)[0];
    const segs = clean.slice(slash + 1).split('/').filter((x) => x !== '');
    if (segs.length === 0) return null;
    return parseSegments(clean.slice(0, slash), segs);
  }

  if (!SLUG_RE.test(s)) return null;
  return { kind: 'slug', slug: s };
}

function parsePath(pathname) {
  const path = pathname.replace(/\/+$/, '') || '/';
  const red = /^\/red\/([0-9a-f]{16})$/i.exec(path);
  if (red) return { kind: 'packet', redPacketId: red[1].toLowerCase() };
  const m = /^\/u\/([^/]+)\/([^/]+)(?:\/([^/]+))?/.exec(path);
  if (!m) return null;
  return parseSegments(m[1], [m[2], m[3] === undefined ? '' : m[3]]);
}

// 用户名/路径各段 → 描述符。第二段是 16 位 hex 时先不拍板（留给 lookup 按索引实测），
// 其余情况直接就是普通 Key。
function parseSegments(usernameRaw, restRaw) {
  const username = decodeSegment(usernameRaw);
  const rest = restRaw.map((seg) => decodeSegment(seg));
  const second = rest[0] || '';
  const third = rest[1] || '';
  if (!USER_RE.test(username) || !SLUG_RE.test(second)) return null;
  if (RP_ID_RE.test(second)) {
    return { kind: 'path', username, second, third: SLUG_RE.test(third) ? third : '' };
  }
  return { kind: 'key', username, slug: second };
}

// ---- 视图 ----

function quotaView(record) {
  const q = keyManager.getQuotaState(record);
  const remain = (max, used) => (max > 0 ? Math.max(0, max - used) : null);
  return {
    unlimited: !(q.maxTokens > 0 || q.maxCost > 0 || q.maxRequests > 0),
    maxTokens: q.maxTokens,
    maxCost: q.maxCost,
    maxRequests: q.maxRequests,
    usedTokens: q.usedTokens,
    usedCost: q.usedCost,
    usedRequests: q.usedRequests,
    remainingTokens: remain(q.maxTokens, q.usedTokens),
    remainingCost: remain(q.maxCost, q.usedCost),
    remainingRequests: remain(q.maxRequests, q.usedRequests),
    blocked: q.blocked || null,
  };
}

function expiresMs(record) {
  if (!record || record.expiresAt === null || record.expiresAt === undefined) return null;
  const ms = Date.parse(record.expiresAt);
  return Number.isFinite(ms) ? ms : null;
}

// 到期判定：null = 永久；无法解析的时间串按「已过期」处理（与 keyManager.countKeys 同口径）。
function isExpired(record, now) {
  if (!record || record.expiresAt === null || record.expiresAt === undefined) return false;
  const ms = expiresMs(record);
  return ms === null || ms <= now;
}

// 一条 Key 的三种收尾状态：过期 > 额度用尽 > 有效。
// 过期优先：额度用完但已过期的地址，用户真正要做的是续期/换一条。
function statusOf(record, now) {
  if (isExpired(record, now)) return { code: 'expired', reason: null };
  const blocked = quotaView(record).blocked;
  if (blocked) return { code: 'exhausted', reason: USAGE_REASON[blocked] || blocked };
  return { code: 'active', reason: null };
}

function keyView(record, grantInfo) {
  const now = Date.now();
  const state = statusOf(record, now);
  const quota = quotaView(record);
  const life = stats.getKeyLifetime(record.id);
  const models = publicKeys.usableModels(record);
  const keyLimit = record.keyLimit && typeof record.keyLimit === 'object' ? record.keyLimit : {};
  const ipLimit = record.ipLimit && typeof record.ipLimit === 'object' ? record.ipLimit : {};
  const out = {
    kind: grantInfo ? 'grant' : 'key',
    username: String(record.username || ''),
    protocolFormat: String(record.protocolFormat || 'openai'),
    status: state.code,
    reason: state.reason,
    expiresAt: record.expiresAt === undefined ? null : record.expiresAt,
    createdAt: record.createdAt || 0,
    note: typeof record.note === 'string' ? record.note : '',
    models: models.slice(0, MODELS_PREVIEW),
    modelCount: models.length,
    limits: {
      keyRpm: Number(keyLimit.rpm) || 0,
      keyTpm: Number(keyLimit.tpm) || 0,
      ipRpm: Number(ipLimit.rpm) || 0,
      ipTpm: Number(ipLimit.tpm) || 0,
    },
    quota,
    usage: {
      tokens: life.tokens,
      in: life.in,
      out: life.out,
      cache: life.cache,
      cost: life.cost,
      costKnown: life.costKnown !== false,
      requests: life.requests,
    },
  };
  if (grantInfo) {
    out.grant = {
      packet: grantInfo.packet,
      share: Object.assign({}, grantInfo.share, { expiresAt: out.expiresAt }),
    };
  }
  return out;
}

// ---- 查询 ----

function requireLogin(viewer) {
  if (!viewer) throw httpError(401, 'unauthorized');
}

function requireOwner(record, viewer) {
  requireLogin(viewer);
  if (!record || record.userId !== viewer.id) throw httpError(403, 'forbidden');
}

async function lookupPath(parsed, viewer) {
  // 1) 常规解析优先（与 lib/proxy 的 resolveRecord 同序）：第二段就是 slug。
  const direct = await keyManager.resolveKeyAnyByPath(parsed.username, parsed.second);
  if (direct && !direct.redPacketId) {
    requireOwner(direct, viewer);
    return keyView(direct, null);
  }
  // 第二段解出来的是一条授权地址：说明用户把「/u/用户/<授权slug>」当成了完整地址。
  // 授权地址只能从三段式进入（见 lib/proxy），这里给出可照做的提示，而不是含糊的「找不到」。
  if (direct && direct.redPacketId) throw httpError(400, 'grant_path_incomplete');
  // 2) 红包授权地址：第二段红包 ID + 第三段授权 slug。
  if (!RP_ID_RE.test(parsed.second) || !SLUG_RE.test(parsed.third)) throw httpError(404, 'key_not_found');
  const grant = await keyManager.resolveKeyAnyByPath(parsed.username, parsed.third);
  if (!grant || grant.redPacketId !== parsed.second) throw httpError(404, 'key_not_found');
  const info = await redPackets.lookupGrant({ id: parsed.second, grantKeyId: grant.id });
  if (!info) throw httpError(404, 'key_not_found');
  return keyView(grant, info);
}

// 签名: lookup({input, viewer}): Promise<view>
//   viewer = 已登录用户（可选）。普通 Key 必填；红包授权地址与领取链接匿名可查。
async function lookup(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const viewer = o.viewer && typeof o.viewer.id === 'string' && o.viewer.id !== '' ? o.viewer : null;
  const parsed = parse(o.input);
  if (!parsed) throw httpError(400, 'invalid_input');

  if (parsed.kind === 'packet') {
    const packet = await redPackets.getView({ id: parsed.redPacketId, viewerId: viewer ? viewer.id : '' });
    return { kind: 'packet', packet };
  }
  if (parsed.kind === 'slug') {
    requireLogin(viewer);
    const record = await keyManager.findOwnKeyBySlug(viewer.id, parsed.slug);
    if (!record) throw httpError(404, 'key_not_found');
    return keyView(record, null);
  }
  if (parsed.kind === 'key') {
    const record = await keyManager.resolveKeyAnyByPath(parsed.username, parsed.slug);
    // 授权 slug 拼成两段式：中继同样拒绝（见 lib/proxy 的 grantPath 判定）。
    // 这段提示只对「手里已经有这个 slug」的人生效，而 slug 本身就是调用凭据。
    if (record && record.redPacketId) throw httpError(400, 'grant_path_incomplete');
    requireLogin(viewer);
    if (!record) throw httpError(404, 'key_not_found');
    requireOwner(record, viewer);
    return keyView(record, null);
  }
  return lookupPath(parsed, viewer);
}

module.exports = {
  parse,
  lookup,
  INPUT_MAX,
  SLUG_RE,
  RP_ID_RE,
};