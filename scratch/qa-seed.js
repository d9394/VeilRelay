// QA 夹具：创建一个普通测试账号 + 演示 Key（只写本地 data，勿进仓库）
'use strict';
const auth = require('../lib/auth');
const keyManager = require('../lib/key-manager');

const USERNAME = 'qa_tester';
const PASSWORD = 'Qa!Test2026#x';

(async () => {
  const users = await auth.listUsers();
  let user = users.find((u) => u.username === USERNAME);
  if (!user) {
    const root = users.find((u) => u.role === 'root');
    const cap = await auth.issueCaptcha();
    const m = /(\d+)\s*\+\s*(\d+)/.exec(cap.question);
    const invite = await auth.generateInvite(root.id, { ttlHours: 72, note: 'qa fixture' });
    user = await auth.registerWithInvite({
      captchaId: cap.captchaId,
      captchaAnswer: String(Number(m[1]) + Number(m[2])),
      username: USERNAME,
      password: PASSWORD,
      confirmPassword: PASSWORD,
      inviteCode: invite.code,
    });
    console.log('created user', user.username, user.id);
  } else {
    console.log('user exists', user.username, user.id);
  }

  const full = (await auth.listUsers()).find((u) => u.username === USERNAME);
  if ((full.points || 0) < 150) {
    const r = await auth.grantPoints(full.id, 150 - (full.points || 0), 'promo', { note: 'qa' });
    console.log('points ->', r.balance);
  }

  const keys = await keyManager.listKeysByUser(full.id);
  if (!keys.length) {
    const k = await keyManager.createKey({
      user: full,
      slug: 'qaBrowserSlug01',
      baseUrl: 'https://api.example.com',
      originalKey: 'sk-qa-fixture-0001',
      protocolFormat: 'openai',
      ttlHours: 168,
      note: 'QA 演示 Key',
    });
    console.log('created key', k.id);
  } else {
    console.log('keys', keys.length);
  }
})().catch((err) => {
  console.error('FAILED', err && (err.code || err.message));
  process.exit(1);
});