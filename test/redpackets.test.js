// VeilRelay · test/redpackets.test.js —— 红包（lib/red-packets + 接口 + 授权地址中继）。
//
// 覆盖：参数与 24h 上限 / 积分计费（含余额不足回滚）/ 拼手气切分之和 /
//       领取（人机验证、指纹与 IP 去重、剩余份数）/ 授权地址中继与额度 /
//       短地址拒绝、撤销与过期、清理、落盘无明文凭据。
'use strict';

// 测试进程固定用直连入口：这台机器的 shell 环境里带着生产用的 VEIL_EDGE_PROFILE=cloudflare，
// 而 Cloudflare 入口在缺 CF-Connecting-IP 时会降级成「聚合身份」，IP 去重就测不出来了。
process.env.VEIL_EDGE_PROFILE = 'direct';

const H = require('./helpers');

const keyManager = require('../lib/key-manager');
const proxy = require('../lib/proxy');
const redPackets = require('../lib/red-packets');
const stats = require('../lib/stats');
const store = require('../lib/store');

const UPSTREAM_KEY = 'sk-upstream-secret';

function ok(res) {
  return res.status === 200;
}

async function chat(base, path, token) {
  return H.req(base, 'POST', path, { model: 'gpt-test', messages: [{ role: 'user', content: 'hi' }] }, token);
}

