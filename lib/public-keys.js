// VeilRelay · lib/public-keys.js —— 「公开 Key」目录（零 npm 依赖）。
//
// 语义：属主凭 slug 把一条 Key 的托管地址公开出来（公开 slug = 公开这条地址的使用权），
// 任何能打开 /public 的人都可以复制地址直接调用 `/u/:username/:slug`。服务端只额外提供
// 「剩余额度 / 到期时间 / 备注 / 模型数」这类展示信息，**绝不**返回上游 baseUrl、
// 上游原始 Key 或任何密文。
//
// 存储：store 门面的自由文档 `public_keys`（docs 表），内容形如
//   { version: 1, items: [{ id, keyId, userId, slug, note, showQuota, createdAt, updatedAt }] }
//
// 关于 slug 明文（重要）：
//   app_keys 仍然只存 slug_hash（见 lib/db.js 的不变量）；但「公开」这个动作本身就是公开凭据，
//   目录条目里的 slug 必须是明文，否则列表没法给出可复制的地址。取消公开立即删除条目，
//   slug 随即从所有接口消失。条目只保存属主 id 与 Key id，用户名等展示字段一律实时读 Key 记录，
//   避免改名/改协议后出现两份互相矛盾的副本。
//
// 失效兜底：Key 被删除后条目失去目标（读 Key 记录拿不到），列表直接跳过；显式的删除路径会调用
// removeForKey 立即摘掉，周期维护再用 pruneOrphans 收拾「Key 已过期并被清理」留下的孤儿。
'use strict';

const store = require('./store');
const keyManager = require('./key-manager');
const cryptoUtil = require('./crypto-util');

const DOC_NAME = 'public_keys';
const NOTE_MAX = 120;
const MAX_TOTAL = 500;   // 全站公开条目上限（防止单份文档无限增长）
const MAX_PER_USER = 50; // 单账号公开条目上限
const MODELS_PREVIEW = 12;
const ID_RE = /^[0-9a-f]{8,64}$/;

function httpError(status, message) {
  const err = new Error(message);
  err.code = status;
  return err;
}

// 进程内互斥链：读 → 改 → 整份写必须串行，否则并发发布会互相覆盖。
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

// ---- 读写 ----

function normalizeNote(value) {
  if (value === undefined || value === null) return '';
  return String(value).replace(/\s+/g, ' ').trim().slice(0, NOTE_MAX);
}

// 容错：任何一份坏数据都不能让公开页整体崩掉；非法条目直接丢弃。
function normalizeEntries(raw) {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray(raw.items) ? raw.items : [];
  const out = [];
  const seenId = new Set();
  const seenKey = new Set();
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const id = typeof item.id === 'string' ? item.id : '';
    const keyId = typeof item.keyId === 'string' ? item.keyId : '';
    const userId = typeof item.userId === 'string' ? item.userId : '';
    const slug = typeof item.slug === 'string' ? item.slug : '';
    if (!ID_RE.test(id) || keyId === '' || userId === '' || !cryptoUtil.validateSlug(slug)) continue;
    if (seenId.has(id) || seenKey.has(keyId)) continue;
    seenId.add(id);
    seenKey.add(keyId);
    const createdAt = Number(item.createdAt);
    out.push({
      id,
      keyId,
      userId,
      slug,
      note: normalizeNote(item.note),
      showQuota: item.showQuota !== false,
      createdAt: Number.isFinite(createdAt) && createdAt > 0 ? createdAt : 0,
      updatedAt: Number(item.updatedAt) > 0 ? Number(item.updatedAt) : 0,
    });
  }
  return out;
}

async function loadEntries() {
  const sig = await store.signature(DOC_NAME);
  if (cache.sig === sig) return cache.list;
  const raw = await store.read(DOC_NAME);
  const list = normalizeEntries(raw);
  cache.sig = sig;
  cache.list = list;
  return list;
}

async function saveEntries(list) {
  await store.write(DOC_NAME, { version: 1, items: list });
  // 写入会 bump 版本号，下次读一定拿到新签名；这里先清空，避免中途读到旧列表。
  cache.sig = null;
  cache.list = [];
  // 公开目录变了：通知匿名访客（首页/公开页）与管理员刷新；推送失败不影响写入。
  try {
    const events = require('./events');
    events.publishPublic('keys');
    events.publishAdmin('keys');
  } catch {
    /* ignore */
  }
}

// ---- 视图 ----

function isExpired(record) {
  if (!record || record.expiresAt === null || record.expiresAt === undefined) return false;
  const ms = Date.parse(record.expiresAt);
  return Number.isFinite(ms) && ms <= Date.now();
}

