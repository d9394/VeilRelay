// VeilRelay · test/public-keys.test.js —— 「公开 Key」目录契约（零依赖，node 直跑）。
// 覆盖：匿名可见性 / 凭 slug 公开（只认自己的 Key）/ 幂等重发 / 重复条目上限 /
//       剩余额度口径（只给有上限的维度）/ 关闭额度公开 / 备注截断 / 越权与参数校验 /
//       过期 Key 不进公开列表但属主仍能取消 / 删除 Key 与孤儿清理 / 落盘不含上游凭据。
'use strict';

const H = require('./helpers');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const keyManager = require('../lib/key-manager');
const publicKeys = require('../lib/public-keys');
const stats = require('../lib/stats');
const store = require('../lib/store');

keyManager.setAssertSafeUrlForTest(async () => true);

const BASE = 'https://upstream.invalid'; // 只当字符串用（SSRF 已放行，不会真的连）
const SLUG = 'publicalice001';
const UPSTREAM_KEY = 'sk-secret-upstream';

async function createKey(base, token, extra) {
  const r = await H.req(base, 'POST', '/api/keys', Object.assign({
    slug: SLUG,
    baseUrl: BASE,
    originalKey: UPSTREAM_KEY,
    protocolFormat: 'openai',
    ttlHours: 24,
    totalLimit: { maxTokens: 1000, maxCost: 1, maxRequests: 5 },
  }, extra || {}), token);
  if (r.status !== 200) throw new Error('createKey failed: ' + r.status + ' ' + r.text);
  return r.json.key;
}

