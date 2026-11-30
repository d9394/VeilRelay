// VeilRelay · test/redeem.test.js —— 积分兑换码单元测试（零依赖，node 直跑）。
// 覆盖：管理员生成（金额无上限）/ 普通用户兑换 / 同一用户限一次 / 次数上限与不限次数 /
//       过期、撤销、未知码 / 权限 / 积分流水 / 我的兑换记录。
'use strict';

const H = require('./helpers');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const auth = require('../lib/auth');

const PW = 'password12345';

function errCode(fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => 0, (err) => (err && err.code) || -1);
}

async function makeUser(name) {
  const invite = await auth.generateInvite((await auth.listUsers()).find((u) => u.role === 'root').id, {});
  const cap = await auth.issueCaptcha();
  return auth.registerWithInvite({
    username: name,
    password: PW,
    confirmPassword: PW,
    inviteCode: invite.code,
    captchaId: cap.captchaId,
    captchaAnswer: H.evalQuestion(cap.question),
  });
}

async function main() {
  H.reset();
  const root = await auth.registerAdmin({ username: 'admin', password: PW, confirmPassword: PW });
  const alice = await makeUser('alice');
  const bob = await makeUser('bob');

  // ---------- 1. 权限与参数校验 ----------
  H.check('普通用户不能生成兑换码 403', (await errCode(() => auth.createRedeemCode(alice.id, { amount: 10 }))) === 403);
  H.check('积分为 0 → 400', (await errCode(() => auth.createRedeemCode(root.id, { amount: 0 }))) === 400);
  H.check('积分非整数 → 400', (await errCode(() => auth.createRedeemCode(root.id, { amount: 1.5 }))) === 400);
  H.check('积分非数字 → 400', (await errCode(() => auth.createRedeemCode(root.id, { amount: 'abc' }))) === 400);
  H.check('次数为负 → 400', (await errCode(() => auth.createRedeemCode(root.id, { amount: 10, maxUses: -1 }))) === 400);
  H.check('有效期越界 → 400', (await errCode(() => auth.createRedeemCode(root.id, { amount: 10, ttlHours: 999999 }))) === 400);
  H.check('未知兑换码 → 404', (await errCode(() => auth.redeemPoints(alice.id, 'deadbeefdeadbeef'))) === 404);

  // ---------- 2. 生成与兑换 ----------
  const code = await auth.createRedeemCode(root.id, { amount: 500, maxUses: 2, ttlHours: 24, note: '活动' });
  H.check('生成兑换码返回面额/次数/到期', code.amount === 500 && code.maxUses === 2 && code.uses === 0 && code.expiresAt > Date.now());
  H.check('兑换码为 16 位 hex', /^[0-9a-f]{16}$/.test(code.code));
  H.check('兑换码备注保留', code.note === '活动');
  const codes = await auth.listRedeemCodes();
  H.check('管理列表包含该码且可用', codes.some((c) => c.code === code.code && c.exhausted === false && c.expired === false));

  const before = (await auth.getPoints(alice.id)).balance;
  const r1 = await auth.redeemPoints(alice.id, code.code);
  H.check('普通用户兑换成功并到账', r1.amount === 500 && r1.balance === before + 500);
  H.check('积分流水记录兑换原因', (await auth.getPoints(alice.id)).log.some((l) => l.reason === 'redeem' && l.delta === 500));
  H.check('同一用户重复兑换 409', (await errCode(() => auth.redeemPoints(alice.id, code.code))) === 409);

  const bobBefore = (await auth.getPoints(bob.id)).balance;
  const r2 = await auth.redeemPoints(bob.id, ' ' + code.code.toUpperCase() + ' ');
  H.check('兑换码大小写与空格容错', r2.amount === 500 && r2.balance === bobBefore + 500);
  const carol = await makeUser('carol');
  H.check('次数用完后 400', (await errCode(() => auth.redeemPoints(carol.id, code.code))) === 400);
  H.check('列表标记已用完', (await auth.listRedeemCodes()).find((c) => c.code === code.code).exhausted === true);

  // ---------- 3. 不限次数 + 金额无上限 ----------
  const unlimited = await auth.createRedeemCode(root.id, { amount: 123456789, maxUses: 0, ttlHours: 0 });
  H.check('生成不限次数、永不过期兑换码', unlimited.maxUses === 0 && unlimited.expiresAt === null && unlimited.remaining === null);
  const ua = await auth.redeemPoints(alice.id, unlimited.code);
  const ub = await auth.redeemPoints(bob.id, unlimited.code);
  H.check('不限次数可被多人兑换', ua.amount === 123456789 && ub.amount === 123456789);
  H.check('兑换码金额不设业务上限', (await auth.getPoints(alice.id)).balance > 100000000);
  H.check('同一用户仍只能兑换一次（不限次数码）', (await errCode(() => auth.redeemPoints(alice.id, unlimited.code))) === 409);

  // ---------- 4. 过期与撤销 ----------
  const expired = await auth.createRedeemCode(root.id, { amount: 100, ttlHours: 1 });
  const dbr = new DatabaseSync(path.join(H.DATA_DIR, 'veil.db'));
  dbr.prepare('UPDATE redeem_codes SET expires_at = ? WHERE code = ?').run(Date.now() - 1000, expired.code);
  dbr.close();
  H.check('过期兑换码 400', (await errCode(() => auth.redeemPoints(alice.id, expired.code))) === 400);

  const revoked = await auth.createRedeemCode(root.id, { amount: 100, ttlHours: 24 });
  H.check('普通用户撤销 403', (await errCode(() => auth.revokeRedeemCode(alice.id, revoked.code))) === 403);
  H.check('管理员撤销成功', (await auth.revokeRedeemCode(root.id, revoked.code)).ok === true);
  H.check('撤销未知码 404', (await errCode(() => auth.revokeRedeemCode(root.id, 'ffffffffffffffff'))) === 404);
  H.check('已撤销兑换码 400', (await errCode(() => auth.redeemPoints(alice.id, revoked.code))) === 400);
  H.check('列表标记已撤销', (await auth.listRedeemCodes()).find((c) => c.code === revoked.code).revoked === true);

  // ---------- 5. 我的兑换记录 ----------
  const mine = await auth.listMyRedemptions(alice.id);
  H.check('我的兑换记录含金额与时间', mine.length >= 2 && mine.every((x) => typeof x.amount === 'number' && typeof x.ts === 'number'));
  H.check('兑换记录带兑换码', mine.some((x) => x.code === code.code));

  H.summary('redeem');
}

main().catch((err) => {
  console.error('FATAL', err && (err.stack || err.message));
  process.exit(1);
});