async function main() {
  const srv = await H.start();
  const base = srv.base;
  // 测试环境的上游是 127.0.0.1 上的假服务：SSRF 检查必须放行
  keyManager.setAssertSafeUrlForTest(async () => true);
  proxy.setAssertSafeUrlForTest(async () => true);

  let upCalls = 0;
  const upstream = await H.fakeUpstream((req, res, body) => {
    upCalls += 1;
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'gpt-test', object: 'model' }] }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'cmpl-1',
      object: 'chat.completion',
      model: (body && body.model) || 'gpt-test',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 600, completion_tokens: 600, total_tokens: 1200 },
    }));
  });

  const root = await H.initRoot(base);
  const rootToken = (await H.login(base, root.username, root.password)).token;
  const me = await H.req(base, 'GET', '/api/auth/me', null, rootToken);
  const adminId = me.json.id;

  // 管理员的源 Key（红包就是从这条 Key 里切额度）
  const keyRes = await H.req(base, 'POST', '/api/keys', {
    slug: 'rp-source-01',
    baseUrl: upstream.url + '/v1',
    originalKey: UPSTREAM_KEY,
    protocolFormat: 'openai',
    ttlHours: 24,
  }, rootToken);
  H.check('源 Key 创建成功', ok(keyRes), keyRes.text.slice(0, 160));

  // ---------- 1. 参数校验 ----------
  console.log('--- 1. 参数校验 ---');
  const badCount = await H.req(base, 'POST', '/api/red-packets', {
    slug: 'rp-source-01', type: 'lucky', unit: 'tokens', total: 1000, count: 101,
  }, rootToken);
  H.check('份数超上限 400', badCount.status === 400 && badCount.json.error === 'invalid_red_packet_count');

  const badHours = await H.req(base, 'POST', '/api/red-packets', {
    slug: 'rp-source-01', type: 'lucky', unit: 'tokens', total: 1000, count: 3, claimHours: 25,
  }, rootToken);
  H.check('领取时限超过 24h 400', badHours.status === 400 && badHours.json.error === 'invalid_hours');

  const badGrantHours = await H.req(base, 'POST', '/api/red-packets', {
    slug: 'rp-source-01', type: 'lucky', unit: 'tokens', total: 1000, count: 3, grantHours: 48,
  }, rootToken);
  H.check('授权时时效超过 24h 400', badGrantHours.status === 400 && badGrantHours.json.error === 'invalid_hours');

  const badSlug = await H.req(base, 'POST', '/api/red-packets', {
    slug: 'nope-nope-01', type: 'lucky', unit: 'tokens', total: 1000, count: 3,
  }, rootToken);
  H.check('slug 对不上自己的 Key 404', badSlug.status === 404 && badSlug.json.error === 'key_not_found');

  const badType = await H.req(base, 'POST', '/api/red-packets', {
    slug: 'rp-source-01', type: 'weird', unit: 'tokens', total: 1000, count: 3,
  }, rootToken);
  H.check('类型非法 400', badType.status === 400 && badType.json.error === 'invalid_red_packet_type');

  const badUnit = await H.req(base, 'POST', '/api/red-packets', {
    slug: 'rp-source-01', type: 'lucky', unit: 'widgets', total: 10, count: 2,
  }, rootToken);
  H.check('额度单位非法 400', badUnit.status === 400 && badUnit.json.error === 'invalid_red_packet_unit');

  const bigRequests = await H.req(base, 'POST', '/api/red-packets', {
    slug: 'rp-source-01', type: 'normal', unit: 'requests', perAmount: 200000, count: 1,
  }, rootToken);
  H.check('调用次数超上限 400', bigRequests.status === 400 &&
    (bigRequests.json.error === 'red_packet_too_large' || bigRequests.json.error === 'invalid_red_packet_amount'),
    bigRequests.text.slice(0, 160));

  const tooSmall = await H.req(base, 'POST', '/api/red-packets', {
    slug: 'rp-source-01', type: 'lucky', unit: 'cost', total: 0.05, count: 10,
  }, rootToken);
  H.check('总额不够分（金额最小 1 分）400', tooSmall.status === 400 && tooSmall.json.error === 'amount_too_small_for_count');

  // ---------- 2. 管理员免费 + 拼手气切分 ----------
  console.log('--- 2. 管理员发拼手气红包 ---');
  const before = await H.req(base, 'GET', '/api/points', null, rootToken);
  const lucky = await H.req(base, 'POST', '/api/red-packets', {
    slug: 'rp-source-01', type: 'lucky', unit: 'tokens', total: 1000, count: 4,
    claimHours: 2, grantHours: 1, note: '测试红包',
  }, rootToken);
  H.check('管理员发红包 200', ok(lucky), lucky.text.slice(0, 200));
  H.check('管理员免费', lucky.json && lucky.json.free === true);
  const after = await H.req(base, 'GET', '/api/points', null, rootToken);
  H.check('管理员积分不变', before.json.balance === after.json.balance,
    before.json.balance + ' -> ' + after.json.balance);

  const envId = lucky.json.packet.id;
  H.check('红包 ID 为 16 位 hex', /^[0-9a-f]{16}$/.test(envId), envId);
  H.check('领取页路径 /red/<id>', lucky.json.packet.claimPath === '/red/' + envId);
  H.check('份数与总额回显', lucky.json.packet.count === 4 && lucky.json.packet.total === 1000);

  const doc = H.readData('red_packets');
  const raw = doc.items.find((e) => e.id === envId);
  H.check('切分份数正确', Array.isArray(raw.shares) && raw.shares.length === 4);
  H.check('拼手气各份之和等于总额', raw.shares.reduce((a, b) => a + Number(b), 0) === 1000, raw.shares.join(','));
  H.check('每份至少 1', raw.shares.every((s) => Number(s) >= 1), raw.shares.join(','));
  const rawText = JSON.stringify(doc);
  H.check('红包文档无上游地址明文', rawText.indexOf('127.0.0.1') === -1);
  H.check('红包文档无上游 Key 明文', rawText.indexOf(UPSTREAM_KEY) === -1);
  H.check('红包文档无 slug 明文', rawText.indexOf('rp-source-01') === -1 && rawText.indexOf('"slug"') === -1);

  // ---------- 3. 普通红包：份数 × 单份限额 ----------
  console.log('--- 3. 普通红包 ---');
  const normal = await H.req(base, 'POST', '/api/red-packets', {
    slug: 'rp-source-01', type: 'normal', unit: 'tokens', perAmount: 1000, count: 1,
    claimHours: 1, grantHours: 1,
  }, rootToken);
  H.check('普通红包 200', ok(normal), normal.text.slice(0, 200));
  H.check('普通红包总额 = 单份 × 份数', normal.json.packet.total === 1000 && normal.json.packet.count === 1);
  const normalId = normal.json.packet.id;

  // ---------- 4. 领取（接口层：人机验证 + 去重） ----------
  console.log('--- 4. 领取 ---');
  const pub = await H.req(base, 'GET', '/api/red-packets/' + envId);
  H.check('匿名可看红包信息', ok(pub) && pub.json.packet.remaining === 4, pub.text.slice(0, 160));
  H.check('公开视图不含领取明细', pub.json.packet.claims === undefined);

  const missing = await H.req(base, 'GET', '/api/red-packets/ffffffffffffffff');
  H.check('不存在的红包 404', missing.status === 404 && missing.json.error === 'red_packet_not_found');

  const noCaptcha = await H.req(base, 'POST', '/api/red-packets/' + envId + '/claim', { fp: 'device-aaaa-0001' });
  H.check('缺人机验证 400', noCaptcha.status === 400 && noCaptcha.json.error === 'captcha_invalid');

  const badFp = await H.req(base, 'POST', '/api/red-packets/' + envId + '/claim',
    Object.assign({ fp: 'x' }, await H.loginCaptcha(base)));
  H.check('指纹太短 400', badFp.status === 400 && badFp.json.error === 'invalid_fingerprint');

  const cap = await H.loginCaptcha(base);
  const claimed = await H.req(base, 'POST', '/api/red-packets/' + envId + '/claim',
    Object.assign({ fp: 'device-aaaa-0001' }, cap));
  H.check('领取成功 200', ok(claimed), claimed.text.slice(0, 200));
  const grantSlug = claimed.json && claimed.json.slug;
  H.check('返回授权 slug（32 hex）', typeof grantSlug === 'string' && /^[0-9a-f]{32}$/.test(grantSlug), grantSlug);
  H.check('返回授权地址 /u/<用户>/<红包ID>/<slug>',
    claimed.json.path === '/u/' + encodeURIComponent(root.username) + '/' + envId + '/' + grantSlug, claimed.json.path);
  H.check('领取金额 > 0', claimed.json.amount > 0);
  H.check('剩余份数递减', claimed.json.remaining === 3);
  const claimExpiry = Date.parse(claimed.json.expiresAt);
  H.check('授权时效不超过 24h', Number.isFinite(claimExpiry) && claimExpiry - Date.now() <= 24 * 3600 * 1000 + 5000);
  // 授权地址的到期时间永远不晚于红包截止：红包过期后，已发出的地址也一定同时失效
  const envExpiry = typeof pub.json.packet.expiresAt === 'number'
    ? pub.json.packet.expiresAt
    : Date.parse(pub.json.packet.expiresAt);
  H.check('授权到期不晚于红包截止',
    Number.isFinite(claimExpiry) && Number.isFinite(envExpiry) && claimExpiry <= envExpiry + 1000,
    claimed.json.expiresAt + ' vs ' + new Date(envExpiry).toISOString());

  const again = await H.req(base, 'POST', '/api/red-packets/' + envId + '/claim',
    Object.assign({ fp: 'device-aaaa-0001' }, await H.loginCaptcha(base)));
  H.check('同一设备指纹重复领取 409', again.status === 409 && again.json.error === 'already_claimed');

  const otherFp = await H.req(base, 'POST', '/api/red-packets/' + envId + '/claim',
    Object.assign({ fp: 'device-bbbb-0002' }, await H.loginCaptcha(base)));
  H.check('同一 IP 换个指纹也 409', otherFp.status === 409 && otherFp.json.error === 'already_claimed',
    otherFp.status + ' ' + otherFp.text.slice(0, 160));

  // ---------- 5. 授权地址中继 ----------
  console.log('--- 5. 授权地址中继 ---');
  const grantPath = claimed.json.path + '/v1/chat/completions';
  const models = await H.req(base, 'GET', claimed.json.path + '/v1/models', null);
  H.check('授权地址可列模型', models.status === 200 && models.json && Array.isArray(models.json.data), models.text.slice(0, 160));
  const relayed = await chat(base, grantPath);
  H.check('授权地址可调用中继', relayed.status === 200 && relayed.json && relayed.json.choices, relayed.text.slice(0, 200));
  H.check('上游收到请求', upCalls > 0);

  // 用量归集：授权地址消耗的额度同时记到「发红包的那条 Key」上，
  // 这样 /keys 里的总消耗与总额度都能看到红包花掉的量（拉模型清单是 GET、不算调用）。
  const srcKeyId = keyRes.json.key.id;
  const srcLife = stats.getKeyLifetime(srcKeyId);
  H.check('红包用量归集到原 Key', srcLife.in === 600 && srcLife.out === 600 && srcLife.requests === 1,
    JSON.stringify(srcLife));
  H.check('红包用量不重复计用户用量', stats.getUserLifetime(adminId).in === 600,
    JSON.stringify(stats.getUserLifetime(adminId)));
  const srcKeyRow = H.readData('keys').find((k) => k.id === srcKeyId);
  H.check('授权 Key 记录原 Key 引用', !!srcKeyRow && srcKeyRow.redPacketId === '', String(srcKeyRow && srcKeyRow.id));
  const grantRow0 = H.readData('keys').find((k) => k.redPacketId === envId);
  H.check('授权 Key 落盘带原 Key id', !!grantRow0 && grantRow0.redSourceKeyId === srcKeyId,
    JSON.stringify(grantRow0 && grantRow0.redSourceKeyId));
  const keysAfterRelay = await H.req(base, 'GET', '/api/keys', null, rootToken);
  const srcSafe = keysAfterRelay.json.keys.find((k) => k.id === srcKeyId);
  H.check('原 Key 接口口径含红包用量', !!srcSafe && srcSafe.totalUsage.in === 600 &&
    srcSafe.quota.usedTokens === 1200, JSON.stringify(srcSafe && srcSafe.totalUsage));

  const shortPath = '/u/' + encodeURIComponent(root.username) + '/' + grantSlug + '/v1/chat/completions';
  const shortDenied = await chat(base, shortPath);
  H.check('授权 slug 走短地址 401', shortDenied.status === 401, shortDenied.status + ' ' + shortDenied.text.slice(0, 120));

  const wrongEnv = '/u/' + encodeURIComponent(root.username) + '/0000000000000000/' + grantSlug + '/v1/chat/completions';
  const wrongEnvRes = await chat(base, wrongEnv);
  H.check('红包 ID 对不上 401', wrongEnvRes.status === 401);

  const notAi = await H.req(base, 'GET', claimed.json.path + '/admin', null);
  H.check('授权地址仍然只放行 AI 端点', notAi.status === 404 && notAi.json.error === 'not_an_ai_endpoint');

  const list = await H.req(base, 'GET', '/api/keys', null, rootToken);
  H.check('授权 Key 不出现在密钥列表', list.json.keys.length === 1 && list.json.keys[0].slug === undefined,
    String(list.json.keys.length));
  const keysDoc = H.readData('keys');
  const grantRecords = keysDoc.filter((k) => k.redPacketId === envId);
  H.check('授权 Key 落盘带 redPacketId', grantRecords.length === 1 && grantRecords[0].userId === adminId,
    'grants=' + grantRecords.length + ' adminId=' + adminId + ' rpIds=' + JSON.stringify(keysDoc.map((k) => k.redPacketId)));
  H.check('授权 Key 只存 slugHash', grantRecords[0].slug === undefined && /^[0-9a-f]{64}$/.test(grantRecords[0].slugHash));
  H.check('授权额度只锁一份（另一维度显式不限）',
    grantRecords[0].totalLimit.maxTokens === claimed.json.amount && grantRecords[0].totalLimit.maxCost === 0,
    JSON.stringify(grantRecords[0].totalLimit));

  // ---------- 6. 额度 ----------
  console.log('--- 6. 授权额度用完即拒绝 ---');
  const nCap = await H.loginCaptcha(base);
  const nClaim = await H.req(base, 'POST', '/api/red-packets/' + normalId + '/claim',
    Object.assign({ fp: 'device-cccc-0003' }, nCap));
  H.check('普通红包领取成功', ok(nClaim), nClaim.text.slice(0, 160));
  H.check('普通红包每份额度 = 单份限额', nClaim.json.amount === 1000);
  const nPath = nClaim.json.path + '/v1/chat/completions';
  const first = await chat(base, nPath);
  H.check('第一次调用 200', first.status === 200, first.text.slice(0, 160));
  const second = await chat(base, nPath);
  H.check('额度用完后再调用 403', second.status === 403 &&
    second.json.error === 'total_token_limit_exceeded', second.status + ' ' + second.text.slice(0, 160));

  // ---------- 6b. 调用次数额度 ----------
  console.log('--- 6b. 调用次数额度 ---');
  const reqPkt = await H.req(base, 'POST', '/api/red-packets', {
    slug: 'rp-source-01', type: 'normal', unit: 'requests', perAmount: 2, count: 1,
    claimHours: 1, grantHours: 1,
  }, rootToken);
  H.check('调用次数红包创建成功', ok(reqPkt) && reqPkt.json.packet.unit === 'requests' &&
    reqPkt.json.packet.total === 2, reqPkt.text.slice(0, 160));
  const reqClaim = await H.req(base, 'POST', '/api/red-packets/' + reqPkt.json.packet.id + '/claim',
    Object.assign({ fp: 'device-req-0001' }, await H.loginCaptcha(base)));
  H.check('调用次数红包领取成功', ok(reqClaim) && reqClaim.json.amount === 2, reqClaim.text.slice(0, 160));
  const reqPath = reqClaim.json.path + '/v1/chat/completions';
  const rq1 = await chat(base, reqPath);
  const rq2 = await chat(base, reqPath);
  const rq3 = await chat(base, reqPath);
  H.check('两次调用都在额度内', rq1.status === 200 && rq2.status === 200, rq1.status + '/' + rq2.status);
  H.check('第三次调用因次数上限被拒', rq3.status === 403 && rq3.json.error === 'total_request_limit_exceeded',
    rq3.status + ' ' + rq3.text.slice(0, 160));
  const reqKeyRow = H.readData('keys').find((k) => k.redPacketId === reqPkt.json.packet.id);
  H.check('授权 Key 只锁调用次数', reqKeyRow && reqKeyRow.totalLimit.maxRequests === 2 &&
    reqKeyRow.totalLimit.maxTokens === 0 && reqKeyRow.totalLimit.maxCost === 0,
    JSON.stringify(reqKeyRow && reqKeyRow.totalLimit));

  const luckyReq = await H.req(base, 'POST', '/api/red-packets', {
    slug: 'rp-source-01', type: 'lucky', unit: 'requests', total: 5, count: 3,
    claimHours: 1, grantHours: 1,
  }, rootToken);
  const luckyShares = H.readData('red_packets').items.find((e) => e.id === luckyReq.json.packet.id).shares;
  H.check('拼手气按次数切分', luckyShares.length === 3 &&
    luckyShares.reduce((a, b) => a + Number(b), 0) === 5 &&
    luckyShares.every((s) => Number(s) >= 1), luckyShares.join(','));

  // ---------- 6c. 状态页：每一份的用量 ----------
  console.log('--- 6c. 状态页用量 ---');
  const stReq = await H.req(base, 'GET', '/api/red-packets/' + reqPkt.json.packet.id + '/status', null, rootToken);
  H.check('状态接口 200 且含领取明细', ok(stReq) && Array.isArray(stReq.json.grants) &&
    stReq.json.grants.length === 1, stReq.text.slice(0, 200));
  const g0 = stReq.json.grants[0];
  H.check('状态：次数用量与剩余', g0.used === 2 && g0.remaining === 0 && g0.max === 2,
    'used=' + g0.used + ' remaining=' + g0.remaining + ' max=' + g0.max);
  H.check('状态：额度用尽标记', g0.state === 'exhausted' && g0.progress === 100, g0.state);
  H.check('状态：总体进度', stReq.json.summary.used === 2 && stReq.json.summary.progress === 100,
    JSON.stringify(stReq.json.summary));
  H.check('状态：授权到期不晚于红包截止',
    Date.parse(g0.expiresAt) <= Number(stReq.json.packet.expiresAt) + 1000,
    g0.expiresAt + ' vs ' + new Date(Number(stReq.json.packet.expiresAt)).toISOString());

  // token 维度：实际烧掉 1200，但显示的「已用」封顶在这一份的 1000
  const stTok = await H.req(base, 'GET', '/api/red-packets/' + normalId + '/status', null, rootToken);
  const gt = stTok.json.grants[0];
  H.check('状态：token 实际用量与封顶后的已用',
    gt.usage.tokens === 1200 && gt.used === 1000 && gt.remaining === 0,
    JSON.stringify({ used: gt.used, usage: gt.usage }).slice(0, 200));

  const anonStatus = await H.req(base, 'GET', '/api/red-packets/' + normalId + '/status');
  H.check('状态页需要登录', anonStatus.status === 401, anonStatus.status + ' ' + anonStatus.text.slice(0, 120));
  const otherUser = await H.makeUser(base, rootToken, 'rpother');
  const forbiddenStatus = await H.req(base, 'GET', '/api/red-packets/' + normalId + '/status', null, otherUser.token);
  H.check('非属主看状态 403', forbiddenStatus.status === 403 && forbiddenStatus.json.error === 'forbidden',
    forbiddenStatus.status + ' ' + forbiddenStatus.text.slice(0, 120));

  // ---------- 6d. 空闲回收 ----------
  console.log('--- 6d. 空闲回收 ---');
  const prevIdleEnv = process.env.VEIL_REDPACKET_IDLE_HOURS;
  process.env.VEIL_REDPACKET_IDLE_HOURS = '0';
  const offRes = await redPackets.pruneIdleGrants();
  H.check('空闲回收可关闭', offRes.disabled === true && offRes.removed === 0, JSON.stringify(offRes));
  process.env.VEIL_REDPACKET_IDLE_HOURS = '1';

  const idlePkt = await H.req(base, 'POST', '/api/red-packets', {
    slug: 'rp-source-01', type: 'normal', unit: 'tokens', perAmount: 500, count: 1,
    claimHours: 24, grantHours: 24,
  }, rootToken);
  const idleId = idlePkt.json.packet.id;
  const idleClaim = await H.req(base, 'POST', '/api/red-packets/' + idleId + '/claim',
    Object.assign({ fp: 'device-idle-0001' }, await H.loginCaptcha(base)));
  H.check('空闲用例领取成功', ok(idleClaim), idleClaim.text.slice(0, 160));
  const idleView = await H.req(base, 'GET', '/api/red-packets/' + idleId);
  H.check('领取页拿到空闲窗口（默认 1 小时）', idleView.json.packet.idleHours === 1,
    'idleHours=' + idleView.json.packet.idleHours);

  // 只拉模型清单：不计入调用，也不刷新空闲计时
  const modelsRes = await H.req(base, 'GET', idleClaim.json.path + '/v1/models', null);
  H.check('模型清单请求 200', modelsRes.status === 200, modelsRes.text.slice(0, 120));
  await redPackets.flushUsage();
  const docAfterModels = H.readData('red_packets').items.find((e) => e.id === idleId);
  H.check('拉模型清单不算调用（不刷新空闲计时）', docAfterModels.claims[0].lastUsedAt === 0,
    'lastUsedAt=' + docAfterModels.claims[0].lastUsedAt);

  // 把领取时间推早两小时：窗口内确实没有调用 → 回收
  const docIdle = H.readData('red_packets');
  const envIdle = docIdle.items.find((e) => e.id === idleId);
  envIdle.claims[0].at = Date.now() - 2 * 3600 * 1000;
  envIdle.claims[0].lastUsedAt = 0;
  await store.write('red_packets', docIdle);
  const prunedIdle = await redPackets.pruneIdleGrants();
  H.check('空闲超时回收 1 份', prunedIdle.removed === 1, JSON.stringify(prunedIdle));
  const docRevoked = H.readData('red_packets').items.find((e) => e.id === idleId);
  H.check('回收后留下 revokedAt 标记',
    docRevoked.claims[0].revokedAt > 0 && docRevoked.claims[0].revokedReason === 'unused');
  H.check('回收后授权 Key 已删除', !H.readData('keys').some((k) => k.id === docRevoked.claims[0].grantKeyId));
  const afterRevoke = await chat(base, idleClaim.json.path + '/v1/chat/completions');
  H.check('回收后地址 401', afterRevoke.status === 401, afterRevoke.status + ' ' + afterRevoke.text.slice(0, 120));
  const idleStatus = await H.req(base, 'GET', '/api/red-packets/' + idleId + '/status', null, rootToken);
  H.check('状态页显示已回收', idleStatus.json.grants[0].state === 'revoked' &&
    idleStatus.json.summary.counts.revoked === 1, JSON.stringify(idleStatus.json.summary.counts));

  // 有调用就不回收：最近调用在窗口内即使领取时间很早也保留
  const livePkt = await H.req(base, 'POST', '/api/red-packets', {
    slug: 'rp-source-01', type: 'normal', unit: 'tokens', perAmount: 500, count: 1,
    claimHours: 24, grantHours: 24,
  }, rootToken);
  const liveId = livePkt.json.packet.id;
  const liveClaim = await H.req(base, 'POST', '/api/red-packets/' + liveId + '/claim',
    Object.assign({ fp: 'device-idle-0002' }, await H.loginCaptcha(base)));
  const liveChat = await chat(base, liveClaim.json.path + '/v1/chat/completions');
  H.check('有调用用例 200', liveChat.status === 200, liveChat.text.slice(0, 120));
  await redPackets.flushUsage();
  const liveDoc = H.readData('red_packets').items.find((e) => e.id === liveId);
  H.check('调用后落盘 lastUsedAt', liveDoc.claims[0].lastUsedAt > 0,
    'lastUsedAt=' + liveDoc.claims[0].lastUsedAt);
  // 用过就不再回收：调用过的地址只按自己的到期时间失效，回收窗口只管「领了不用」
  const docLiveOld = H.readData('red_packets');
  docLiveOld.items.find((e) => e.id === liveId).claims[0].at = Date.now() - 2 * 3600 * 1000;
  await store.write('red_packets', docLiveOld);
  const prunedLive = await redPackets.pruneIdleGrants();
  H.check('用过的地址不被回收', prunedLive.removed === 0, JSON.stringify(prunedLive));
  // lastUsedAt 是 60 秒一次的落盘值：抹掉它、再把领取时间推早，只要授权 Key 的
  // 生命周期里有请求计数（服务重启后没来得及落盘的场景），同样不该删。
  const docLiveWiped = H.readData('red_packets');
  const wipedClaim = docLiveWiped.items.find((e) => e.id === liveId).claims[0];
  wipedClaim.lastUsedAt = 0;
  wipedClaim.at = Date.now() - 3 * 3600 * 1000;
  await store.write('red_packets', docLiveWiped);
  const prunedWiped = await redPackets.pruneIdleGrants();
  H.check('没用落盘证据也不误删（有请求计数）', prunedWiped.removed === 0, JSON.stringify(prunedWiped));
  const stillAlive = await chat(base, liveClaim.json.path + '/v1/chat/completions');
  H.check('用过的地址没有失效', stillAlive.status !== 401,
    stillAlive.status + ' ' + stillAlive.text.slice(0, 120));

  // 关闭时领取页不声明空闲失效
  process.env.VEIL_REDPACKET_IDLE_HOURS = '0';
  const offView = await H.req(base, 'GET', '/api/red-packets/' + idleId);
  H.check('关闭时空闲窗口为 0', offView.json.packet.idleHours === 0);
  if (prevIdleEnv === undefined) delete process.env.VEIL_REDPACKET_IDLE_HOURS;
  else process.env.VEIL_REDPACKET_IDLE_HOURS = prevIdleEnv;

  // ---------- 7. 属主视图 / 撤销 / 过期 ----------
  console.log('--- 7. 属主视图、撤销与过期 ---');
  const mine = await H.req(base, 'GET', '/api/red-packets', null, rootToken);
  H.check('属主列表含全部红包', mine.json.packets.length === 6, String(mine.json.packets.length));
  const mineLucky = mine.json.packets.find((p) => p.id === envId);
  H.check('属主视图含领取明细', mineLucky.claims.length === 1 && mineLucky.claims[0].amount > 0,
    'claims=' + JSON.stringify(mineLucky.claims));
  H.check('领取明细只有摘要', typeof mineLucky.claims[0].ipHash === 'string' &&
    mineLucky.claims[0].ipHash.length === 12);
  H.check('属主视图标记 mine', mineLucky.mine === true);

  const guestList = await H.req(base, 'GET', '/api/red-packets');
  H.check('未登录看不了属主列表', guestList.status === 401);

  const cancel = await H.req(base, 'DELETE', '/api/red-packets/' + envId, null, rootToken);
  H.check('撤销红包 200', ok(cancel) && cancel.json.status === 'cancelled');
  const afterCancel = await H.req(base, 'POST', '/api/red-packets/' + envId + '/claim',
    Object.assign({ fp: 'device-dddd-0004' }, await H.loginCaptcha(base)));
  H.check('撤销后领取 410', afterCancel.status === 410 && afterCancel.json.error === 'red_packet_cancelled');

  // 过期：新建一个红包，把文档里的 expiresAt 推到过去（模拟时间流逝）
  const expireRes = await H.req(base, 'POST', '/api/red-packets', {
    slug: 'rp-source-01', type: 'lucky', unit: 'tokens', total: 300, count: 3,
    claimHours: 1, grantHours: 1,
  }, rootToken);
  const expireTarget = expireRes.json.packet.id;
  const d = H.readData('red_packets');
  d.items.find((e) => e.id === expireTarget).expiresAt = Date.now() - 1000;
  await store.write('red_packets', d);
  const keysBeforeExpiredClaim = H.readData('keys').length;
  const expiredClaim = await H.req(base, 'POST', '/api/red-packets/' + expireTarget + '/claim',
    Object.assign({ fp: 'device-eeee-0005' }, await H.loginCaptcha(base)));
  H.check('过期红包领取 410', expiredClaim.status === 410 && expiredClaim.json.error === 'red_packet_expired',
    expiredClaim.status + ' ' + expiredClaim.text.slice(0, 160));
  // 过期后领取必须在签发之前就被拦住：不产生授权 Key，也就不产生 slug
  const keysAfterExpiredClaim = H.readData('keys').length;
  H.check('过期红包不产生新的授权 Key', keysAfterExpiredClaim === keysBeforeExpiredClaim,
    keysBeforeExpiredClaim + ' -> ' + keysAfterExpiredClaim);
  const expiredView = await H.req(base, 'GET', '/api/red-packets/' + expireTarget);
  H.check('过期红包状态 expired', expiredView.json.packet.status === 'expired', expiredView.text.slice(0, 160));

  // 源 Key 被删 / 过期 → 红包作废（410）
  const keyGoneRes = await H.req(base, 'POST', '/api/red-packets', {
    slug: 'rp-source-01', type: 'normal', unit: 'tokens', perAmount: 500, count: 1,
    claimHours: 1, grantHours: 1,
  }, rootToken);
  const keyGoneId = keyGoneRes.json.packet.id;
  const pd = H.readData('red_packets');
  const envRow = pd.items.find((e) => e.id === keyGoneId);
  const keysDoc2 = H.readData('keys');
  const srcRow = keysDoc2.find((k) => k.id === envRow.keyId);
  const keepExpiry = srcRow.expiresAt;
  srcRow.expiresAt = new Date(Date.now() - 1000).toISOString();
  await store.write('keys', keysDoc2);
  const gone = await H.req(base, 'POST', '/api/red-packets/' + keyGoneId + '/claim',
    Object.assign({ fp: 'device-ffff-0006' }, await H.loginCaptcha(base)));
  H.check('源 Key 过期后红包作废 410', gone.status === 410 && gone.json.error === 'red_packet_key_gone',
    gone.status + ' ' + gone.text.slice(0, 160));
  keysDoc2.find((k) => k.id === envRow.keyId).expiresAt = keepExpiry;
  await store.write('keys', keysDoc2);

  // ---------- 8. 模块层：并发去重与清理 ----------
  console.log('--- 8. 模块层去重与清理 ---');
  const adminUser = { id: adminId, username: root.username, role: 'root' };
  const many = await redPackets.create({
    user: adminUser, slug: 'rp-source-01', type: 'lucky', unit: 'cost', total: 1, count: 3,
    claimHours: 1, grantHours: 1,
  });
  const c1 = await redPackets.claim({
    id: many.id, fp: 'device-module-01', ipHash: 'hash-ip-1', aggregate: false,
  });
  H.check('模块：第一份领取成功', c1.amount > 0 && c1.remaining === 2, JSON.stringify(c1).slice(0, 160));
  const dupIp = await redPackets.claim({ id: many.id, fp: 'device-module-02', ipHash: 'hash-ip-1', aggregate: false })
    .then(() => 0, (err) => err.code);
  H.check('模块：同 IP 换指纹 409', dupIp === 409);
  const c2 = await redPackets.claim({ id: many.id, fp: 'device-module-03', ipHash: 'hash-ip-2', aggregate: false });
  H.check('模块：第三个 IP 可以继续领', c2.remaining === 1);
  const agg1 = await redPackets.claim({ id: many.id, fp: 'device-module-04', ipHash: 'edge:frp', aggregate: true });
  H.check('模块：聚合身份只按指纹去重', agg1.remaining === 0);
  const empty = await redPackets.claim({ id: many.id, fp: 'device-module-05', ipHash: 'hash-ip-9', aggregate: false })
    .then(() => 0, (err) => err.code);
  H.check('模块：领完再领 409', empty === 409);

  const keptOpen = await redPackets.create({
    user: adminUser, slug: 'rp-source-01', type: 'normal', unit: 'tokens', perAmount: 100, count: 2,
    claimHours: 1, grantHours: 1,
  });
  const before9 = H.readData('red_packets').items.length;
  const pruned = await redPackets.pruneExpired();
  const after9 = H.readData('red_packets').items.length;
  H.check('清理不删进行中的红包', after9 === before9 && pruned === 0,
    before9 + ' -> ' + after9 + ' pruned=' + pruned);
  H.check('进行中的红包仍在', H.readData('red_packets').items.some((e) => e.id === keptOpen.id));

  // 手工把过期时间推到两天前，再清理
  const d2 = H.readData('red_packets');
  d2.items.find((e) => e.id === keptOpen.id).expiresAt = Date.now() - 48 * 3600 * 1000;
  await store.write('red_packets', d2);
  const pruned2 = await redPackets.pruneExpired();
  H.check('清理删掉结束超过一天的条目', pruned2 === 1 &&
    !H.readData('red_packets').items.some((e) => e.id === keptOpen.id), 'pruned=' + pruned2);

  // ---------- 9. 空闲窗口的站内设置 ----------
  console.log('--- 9. 空闲窗口设置 ---');
  const settings0 = await H.req(base, 'GET', '/api/admin/settings', null, rootToken);
  H.check('管理设置可读', settings0.status === 200 &&
    settings0.json.redPacket && typeof settings0.json.redPacket.idleHours === 'number',
    settings0.text.slice(0, 160));
  const settingsForbidden = await H.req(base, 'GET', '/api/admin/settings', null, otherUser.token);
  H.check('普通用户读设置 403', settingsForbidden.status === 403);
  const settingsAnon = await H.req(base, 'GET', '/api/admin/settings');
  H.check('匿名读设置 401', settingsAnon.status === 401);

  const putThree = await H.req(base, 'PUT', '/api/admin/settings', { redPacketIdleHours: 3 }, rootToken);
  H.check('保存 3 小时', putThree.status === 200 && putThree.json.redPacket.idleHours === 3 &&
    putThree.json.redPacket.stored === 3, putThree.text.slice(0, 160));
  const viewAfterPut = await H.req(base, 'GET', '/api/red-packets/' + idleId);
  H.check('领取页立即读到 3 小时（无需重启）', viewAfterPut.json.packet.idleHours === 3,
    'idleHours=' + viewAfterPut.json.packet.idleHours);

  const putOff = await H.req(base, 'PUT', '/api/admin/settings', { redPacketIdleHours: 0 }, rootToken);
  H.check('保存 0 = 关闭', putOff.status === 200 && putOff.json.redPacket.idleHours === 0);
  const pruneOff = await redPackets.pruneIdleGrants();
  H.check('关闭后不回收', pruneOff.disabled === true && pruneOff.removed === 0, JSON.stringify(pruneOff));

  const putBad = await H.req(base, 'PUT', '/api/admin/settings', { redPacketIdleHours: 99 }, rootToken);
  H.check('越界小时数 400', putBad.status === 400 && putBad.json.error === 'invalid_idle_hours');
  const putNull = await H.req(base, 'PUT', '/api/admin/settings', { redPacketIdleHours: null }, rootToken);
  H.check('清空回落默认值', putNull.status === 200 && putNull.json.redPacket.stored === null &&
    putNull.json.redPacket.idleHours === putNull.json.redPacket.env, putNull.text.slice(0, 160));

  // ---------- 9b. 每个红包自己的空闲窗口 ----------
  console.log('--- 9b. 每个红包的空闲窗口 ---');
  process.env.VEIL_REDPACKET_IDLE_HOURS = '1';
  const FP9B = { 'x-veil-fp': 'rp-test-device-9b' };
  const ownIdle = await H.req(base, 'POST', '/api/red-packets', {
    slug: 'rp-source-01', type: 'normal', unit: 'tokens', perAmount: 200, count: 1,
    claimHours: 24, grantHours: 24, idleHours: 5,
  }, rootToken, FP9B);
  H.check('红包可单独配置空闲窗口', ok(ownIdle) && ownIdle.json.packet.idleHours === 5 &&
    ownIdle.json.packet.idleHoursOwn === 5, ownIdle.text.slice(0, 160));
  const ownView = await H.req(base, 'GET', '/api/red-packets/' + ownIdle.json.packet.id);
  H.check('领取页读到该红包自己的窗口', ownView.json.packet.idleHours === 5 &&
    ownView.json.packet.idleHoursOwn === 5, 'idleHours=' + ownView.json.packet.idleHours);

  const ownOff = await H.req(base, 'POST', '/api/red-packets', {
    slug: 'rp-source-01', type: 'normal', unit: 'tokens', perAmount: 200, count: 1,
    claimHours: 24, grantHours: 24, idleHours: 0,
  }, rootToken, FP9B);
  H.check('红包可单独关闭回收', ok(ownOff) && ownOff.json.packet.idleHours === 0 &&
    ownOff.json.packet.idleHoursOwn === 0, ownOff.text.slice(0, 160));
  const ownOffView = await H.req(base, 'GET', '/api/red-packets/' + ownOff.json.packet.id);
  H.check('关闭时领取页不声明空闲失效', ownOffView.json.packet.idleHours === 0);

  const badIdle = await H.req(base, 'POST', '/api/red-packets', {
    slug: 'rp-source-01', type: 'normal', unit: 'tokens', perAmount: 200, count: 1,
    claimHours: 24, grantHours: 24, idleHours: 25,
  }, rootToken, FP9B);
  H.check('单独的窗口越界 400', badIdle.status === 400 && badIdle.json.error === 'invalid_idle_hours');

  // 站点关掉回收，但两个红包各自设了窗口：只回收「1 小时」那个
  process.env.VEIL_REDPACKET_IDLE_HOURS = '0';
  const keepOwner = await H.req(base, 'POST', '/api/red-packets', {
    slug: 'rp-source-01', type: 'normal', unit: 'tokens', perAmount: 200, count: 1,
    claimHours: 24, grantHours: 24, idleHours: 0,
  }, rootToken, FP9B);
  const revokeOwner = await H.req(base, 'POST', '/api/red-packets', {
    slug: 'rp-source-01', type: 'normal', unit: 'tokens', perAmount: 200, count: 1,
    claimHours: 24, grantHours: 24, idleHours: 1,
  }, rootToken, FP9B);
  const keepClaim = await H.req(base, 'POST', '/api/red-packets/' + keepOwner.json.packet.id + '/claim',
    Object.assign({ fp: 'device-own-0001' }, await H.loginCaptcha(base)));
  const revokeClaim = await H.req(base, 'POST', '/api/red-packets/' + revokeOwner.json.packet.id + '/claim',
    Object.assign({ fp: 'device-own-0002' }, await H.loginCaptcha(base)));
  H.check('两个红包都领取成功', ok(keepClaim) && ok(revokeClaim));
  const docOwn = H.readData('red_packets');
  for (const id of [keepOwner.json.packet.id, revokeOwner.json.packet.id]) {
    const envRow = docOwn.items.find((e) => e.id === id);
    envRow.claims[0].at = Date.now() - 2 * 3600 * 1000;
    envRow.claims[0].lastUsedAt = 0;
  }
  await store.write('red_packets', docOwn);
  const prunedOwn = await redPackets.pruneIdleGrants();
  H.check('只回收配置了窗口的那个红包', prunedOwn.removed === 1, JSON.stringify(prunedOwn));
  const keepDoc = H.readData('red_packets').items.find((e) => e.id === keepOwner.json.packet.id);
  const revokeDoc = H.readData('red_packets').items.find((e) => e.id === revokeOwner.json.packet.id);
  H.check('关闭回收的红包不受影响', !keepDoc.claims[0].revokedAt && keepDoc.claims[0].lastUsedAt === 0);
  H.check('配置了窗口的红包已回收', revokeDoc.claims[0].revokedAt > 0);
  if (prevIdleEnv === undefined) delete process.env.VEIL_REDPACKET_IDLE_HOURS;
  else process.env.VEIL_REDPACKET_IDLE_HOURS = prevIdleEnv;

  await upstream.close();
  await srv.stop();
  H.summary('redpackets');
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});