// 剩余额度：只给「有上限」的维度；三项都没设上限时 unlimited = true（前端显示「不限」）。
// 数字口径与 toSafeKey 一致（bignum → Number），展示精度足够。
function publicQuota(record) {
  const q = keyManager.getQuotaState(record);
  const remain = (max, used) => (max > 0 ? Math.max(0, max - used) : null);
  return {
    unlimited: !(q.maxTokens > 0 || q.maxCost > 0 || q.maxRequests > 0),
    maxTokens: q.maxTokens,
    maxCost: q.maxCost,
    maxRequests: q.maxRequests,
    remainingTokens: remain(q.maxTokens, q.usedTokens),
    remainingCost: remain(q.maxCost, q.usedCost),
    remainingRequests: remain(q.maxRequests, q.usedRequests),
    blocked: q.blocked || null,
  };
}

// 这条 Key 「实际可用」的模型名：上游清单按 modelPolicy 过滤后再展示。
// 以前直接把 record.models 全量透出，于是黑名单里被禁的模型、白名单外的模型都会出现在公开页上，
// 别人照着复制模型名去调用只会拿到 403 —— 展示的必须和真正允许的一致。
//   黑名单：上游清单里剔除命中的；
//   白名单：只保留命中的；如果上游清单还没拉过（models 为空），白名单本身就是允许的集合，直接展示。
function usableModels(record) {
  const all = Array.isArray(record && record.models)
    ? record.models.filter((m) => typeof m === 'string' && m !== '')
    : [];
  const policy = record && record.modelPolicy;
  if (!policy || typeof policy !== 'object') return all;
  const allowed = all.filter((m) => !keyManager.modelBlockedByPolicy(record, m));
  if (policy.mode === 'whitelist' && all.length === 0) {
    return (Array.isArray(policy.models) ? policy.models : [])
      .filter((m) => typeof m === 'string' && m !== '');
  }
  return allowed;
}

function viewEntry(entry, record, hiddenReason, mine) {
  const models = usableModels(record);
  const username = String(record.username || '');
  const out = {
    id: entry.id,
    username,
    slug: entry.slug,
    // 只给站内根路径：完整地址由前端用当前 origin 现拼（不写死主机/端口）。
    relayPath: '/u/' + encodeURIComponent(username) + '/' + encodeURIComponent(entry.slug),
    protocolFormat: String(record.protocolFormat || 'openai'),
    note: entry.note,
    showQuota: entry.showQuota !== false,
    publishedAt: entry.createdAt || 0,
    expiresAt: record.expiresAt === undefined ? null : record.expiresAt,
    modelCount: models.length,
    models: models.slice(0, MODELS_PREVIEW),
    quota: entry.showQuota !== false ? publicQuota(record) : null,
    visible: !hiddenReason,
    hiddenReason: hiddenReason || null,
  };
  if (mine) out.mine = true;
  return out;
}

function byNewest(a, b) {
  return (b.publishedAt || 0) - (a.publishedAt || 0);
}

// 签名: list({viewer}): Promise<{keys, mine}>
//   keys = 所有「有效且未过期」的公开条目（任何人都看得到）
//   mine = 调用者自己公开的全部条目（含已过期，便于取消公开），未登录时为空数组
async function list(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const viewerId = o.viewer && typeof o.viewer.id === 'string' ? o.viewer.id : '';
  const entries = await loadEntries();
  const out = { keys: [], mine: [] };
  for (const entry of entries) {
    let record = null;
    try {
      record = await keyManager.getKeyById(entry.keyId);
    } catch {
      record = null;
    }
    // Key 记录已不存在（删除 / 账号清理 / 过期清理）：条目失去目标，任何人都看不到。
    if (!record || record.userId !== entry.userId) continue;
    const mine = viewerId !== '' && entry.userId === viewerId;
    const expired = isExpired(record);
    if (mine) out.mine.push(viewEntry(entry, record, expired ? 'expired' : null, true));
    if (!expired) out.keys.push(viewEntry(entry, record, null, mine));
  }
  out.keys.sort(byNewest);
  out.mine.sort(byNewest);
  return out;
}

// ---- 写 ----

