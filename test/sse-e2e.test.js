// VeilRelay · test/sse-e2e.test.js —— 端到端：取票 → 建 SSE 流 → 触发事件；以及定期重置额度的调度。
'use strict';

const http = require('http');
const H = require('./helpers');
const keyManager = require('../lib/key-manager');

// 测试里的上游是假地址，跳过 SSRF 段判定（与 api/proxy 套件一致）
keyManager.setAssertSafeUrlForTest(async () => true);

(async () => {
  H.reset();
  const S = await H.start({ reset: false });
  const root = await H.initRoot(S.base, 'rootpass12345');
  const login = await H.req(S.base, 'POST', '/api/auth/login',
    Object.assign({ username: root.username, password: root.password }, await H.loginCaptcha(S.base)));
  const token = login.json.token;
  H.check('登录拿到令牌', typeof token === 'string' && token.length > 20);

  // ---------- 1. 取票 ----------
  const noAuth = await H.req(S.base, 'POST', '/api/events/ticket', {});
  H.check('取票必须先登录', noAuth.status === 401);
  const bad = await H.req(S.base, 'GET', '/api/events?ticket=bogus', null, token);
  H.check('无效 ticket 拒绝建流', bad.status === 401 && bad.json.error === 'invalid_ticket');
  const issued = await H.req(S.base, 'POST', '/api/events/ticket', {}, token);
  H.check('取票 200 且带有效期', issued.status === 200 && typeof issued.json.ticket === 'string' && issued.json.expiresIn > 0);

  // ---------- 2. 建流 → 触发事件 ----------
  const chunks = [];
  let streamStatus = 0;
  let streamType = '';
  const stream = http.get(S.base + '/api/events?ticket=' + encodeURIComponent(issued.json.ticket), (res) => {
    streamStatus = res.statusCode;
    streamType = String(res.headers['content-type'] || '');
    res.on('data', (c) => chunks.push(c.toString('utf8')));
  });
  stream.on('error', () => {});
  await H.sleep(350);
  H.check('SSE 建流 200 + text/event-stream', streamStatus === 200 && streamType.indexOf('text/event-stream') === 0, streamStatus + ' ' + streamType);

  const created = await H.req(S.base, 'POST', '/api/keys', {
    slug: 'ssekey0001ab', baseUrl: 'https://e.x', originalKey: 'k', protocolFormat: 'openai', ttlHours: 24,
    totalLimit: { maxTokens: 0, maxCost: 0, maxRequests: 5 },
    resetPolicy: { mode: 'interval', hours: 1 },
  }, token);
  H.check('建 Key 200', created.status === 200, created.text.slice(0, 120));
  await H.sleep(400);
  const text = chunks.join('');
  H.check('连上即收到 hello 事件', text.indexOf('event: hello') !== -1);
  H.check('建 Key 后收到 keys 事件', text.indexOf('event: keys') !== -1 && text.indexOf('"created"') !== -1);
  H.check('事件数据是 JSON', /data: \{"action":"created"/.test(text));
  stream.destroy();

  // ---------- 3. 定期重置额度（直接驱动调度器，避免等真实时间） ----------
  const key = created.json.key;
  H.check('创建时落盘 resetPolicy', key.resetPolicy && key.resetPolicy.mode === 'interval' &&
    key.resetPolicy.hours === 1 && typeof key.resetPolicy.lastResetAt === 'string');
  const t0 = Date.parse(key.resetPolicy.lastResetAt);
  H.check('没到点不重置', (await keyManager.applyScheduledResets(t0 + 30 * 1000)) === 0);
  H.check('满 1 小时重置一次', (await keyManager.applyScheduledResets(t0 + 60 * 60 * 1000)) === 1);
  const after = await keyManager.getKeyById(key.id);
  H.check('重置后累计快照清零', Number(after.totalUsage.requests) === 0 && Number(after.totalUsage.in) === 0);
  H.check('再次调度不重复', (await keyManager.applyScheduledResets(t0 + 60 * 60 * 1000)) === 0);

  const detail = await H.req(S.base, 'GET', '/api/keys/' + key.id, null, token);
  const dv = detail.json && detail.json.key ? detail.json.key : detail.json;
  H.check('API 详情带 resetPolicy 与额度', detail.status === 200 && dv && dv.resetPolicy &&
    dv.resetPolicy.mode === 'interval' && detail.json.quota && detail.json.quota.maxRequests === 5, detail.text.slice(0, 160));

  await S.stop();
  H.summary();
})().catch((err) => {
  console.error('sse-e2e failed: ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});