async function main() {
  H.reset();
  const S = await H.start({ reset: false });
  const base = S.base;

  const root = await H.initRoot(base);
  const rootTok = (await H.login(base, root.username, root.password)).token;
  const alice = await H.makeUser(base, rootTok, 'alice');
  const bob = await H.makeUser(base, rootTok, 'bob');
  const key = await createKey(base, alice.token);

  // ---------- 1. 初始状态 / 匿名可读 ----------
  const empty = await H.req(base, 'GET', '/api/public/keys');
  H.check('公开列表匿名可读', empty.status === 200 && Array.isArray(empty.json.keys) && empty.json.keys.length === 0);
  H.check('匿名时不返回 mine 条目', Array.isArray(empty.json.mine) && empty.json.mine.length === 0);
  H.check('公开页路由可访问', (await H.req(base, 'GET', '/public')).status === 200);

  // ---------- 2. 公开的参数与权限校验 ----------
  const anon = await H.req(base, 'POST', '/api/public/keys', { slug: SLUG });
  H.check('未登录不能公开 401', anon.status === 401);
  const badSlug = await H.req(base, 'POST', '/api/public/keys', { slug: 'ab' }, alice.token);
  H.check('slug 太短 400', badSlug.status === 400 && badSlug.json.error === 'invalid_slug');
  const unknown = await H.req(base, 'POST', '/api/public/keys', { slug: 'nosuchslug01' }, alice.token);
  H.check('不存在的 slug 404', unknown.status === 404 && unknown.json.error === 'key_not_found');
  const otherUser = await H.req(base, 'POST', '/api/public/keys', { slug: SLUG }, bob.token);
  H.check('别人的 slug 不能公开（404 不泄露）', otherUser.status === 404 && otherUser.json.error === 'key_not_found');

  // ---------- 3. 公开成功 ----------
  const pubRes = await H.req(base, 'POST', '/api/public/keys', {
    slug: SLUG,
    note: '给群友试用',
    showQuota: true,
  }, alice.token);
  const pub = pubRes.json && pubRes.json.publication;
  H.check('公开成功 200', pubRes.status === 200 && !!pub);
  H.check('公开条目带用户名与站内地址', pub.username === 'alice' &&
    pub.relayPath === '/u/alice/' + SLUG);
  H.check('公开条目带协议与备注', pub.protocolFormat === 'openai' && pub.note === '给群友试用');
  H.check('公开条目 id 为 hex', /^[0-9a-f]{16}$/.test(pub.id));
  H.check('公开条目不含上游地址/原始 Key', JSON.stringify(pub).indexOf(BASE) === -1 &&
    JSON.stringify(pub).indexOf(UPSTREAM_KEY) === -1);

  // ---------- 4. 剩余额度口径 ----------
  H.check('剩余额度初值为满额', pub.quota.maxTokens === 1000 && pub.quota.remainingTokens === 1000 &&
    pub.quota.maxCost === 1 && pub.quota.remainingCost === 1 &&
    pub.quota.maxRequests === 5 && pub.quota.remainingRequests === 5 && pub.quota.blocked === null);

  stats.recordUsage({
    keyId: key.id,
    userId: key.userId,
    model: 'gpt-4o-mini',
    tokensIn: 400,
    tokensOut: 100,
    tokensCache: 0,
    cost: 0.25,
  });

  const listed = await H.req(base, 'GET', '/api/public/keys');
  const first = listed.json.keys[0];
  H.check('匿名列表能看到该条目', listed.status === 200 && listed.json.keys.length === 1);
  H.check('匿名条目不暴露 mine / 内部 id 之外的信息', !first.mine && first.id === pub.id);
  H.check('剩余额度随用量下降', first.quota.remainingTokens === 500 &&
    Math.abs(first.quota.remainingCost - 0.75) < 1e-9 && first.quota.remainingRequests === 4);
  H.check('列表响应不含上游凭据', listed.text.indexOf(UPSTREAM_KEY) === -1 &&
    listed.text.indexOf(BASE) === -1 && listed.text.indexOf('encBaseUrl') === -1);

  const mineList = await H.req(base, 'GET', '/api/public/keys', null, alice.token);
  H.check('属主列表带 mine 与 mine 数组', mineList.json.mine.length === 1 && mineList.json.mine[0].mine === true &&
    mineList.json.keys[0].mine === true);
  const bobList = await H.req(base, 'GET', '/api/public/keys', null, bob.token);
  H.check('他人在列表里看不到 mine 标记', bobList.json.mine.length === 0 && !bobList.json.keys[0].mine);

  // ---------- 5. 关闭 / 打开额度公开 ----------
  const noQuota = await H.req(base, 'POST', '/api/public/keys', { slug: SLUG, showQuota: false }, alice.token);
  H.check('重复公开是幂等更新（同一条目）', noQuota.status === 200 &&
    noQuota.json.publication.id === pub.id && noQuota.json.publication.quota === null);
  H.check('关闭后匿名列表也不含额度', (await H.req(base, 'GET', '/api/public/keys')).json.keys[0].quota === null);

  const reopen = await H.req(base, 'PATCH', '/api/public/keys/' + pub.id, { showQuota: true, note: '改成公开额度' }, alice.token);
  H.check('属主可单独改额度开关与备注', reopen.status === 200 && reopen.json.showQuota === true && reopen.json.note === '改成公开额度');
  H.check('重新公开后额度回来', (await H.req(base, 'GET', '/api/public/keys')).json.keys[0].quota.remainingTokens === 500);

  const longNote = await H.req(base, 'POST', '/api/public/keys', { slug: SLUG, note: 'x'.repeat(400) }, alice.token);
  H.check('备注超长被截断到 120', longNote.json.publication.note.length === publicKeys.NOTE_MAX);

  // ---------- 6. 越权 ----------
  const bobPatch = await H.req(base, 'PATCH', '/api/public/keys/' + pub.id, { note: 'bob' }, bob.token);
  H.check('别人不能改我的公开设置 403', bobPatch.status === 403);
  const bobDel = await H.req(base, 'DELETE', '/api/public/keys/' + pub.id, null, bob.token);
  H.check('别人不能取消我的公开 403', bobDel.status === 403);
  const badId = await H.req(base, 'PATCH', '/api/public/keys/not-an-id', { note: 'x' }, alice.token);
  H.check('非法条目 id 由路由兜成 404', badId.status === 404);
  const directBadId = await publicKeys.update({ user: { id: 'x' }, id: 'zzz', note: 'x' })
    .then(() => 0, (err) => (err && err.code) || -1);
  H.check('模块层非法 id 400', directBadId === 400);
  const missing = await H.req(base, 'DELETE', '/api/public/keys/' + 'a'.repeat(16), null, alice.token);
  H.check('不存在的条目 404', missing.status === 404 && missing.json.error === 'publication_not_found');

  // ---------- 7. 过期 Key：别人看不到，属主仍能取消 ----------
  const expKey = await createKey(base, alice.token, { slug: 'pubexpired01', ttlHours: 1 });
  await H.req(base, 'POST', '/api/public/keys', { slug: 'pubexpired01' }, alice.token);
  const dbr = new DatabaseSync(path.join(H.DATA_DIR, 'veil.db'));
  dbr.prepare('UPDATE app_keys SET expires_at = ? WHERE id = ?')
    .run(new Date(Date.now() - 60000).toISOString(), expKey.id);
  dbr.close();
  keyManager.invalidateIndex();

  const afterExpire = await H.req(base, 'GET', '/api/public/keys');
  H.check('过期 Key 不出现在公开列表', !afterExpire.json.keys.some((k) => k.slug === 'pubexpired01'));
  const mineAfterExpire = await H.req(base, 'GET', '/api/public/keys', null, alice.token);
  const hidden = mineAfterExpire.json.mine.find((k) => k.slug === 'pubexpired01');
  H.check('属主仍看到过期条目（hiddenReason=expired）', !!hidden && hidden.visible === false && hidden.hiddenReason === 'expired');
  const rePublishExpired = await H.req(base, 'POST', '/api/public/keys', { slug: 'pubexpired01' }, alice.token);
  H.check('已过期 Key 不能再公开 400', rePublishExpired.status === 400 && rePublishExpired.json.error === 'key_expired');
  const unexpiredDelete = await H.req(base, 'DELETE', '/api/public/keys/' + hidden.id, null, alice.token);
  H.check('过期条目可以取消公开', unexpiredDelete.status === 200);

  // ---------- 8. 删除 Key 联动 ----------
  const delKey = await createKey(base, alice.token, { slug: 'pubdelete001' });
  const delPub = (await H.req(base, 'POST', '/api/public/keys', { slug: 'pubdelete001' }, alice.token)).json.publication;
  const delRes = await H.req(base, 'DELETE', '/api/keys/' + delKey.id, null, alice.token);
  const afterDelete = await H.req(base, 'GET', '/api/public/keys', null, alice.token);
  H.check('删除 Key 后公开条目同步移除', delRes.status === 200 && delPub.id &&
    !afterDelete.json.keys.some((k) => k.id === delPub.id) && !afterDelete.json.mine.some((k) => k.id === delPub.id));

  // ---------- 9. 孤儿清理（系统级删除不会走 API 的联动删除） ----------
  const orphanKey = await createKey(base, alice.token, { slug: 'puborphan001' });
  await H.req(base, 'POST', '/api/public/keys', { slug: 'puborphan001' }, alice.token);
  await keyManager.destroyKey(orphanKey.id, 'test_orphan');
  const afterDestroy = await H.req(base, 'GET', '/api/public/keys');
  H.check('系统级删除后条目至少不再展示', !afterDestroy.json.keys.some((k) => k.slug === 'puborphan001'));
  const pruned = await publicKeys.pruneOrphans();
  H.check('维护任务清掉孤儿条目', pruned >= 1 &&
    !(await publicKeys.list({})).keys.some((k) => k.slug === 'puborphan001'));

  // ---------- 9b. 模型名按黑白名单过滤 ----------
  // 公开页给出的模型名必须是「真的能调」的：黑名单里的、白名单外的都不能出现，
  // 否则别人照着复制模型名调用，只会拿到 403。
  const polKey = await createKey(base, alice.token, {
    slug: 'pubpolicy0001',
    modelPolicy: { mode: 'whitelist', models: ['keep-a', 'keep-b'] },
  });
  await H.req(base, 'POST', '/api/public/keys', { slug: 'pubpolicy0001' }, alice.token);
  const dbm = new DatabaseSync(path.join(H.DATA_DIR, 'veil.db'));
  // 上游清单里混进一个白名单外的模型 noise-c
  dbm.prepare('UPDATE app_keys SET models = ? WHERE id = ?')
    .run(JSON.stringify(['keep-a', 'keep-b', 'noise-c']), polKey.id);
  dbm.close();
  keyManager.invalidateIndex();
  const polList = await H.req(base, 'GET', '/api/public/keys');
  const polRow = (polList.json.keys || []).find((k) => k.slug === 'pubpolicy0001') || {};
  H.check('白名单外的模型不出现在公开页',
    JSON.stringify(polRow.models) === JSON.stringify(['keep-a', 'keep-b']) && polRow.modelCount === 2,
    JSON.stringify(polRow.models));

  const blKey = await createKey(base, alice.token, {
    slug: 'pubpolicy0002',
    modelPolicy: { mode: 'blacklist', models: ['banned-x'] },
  });
  await H.req(base, 'POST', '/api/public/keys', { slug: 'pubpolicy0002' }, alice.token);
  const dbb = new DatabaseSync(path.join(H.DATA_DIR, 'veil.db'));
  dbb.prepare('UPDATE app_keys SET models = ? WHERE id = ?')
    .run(JSON.stringify(['ok-1', 'banned-x', 'ok-2']), blKey.id);
  dbb.close();
  keyManager.invalidateIndex();
  const blList = await H.req(base, 'GET', '/api/public/keys');
  const blRow = (blList.json.keys || []).find((k) => k.slug === 'pubpolicy0002') || {};
  H.check('黑名单模型不出现在公开页',
    JSON.stringify(blRow.models) === JSON.stringify(['ok-1', 'ok-2']) && blRow.modelCount === 2,
    JSON.stringify(blRow.models));

  // 纯函数口径（不落库）：黑名单剔除 / 白名单保留 / 清单为空时回落到白名单本身
  H.check('usableModels 黑名单剔除命中项',
    publicKeys.usableModels({ models: ['a', 'bad'], modelPolicy: { mode: 'blacklist', models: ['bad'] } }).join(',') === 'a');
  H.check('usableModels 白名单只保留命中项',
    publicKeys.usableModels({ models: ['a', 'b', 'c'], modelPolicy: { mode: 'whitelist', models: ['b'] } }).join(',') === 'b');
  H.check('usableModels 清单为空时白名单本身即可用集合',
    publicKeys.usableModels({ models: [], modelPolicy: { mode: 'whitelist', models: ['x', 'y'] } }).join(',') === 'x,y');
  H.check('usableModels 无策略时原样返回',
    publicKeys.usableModels({ models: ['m1', 'm2'] }).join(',') === 'm1,m2');

  // ---------- 10. 落盘形态 ----------
  const raw = JSON.stringify(store.readSync('public_keys'));
  H.check('公开目录落盘含 slug（公开即公开凭据）', raw.indexOf(SLUG) !== -1);
  H.check('公开目录落盘不含上游地址 / 原始 Key / 密文', raw.indexOf(BASE) === -1 &&
    raw.indexOf(UPSTREAM_KEY) === -1 && raw.indexOf('encKey') === -1);

  // ---------- 11. 取消公开后列表立刻干净 ----------
  const finalList = await H.req(base, 'GET', '/api/public/keys', null, alice.token);
  for (const item of finalList.json.mine) {
    await H.req(base, 'DELETE', '/api/public/keys/' + item.id, null, alice.token);
  }
  const clean = await H.req(base, 'GET', '/api/public/keys');
  H.check('全部取消后公开列表为空', clean.json.keys.length === 0);

  await S.stop();
  H.summary('public-keys');
}

main().catch((err) => {
  console.error('FATAL', err && (err.stack || err.message));
  process.exit(1);
});