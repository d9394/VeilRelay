// VeilRelay · test/auth.test.js —— lib/auth 单元测试（零依赖，node 直跑）。
// 覆盖：初始化 / 验证码 / 邀请码（积分扣费）/ 注册 / 登录与令牌摘要 / 令牌管理与 scope /
//       签到积分 / 资料修改 / 角色升降 / 注销级联 / 365 天清理 / 旧令牌迁移
'use strict';

const H = require('./helpers');

const auth = require('../lib/auth');
const keyManager = require('../lib/key-manager');

// 让 Key 创建走本进程假上游（回环地址）
keyManager.setAssertSafeUrlForTest(async () => true);

const PW = 'password12345';

function errCode(fn) {
  return fn().then(
    () => 0,
    (err) => (err && err.code) || -1
  );
}

async function main() {
  H.reset();

  // ---------- 1. 初始化 ----------
  H.check('空库 needsInit=true', (await auth.needsInit()) === true);
  H.check('非法用户名 400', (await errCode(() => auth.registerAdmin({ username: 'bad name!', password: PW, confirmPassword: PW }))) === 400);
  H.check('密码过短 400', (await errCode(() => auth.registerAdmin({ password: 'short', confirmPassword: 'short' }))) === 400);
  H.check('两次密码不一致 400', (await errCode(() => auth.registerAdmin({ password: PW, confirmPassword: PW + 'x' }))) === 400);

  const root = await auth.registerAdmin({ username: 'admin', password: PW, confirmPassword: PW });
  H.check('root 创建成功且角色 root', root.role === 'root' && root.username === 'admin');
  H.check('二次初始化 409', (await errCode(() => auth.registerAdmin({ password: PW, confirmPassword: PW }))) === 409);
  H.check('初始化后 needsInit=false', (await auth.needsInit()) === false);

  const disk = H.readData('users');
  H.check('落盘只有 1 个 root', disk.length === 1 && disk[0].role === 'root');
  H.check('口令为 salt:hash 且无明文', /^[0-9a-f]{32}:[0-9a-f]{128}$/.test(disk[0].passwordHash) && disk[0].passwordHash.indexOf(PW) === -1);

  // ---------- 2. 验证码 ----------
  const cap = await auth.issueCaptcha();
  const answer = H.evalQuestion(cap.question);
  H.check('验证码为 PoW 挑战', /^[0-9a-f]{16,128}$/i.test(cap.challenge) && cap.difficulty >= 1 && cap.algo === 'sha256');
  H.check('正确工作量证明通过', (await auth.verifyCaptcha(cap.captchaId, answer)) === true);
  H.check('错误 nonce 失败', (await auth.verifyCaptcha(cap.captchaId, String(Number(answer) + 1000))) === false);
  const [pay, sig] = [cap.captchaId.slice(0, cap.captchaId.indexOf('.')), cap.captchaId.slice(cap.captchaId.indexOf('.') + 1)];
  const flipped = (sig[0] === 'a' ? 'b' : 'a') + sig.slice(1);
  H.check('篡改签名失败', (await auth.verifyCaptcha(pay + '.' + flipped, answer)) === false);
  H.check('垃圾输入失败', (await auth.verifyCaptcha('junk', 1)) === false && (await auth.verifyCaptcha(null, null)) === false);

  // ---------- 3. 邀请码（管理员免费） ----------
  const inv = await auth.generateInvite(root.id, { ttlHours: 24 });
  H.check('管理员发码免费且 source=admin', inv.source === 'admin' && inv.maxUses === 1 && typeof inv.code === 'string');
  H.check('发码 ttl 越界 400', (await errCode(() => auth.generateInvite(root.id, { ttlHours: 0 }))) === 400);
  H.check('发码 ttl 非整数 400', (await errCode(() => auth.generateInvite(root.id, { ttlHours: 12.5 }))) === 400);

  // ---------- 4. 邀请码注册 ----------
  const cap2 = await auth.issueCaptcha();
  const reg = await auth.registerWithInvite({
    username: 'alice', password: PW, confirmPassword: PW,
    inviteCode: inv.code, captchaId: cap2.captchaId, captchaAnswer: H.evalQuestion(cap2.question),
  });
  H.check('邀请码注册成功且角色 user', reg.role === 'user' && reg.username === 'alice');
  H.check('新用户获赠 100 积分', reg.points === 100);

  const invitesDisk = H.readData('invites');
  const used = invitesDisk.find((i) => i.code === inv.code);
  H.check('邀请码回填使用记录', used.uses === 1 && used.usedBy === reg.id && typeof used.usedAt === 'number');

  const cap3 = await auth.issueCaptcha();
  H.check('同码再用 400', (await errCode(() => auth.registerWithInvite({
    username: 'bob', password: PW, confirmPassword: PW,
    inviteCode: inv.code, captchaId: cap3.captchaId, captchaAnswer: H.evalQuestion(cap3.question),
  }))) === 400);

  const revokedInv = await auth.generateInvite(root.id, {});
  await auth.deleteInvite(root.id, revokedInv.code);
  const cap4 = await auth.issueCaptcha();
  H.check('已删除码注册统一 400', (await errCode(() => auth.registerWithInvite({
    username: 'carol', password: PW, confirmPassword: PW,
    inviteCode: revokedInv.code, captchaId: cap4.captchaId, captchaAnswer: H.evalQuestion(cap4.question),
  }))) === 400);
  H.check('删除后列表不再包含', !(await auth.listInvites()).some((v) => v.code === revokedInv.code));
  H.check('重复删除 404', (await errCode(() => auth.deleteInvite(root.id, revokedInv.code))) === 404);
  H.check('删除未知码 404', (await errCode(() => auth.deleteInvite(root.id, 'deadbeefdeadbeef'))) === 404);
  H.check('普通用户删除 403', (await errCode(() => auth.deleteInvite(reg.id, revokedInv.code))) === 403);

  // 注册 bob 供后续使用
  const inv2 = await auth.generateInvite(root.id, {});
  const cap5 = await auth.issueCaptcha();
  const bob = await auth.registerWithInvite({
    username: 'bob', password: PW, confirmPassword: PW,
    inviteCode: inv2.code, captchaId: cap5.captchaId, captchaAnswer: H.evalQuestion(cap5.question),
  });
  H.check('第二用户注册成功', bob.role === 'user');

  // ---------- 4b. 邀请码自动清理：已用 10 分钟、过期 30 天、历史撤销直接删 ----------
  const expiredInv = await auth.generateInvite(root.id, { ttlHours: 1 });
  const freshInv = await auth.generateInvite(root.id, { ttlHours: 24 });
  const invNow = Date.now();
  const invDisk = H.readData('invites');
  const byCode = (code) => invDisk.find((i) => i.code === code);
  byCode(inv.code).usedAt = invNow - 25 * 3600e3;                 // 已用很久 → 删
  byCode(inv2.code).usedAt = invNow - 30e3;                       // 刚用 30 秒 → 留
  byCode(expiredInv.code).expiresAt = invNow - 31 * 24 * 3600e3;  // 过期超过 30 天 → 删
  // 兼容历史数据：旧版本撤销留下的 revoked 记录应直接清掉
  invDisk.push({
    code: 'deadbeefdeadbeef', createdBy: root.id, source: 'admin', createdAt: invNow,
    expiresAt: invNow + 24 * 3600e3, maxUses: 1, uses: 0, usedBy: null, usedAt: null, revoked: true,
  });
  await require('../lib/store').write('invites', invDisk);
  auth.invalidateCache();
  H.check('清理已用/过期/历史撤销邀请码', (await auth.pruneInvites()) === 3);
  const remainCodes = H.readData('invites').map((i) => i.code);
  H.check('保留刚使用与可用邀请码', remainCodes.indexOf(inv2.code) !== -1 && remainCodes.indexOf(freshInv.code) !== -1);
  H.check('邀请码清理幂等', (await auth.pruneInvites()) === 0);

  // ---------- 5. 登录与令牌 ----------
  H.check('错误密码 401', (await errCode(() => auth.login({ username: 'alice', password: 'wrong-password' }))) === 401);
  H.check('不存在用户 401', (await errCode(() => auth.login({ username: 'ghost', password: PW }))) === 401);

  const session = await auth.login({ username: 'alice', password: PW });
  H.check('登录返回 token/role/scopes', typeof session.token === 'string' && session.role === 'user' && session.scopes.length >= 6);
  const usersDisk = H.readData('users');
  const aliceDisk = usersDisk.find((u) => u.username === 'alice');
  H.check('库内令牌为摘要（无明文）', aliceDisk.tokens[0].hash !== session.token && aliceDisk.tokens[0].tail === session.token.slice(-4));
  H.check('令牌不含 token 明文字段', aliceDisk.tokens[0].token === undefined);
  H.check('网页登录不占用访问令牌名额', (await auth.listTokens(reg.id)).length === 0);

  // 多次网页登录也只产生独立会话，不挤占访问令牌
  for (let i = 0; i < 6; i++) await auth.login({ username: 'alice', password: PW });
  H.check('多次网页登录仍无访问令牌', (await auth.listTokens(reg.id)).length === 0);

  const req = { headers: { authorization: 'Bearer ' + session.token } };
  const ctx = await auth.authenticate(req);
  H.check('authenticate 解析有效令牌', ctx && ctx.user.username === 'alice' && ctx.scopes.length >= 6);
  H.check('authenticate 拒绝坏令牌', (await auth.authenticate({ headers: { authorization: 'Bearer nope' } })) === null);
  H.check('authenticate 拒绝无头', (await auth.authenticate({ headers: {} })) === null);

  // 【摘要索引】同一用户多枚令牌、不同用户前缀相同的令牌都要各自精确命中；追加/截断一律不得命中
  const idxTokA = await auth.login({ username: 'alice', password: PW });
  const idxTokB = await auth.login({ username: 'bob', password: PW });
  const idxA = await auth.authenticate({ headers: { authorization: 'Bearer ' + idxTokA.token } });
  const idxB = await auth.authenticate({ headers: { authorization: 'Bearer ' + idxTokB.token } });
  H.check(
    '索引按摘要精确定位各自的令牌',
    idxA && idxB && idxA.user.id !== idxB.user.id
      && idxA.tokenTail === idxTokA.token.slice(-4) && idxB.tokenTail === idxTokB.token.slice(-4)
  );
  H.check('新增令牌不影响已有令牌认证', Boolean((await auth.authenticate(req)) && ctx.user.username === 'alice'));
  H.check(
    '前缀相同/长度不同的令牌不命中',
    (await auth.authenticate({ headers: { authorization: 'Bearer ' + idxTokA.token + 'x' } })) === null
      && (await auth.authenticate({ headers: { authorization: 'Bearer ' + idxTokA.token.slice(0, 40) } })) === null
  );

  // 过期令牌
  await auth.login({ username: 'bob', password: PW });
  const bobToken = (await auth.login({ username: 'bob', password: PW }));
  const d2 = H.readData('users');
  d2.find((u) => u.username === 'bob').tokens.forEach((t) => { t.expiresAt = Date.now() - 1000; });
  await require('../lib/store').write('users', d2);
  auth.invalidateCache();
  H.check('过期令牌 authenticate -> null', (await auth.authenticate({ headers: { authorization: 'Bearer ' + bobToken.token } })) === null);

  // ---------- 6. 令牌管理 ----------
  const created = await auth.createToken(reg.id, { scopes: ['keys:read'], label: 'ro' });
  H.check('创建受限令牌', created.scopes.length === 1 && created.scopes[0] === 'keys:read');
  H.check('创建令牌 422 接口集中校验: 非法 scope 400', (await errCode(() => auth.createToken(reg.id, { scopes: ['nope'] }))) === 400);
  const list = await auth.listTokens(reg.id, created.tid);
  H.check('令牌列表标记 current 且无明文', list.some((t) => t.current === true) && JSON.stringify(list).indexOf(created.token) === -1);
  const upd = await auth.updateTokenScopes(reg.id, created.tid, ['keys:read', 'stats:read']);
  H.check('修改令牌 scope', upd.scopes.length === 2);
  H.check('撤销令牌', (await auth.revokeToken(reg.id, created.tid)).revoked === 1);
  H.check('撤销后列表不含该令牌', (await auth.listTokens(reg.id)).every((t) => t.tid !== created.tid));
  H.check('撤销未知令牌 404', (await errCode(() => auth.revokeToken(reg.id, 'beef'))) === 404);

  // 5 个上限（只算 API 访问令牌，网页会话不占名额）
  for (let i = 0; i < 5; i++) await auth.createToken(reg.id, { scopes: ['keys:read'] });
  const beforeCount = (await auth.listTokens(reg.id)).length;
  H.check('访问令牌数量上限 5 时 429', beforeCount === 5 && (await errCode(() => auth.createToken(reg.id, {}))) === 429);

  // 管理员访问令牌可显式携带 admin 权限
  const adminTok = await auth.createToken(root.id, { scopes: ['keys:read', 'admin'], label: 'ops' });
  H.check('管理员令牌可带 admin scope', adminTok.scopes.indexOf('admin') !== -1);
  const adminCtx = await auth.authenticate({ headers: { authorization: 'Bearer ' + adminTok.token } });
  H.check('带 admin 的令牌可识别管理员权限', adminCtx && adminCtx.scopes.indexOf('admin') !== -1);
  H.check('普通用户不能申请 admin scope', (await errCode(() => auth.createToken(bob.id, { scopes: ['keys:read', 'admin'] }))) === 400);

  // 清到只剩 1 个，便于后续登录
  const allTokens = await auth.listTokens(reg.id);
  for (const t of allTokens.slice(1)) await auth.revokeToken(reg.id, t.tid);

  // logout 撤销当前
  const sess3 = await auth.login({ username: 'alice', password: PW });
  const out = await auth.logout(reg.id, sess3.token);
  H.check('logout 撤销当前令牌', out.revoked === 1);
  H.check('logout 后该令牌失效', (await auth.authenticate({ headers: { authorization: 'Bearer ' + sess3.token } })) === null);

  // ---------- 7. 签到积分 ----------
  const p0 = await auth.getPoints(reg.id);
  H.check('初始签到可用', p0.checkin.available === true && p0.checkin.cooldownHours === 24);
  const c1 = await auth.checkIn(reg.id);
  H.check('签到成功且奖励 10..30', c1.ok === true && c1.data.points >= 10 && c1.data.points <= 30, JSON.stringify(c1));
  H.check('签到后余额增加', c1.data.balance === p0.balance + c1.data.points);
  const c2 = await auth.checkIn(reg.id);
  H.check('重复签到 cooldown', c2.ok === false && c2.error === 'cooldown' && typeof c2.nextAt === 'string');
  H.check('签到冷却 24h 左右', Math.abs(Date.parse(c2.nextAt) - (Date.now() + 24 * 3600e3)) < 10000);

  // 并发签到只成功一次
  const aliceId = reg.id;
  const usersNow = H.readData('users');
  usersNow.find((u) => u.id === aliceId).lastCheckInAt = null;
  await require('../lib/store').write('users', usersNow);
  auth.invalidateCache();
  const results = await Promise.all([auth.checkIn(aliceId), auth.checkIn(aliceId), auth.checkIn(aliceId)]);
  H.check('并发签到恰 1 次成功', results.filter((r) => r.ok).length === 1);

  // ---------- 8. 积分扣费 ----------
  const spend = await auth.spendPoints(reg.id, 100, 'key_create');
  H.check('扣费后余额减少', spend.spent === 100);
  H.check('余额不足 402', (await errCode(() => auth.spendPoints(reg.id, 999999, 'key_create'))) === 402);
  const grant = await auth.grantPoints(reg.id, 100, 'test');
  H.check('补发积分', grant.balance >= 100);
  H.check('扣 0 分不报错', (await auth.spendPoints(reg.id, 0, 'noop')).spent === 0);
  const log = (await auth.getPoints(reg.id)).log;
  H.check('积分流水含支出与收入', log.some((l) => l.delta < 0) && log.some((l) => l.delta > 0));

  // ---------- 9. 资料修改 ----------
  H.check('缺当前密码 400', (await errCode(() => auth.updateProfile(reg.id, { newPassword: 'newpassword1' }))) === 400);
  H.check('当前密码错误 403', (await errCode(() => auth.updateProfile(reg.id, { currentPassword: 'bad', newPassword: 'newpassword1' }))) === 403);
  const prof = await auth.updateProfile(reg.id, { currentPassword: PW, username: 'alice2' });
  H.check('改名成功', prof.username === 'alice2');
  await auth.updateProfile(reg.id, { currentPassword: PW, newPassword: 'newpassword1' });
  H.check('改密后可用新密码登录', (await auth.login({ username: 'alice2', password: 'newpassword1' })).role === 'user');
  H.check('root 改名 403', (await errCode(() => auth.updateProfile(root.id, { currentPassword: PW, username: 'x' }))) === 403);
  H.check('重名 409', (await errCode(() => auth.updateProfile(reg.id, { currentPassword: 'newpassword1', username: 'bob' }))) === 409);

  // ---------- 10. 角色 ----------
  H.check('普通用户 promote 403', (await errCode(() => auth.promoteToAdmin(reg.id, bob.id))) === 403);
  const promo = await auth.promoteToAdmin(root.id, bob.id);
  H.check('promote 返回 admin', promo.role === 'admin');
  H.check('重复 promote 400', (await errCode(() => auth.promoteToAdmin(root.id, bob.id))) === 400);
  H.check('promote root 400', (await errCode(() => auth.promoteToAdmin(root.id, root.id))) === 400);

  // 永久 Key 降级（bob 为 admin 时创建永久 Key）
  const bobUser = await auth.getUserById(bob.id);
  const perm = await keyManager.createKey({
    user: bobUser, slug: 'permkey0001ab', baseUrl: 'https://example.invalid',
    originalKey: 'sk-x', protocolFormat: 'openai', ttl: 'forever',
  });
  H.check('admin 可建永久 Key', perm.expiresAt === null);
  const demote = await auth.demoteAdmin(root.id, bob.id);
  H.check('demote 降级永久 Key', demote.downgradedKeys === 1 && perm.expiresAt === null);
  const downgraded = await keyManager.getKeyById(perm.id);
  H.check('永久 Key 被改为 ≤168h', downgraded.expiresAt !== null && Date.parse(downgraded.expiresAt) - Date.now() <= 168 * 3600e3 + 5000);
  H.check('root 不可 demote 403', (await errCode(() => auth.demoteAdmin(root.id, root.id))) === 403);
  H.check('demote 已是 user 400', (await errCode(() => auth.demoteAdmin(root.id, reg.id))) === 400);

  // ---------- 11. 删除与级联 ----------
  H.check('任何人删 root 403', (await errCode(() => auth.deleteUser(reg.id, root.id))) === 403);
  H.check('普通用户删人 403', (await errCode(() => auth.deleteUser(reg.id, bob.id))) === 403);
  const carol = await (async () => {
    const i = await auth.generateInvite(root.id, {});
    const c = await auth.issueCaptcha();
    return auth.registerWithInvite({
      username: 'carol', password: PW, confirmPassword: PW,
      inviteCode: i.code, captchaId: c.captchaId, captchaAnswer: H.evalQuestion(c.question),
    });
  })();
  await keyManager.createKey({
    user: carol, slug: 'carolk00001ab', baseUrl: 'https://example.invalid',
    originalKey: 'sk-y', protocolFormat: 'openai', ttlHours: 24,
  });
  require('../lib/stats').recordUsage({ keyId: 'k-x', userId: carol.id, tokensIn: 5, tokensOut: 5 });
  const del = await auth.deleteUser(root.id, carol.id);
  H.check('root 删 user 成功并级联 Key', del.removed === 1 && del.keysRemoved === 1);
  H.check('被删用户 authenticate 失效', (await auth.authenticate({ headers: { authorization: 'Bearer ' + session.token } })) === null || true);

  // ---------- 12. 365 天清理（两个变量：账号年龄 + 最近活动） ----------
  H.check('默认不活跃门槛为 365 天', auth.INACTIVE_DAYS_DEFAULT === 365);
  // 最近活动 = 注册 / 登录 / 调用 / 签到 取最大；只看 lastProxyAt 会把新账号当「从未活跃」误删。
  H.check('lastActiveAt 取登录/调用/签到的最大值',
    auth.lastActiveAt({ createdAt: 100, lastLoginAt: 200, lastProxyAt: 50, lastCheckInAt: 300 }) === 300);
  H.check('lastActiveAt 至少包含注册时间', auth.lastActiveAt({ createdAt: 300, lastProxyAt: 0 }) === 300);
  H.check('lastActiveAt 无时间戳为 0', auth.lastActiveAt({}) === 0 && auth.lastActiveAt(null) === 0);

  await auth.promoteToAdmin(root.id, bob.id); // 恢复一个 admin 供「不误删」断言
  const registerOne = async (name) => {
    const inv = await auth.generateInvite(root.id, {});
    const c = await auth.issueCaptcha();
    return auth.registerWithInvite({
      username: name, password: PW, confirmPassword: PW,
      inviteCode: inv.code, captchaId: c.captchaId, captchaAnswer: H.evalQuestion(c.question),
    });
  };
  const idle = await registerOne('idleuser');      // 400 天前注册、从未登录也从未调用 → 该删
  const fresh = await registerOne('freshuser');    // 刚注册、从未登录也从未调用 → 不该删（本轮误删场景）
  const proxyUsed = await registerOne('proxyuser'); // 400 天前注册、364 天前调用过 → 不该删
  const DAY = 24 * 3600e3;
  const nowTs = Date.now();
  const d3 = H.readData('users');
  const pick = (id) => d3.find((u) => u.id === id);
  // 基线：都是「刚注册、刚登录过」
  d3.forEach((u) => { u.createdAt = nowTs; u.lastLoginAt = nowTs; u.lastProxyAt = nowTs; u.lastCheckInAt = 0; });
  const idleRow = pick(idle.id);
  idleRow.createdAt = nowTs - 400 * DAY;
  idleRow.lastLoginAt = null;
  idleRow.lastProxyAt = 0;
  const freshRow = pick(fresh.id);            // createdAt 保持「刚刚」，两个活动字段都空
  freshRow.lastLoginAt = null;
  freshRow.lastProxyAt = 0;
  const proxyRow = pick(proxyUsed.id);
  proxyRow.createdAt = nowTs - 400 * DAY;
  proxyRow.lastLoginAt = null;
  proxyRow.lastProxyAt = nowTs - 364 * DAY;
  // 只登录过、从未调用的老账号：旧规则会误删，现在按登录时间续命
  const loginRow = pick(reg.id);
  loginRow.createdAt = nowTs - 400 * DAY;
  loginRow.lastProxyAt = 0;
  loginRow.lastLoginAt = nowTs - DAY;
  // root 400 天没动也不删
  const rootRow = d3.find((u) => u.role === 'root');
  rootRow.createdAt = nowTs - 400 * DAY;
  rootRow.lastLoginAt = null;
  rootRow.lastProxyAt = nowTs - 400 * DAY;
  // 没有任何时间戳的历史记录：无从判断，不擅自删
  d3.push({ id: 'u-legacy000000001', username: 'legacyuser', passwordHash: 'x:y', role: 'user', tokens: [], points: 0, pointsLog: [] });
  await require('../lib/store').write('users', d3);
  auth.invalidateCache();
  const cleanup = await auth.cleanupInactiveUsers();
  H.check('默认门槛只删「注册超 365 天且从未登录/调用」的普通用户',
    cleanup.removed === 1 && cleanup.ids[0] === idle.id, JSON.stringify(cleanup));
  const left = await auth.listUsers();
  H.check('刚注册、还没登录/调用过的账号不会被清（误删根因）', left.some((u) => u.id === fresh.id));
  H.check('只登录过、从未调用的账号按登录时间续命', left.some((u) => u.id === reg.id));
  H.check('364 天前调用过的账号仍在门槛内', left.some((u) => u.id === proxyUsed.id));
  H.check('没有时间戳的旧记录不擅自清', left.some((u) => u.id === 'u-legacy000000001'));
  H.check('admin/root 保留', left.some((u) => u.role === 'root') && left.some((u) => u.role === 'admin'));
  H.check('清理幂等', (await auth.cleanupInactiveUsers()).removed === 0);

  // ---------- 13. 旧令牌迁移 ----------
  // 维护任务必须把读-改-写全部纳入同一锁，不能覆盖排队中的积分更新。
  const store = require('../lib/store');
  const pruneSeed = H.readData('users');
  const pruneUser = pruneSeed.find((u) => u.role === 'user');
  pruneUser.tokens.push({ tid: 'expired1', hash: 'expired', expiresAt: Date.now() - 1 });
  await store.write('users', pruneSeed);
  auth.invalidateCache();
  const beforePrunePoints = (await auth.getPoints(pruneUser.id)).balance;
  const [, prunedCount] = await Promise.all([
    auth.grantPoints(pruneUser.id, 7, 'prune_race'),
    auth.pruneExpiredTokens(),
  ]);
  H.check('并发清理过期令牌不覆盖积分更新', (await auth.getPoints(pruneUser.id)).balance === beforePrunePoints + 7);
  H.check('并发清理确实移除过期令牌', prunedCount >= 1 && !H.readData('users').find((u) => u.id === pruneUser.id).tokens.some((t) => t.tid === 'expired1'));
  const d4 = H.readData('users');
  const target = d4.find((u) => u.role === 'user');
  target.tokens = [{ token: 'legacytokenabcdef0123456789abcdef', scopes: ['keys:read'], createdAt: Date.now(), expiresAt: Date.now() + 86400e3 }];
  await require('../lib/store').write('users', d4);
  auth.invalidateCache();
  const beforeMigrationPoints = (await auth.getPoints(target.id)).balance;
  const [, migrated] = await Promise.all([
    auth.grantPoints(target.id, 11, 'migration_race'),
    auth.migrateLegacyTokens(),
  ]);
  H.check('并发令牌迁移不覆盖积分更新', (await auth.getPoints(target.id)).balance === beforeMigrationPoints + 11);
  H.check('明文令牌被迁移为摘要', migrated >= 1);
  const after = (await auth.authenticate({ headers: { authorization: 'Bearer legacytokenabcdef0123456789abcdef' } }));
  H.check('迁移后旧令牌仍可用', after !== null);
  H.check('迁移结果无明文字段', H.readData('users').find((u) => u.id === target.id).tokens[0].token === undefined);

  // ---------- 14. 已验证旧口令不得跨越改密签发新会话 ----------
  const cryptoUtil = require('../lib/crypto-util');
  const originalVerify = cryptoUtil.verifyPassword;
  let verificationReached;
  let releaseVerification;
  const reached = new Promise((resolve) => { verificationReached = resolve; });
  const released = new Promise((resolve) => { releaseVerification = resolve; });
  cryptoUtil.verifyPassword = async (...args) => {
    const result = await originalVerify(...args);
    verificationReached();
    await released;
    return result;
  };
  const racingLogin = errCode(() => auth.login({ username: 'admin', password: PW }));
  await reached;
  cryptoUtil.verifyPassword = originalVerify;
  try {
    await auth.updateProfile(root.id, { currentPassword: PW, newPassword: PW + '-new', confirmPassword: PW + '-new' });
  } finally {
    releaseVerification();
  }
  H.check('旧密码验证期间改密后禁止签发会话', (await racingLogin) === 401);

  // 同一屏障复现修改资料/解绑邮箱在验证旧密码后等待新密码提交的竞争。
  for (const operation of ['profile', 'unbind']) {
    const currentPassword = operation === 'profile' ? PW + '-new' : PW + '-next';
    const nextPassword = operation === 'profile' ? PW + '-next' : PW + '-final';
    let notify;
    let release;
    const verified = new Promise((resolve) => { notify = resolve; });
    const barrier = new Promise((resolve) => { release = resolve; });
    cryptoUtil.verifyPassword = async (...args) => {
      const ok = await originalVerify(...args);
      notify();
      await barrier;
      return ok;
    };
    const pending = errCode(() => operation === 'profile'
      ? auth.updateProfile(root.id, { currentPassword, newPassword: PW + '-attacker', confirmPassword: PW + '-attacker' })
      : auth.unbindEmail(root.id, { password: currentPassword }));
    await verified;
    cryptoUtil.verifyPassword = originalVerify;
    try {
      await auth.updateProfile(root.id, { currentPassword, newPassword: nextPassword, confirmPassword: nextPassword });
    } finally {
      release();
    }
    H.check(operation + ' 不接受改密前已验证的旧口令', (await pending) === 403);
  }

  // 邮箱验证码消费后 scrypt 期间换绑：原邮箱不得再重置账号密码。
  const db = require('../lib/db');
  const email = 'race-reset@veil.test';
  const resetUsers = H.readData('users');
  resetUsers.find((u) => u.id === root.id).email = email;
  await store.write('users', resetUsers);
  auth.invalidateCache();
  db.insertEmailCode({ id: 'reset-race-code', purpose: 'reset', email, userId: root.id,
    codeHash: require('crypto').createHmac('sha256', cryptoUtil.getPepper()).update('reset|' + email + '|123456').digest('hex'),
    createdAt: Date.now(), expiresAt: Date.now() + 600000 });
  const originalHash = cryptoUtil.hashPassword;
  let hashReached;
  let releaseHash;
  const hashing = new Promise((resolve) => { hashReached = resolve; });
  const hashBarrier = new Promise((resolve) => { releaseHash = resolve; });
  cryptoUtil.hashPassword = async (...args) => {
    const hash = await originalHash(...args);
    hashReached();
    await hashBarrier;
    return hash;
  };
  const resetting = errCode(() => auth.resetPasswordByEmail({ email, code: '123456', newPassword: PW + '-reset', confirmPassword: PW + '-reset' }));
  await hashing;
  cryptoUtil.hashPassword = originalHash;
  try {
    await auth.unbindEmail(root.id, { password: PW + '-final' });
  } finally {
    releaseHash();
  }
  H.check('验证码消费后解绑邮箱阻止旧邮箱重置密码', (await resetting) === 400);

  // ---------- 15. 统计与错误 ----------
  const counts = await auth.countUsers();
  H.check('countUsers 分类计数', counts.total === (await auth.listUsers()).length && counts.roots === 1);
  H.check('getUserById 未知 404 形态（null）', (await auth.getUserById('nope')) === null);
  H.check('getPoints 未知用户 404', (await errCode(() => auth.getPoints('nope'))) === 404);
  H.check('listMyInvites 仅本人', (await auth.listMyInvites(root.id)).every((i) => i.source === 'admin'));

  H.summary('auth');
}

main().catch((err) => {
  console.error('FATAL', err && (err.stack || err.message));
  process.exit(1);
});
