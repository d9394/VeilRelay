// VeilRelay · test/keys.test.js —— lib/key-manager 单元测试（零依赖，node 直跑）。
// 覆盖：SSRF 段判定 / 创建校验与加密落盘 / slug 唯一 / 解析与过期 / 限额与配额 /
//       reveal / preview / 续期规则 / 模型同步 / 定价 / 清理与降级 / 属主清除
'use strict';

const H = require('./helpers');

const keyManager = require('../lib/key-manager');
const cryptoUtil = require('../lib/crypto-util');
const stats = require('../lib/stats');
const store = require('../lib/store');

const UPSTREAM = 'https://1.2.3.4/v1';

function errCode(promise) {
  return promise.then(
    () => 0,
    (err) => (err && err.code) || -1
  );
}

const user = { id: 'u-test0001', username: 'tester', role: 'user' };
const admin = { id: 'u-admin001', username: 'admin1', role: 'admin' };

async function main() {
  H.reset();
  keyManager.setAssertSafeUrlForTest(async (url) => {
    try {
      const u = new URL(url);
      return u.protocol === 'http:' || u.protocol === 'https:';
    } catch {
      return false;
    }
  });

  // ---------- 1. SSRF 判定（真实实现） ----------
  keyManager.setAssertSafeUrlForTest(null);
  const unsafe = [
    'http://127.0.0.1/v1', 'http://10.1.2.3', 'http://172.16.0.1', 'http://172.31.255.255',
    'http://192.168.1.1', 'http://169.254.1.1', 'http://100.64.0.1', 'http://0.0.0.0',
    'http://localhost:8080', 'http://foo.localhost', 'http://[::1]/v1', 'http://[fd00::1]',
    'http://[fe80::1]', 'ftp://example.com', 'not-a-url', '',
  ];
  for (const u of unsafe) H.check('拒绝不安全地址 ' + (u || '(空)'), (await keyManager.assertSafeUrl(u)) === false);
  H.check('允许公网 IP', (await keyManager.assertSafeUrl('https://1.2.3.4/v1')) === true);
  H.check('允许 172.32 边界', (await keyManager.assertSafeUrl('http://172.32.0.1')) === true);
  H.check('允许 100.128 边界', (await keyManager.assertSafeUrl('http://100.128.0.1')) === true);
  H.check('超长 URL 拒绝', (await keyManager.assertSafeUrl('https://1.2.3.4/' + 'a'.repeat(2100))) === false);

  keyManager.setAssertSafeUrlForTest(async () => true);

  // ---------- 2. 创建校验 ----------
  const base = { user, slug: 'slug000001ab', baseUrl: UPSTREAM, originalKey: 'sk-abc', protocolFormat: 'openai', ttlHours: 24 };
  H.check('非法 user 400', (await errCode(keyManager.createKey(Object.assign({}, base, { user: {} })))) === 400);
  H.check('slug 太短 400', (await errCode(keyManager.createKey(Object.assign({}, base, { slug: 'abc' })))) === 400);
  H.check('baseUrl 含 | 400', (await errCode(keyManager.createKey(Object.assign({}, base, { baseUrl: 'https://a|b' })))) === 400);
  H.check('原始 key 为空 400', (await errCode(keyManager.createKey(Object.assign({}, base, { originalKey: '' })))) === 400);
  H.check('未知协议 400', (await errCode(keyManager.createKey(Object.assign({}, base, { protocolFormat: 'grpc' })))) === 400);
  H.check('ttl 0 -> 400', (await errCode(keyManager.createKey(Object.assign({}, base, { ttlHours: 0 })))) === 400);
  H.check('ttl 169 -> 400', (await errCode(keyManager.createKey(Object.assign({}, base, { ttlHours: 169 })))) === 400);
  H.check('user 建永久 403', (await errCode(keyManager.createKey(Object.assign({}, base, { ttlHours: undefined, ttl: 'forever' })))) === 403);
  H.check('非法限额 400', (await errCode(keyManager.createKey(Object.assign({}, base, { ipLimit: { rpm: -1 } })))) === 400);
  H.check('非法总额 400', (await errCode(keyManager.createKey(Object.assign({}, base, { totalLimit: { maxCost: 'x' } })))) === 400);
  H.check('非法调用次数 400', (await errCode(keyManager.createKey(Object.assign({}, base, { totalLimit: { maxRequests: -5 } })))) === 400);

  // ---------- 3. 创建成功与落盘形态 ----------
  const rec = await keyManager.createKey(base);
  H.check('创建成功返回记录', rec.id.indexOf('key-') === 0 && rec.expiresAt !== null);
  H.check('默认限额为正', rec.ipLimit.rpm > 0 && rec.ipLimit.tpm > 0 && rec.totalLimit.maxTokens > 0);
  const limited = await keyManager.createKey(Object.assign({}, base, {
    slug: 'limit000001ab',
    keyLimit: { rpm: 7, tpm: 8000 },
    ipLimit: { rpm: 3, tpm: 900 },
    totalLimit: { maxTokens: 1234, maxCost: 5 },
  }));
  H.check('创建时可直接配置整 Key 限流与总量额度',
    limited.keyLimit.rpm === 7 && limited.keyLimit.tpm === 8000 &&
    limited.ipLimit.rpm === 3 && limited.ipLimit.tpm === 900 &&
    limited.totalLimit.maxTokens === 1234 && limited.totalLimit.maxCost === 5);
  const reqKey = await keyManager.createKey(Object.assign({}, base, {
    slug: 'reqlimit01ab', totalLimit: { maxTokens: 0, maxCost: 0, maxRequests: 3 },
  }));
  H.check('totalLimit.maxRequests 可配置', reqKey.totalLimit.maxRequests === 3);
  H.check('maxRequests 缺省为 0（不限）', rec.totalLimit.maxRequests === 0);
  const fracKey = await keyManager.createKey(Object.assign({}, base, {
    slug: 'reqlfrac01ab', totalLimit: { maxTokens: 0, maxCost: 0, maxRequests: 2.9 },
  }));
  H.check('maxRequests 向下取整', fracKey.totalLimit.maxRequests === 2);
  H.check('记录无 slug 明文字段', rec.slug === undefined && typeof rec.slugHash === 'string');
  H.check('密文可解密回原文', cryptoUtil.decryptWithSlug('slug000001ab', rec.encKey) === 'sk-abc');
  H.check('baseUrl 亦为密文', cryptoUtil.decryptWithSlug('slug000001ab', rec.encBaseUrl) === UPSTREAM);
  const disk = H.readData('keys');
  const rawJson = JSON.stringify(disk);
  H.check('落盘无 slug/baseUrl/原始 key 明文', rawJson.indexOf('slug000001ab') === -1 &&
    rawJson.indexOf('1.2.3.4') === -1 && rawJson.indexOf('sk-abc') === -1);
  H.check('落盘只有 slugHash', /[0-9a-f]{64}/.test(disk[0].slugHash));

  H.check('同用户重复 slug 400', (await errCode(keyManager.createKey(base))) === 400);
  const other = { id: 'u-other001', username: 'other', role: 'user' };
  H.check('跨用户同 slug 允许', (await keyManager.createKey(Object.assign({}, base, { user: other }))).id.length > 5);

  const perm = await keyManager.createKey(Object.assign({}, base, { user: admin, slug: 'permanent01ab', ttlHours: undefined, ttl: 'forever' }));
  H.check('admin 永久 Key expiresAt=null', perm.expiresAt === null);
  H.check('落盘永久值为 null', H.readData('keys').find((k) => k.id === perm.id).expiresAt === null);

  // ---------- 4. 解析 ----------
  const hit = await keyManager.resolveKeyByPath('tester', 'slug000001ab');
  H.check('按 username+slug 解析命中', hit && hit.id === rec.id && hit.slug === 'slug000001ab');
  H.check('错误 slug 未命中', (await keyManager.resolveKeyByPath('tester', 'wrongslg01')) === null);
  H.check('错误用户未命中', (await keyManager.resolveKeyByPath('nobody', 'slug000001ab')) === null);
  H.check('永久 Key 可解析', (await keyManager.resolveKeyByPath('admin1', 'permanent01ab')) !== null);

  // 过期
  const expired = await keyManager.createKey(Object.assign({}, base, { slug: 'expiring001ab' }));
  const d1 = H.readData('keys');
  d1.find((k) => k.id === expired.id).expiresAt = new Date(Date.now() - 1000).toISOString();
  await store.write('keys', d1);
  keyManager.invalidateIndex();
  H.check('过期 Key 解析为 null', (await keyManager.resolveKeyByPath('tester', 'expiring001ab')) === null);
  // 恢复为未过期，避免干扰后面的清理用例
  const dr = H.readData('keys');
  dr.find((k) => k.id === expired.id).expiresAt = new Date(Date.now() + 3600e3).toISOString();
  await store.write('keys', dr);
  keyManager.invalidateIndex();

  // ---------- 5. 列表与计数 ----------
  const mine = await keyManager.listKeysByUser(user.id);
  H.check('按用户列出且新建在前', mine.length >= 2 && mine[0].createdAt >= mine[mine.length - 1].createdAt);
  const counts = await keyManager.countKeys();
  H.check('计数含 permanent 与总数', counts.permanent >= 1 && counts.total >= 4 && typeof counts.expired === 'number');
  H.check('getKeyById 命中/未命中', (await keyManager.getKeyById(rec.id)).id === rec.id && (await keyManager.getKeyById('nope')) === null);

  // ---------- 6. preview / reveal ----------
  H.check('preview 正确 slug', (await keyManager.previewSlug(user, rec.id, 'slug000001ab')).matches === true);
  H.check('preview 错误 slug', (await keyManager.previewSlug(user, rec.id, 'otherslug1')).matches === false);
  H.check('preview 他人 403', (await errCode(keyManager.previewSlug(other, rec.id, 'slug000001ab'))) === 403);
  H.check('preview 未知 id 404', (await errCode(keyManager.previewSlug(user, 'nope', 'slug000001ab'))) === 404);

  const revealed = await keyManager.revealKey({ user, keyId: rec.id, slug: 'slug000001ab' });
  H.check('reveal 返回 baseUrl 与地址', revealed.baseUrl === UPSTREAM && revealed.relayPath.indexOf('/u/tester/') === 0);
  H.check('reveal 错 slug 403', (await errCode(keyManager.revealKey({ user, keyId: rec.id, slug: 'badslug001' }))) === 403);
  H.check('reveal 他人 403', (await errCode(keyManager.revealKey({ user: other, keyId: rec.id, slug: 'slug000001ab' }))) === 403);

  // ---------- 7. 限额更新 ----------
  const upd = await keyManager.updateLimits({ user, keyId: rec.id, slug: 'slug000001ab', ipLimit: { rpm: 5, tpm: 50 }, note: 'hello' });
  H.check('更新限额生效', upd.ipLimit.rpm === 5 && upd.ipLimit.tpm === 50 && upd.note === 'hello');
  H.check('空更新 400', (await errCode(keyManager.updateLimits({ user, keyId: rec.id, slug: 'slug000001ab' }))) === 400);
  H.check('更新非法限额 400', (await errCode(keyManager.updateLimits({ user, keyId: rec.id, slug: 'slug000001ab', ipLimit: { rpm: 'x' } }))) === 400);

  // ---------- 8. 配额 ----------
  const q0 = keyManager.getQuotaState(await keyManager.getKeyById(rec.id));
  H.check('初始额度未用', q0.usedTokens === 0 && q0.blocked === null);
  stats.recordUsage({ keyId: rec.id, userId: user.id, model: 'm', tokensIn: 100, tokensOut: 100, cost: 5 });
  const q1 = keyManager.getQuotaState(await keyManager.getKeyById(rec.id));
  H.check('用量计入额度', q1.usedTokens === 200 && q1.usedCost === 5);

  const tiny = await keyManager.createKey(Object.assign({}, base, { slug: 'tinylimit01ab', totalLimit: { maxTokens: 10, maxCost: 0 } }));
  stats.recordUsage({ keyId: tiny.id, userId: user.id, model: 'm', tokensIn: 20, tokensOut: 0, cost: 0 });
  const qTiny = keyManager.getQuotaState(await keyManager.getKeyById(tiny.id));
  H.check('token 超额被标记', qTiny.blocked === 'total_token_limit_exceeded');
  const costKey = await keyManager.createKey(Object.assign({}, base, { slug: 'costlimit01ab', totalLimit: { maxTokens: 0, maxCost: 1 } }));
  stats.recordUsage({ keyId: costKey.id, userId: user.id, model: 'm', tokensIn: 1, tokensOut: 1, cost: 2 });
  H.check('金额超额被标记', keyManager.getQuotaState(await keyManager.getKeyById(costKey.id)).blocked === 'total_cost_limit_exceeded');

  // ---------- 9. 续期 ----------
  H.check('续期不再要求 slug', (await keyManager.refreshKey({ user, keyId: rec.id, ttlHours: 24 })).expiresAt !== null);
  H.check('续期未知 id 404', (await errCode(keyManager.refreshKey({ user, keyId: 'nope', slug: 'slug000001ab', ttlHours: 24 }))) === 404);
  H.check('续期非法 ttl 400', (await errCode(keyManager.refreshKey({ user, keyId: rec.id, slug: 'slug000001ab', ttlHours: 999 }))) === 400);
  const refreshed = await keyManager.refreshKey({ user, keyId: rec.id, slug: 'slug000001ab', ttlHours: 2 });
  const drift = Math.abs(Date.parse(refreshed.expiresAt) - (Date.now() + 2 * 3600e3));
  H.check('续期把到期设为约 2h 后', drift < 5000, drift + 'ms');
  H.check('续期更新 lastRefreshedAt', typeof refreshed.lastRefreshedAt === 'string');
  H.check('普通用户碰永久 Key 403', (await errCode(keyManager.refreshKey({ user, keyId: perm.id, slug: 'permanent01ab', ttlHours: 24 }))) === 403);
  const permDown = await keyManager.refreshKey({ user: admin, keyId: perm.id, slug: 'permanent01ab', ttlHours: 24 });
  H.check('admin 可把永久降为定时', permDown.expiresAt !== null);
  const permBack = await keyManager.refreshKey({ user: admin, keyId: perm.id, slug: 'permanent01ab', ttlHours: undefined, ttl: 'forever' });
  H.check('admin 可恢复永久', permBack.expiresAt === null);
  const capChk = await keyManager.refreshKey({ user, keyId: rec.id, slug: 'slug000001ab', ttlHours: 168 });
  H.check('续期封顶不超过 168h', Date.parse(capChk.expiresAt) - Date.now() <= 168 * 3600e3 + 5000);

  // ---------- 10. 定价 ----------
  H.check('定价非法 400', (await errCode(keyManager.setPricing({ user, keyId: rec.id, slug: 'slug000001ab', pricing: { m: { in: -1, out: 1 } } }))) === 400);
  const partialPricing = await keyManager.setPricing({ user, keyId: rec.id, slug: 'slug000001ab', pricing: { m: { in: 3 } } });
  H.check('缺字段按 0、缓存默认同输入价', partialPricing.modelPricing.m.out === 0 && partialPricing.modelPricing.m.cache === 3 && partialPricing.modelPricing.m.perRequest === 0);
  const priced = await keyManager.setPricing({ user, keyId: rec.id, slug: 'slug000001ab', pricing: { 'gpt-x': { in: 0.01, out: 0.02, cache: 0.003, perRequest: 0.004 } } });
  H.check('定价写入输入/输出/缓存/按次', priced.modelPricing['gpt-x'].out === 0.02 && priced.modelPricing['gpt-x'].cache === 0.003 && priced.modelPricing['gpt-x'].perRequest === 0.004);
  H.check('定价不再要求 slug', (await keyManager.setPricing({ user, keyId: rec.id, pricing: { m: { in: 1 } } })).modelPricing.m.in === 1);
  const cleared = await keyManager.setPricing({ user, keyId: rec.id, slug: 'slug000001ab', pricing: {} });
  H.check('空对象清空定价', Object.keys(cleared.modelPricing).length === 0);

  // ---------- 10b. 模型黑/白名单 ----------
  const policyKey = await keyManager.createKey(Object.assign({}, base, {
    slug: 'policy00001ab',
    modelPolicy: { mode: 'whitelist', models: ['model-a', 'model-a', 'model-b'] },
  }));
  H.check('创建时保存白名单并去重', policyKey.modelPolicy.mode === 'whitelist' && policyKey.modelPolicy.models.length === 2);
  H.check('白名单内模型放行', keyManager.modelBlockedByPolicy(policyKey, 'model-a') === false);
  H.check('白名单外模型拒绝', keyManager.modelBlockedByPolicy(policyKey, 'model-z') === true);
  H.check('带 models/ 前缀也能匹配', keyManager.modelBlockedByPolicy(policyKey, 'models/model-b') === false);
  H.check('无 model（如模型列表请求）放行', keyManager.modelBlockedByPolicy(policyKey, '') === false);

  const policyUpd = await keyManager.updateLimits({
    user, keyId: policyKey.id, slug: 'policy00001ab',
    modelPolicy: { mode: 'blacklist', models: ['blocked-model'] },
  });
  H.check('更新为黑名单生效', policyUpd.modelPolicy.mode === 'blacklist' && policyUpd.modelPolicy.models[0] === 'blocked-model');
  H.check('黑名单命中拒绝', keyManager.modelBlockedByPolicy(policyUpd, 'blocked-model') === true);
  H.check('黑名单未命中放行', keyManager.modelBlockedByPolicy(policyUpd, 'free-model') === false);
  H.check('默认策略为黑名单空表', (await keyManager.getKeyById(policyKey.id)).modelPolicy.mode === 'blacklist');
  H.check('空白名单全部拒绝', keyManager.modelBlockedByPolicy({ modelPolicy: { mode: 'whitelist', models: [] } }, 'x') === true);
  H.check('创建后可开启自动延期', (await keyManager.updateLimits({ user, keyId: policyKey.id, autoExtend: true })).autoExtend === true);
  H.check('自动延期可关闭', (await keyManager.updateLimits({ user, keyId: policyKey.id, autoExtend: false })).autoExtend === false);
  const autoKey = await keyManager.createKey(Object.assign({}, base, { slug: 'autokey0001ab', ttlHours: 1, autoExtend: true }));
  // 模拟「创建后已过 30 分钟」：Key 的配置有效期仍是 1h（expiresAt - lastRefreshedAt）
  const autoNow = Date.now();
  await store.write('keys', (await store.read('keys')).map((k) => (
    k && k.id === autoKey.id
      ? Object.assign({}, k, {
        expiresAt: new Date(autoNow + 30 * 60e3).toISOString(),
        lastRefreshedAt: new Date(autoNow - 30 * 60e3).toISOString(),
      })
      : k
  )));
  const autoRecord = await keyManager.getKeyById(autoKey.id);
  const autoBefore = Date.parse(autoRecord.expiresAt);
  await keyManager.touchAutoExtend(autoRecord);
  const autoAfter = Date.parse((await keyManager.getKeyById(autoKey.id)).expiresAt);
  const autoRemainH = (autoAfter - Date.now()) / 3600e3;
  H.check(
    '调用后自动延期到 Key 自己的 1h 有效期（不是 +24h，也不是累加）',
    autoAfter - autoBefore > 25 * 60e3 && autoRemainH > 0.95 && autoRemainH < 1.05,
    'delta=' + Math.round((autoAfter - autoBefore) / 1000) + 's remain=' + autoRemainH.toFixed(2) + 'h'
  );

  // 168h 的 Key 同样按自身有效期续期（证明不是固定 24h）
  const autoWeek = await keyManager.createKey(Object.assign({}, base, { slug: 'autokey0007cd', ttlHours: 168, autoExtend: true }));
  const weekNow = Date.now();
  await store.write('keys', (await store.read('keys')).map((k) => (
    k && k.id === autoWeek.id
      ? Object.assign({}, k, {
        expiresAt: new Date(weekNow + 60e3).toISOString(),
        lastRefreshedAt: new Date(weekNow - 168 * 3600e3 + 60e3).toISOString(),
      })
      : k
  )));
  const weekRecord = await keyManager.getKeyById(autoWeek.id);
  await keyManager.touchAutoExtend(weekRecord);
  const weekAfter = Date.parse((await keyManager.getKeyById(autoWeek.id)).expiresAt);
  const weekRemainH = (weekAfter - Date.now()) / 3600e3;
  H.check(
    '168h 的 Key 调用后续期到约 168 小时后',
    weekRemainH > 167.9 && weekRemainH < 168.1,
    'remain=' + weekRemainH.toFixed(2) + 'h'
  );
  H.check('非法策略模式 400', (await errCode(keyManager.updateLimits({
    user, keyId: policyKey.id, slug: 'policy00001ab', modelPolicy: { mode: 'nope', models: [] },
  }))) === 400);
  H.check('策略 models 非数组 400', (await errCode(keyManager.updateLimits({
    user, keyId: policyKey.id, slug: 'policy00001ab', modelPolicy: { mode: 'blacklist', models: 'x' },
  }))) === 400);

  // ---------- 10c. 重置累计用量 ----------
  const resetKey = await keyManager.createKey(Object.assign({}, base, {
    slug: 'resetkey001ab',
    totalLimit: { maxTokens: 100, maxCost: 0 },
  }));
  stats.recordUsage({ keyId: resetKey.id, userId: user.id, model: 'm', tokensIn: 80, tokensOut: 0, cost: 0 });
  const qBefore = keyManager.getQuotaState(await keyManager.getKeyById(resetKey.id));
  H.check('重置前累计 80 tokens', qBefore.usedTokens === 80);
  H.check('重置不再要求 slug', (await keyManager.resetUsage({ user, keyId: resetKey.id })).quota.usedTokens === 0);
  H.check('重置他人 Key 403', (await errCode(keyManager.resetUsage({ user: other, keyId: resetKey.id, slug: 'resetkey001ab' }))) === 403);
  const reset = await keyManager.resetUsage({ user, keyId: resetKey.id, slug: 'resetkey001ab' });
  H.check('重置后配额归零', reset.quota.usedTokens === 0 && reset.quota.usedCost === 0 && reset.quota.blocked === null);
  H.check('重置后生命周期统计归零', stats.getKeyLifetime(resetKey.id).tokens === 0);
  H.check('重置写入记录快照为零', (await keyManager.getKeyById(resetKey.id)).totalUsage.in === '0');
  stats.recordUsage({ keyId: resetKey.id, userId: user.id, model: 'm', tokensIn: 30, tokensOut: 0, cost: 0 });
  H.check('重置后可重新累计', keyManager.getQuotaState(await keyManager.getKeyById(resetKey.id)).usedTokens === 30);

  // ---------- 11. 模型同步（假上游） ----------
  const upstream = await H.fakeUpstream((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'gpt-a' }, { id: 'gpt-b' }] }));
      return;
    }
    if (req.url === '/v1beta/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'models/gem-a' }, { name: 'gem-b' }] }));
      return;
    }
    if (req.url === '/bad/v1/models') {
      res.writeHead(500);
      res.end('{}');
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });

  const syncKey = await keyManager.createKey({
    user, slug: 'synckey0001ab', baseUrl: upstream.url, originalKey: 'sk-sync',
    protocolFormat: 'openai', ttlHours: 24,
  });
  const models = await keyManager.syncModels({ user, keyId: syncKey.id, slug: 'synckey0001ab' });
  H.check('openai 同步模型解析 data[].id', JSON.stringify(models) === JSON.stringify(['gpt-a', 'gpt-b']));
  H.check('模型写入记录', (await keyManager.getKeyById(syncKey.id)).models.length === 2);
  H.check('同步错 slug 403', (await errCode(keyManager.syncModels({ user, keyId: syncKey.id, slug: 'badslug001' }))) === 403);

  const gemKey = await keyManager.createKey({
    user, slug: 'gemkey0001ab', baseUrl: upstream.url, originalKey: 'k', protocolFormat: 'gemini', ttlHours: 24,
  });
  const gemModels = await keyManager.syncModels({ user, keyId: gemKey.id, slug: 'gemkey0001ab' });
  H.check('gemini 同步去 models/ 前缀', JSON.stringify(gemModels) === JSON.stringify(['gem-a', 'gem-b']));

  // baseUrl 误带 /v1：同步模型时不应拼成 /v1/v1/models
  const dupBaseKey = await keyManager.createKey({
    user, slug: 'dupbase0001ab', baseUrl: upstream.url + '/v1', originalKey: 'k', protocolFormat: 'openai', ttlHours: 24,
  });
  const dupBaseModels = await keyManager.syncModels({ user, keyId: dupBaseKey.id, slug: 'dupbase0001ab' });
  H.check('base 带 /v1 时同步不重复版本前缀', JSON.stringify(dupBaseModels) === JSON.stringify(['gpt-a', 'gpt-b']), JSON.stringify(dupBaseModels));
  H.check('joinUpstreamUrl 去重同版本段', keyManager.joinUpstreamUrl('https://h/v1', '/v1/models') === 'https://h/v1/models');
  H.check('joinUpstreamUrl 保留路径前缀', keyManager.joinUpstreamUrl('https://h/api/v1', '/v1/models') === 'https://h/api/v1/models');
  H.check('joinUpstreamUrl 客户端显式版本覆盖节点版本', keyManager.joinUpstreamUrl('https://h/v1', '/v1beta/models') === 'https://h/v1beta/models');
  H.check('joinUpstreamUrl 节点 /v4 + 客户端 /v1 不叠加版本',
    keyManager.joinUpstreamUrl('https://h/v4', '/v1/chat/completions') === 'https://h/v1/chat/completions');
  H.check('detectUrlVersion 识别节点版本', keyManager.detectUrlVersion('https://h/v4') === 'v4' &&
    keyManager.detectUrlVersion('https://h/api/v1beta') === 'v1beta' && keyManager.detectUrlVersion('https://h') === '');
  H.check('joinUpstreamUrl 剥离完整端点后缀', keyManager.joinUpstreamUrl('https://h/v1/messages', '/v1/messages') === 'https://h/v1/messages' &&
    keyManager.joinUpstreamUrl('https://h/v1/messages?beta=true', '/v1/messages') === 'https://h/v1/messages' &&
    keyManager.joinUpstreamUrl('https://h/v1/chat/completions', '/v1/models') === 'https://h/v1/models');
  H.check('detectUrlVersion 识别完整端点里的版本', keyManager.detectUrlVersion('https://h/v4/messages') === 'v4' &&
    keyManager.detectUrlVersion('https://h/v1beta/models/g:generateContent') === 'v1beta');

  const anthKey = await keyManager.createKey({
    user, slug: 'anthkey0001ab', baseUrl: upstream.url, originalKey: 'k', protocolFormat: 'anthropic', ttlHours: 24,
  });
  H.check('anthropic 同步返回空清单（不联网）', (await keyManager.syncModels({ user, keyId: anthKey.id, slug: 'anthkey0001ab' })).length === 0);

  const badKey = await keyManager.createKey({
    user, slug: 'badkey00001ab', baseUrl: upstream.url + '/bad', originalKey: 'k', protocolFormat: 'openai', ttlHours: 24,
  });
  H.check('上游 500 -> 502 且不改 models', (await errCode(keyManager.syncModels({ user, keyId: badKey.id, slug: 'badkey00001ab' }))) === 502 &&
    (await keyManager.getKeyById(badKey.id)).models.length === 0);

  await upstream.close();

  // ---------- 12. 清理 ----------
  const d2 = H.readData('keys');
  const now = Date.now();
  // 造 4 类：user 过期、admin 过期、user 未过期、永久
  const mk = (owner, username, slug, expiresAt) => {
    const rec2 = {
      id: 'key-' + slug.slice(0, 12).padEnd(16, '0'),
      userId: owner === 'admin' ? admin.id : user.id,
      username: owner === 'admin' ? admin.username : user.username,
      slugHash: cryptoUtil.slugHash(slug),
      encKey: { salt: 'a'.repeat(32), iv: 'b'.repeat(24), ct: 'AA==', tag: 'AA==' },
      encBaseUrl: { salt: 'a'.repeat(32), iv: 'b'.repeat(24), ct: 'AA==', tag: 'AA==' },
      protocolFormat: 'openai',
      expiresAt,
      createdAt: new Date(now - 3600e3).toISOString(),
      lastRefreshedAt: new Date(now - 3600e3).toISOString(),
      ipLimit: { rpm: 60, tpm: 1000 }, keyLimit: { rpm: 60, tpm: 1000 }, totalLimit: { maxTokens: 0, maxCost: 0 },
      modelPricing: {}, models: [], note: '',
      totalUsage: { in: 0, out: 0, cache: 0, cost: 0, costKnown: true, requests: 0 },
    };
    d2.push(rec2);
    return rec2.id;
  };
  const expiredUser = mk('user', 'tester', 'expuser0001', new Date(now - 1000).toISOString());
  const expiredAdmin = mk('admin', 'admin1', 'expadmin001', new Date(now - 1000).toISOString());
  const liveUser = mk('user', 'tester', 'liveuser001', new Date(now + 3600e3).toISOString());
  const permanent = mk('user', 'tester', 'permanent02', null);
  await store.write('keys', d2);
  // users 表仍保留属主记录（其他路径也要用）
  await store.write('users', [
    { id: user.id, username: user.username, role: 'user', tokens: [] },
    { id: admin.id, username: admin.username, role: 'admin', tokens: [] },
  ]);
  keyManager.invalidateIndex();

  // 过期清理只删 Key 记录，历史用量必须留在 k:<id> scope
  stats.recordUsage({ keyId: expiredUser, userId: user.id, model: 'm', tokensIn: 7, tokensOut: 3, tokensCache: 1 });
  const removed = await keyManager.cleanupExpired();
  H.check('清理所有过期临时 Key', removed === 2);
  const expiredStats = stats.getKeyStats(expiredUser, 'all');
  H.check('过期 Key 的历史用量保留', expiredStats.totals.in === 7 && expiredStats.totals.out === 3 &&
    expiredStats.totals.cache === 1 && expiredStats.totals.requests >= 1, JSON.stringify(expiredStats.totals));
  const afterCleanup = H.readData('keys').map((k) => k.id);
  H.check('过期 user Key 已删', afterCleanup.indexOf(expiredUser) === -1);
  H.check('过期 admin Key 也已删', afterCleanup.indexOf(expiredAdmin) === -1);
  H.check('保留未过期 / 永久', afterCleanup.indexOf(liveUser) !== -1 && afterCleanup.indexOf(permanent) !== -1);
  H.check('清理幂等', (await keyManager.cleanupExpired()) === 0);

  // ---------- 13. 降级 ----------
  const downgraded = await keyManager.downgradePermanentKeysOfUser(user.id, 168);
  H.check('降级永久 Key 计数', downgraded >= 1);
  const permAfter = await keyManager.getKeyById(permanent);
  H.check('降级后为 ≤168h', permAfter.expiresAt !== null && Date.parse(permAfter.expiresAt) - Date.now() <= 168 * 3600e3 + 5000);
  H.check('降级非法入参回退 168h', (await keyManager.downgradePermanentKeysOfUser(user.id, 'x')) === 0);
  H.check('降级未知用户 0', (await keyManager.downgradePermanentKeysOfUser('nope', 24)) === 0);

  // ---------- 14. 删除与清除 ----------
  H.check('删除他人 Key 403', (await errCode(keyManager.deleteKey(other, rec.id))) === 403);
  H.check('删除未知 Key 404', (await errCode(keyManager.deleteKey(user, 'nope'))) === 404);
  const beforeDel = stats.getKeyStats(rec.id, 'all').totals;
  stats.recordUsage({ keyId: rec.id, userId: user.id, model: 'm', tokensIn: 11, tokensOut: 4 });
  const del = await keyManager.deleteKey(user, rec.id);
  H.check('删除成功且列表移除', del.removed === 1 && (await keyManager.getKeyById(rec.id)) === null);
  const keptStats = stats.getKeyStats(rec.id, 'all').totals;
  H.check('删除 Key 后历史用量保留', keptStats.in === beforeDel.in + 11 && keptStats.out === beforeDel.out + 4 &&
    keptStats.requests === beforeDel.requests + 1, JSON.stringify(keptStats));
  H.check('删除 Key 后平台/用户累计不受影响', stats.getPlatformStats('all').totals.in >= 11 &&
    stats.getUserStats(user.id, 'all').totals.in >= 11);
  const purged = await keyManager.purgeUserKeys(user.id);
  H.check('按属主清除返回条数', purged >= 1);
  H.check('清除后该用户无 Key', (await keyManager.listKeysByUser(user.id)).length === 0);
  H.check('清除幂等', (await keyManager.purgeUserKeys(user.id)) === 0);
  // ---------- 15. 定期重置额度 ----------
  H.check('非法重置方式 400', (await errCode(keyManager.createKey(Object.assign({}, base, { slug: 'resetbad001', resetPolicy: { mode: 'weekly' } })))) === 400);
  H.check('非法小时数 400', (await errCode(keyManager.createKey(Object.assign({}, base, { slug: 'resetbad002', resetPolicy: { mode: 'interval', hours: 0 } })))) === 400);
  H.check('非法时刻 400', (await errCode(keyManager.createKey(Object.assign({}, base, { slug: 'resetbad003', resetPolicy: { mode: 'daily', atMinute: 1500 } })))) === 400);

  const daily = await keyManager.createKey(Object.assign({}, base, {
    slug: 'resetdaily01', resetPolicy: { mode: 'daily', atMinute: 12 * 60 }, totalLimit: { maxTokens: 0, maxCost: 0 },
  }));
  H.check('创建时落盘 daily 策略', daily.resetPolicy.mode === 'daily' && daily.resetPolicy.atMinute === 720 &&
    typeof daily.resetPolicy.lastResetAt === 'string');
  H.check('缺省为不重置', rec.resetPolicy.mode === 'none');

  const interval = await keyManager.createKey(Object.assign({}, base, {
    slug: 'resetint0001', resetPolicy: { mode: 'interval', hours: 2 }, totalLimit: { maxTokens: 0, maxCost: 0 },
  }));
  stats.recordUsage({ keyId: interval.id, userId: user.id, model: 'm', tokensIn: 50, tokensOut: 20 });
  const t0 = Date.parse(interval.resetPolicy.lastResetAt);
  // 下面两条断言只关心 interval 的 Key：先把 daily 的 lastResetAt 挪到未来，否则「每天 12:00」
  // 的策略在 10:00–12:00 之间跑测试时也会在 t0+2h 到期，计数就从 1 变成 2（与本次改动无关的时钟脆性）。
  const parked = (H.readData('keys') || []).map((k) => (
    k && k.id === daily.id
      ? Object.assign({}, k, {
        resetPolicy: Object.assign({}, k.resetPolicy, {
          lastResetAt: new Date(t0 + 24 * 3600 * 1000).toISOString(),
        }),
      })
      : k
  ));
  await store.write('keys', parked);
  keyManager.invalidateIndex();
  H.check('未到期不重置', (await keyManager.applyScheduledResets(t0 + 3600 * 1000)) === 0);
  H.check('满 2 小时重置一次', (await keyManager.applyScheduledResets(t0 + 2 * 3600 * 1000)) === 1);
  const afterInt = await keyManager.getKeyById(interval.id);
  H.check('重置后累计用量清零', stats.getKeyStats(interval.id, 'all').totals.in === 0 &&
    Number(afterInt.totalUsage.in) === 0 && Number(afterInt.totalUsage.requests) === 0);
  H.check('重置时间推进后不重复', (await keyManager.applyScheduledResets(t0 + 2 * 3600 * 1000)) === 0 &&
    Date.parse(afterInt.resetPolicy.lastResetAt) === t0 + 2 * 3600 * 1000);

  // 把 daily 的 lastResetAt 改成昨天，模拟跨天；到点才重置
  store.writeSync && null;
  const allKeys = (H.readData('keys') || []).map((k) => (
    k && k.id === daily.id
      ? Object.assign({}, k, { resetPolicy: Object.assign({}, k.resetPolicy, { lastResetAt: '2026-03-04T12:00:00.000Z' }) })
      : k
  ));
  await store.write('keys', allKeys);
  keyManager.invalidateIndex();
  H.check('当天时刻未到不重置', (await keyManager.applyScheduledResets(Date.parse('2026-03-05T11:59:00'))) === 0);
  H.check('到点重置一次', (await keyManager.applyScheduledResets(Date.parse('2026-03-05T12:00:30'))) === 1);
  H.check('同一天不重复重置', (await keyManager.applyScheduledResets(Date.parse('2026-03-05T18:00:00'))) === 0);

  const switched = await keyManager.updateLimits({ user, keyId: daily.id, resetPolicy: { mode: 'interval', hours: 6 } });
  // ---------- 16. 额度用尽自动销毁 ----------
  const doomed = await keyManager.createKey(Object.assign({}, base, {
    slug: 'autodelete01', autoDeleteOnExhaust: true, totalLimit: { maxTokens: 0, maxCost: 0, maxRequests: 1 },
  }));
  H.check('创建时落盘 autoDeleteOnExhaust', doomed.autoDeleteOnExhaust === true);
  H.check('缺省为不自动销毁', rec.autoDeleteOnExhaust === false);
  const toggled = await keyManager.updateLimits({ user, keyId: doomed.id, autoDeleteOnExhaust: false });
  H.check('可关闭自动销毁', toggled.autoDeleteOnExhaust === false);
  const again = await keyManager.updateLimits({ user, keyId: doomed.id, autoDeleteOnExhaust: true });
  H.check('可重新开启自动销毁', again.autoDeleteOnExhaust === true);
  H.check('destroyKey 删除成功', (await keyManager.destroyKey(doomed.id, 'test')).removed === 1);
  H.check('destroyKey 幂等', (await keyManager.destroyKey(doomed.id, 'test')).removed === 0);
  H.check('destroyKey 后 Key 不存在', (await keyManager.getKeyById(doomed.id)) === null);
  H.check('后续可改重置策略', switched.resetPolicy.mode === 'interval' && switched.resetPolicy.hours === 6 &&
    switched.resetPolicy.atMinute === null);
  const offPolicy = await keyManager.updateLimits({ user, keyId: daily.id, resetPolicy: { mode: 'none' } });
  H.check('可关闭自动重置', offPolicy.resetPolicy.mode === 'none');

  H.summary('keys');
}

main().catch((err) => {
  console.error('FATAL', err && (err.stack || err.message));
  process.exit(1);
});