// 签名: publish({user, slug, note, showQuota}) → 公开条目视图
//   凭 slug 定位属主自己的 Key（slugHash 比对，等价于「知道 slug」）；已公开过就原地更新。
async function publish(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const user = o.user;
  if (!user || typeof user.id !== 'string' || user.id === '') throw httpError(401, 'unauthorized');
  const slug = String(o.slug === undefined || o.slug === null ? '' : o.slug).trim();
  if (!cryptoUtil.validateSlug(slug)) throw httpError(400, 'invalid_slug');
  const note = normalizeNote(o.note);
  const showQuota = o.showQuota !== false;

  let owned = [];
  try {
    owned = await keyManager.listKeysByUser(user.id);
  } catch {
    owned = [];
  }
  const hash = cryptoUtil.slugHash(slug);
  const target = owned.find((k) => k && k.slugHash === hash) || null;
  if (!target) throw httpError(404, 'key_not_found');
  if (isExpired(target)) throw httpError(400, 'key_expired');

  return withLock(async () => {
    const entries = await loadEntries();
    const next = entries.slice();
    const idx = next.findIndex((e) => e.keyId === target.id);
    const now = Date.now();
    let entry;
    if (idx >= 0) {
      if (next[idx].userId !== user.id) throw httpError(403, 'forbidden');
      entry = Object.assign({}, next[idx], { slug, note, showQuota, updatedAt: now });
      next[idx] = entry;
    } else {
      if (next.length >= MAX_TOTAL) throw httpError(429, 'too_many_publications');
      if (next.filter((e) => e.userId === user.id).length >= MAX_PER_USER) {
        throw httpError(429, 'too_many_publications');
      }
      entry = {
        id: cryptoUtil.randomToken(8),
        keyId: target.id,
        userId: user.id,
        slug,
        note,
        showQuota,
        createdAt: now,
        updatedAt: now,
      };
      next.push(entry);
    }
    await saveEntries(next);
    return viewEntry(entry, target, null, true);
  });
}

// 签名: update({user, id, note?, showQuota?}) → {id, note, showQuota, updatedAt}
//   只改展示设置；换 slug 请重新 publish（slug 变了就是另一条地址）。
async function update(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const user = o.user;
  if (!user || typeof user.id !== 'string' || user.id === '') throw httpError(401, 'unauthorized');
  const id = String(o.id === undefined || o.id === null ? '' : o.id);
  if (!ID_RE.test(id)) throw httpError(400, 'invalid_publication_id');

  return withLock(async () => {
    const entries = await loadEntries();
    const idx = entries.findIndex((e) => e.id === id);
    if (idx < 0) throw httpError(404, 'publication_not_found');
    if (entries[idx].userId !== user.id) throw httpError(403, 'forbidden');
    const next = entries.slice();
    const entry = Object.assign({}, next[idx]);
    if (o.note !== undefined) entry.note = normalizeNote(o.note);
    if (o.showQuota !== undefined) entry.showQuota = o.showQuota !== false;
    entry.updatedAt = Date.now();
    next[idx] = entry;
    await saveEntries(next);
    return { id: entry.id, note: entry.note, showQuota: entry.showQuota, updatedAt: entry.updatedAt };
  });
}

// 签名: unpublish({user, id}) → {ok, id}
async function unpublish(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const user = o.user;
  if (!user || typeof user.id !== 'string' || user.id === '') throw httpError(401, 'unauthorized');
  const id = String(o.id === undefined || o.id === null ? '' : o.id);
  if (!ID_RE.test(id)) throw httpError(400, 'invalid_publication_id');

  return withLock(async () => {
    const entries = await loadEntries();
    const idx = entries.findIndex((e) => e.id === id);
    if (idx < 0) throw httpError(404, 'publication_not_found');
    if (entries[idx].userId !== user.id) throw httpError(403, 'forbidden');
    const next = entries.slice();
    next.splice(idx, 1);
    await saveEntries(next);
    return { ok: true, id };
  });
}

// 删除 Key 时同步摘掉公开条目（幂等；没有条目就是 0）
async function removeForKey(keyId) {
  const target = String(keyId === undefined || keyId === null ? '' : keyId);
  if (target === '') return 0;
  return withLock(async () => {
    const entries = await loadEntries();
    const next = entries.filter((e) => e.keyId !== target);
    if (next.length === entries.length) return 0;
    await saveEntries(next);
    return entries.length - next.length;
  });
}

// 周期维护：清掉「Key 记录已不存在」的孤儿条目。
// Key 索引不可用（损坏/读失败）时返回 0 并且**什么都不删** —— 绝不因为一次读失败清空公开目录。
async function pruneOrphans() {
  let ids = null;
  try {
    ids = await keyManager.listKeyIds();
  } catch {
    ids = null;
  }
  if (!ids) return 0;
  return withLock(async () => {
    const entries = await loadEntries();
    const next = entries.filter((e) => ids.has(e.keyId));
    if (next.length === entries.length) return 0;
    await saveEntries(next);
    return entries.length - next.length;
  });
}

module.exports = {
  publish,
  update,
  unpublish,
  list,
  usableModels,
  removeForKey,
  pruneOrphans,
  DOC_NAME,
  NOTE_MAX,
  MAX_TOTAL,
  MAX_PER_USER,
  MODELS_PREVIEW,
};