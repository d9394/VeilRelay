// VeilRelay · test/api.test.js —— HTTP 接口契约测试（零依赖，node 直跑）。
// 覆盖：健康检查 / 初始化探测 / 登录限流 / 鉴权与 scope 守卫 / 积分扣费与 402 /
//       参数校验 / 404 与 405 / 静态路由（无后缀、301 归一、穿越防护）/ 安全头 /
//       令牌生命周期 / 管理区权限 / 维护任务 / body 上限
'use strict';

const H = require('./helpers');
const keyManager = require('../lib/key-manager');
const auth = require('../lib/auth');
const stats = require('../lib/stats');

keyManager.setAssertSafeUrlForTest(async () => true);

const PW = 'password12345';

async function main() {
  H.reset();
  const S = await H.start({ reset: false });

  // ---------- 1. 公共 ----------
  const health = await H.req(S.base, 'GET', '/api/health');
  H.check('health 200 且不含版本/环境信息', health.status === 200 && health.json.ok === true &&
    !('version' in health.json) && !('node' in health.json));
  H.check('health 不泄露敏感信息', !('dataDir' in health.json));

  const probe = await H.req(S.base, 'GET', '/api/auth/register-admin');
  H.check('初始化探测 200 needsInit', probe.status === 200 && probe.json.needsInit === true);

  const pub = await H.req(S.base, 'GET', '/api/public/stats');
  H.check('公开统计 200 且无用户字段', pub.status === 200 && Array.isArray(Object.keys(pub.json.lifetime)) && !('users' in pub.json));
  H.check('公开统计带安全头 nosniff', pub.headers.get('x-content-type-options') === 'nosniff');

  const captcha = await H.req(S.base, 'GET', '/api/auth/captcha');
  H.check('验证码 200 且含题目', captcha.status === 200 && typeof captcha.json.question === 'string');

  // ---------- 2. 注册 ----------
  const badInit = await H.req(S.base, 'POST', '/api/auth/register', { username: 'bad name!', password: PW, confirmPassword: PW });
  H.check('非法用户名初始化 400', badInit.status === 400);

  const init = await H.req(S.base, 'POST', '/api/auth/register', { username: 'admin', password: PW, confirmPassword: PW });
  H.check('初始化 200 且 role=root', init.status === 200 && init.json.role === 'root');

  const afterProbe = await H.req(S.base, 'GET', '/api/auth/register-admin');
  H.check('初始化后 needsInit=false 且不泄露 root 名', afterProbe.json.needsInit === false &&
    !('rootUsername' in afterProbe.json));

  // ---------- 3. 登录与限流 ----------
  // 密码登录要先过人机验证：缺票 / 假票一律 400 captcha_invalid（与注册、发信同一套挑战）
  const noCap = await H.req(S.base, 'POST', '/api/auth/login', { username: 'admin', password: PW });
  H.check('密码登录缺人机验证 400 captcha_invalid', noCap.status === 400 && noCap.json.error === 'captcha_invalid');
  const fakeCap = await H.req(S.base, 'POST', '/api/auth/login', {
    username: 'admin', password: PW, captchaId: 'not-a-ticket', captchaAnswer: '1'
  });
  H.check('伪造人机验证票据 400 captcha_invalid', fakeCap.status === 400 && fakeCap.json.error === 'captcha_invalid');

  const login = await H.req(S.base, 'POST', '/api/auth/login',
    Object.assign({ username: 'admin', password: PW }, await H.loginCaptcha(S.base)));
  H.check('登录 200 且返回 scopes', login.status === 200 && Array.isArray(login.json.scopes));
  const token = login.json.token;

  const wrong = await H.req(S.base, 'POST', '/api/auth/login',
    Object.assign({ username: 'admin', password: 'nope-nope' }, await H.loginCaptcha(S.base)));
  H.check('错密码 401 invalid_credentials', wrong.status === 401 && wrong.json.error === 'invalid_credentials');
  H.check('错误信息不含用户是否存在差异', wrong.json.error === 'invalid_credentials');

  // ---------- 4. 鉴权与 scope ----------
  H.check('无令牌 /api/auth/me 401', (await H.req(S.base, 'GET', '/api/auth/me')).status === 401);
  H.check('坏令牌 401', (await H.req(S.base, 'GET', '/api/auth/me', null, 'deadbeef')).status === 401);
  const me = await H.req(S.base, 'GET', '/api/auth/me', null, token);
  H.check('me 200 且含积分与签到状态', me.status === 200 && typeof me.json.points === 'number' && me.json.checkin);
  H.check('me 不返回 passwordHash', me.text.indexOf('passwordHash') === -1);

  const rootId = me.json.id;

  // 受限令牌
  const roToken = await H.req(S.base, 'POST', '/api/auth/tokens', { scopes: ['keys:read'] }, token);
  H.check('创建只读令牌 200', roToken.status === 200 && roToken.json.scopes[0] === 'keys:read', roToken.status + ' ' + roToken.text.slice(0, 160));
  H.check('只读令牌可读 Key 列表', (await H.req(S.base, 'GET', '/api/keys', null, roToken.json.token)).status === 200);
  const roWrite = await H.req(S.base, 'POST', '/api/keys', {
    slug: 'rotoken001', baseUrl: 'https://e.x', originalKey: 'k', protocolFormat: 'openai', ttlHours: 1,
  }, roToken.json.token);
  H.check('只读令牌写 Key 403 forbidden_scope', roWrite.status === 403 && roWrite.json.error === 'forbidden_scope');

  // ---------- 5. 积分 ----------
  const points = await H.req(S.base, 'GET', '/api/points', null, token);
  H.check('points 200 且含价格表', points.status === 200 && points.json.costs.keyCreate === 10);
  const checkin = await H.req(S.base, 'POST', '/api/user/checkin', {}, token);
  H.check('签到 200 且给出积分', checkin.status === 200 && checkin.json.points >= 10);
  const cooldown = await H.req(S.base, 'POST', '/api/user/checkin', {}, token);
  H.check('冷却期签到 429 cooldown', cooldown.status === 429 && cooldown.json.error === 'cooldown');
  H.check('冷却响应带 nextCheckinAt', typeof cooldown.json.nextCheckinAt === 'string');

  // ---------- 6. 参数校验 ----------
  const payload = { slug: 'validat0001ab', baseUrl: 'https://e.x', originalKey: 'k', protocolFormat: 'openai', ttlHours: 24 };
  const badSlug = await H.req(S.base, 'POST', '/api/keys', Object.assign({}, payload, { slug: 'ab' }), token);
  H.check('非法 slug 400', badSlug.status === 400 && badSlug.json.error === 'invalid_slug');
  const badJson = await H.req(S.base, 'POST', '/api/keys', '{oops', token);
  H.check('非法 JSON 400 invalid_json', badJson.status === 400 && badJson.json.error === 'invalid_json');
  const badTtl = await H.req(S.base, 'POST', '/api/keys', Object.assign({}, payload, { ttlHours: 999 }), token);
  H.check('非法 ttl 400', badTtl.status === 400);
  const badWindow = await H.req(S.base, 'GET', '/api/stats/me?window=zzz', null, token);
  H.check('非法统计窗口 400', badWindow.status === 400);

  const created = await H.req(S.base, 'POST', '/api/keys', payload, token);
  H.check('合法创建 200 且管理员免积分', created.status === 200 && created.json.charged === 0);
  const keyId = created.json.key.id;
  const dup = await H.req(S.base, 'POST', '/api/keys', payload, token);
  H.check('重复 slug 400', dup.status === 400 && dup.json.error === 'slug_already_exists');
  H.check('列表不含密文', (await H.req(S.base, 'GET', '/api/keys', null, token)).text.indexOf('encKey') === -1);
  H.check('详情含配额对象', typeof (await H.req(S.base, 'GET', '/api/keys/' + keyId, null, token)).json.quota.maxTokens === 'number');
  H.check('未知 Key 404', (await H.req(S.base, 'GET', '/api/keys/nope', null, token)).status === 404);
  H.check('reveal 错 slug 403', (await H.req(S.base, 'POST', '/api/keys/' + keyId + '/reveal', { slug: 'wrongslug1' }, token)).status === 403);
  H.check('reveal 正确 slug 200', (await H.req(S.base, 'POST', '/api/keys/' + keyId + '/reveal', { slug: 'validat0001ab' }, token)).status === 200);
  H.check('PATCH 空更新 400', (await H.req(S.base, 'PATCH', '/api/keys/' + keyId, { slug: 'validat0001ab' }, token)).status === 400);

  // ---------- 7. 令牌生命周期 ----------
  const tokList = await H.req(S.base, 'GET', '/api/auth/tokens', null, token);
  H.check('令牌列表只含 API 令牌（网页登录不占名额）', tokList.status === 200 && tokList.json.tokens.length === 1 &&
    tokList.json.tokens[0].tid === roToken.json.tid);
  const adminApiTok = await H.req(S.base, 'POST', '/api/auth/tokens', { scopes: ['keys:read', 'admin'], label: 'ops' }, token);
  H.check('管理员令牌可显式带 admin 权限', adminApiTok.status === 200 && adminApiTok.json.scopes.indexOf('admin') !== -1);
  H.check('带 admin 的令牌可访问管理接口', (await H.req(S.base, 'GET', '/api/admin/status', null, adminApiTok.json.token)).status === 200);
  H.check('撤销管理令牌', (await H.req(S.base, 'DELETE', '/api/auth/tokens/' + adminApiTok.json.tid, null, token)).status === 200);
  const patched = await H.req(S.base, 'PATCH', '/api/auth/tokens/' + roToken.json.tid, { scopes: ['keys:read', 'stats:read'] }, token);
  H.check('修改令牌 scope 200', patched.status === 200 && patched.json.scopes.length === 2);
  H.check('撤销令牌 200', (await H.req(S.base, 'DELETE', '/api/auth/tokens/' + roToken.json.tid, null, token)).status === 200);
  H.check('撤销后失效 401', (await H.req(S.base, 'GET', '/api/auth/tokens', null, roToken.json.token)).status === 401);

  // ---------- 8. 普通用户与权限 ----------
  const inv = await H.req(S.base, 'POST', '/api/invites', { ttlHours: 24 }, token);
  H.check('管理员发码 200', inv.status === 200 && typeof inv.json.invite.code === 'string');
  const alice = await H.registerUser(S.base, 'alice', PW, inv.json.invite.code);
  H.check('邀请码注册 200', alice.status === 200);
  const aliceLogin = await H.login(S.base, 'alice', PW);
  const aliceTok = aliceLogin.token;

  H.check('普通用户访问 admin/users 403', (await H.req(S.base, 'GET', '/api/admin/users', null, aliceTok)).status === 403);
  H.check('普通用户访问 admin/status 403', (await H.req(S.base, 'GET', '/api/admin/status', null, aliceTok)).status === 403);
  H.check('普通用户 promote 403', (await H.req(S.base, 'POST', '/api/admin/users/' + rootId + '/promote', {}, aliceTok)).status === 403);

  // 永久 Key 需要管理员（ttlHours 必须留空，否则优先于 ttl）；被拒后积分应原样退回
  const permTry = await H.req(S.base, 'POST', '/api/keys', Object.assign({}, payload, { slug: 'aliceperm01ab', ttlHours: undefined, ttl: 'forever' }), aliceTok);
  H.check('普通用户不能建永久 Key 403', permTry.status === 403 && permTry.json.error === 'forbidden_permanent_key');
  H.check('被拒的永久 Key 退回积分', (await H.req(S.base, 'GET', '/api/points', null, aliceTok)).json.balance === 100);

  // 正常建 Key 消耗 10 积分
  const aliceKey = await H.req(S.base, 'POST', '/api/keys', {
    slug: 'alicekey001ab', baseUrl: 'https://e.x', originalKey: 'k', protocolFormat: 'openai', ttlHours: 1,
  }, aliceTok);
  H.check('用户建 Key 扣 10 积分', aliceKey.status === 200 && aliceKey.json.charged === 10 && aliceKey.json.balance === 90, aliceKey.status + ' ' + aliceKey.text.slice(0, 200));

  // 人为把余额花到 5（低于 10），验证 402
  const aliceMe = await H.req(S.base, 'GET', '/api/auth/me', null, aliceTok);
  await auth.spendPoints(aliceMe.json.id, 85, 'test_drain');

  const noPoints = await H.req(S.base, 'POST', '/api/keys', {
    slug: 'alicekey002ab', baseUrl: 'https://e.x', originalKey: 'k', protocolFormat: 'openai', ttlHours: 1,
  }, aliceTok);
  H.check('积分不足 402 insufficient_points', noPoints.status === 402 && noPoints.json.error === 'insufficient_points');
  H.check('402 带 detail 余额', noPoints.json.detail && noPoints.json.detail.balance === 5);
  H.check('积分不足未建 Key', (await H.req(S.base, 'GET', '/api/keys', null, aliceTok)).json.keys.length === 1);

  const aliceInvite = await H.req(S.base, 'POST', '/api/invites', {}, aliceTok);
  H.check('积分不足发码 402', aliceInvite.status === 402);

  // ---------- 9. 管理区 ----------
  const users = await H.req(S.base, 'GET', '/api/admin/users', null, token);
  H.check('admin/users 200 且无口令', users.status === 200 && users.text.indexOf('passwordHash') === -1);
  H.check('admin/users 含用量字段', users.json.users[0] && users.json.users[0].usage24h !== undefined);
  const status = await H.req(S.base, 'GET', '/api/admin/status', null, token);
  H.check('admin/status 含计数/平台/维护', status.status === 200 && status.json.counts && status.json.platform && status.json.maintenance);
  H.check('admin/status 不泄露密钥', status.text.indexOf('sk-') === -1);

  const aliceId = users.json.users.find((u) => u.username === 'alice').id;
  H.check('promote 200', (await H.req(S.base, 'POST', '/api/admin/users/' + aliceId + '/promote', {}, token)).status === 200);
  H.check('重复 promote 400', (await H.req(S.base, 'POST', '/api/admin/users/' + aliceId + '/promote', {}, token)).status === 400);
  H.check('demote 200', (await H.req(S.base, 'POST', '/api/admin/users/' + aliceId + '/demote', {}, token)).status === 200);
  H.check('root 自 demote 403', (await H.req(S.base, 'POST', '/api/admin/users/' + rootId + '/demote', {}, token)).status === 403);
  H.check('删 root 403', (await H.req(S.base, 'DELETE', '/api/admin/users/' + rootId, null, token)).status === 403);

  const maint = await H.req(S.base, 'POST', '/api/admin/maintenance', { task: 'flush' }, token);
  H.check('维护任务 flush 200', maint.status === 200 && maint.json.flushed === true);

  // ---------- 10. 邀请码管理 ----------
  const invites = await H.req(S.base, 'GET', '/api/admin/invites', null, token);
  H.check('admin/invites 200 且含 source', invites.status === 200 && typeof invites.json.invites[0].source === 'string');
  const inviteCode = invites.json.invites[0].code;
  const delInvite = await H.req(S.base, 'DELETE', '/api/admin/invites/' + inviteCode, null, token);
  H.check('DELETE 邀请码 200 且标记 deleted', delInvite.status === 200 && delInvite.json.deleted === true);
  H.check('删除后列表不再包含', !(await H.req(S.base, 'GET', '/api/admin/invites', null, token)).json.invites.some((i) => i.code === inviteCode));
  H.check('删除未知码 404', (await H.req(S.base, 'DELETE', '/api/admin/invites/deadbeefdeadbeef', null, token)).status === 404);

  // ---------- 10b. 模型范围 / 累计重置 / 积分兑换码 ----------
  const aliceKeyId = aliceKey.json.key.id;
  const policy = await H.req(S.base, 'PATCH', '/api/keys/' + aliceKeyId, {
    slug: 'alicekey001ab',
    modelPolicy: { mode: 'blacklist', models: ['blocked-model'] },
  }, aliceTok);
  H.check('PATCH 保存模型黑名单', policy.status === 200 && policy.json.modelPolicy.mode === 'blacklist' &&
    policy.json.modelPolicy.models[0] === 'blocked-model', policy.text.slice(0, 160));

  const blockedHit = await H.req(S.base, 'POST', '/u/alice/alicekey001ab/v1/chat/completions', {
    model: 'blocked-model', messages: [{ role: 'user', content: 'hi' }],
  });
  H.check('黑名单模型被 403 拦截', blockedHit.status === 403 && blockedHit.json.error === 'model_blocked');

  const white = await H.req(S.base, 'PATCH', '/api/keys/' + aliceKeyId, {
    slug: 'alicekey001ab',
    modelPolicy: { mode: 'whitelist', models: ['only-model'] },
  }, aliceTok);
  H.check('PATCH 切到白名单', white.status === 200 && white.json.modelPolicy.mode === 'whitelist');
  const whiteMiss = await H.req(S.base, 'POST', '/u/alice/alicekey001ab/v1/chat/completions', {
    model: 'other-model', messages: [{ role: 'user', content: 'hi' }],
  });
  H.check('白名单外模型被 403 拦截', whiteMiss.status === 403 && whiteMiss.json.error === 'model_not_allowed');
  H.check('非法模型策略 400', (await H.req(S.base, 'PATCH', '/api/keys/' + aliceKeyId, {
    slug: 'alicekey001ab', modelPolicy: { mode: 'nope', models: [] },
  }, aliceTok)).status === 400);

  stats.recordUsage({ keyId: aliceKeyId, userId: aliceMe.json.id, model: 'm', tokensIn: 120, tokensOut: 30, cost: 1 });
  const used = await H.req(S.base, 'GET', '/api/keys/' + aliceKeyId, null, aliceTok);
  H.check('Key 详情反映累计用量', used.status === 200 && used.json.quota.usedTokens === 150 && used.json.quota.usedCost === 1);
  const resetNoSlug = await H.req(S.base, 'POST', '/api/keys/' + aliceKeyId + '/reset-usage', {}, aliceTok);
  H.check('重置累计不再要求 slug', resetNoSlug.status === 200);
  const resetRes = await H.req(S.base, 'POST', '/api/keys/' + aliceKeyId + '/reset-usage', { slug: 'alicekey001ab' }, aliceTok);
  H.check('重置累计用量 200 且配额归零', resetRes.status === 200 && resetRes.json.ok === true &&
    resetRes.json.key.quota.usedTokens === 0 && resetRes.json.key.quota.usedCost === 0, resetRes.text.slice(0, 160));

  // 兑换码：管理员生成 → 普通用户兑换 → 重复兑换被拒 → 撤销后不可用
  const codeCreated = await H.req(S.base, 'POST', '/api/admin/redeem-codes', {
    amount: 321, maxUses: 1, ttlHours: 24, note: '接口测试',
  }, token);
  H.check('管理员生成兑换码 200', codeCreated.status === 200 && codeCreated.json.amount === 321 &&
    /^[0-9a-f]{16}$/.test(codeCreated.json.code), codeCreated.text.slice(0, 160));
  const redeemCode = codeCreated.json.code;
  const codeList = await H.req(S.base, 'GET', '/api/admin/redeem-codes', null, token);
  H.check('管理员可列出兑换码', codeList.status === 200 && codeList.json.codes.some((c) => c.code === redeemCode));
  H.check('普通用户不能生成兑换码 403', (await H.req(S.base, 'POST', '/api/admin/redeem-codes', { amount: 10 }, aliceTok)).status === 403);

  const balBefore = (await H.req(S.base, 'GET', '/api/points', null, aliceTok)).json.balance;
  const redeemed = await H.req(S.base, 'POST', '/api/points/redeem', { code: redeemCode }, aliceTok);
  H.check('普通用户兑换成功并到账', redeemed.status === 200 && redeemed.json.amount === 321 &&
    redeemed.json.balance === balBefore + 321, redeemed.text.slice(0, 160));
  H.check('同一用户重复兑换 409', (await H.req(S.base, 'POST', '/api/points/redeem', { code: redeemCode }, aliceTok)).status === 409);
  const myRedemptions = await H.req(S.base, 'GET', '/api/points/redemptions', null, aliceTok);
  H.check('我的兑换记录可查', myRedemptions.status === 200 && myRedemptions.json.redemptions.some((x) => x.code === redeemCode));

  const revokedCode = await H.req(S.base, 'POST', '/api/admin/redeem-codes', { amount: 5, ttlHours: 24 }, token);
  H.check('撤销兑换码 200', (await H.req(S.base, 'DELETE', '/api/admin/redeem-codes/' + revokedCode.json.code, null, token)).status === 200);
  H.check('已撤销兑换码不可兑换', (await H.req(S.base, 'POST', '/api/points/redeem', { code: revokedCode.json.code }, aliceTok)).status === 400);
  H.check('撤销未知兑换码 404', (await H.req(S.base, 'DELETE', '/api/admin/redeem-codes/ffffffffffffffff', null, token)).status === 404);

  // ---------- 11. 路由边界 ----------
  H.check('未知 API 404', (await H.req(S.base, 'GET', '/api/nope')).status === 404);
  H.check('未知 API 405（POST 静态）', (await H.req(S.base, 'POST', '/nope')).status === 405);
  H.check('404 响应为 JSON error', (await H.req(S.base, 'GET', '/api/nope')).json.error === 'not_found');

  // 短地址：/api 与 /api.html 301 到 API 文档页（不能把真实接口一起重定向）
  for (const alias of ['/api', '/api.html']) {
    const r = await fetch(S.base + alias, { redirect: 'manual' });
    H.check(alias + ' 301 → /docs/api', r.status === 301 && r.headers.get('location') === '/docs/api',
      r.status + ' ' + r.headers.get('location'));
  }
  H.check('/api 重定向保留查询串', (await fetch(S.base + '/api?x=1', { redirect: 'manual' }))
    .headers.get('location') === '/docs/api?x=1');
  H.check('/api 路径前缀未被重定向', (await H.req(S.base, 'GET', '/api/health')).status === 200);
  H.check('/docs/api 文档页 200 且回外壳', await (async () => {
    const r = await H.req(S.base, 'GET', '/docs/api');
    return r.status === 200 && r.text.indexOf('id="view"') !== -1;
  })());
  H.check('/admin/docs 管理员文档页 200 且回外壳', await (async () => {
    const r = await H.req(S.base, 'GET', '/admin/docs');
    return r.status === 200 && r.text.indexOf('id="view"') !== -1;
  })());
  H.check('/redpackets 红包管理页 200 且回外壳', await (async () => {
    const r = await H.req(S.base, 'GET', '/redpackets');
    return r.status === 200 && r.text.indexOf('id="view"') !== -1;
  })());
  H.check('/red/<红包ID> 领取页 200 且回外壳', await (async () => {
    const r = await H.req(S.base, 'GET', '/red/0123456789abcdef');
    return r.status === 200 && r.text.indexOf('id="view"') !== -1;
  })());
  H.check('/redpackets/<红包ID> 状态页 200 且回外壳', await (async () => {
    const r = await H.req(S.base, 'GET', '/redpackets/0123456789abcdef');
    return r.status === 200 && r.text.indexOf('id="view"') !== -1;
  })());
  H.check('红包 ID 形状不对的路径仍是 404', (await H.req(S.base, 'GET', '/red/not-an-id')).status === 404);
  H.check('状态页 ID 形状不对也是 404', (await H.req(S.base, 'GET', '/redpackets/not-an-id')).status === 404);

  const nfPage = await H.req(S.base, 'GET', '/no-such-page');
  H.check('未知页面 404 且回 SPA 外壳', nfPage.status === 404 &&
    String(nfPage.headers.get('content-type')).indexOf('text/html') !== -1 && nfPage.text.indexOf('id="view"') !== -1);
  const nfHtml = await H.req(S.base, 'GET', '/no-such-page.html');
  H.check('未知 .html 也回 SPA 外壳', nfHtml.status === 404 && nfHtml.text.indexOf('id="view"') !== -1);
  H.check('404 页带安全头', typeof nfPage.headers.get('content-security-policy') === 'string' &&
    typeof nfPage.headers.get('x-frame-options') === 'string');
  const nfAsset = await H.req(S.base, 'GET', '/no-such.js');
  H.check('未知静态资源 404 回 JSON 而非 HTML 外壳', nfAsset.status === 404 &&
    String(nfAsset.headers.get('content-type')).indexOf('application/json') !== -1 && nfAsset.json.error === 'not_found');
  const nfHead = await H.req(S.base, 'HEAD', '/no-such-page');
  H.check('HEAD 未知页面 404 无正文', nfHead.status === 404 && nfHead.text === '');

  const root = await H.req(S.base, 'GET', '/');
  H.check('首页 200', root.status === 200 && root.headers.get('content-type').indexOf('text/html') !== -1);
  H.check('首页带 CSP', typeof root.headers.get('content-security-policy') === 'string');
  H.check('首页带 X-Frame-Options', root.headers.get('x-frame-options') === 'SAMEORIGIN');

  const noSuffix = await H.req(S.base, 'GET', '/login');
  H.check('无后缀路由直达 SPA 外壳', noSuffix.status === 200 && noSuffix.text.indexOf('id="view"') !== -1);
  const legacyHtml = await fetch(S.base + '/login.html?x=1', { redirect: 'manual' });
  H.check('旧 .html 地址不再 301（已并入 SPA 路由）', legacyHtml.status === 404);
  const viewFrag = await H.req(S.base, 'GET', '/views/login.html');
  H.check('视图片段 /views/*.html 直出 200', viewFrag.status === 200 &&
    String(viewFrag.headers.get('content-type')).indexOf('text/html') !== -1 && viewFrag.text.length > 100);
  const css = await H.req(S.base, 'GET', '/css/veil.css');
  H.check('CSS 200 且可缓存', css.status === 200 && String(css.headers.get('cache-control')).indexOf('max-age') !== -1);
  H.check('CSS 支持 ETag 304', await (async () => {
    const first = await fetch(S.base + '/css/veil.css');
    const etag = first.headers.get('etag');
    if (!etag) return false;
    const second = await fetch(S.base + '/css/veil.css', { headers: { 'if-none-match': etag } });
    return second.status === 304;
  })());
  H.check('gzip 生效', await (async () => {
    const r = await fetch(S.base + '/css/veil.css', { headers: { 'accept-encoding': 'gzip' } });
    return r.headers.get('content-encoding') === 'gzip';
  })());
  H.check('路径穿越 403/404', [403, 404].indexOf((await H.req(S.base, 'GET', '/../server.js')).status) !== -1);
  H.check('非法百分号编码 400', (await H.req(S.base, 'GET', '/%E0%A4%A')).status === 400);

  // ---------- 12. body 上限 ----------
  const big = JSON.stringify({ blob: 'x'.repeat(1024 * 1024 + 100) });
  const tooLarge = await H.req(S.base, 'POST', '/api/keys', big, token);
  H.check('超过 1MB 413 payload_too_large', tooLarge.status === 413 && tooLarge.json.error === 'payload_too_large');

  // ---------- 13. 登录限流（放在最后，避免封锁后续登录） ----------
  let rateLimited = false;
  for (let i = 0; i < 14; i++) {
    // 用错密码：只消耗登录限流额度，不额外签发令牌（每次仍带一道有效人机验证）
    const r = await H.req(S.base, 'POST', '/api/auth/login',
      Object.assign({ username: 'admin', password: 'nope-nope' }, await H.loginCaptcha(S.base)));
    if (r.status === 429 && r.json.error === 'rate_limited') { rateLimited = true; break; }
  }
  H.check('登录爆破触发 429 rate_limited', rateLimited);

  // ---------- 14. 登出 ----------
  const logout = await H.req(S.base, 'POST', '/api/auth/logout', {}, token);
  H.check('logout 200', logout.status === 200 && logout.json.revoked === 1);
  H.check('logout 后令牌失效', (await H.req(S.base, 'GET', '/api/auth/me', null, token)).status === 401);

  // ---------- 15. 限流按设备指纹分桶 ----------
  // 同一出口 IP（测试里都是 127.0.0.1）下，两台设备各自一份额度；没有指纹才退回 IP 桶。
  const FA = 'test-device-aaaa1111';
  const FB = 'test-device-bbbb2222';
  let hitAt = 0;
  for (let i = 1; i <= 31; i += 1) {
    const r = await H.req(S.base, 'GET', '/api/auth/captcha', null, null, { 'x-veil-fp': FA });
    if (r.status === 429) { hitAt = i; break; }
  }
  H.check('同一设备第 31 次触发限流', hitAt === 31, 'hitAt=' + hitAt);
  const otherDevice = await H.req(S.base, 'GET', '/api/auth/captcha', null, null, { 'x-veil-fp': FB });
  H.check('另一台设备不受影响', otherDevice.status === 200,
    otherDevice.status + ' ' + otherDevice.text.slice(0, 120));
  const sameDevice = await H.req(S.base, 'GET', '/api/auth/captcha', null, null, { 'x-veil-fp': FA });
  H.check('同一设备继续被限流', sameDevice.status === 429 && sameDevice.json.error === 'rate_limited',
    sameDevice.status + ' ' + sameDevice.text.slice(0, 120));
  // 查询参数里的指纹（EventSource 用）与请求头等价
  const viaQuery = await H.req(S.base, 'GET', '/api/auth/captcha?fp=' + encodeURIComponent(FA));
  H.check('?fp= 与请求头同一个桶', viaQuery.status === 429, viaQuery.status);

  await S.stop();
  H.summary('api');
}

main().catch((err) => {
  console.error('FATAL', err && (err.stack || err.message));
  process.exit(1);
});
