// VeilRelay · test/flow.test.js —— 后端主干流程端到端（零依赖，node 直跑）。
// 覆盖：初始化 → 登录 → 积分/签到 → 邀请码（积分扣费）→ 建 Key（10 积分）→
//       托管中继（同协议 + 跨协议双向 + 流式翻译）→ 限额/配额 → 统计 → 管理区 → 清理
'use strict';

const H = require('./helpers');
const auth = require('../lib/auth');
const proxy = require('../lib/proxy');
const keyManager = require('../lib/key-manager');
const stats = require('../lib/stats');

async function main() {
  H.reset();
  // 假上游在回环地址：放行 SSRF 检查（生产路径仍走真实实现）
  proxy.setAssertSafeUrlForTest(async () => true);
  keyManager.setAssertSafeUrlForTest(async () => true);

  // ---------- 假上游：三种协议 ----------
  const seen = [];
  const upstream = await H.fakeUpstream((req, res, body) => {
    seen.push({ url: req.url, method: req.method, headers: req.headers, body });
    const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/, '');
    if (auth !== 'sk-real-upstream-key') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'bad key from upstream' }));
      return;
    }
    // OpenAI 兼容（含流式）
    if (req.url.indexOf('/v1/chat/completions') !== -1) {
      if (body && body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: ' + JSON.stringify({ id: 'x', choices: [{ delta: { role: 'assistant', content: '' } }] }) + '\n\n');
        res.write('data: ' + JSON.stringify({ id: 'x', choices: [{ delta: { content: 'Hel' } }] }) + '\n\n');
        res.write('data: ' + JSON.stringify({ id: 'x', choices: [{ delta: { content: 'lo' } }] }) + '\n\n');
        res.write(
          'data: ' +
            JSON.stringify({
              id: 'x',
              choices: [{ delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: 7, completion_tokens: 11, total_tokens: 18 },
            }) +
            '\n\n'
        );
        res.end('data: [DONE]\n\n');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'cmpl-1',
          object: 'chat.completion',
          model: (body && body.model) || 'gpt-test',
          choices: [{ index: 0, message: { role: 'assistant', content: 'hello from upstream' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 9, total_tokens: 14 },
        })
      );
      return;
    }
    // Anthropic
    if (req.url.indexOf('/v1/messages') !== -1) {
      if (body && body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: message_start\ndata: ' + JSON.stringify({ type: 'message_start', message: { id: 'm', role: 'assistant', usage: { input_tokens: 3 } } }) + '\n\n');
        res.write('event: content_block_delta\ndata: ' + JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } }) + '\n\n');
        res.write('event: content_block_delta\ndata: ' + JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo' } }) + '\n\n');
        res.write('event: message_delta\ndata: ' + JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } }) + '\n\n');
        res.end('event: message_stop\ndata: ' + JSON.stringify({ type: 'message_stop' }) + '\n\n');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-test',
          content: [{ type: 'text', text: 'hello from anthropic' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 4, output_tokens: 6 },
        })
      );
      return;
    }
    // Gemini
    if (req.url.indexOf(':generateContent') !== -1 || req.url.indexOf(':streamGenerateContent') !== -1) {
      if (req.url.indexOf(':streamGenerateContent') !== -1) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: ' + JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Hel' }], role: 'model' } }] }) + '\n\n');
        res.write('data: ' + JSON.stringify({ candidates: [{ content: { parts: [{ text: 'lo' }], role: 'model' } }] }) + '\n\n');
        res.end('data: ' + JSON.stringify({ candidates: [{ content: { parts: [{ text: '' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3 } }) + '\n\n');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'hello from gemini' }], role: 'model' }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3, totalTokenCount: 5 },
          modelVersion: 'gemini-test',
        })
      );
      return;
    }
    // 模型清单
    if (req.url.indexOf('/v1/models') !== -1) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'gpt-test' }, { id: 'gpt-test-2' }] }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'unknown upstream path', path: req.url }));
  });

  const S = await H.start({ reset: false });

  // ---------- 1. 初始化与登录 ----------
  const health = await H.req(S.base, 'GET', '/api/health');
  H.check('health 200', health.status === 200 && health.json.ok === true);

  const probe = await H.req(S.base, 'GET', '/api/auth/register-admin');
  H.check('首次探测 needsInit=true', probe.status === 200 && probe.json.needsInit === true);

  await H.initRoot(S.base);
  const root = await H.login(S.base, 'admin', 'rootpassword123');
  H.check('root 登录返回 token/role', typeof root.token === 'string' && root.role === 'root');
  H.check('root scopes 含 admin', Array.isArray(root.scopes) && root.scopes.indexOf('admin') !== -1);

  const probe2 = await H.req(S.base, 'GET', '/api/auth/register-admin');
  H.check('初始化后 needsInit=false', probe2.json.needsInit === false);

  const me = await H.req(S.base, 'GET', '/api/auth/me', null, root.token);
  H.check('me 返回 role/points/scopes', me.status === 200 && me.json.role === 'root' && me.json.scopes.length >= 6);
  H.check('me 令牌列表不含明文 token', JSON.stringify(me.json.tokens).indexOf(root.token) === -1);

  // ---------- 2. 积分与签到 ----------
  const p0 = await H.req(S.base, 'GET', '/api/points', null, root.token);
  H.check('points 接口含 costs/checkin', p0.status === 200 && p0.json.costs.keyCreate === 10 && p0.json.costs.inviteCreate === 100);

  const c1 = await H.req(S.base, 'POST', '/api/user/checkin', {}, root.token);
  H.check('签到成功且奖励 10..30', c1.status === 200 && c1.json.points >= 10 && c1.json.points <= 30, JSON.stringify(c1.json));
  const c2 = await H.req(S.base, 'POST', '/api/user/checkin', {}, root.token);
  H.check('同日重复签到 429 cooldown', c2.status === 429 && c2.json.error === 'cooldown');

  // ---------- 3. 用户注册（邀请码）----------
  const invUser = await H.req(S.base, 'POST', '/api/invites', { ttlHours: 72 }, root.token);
  H.check('root 发码成功（免费）', invUser.status === 200 && typeof invUser.json.invite.code === 'string');
  const invCode = invUser.json.invite.code;

  const cap = (await H.req(S.base, 'GET', '/api/auth/captcha')).json;
  const badReg = await H.req(S.base, 'POST', '/api/auth/register', {
    username: 'alice', password: 'alicepassword', confirmPassword: 'alicepassword',
    inviteCode: 'deadbeef', captchaId: cap.captchaId, captchaAnswer: H.evalQuestion(cap.question),
  });
  H.check('错误邀请码 → 400 注册失败', badReg.status === 400);

  const cap2 = (await H.req(S.base, 'GET', '/api/auth/captcha')).json;
  const reg = await H.req(S.base, 'POST', '/api/auth/register', {
    username: 'alice', password: 'alicepassword', confirmPassword: 'alicepassword',
    inviteCode: invCode, captchaId: cap2.captchaId, captchaAnswer: H.evalQuestion(cap2.question),
  });
  H.check('邀请码注册成功', reg.status === 200 && reg.json.role === 'user', reg.text);
  const alice = await H.login(S.base, 'alice', 'alicepassword');
  H.check('新用户赠送 100 积分', (await H.req(S.base, 'GET', '/api/points', null, alice.token)).json.balance === 100);

  // ---------- 4. 用户发码需 100 积分 ----------
  const cap3 = (await H.req(S.base, 'GET', '/api/auth/captcha')).json;
  // 建 Key 只扣 10，余额 90，仍不够 100 的发码门槛
  const keyOk = await H.req(S.base, 'POST', '/api/keys', {
    slug: 'alice-slug-01', baseUrl: upstream.url, originalKey: 'sk-real-upstream-key',
    protocolFormat: 'openai', ttlHours: 24,
  }, alice.token);
  H.check('创建 Key 扣 10 积分后余额 90', keyOk.status === 200 && keyOk.json.balance === 90, keyOk.text.slice(0, 200));
  const keyId = keyOk.json.key.id;

  const noPoints = await H.req(S.base, 'POST', '/api/invites', {}, alice.token);
  H.check('积分不足发码 → 402', noPoints.status === 402 && noPoints.json.error === 'insufficient_points');

  // 人为把余额花到 5（低于 10），验证建 Key 402
  const aliceMe = await H.req(S.base, 'GET', '/api/auth/me', null, alice.token);
  await auth.spendPoints(aliceMe.json.id, 85, 'test_drain');

  const noPointsKey = await H.req(S.base, 'POST', '/api/keys', {
    slug: 'alice-slug-02', baseUrl: upstream.url, originalKey: 'sk-real-upstream-key',
    protocolFormat: 'openai', ttlHours: 24,
  }, alice.token);
  H.check('积分不足建 Key → 402 且不建 Key', noPointsKey.status === 402);
  const aliceKeys = await H.req(S.base, 'GET', '/api/keys', null, alice.token);
  H.check('失败建 Key 未留残迹', aliceKeys.json.keys.length === 1);

  // ---------- 5. 托管中继：同协议 ----------
  const relayPath = '/u/alice/alice-slug-01';
  const direct = await H.req(S.base, 'POST', relayPath + '/v1/chat/completions', {
    model: 'gpt-test', messages: [{ role: 'user', content: 'hi' }],
  });
  H.check('同协议中继 200', direct.status === 200, direct.text.slice(0, 200));
  H.check('中继响应原样（openai 结构）', direct.json && direct.json.choices && direct.json.choices[0].message.content === 'hello from upstream');
  H.check('上游收到真实 Key（替换占位头）', seen[seen.length - 1].headers.authorization === 'Bearer sk-real-upstream-key');
  H.check('上游 Host 保留域名', String(seen[seen.length - 1].headers.host).indexOf('127.0.0.1') === 0);

  // ---------- 6. 跨协议：openai 客户端 → anthropic 上游 ----------
  const keyAnthropic = await H.req(S.base, 'POST', '/api/keys', {
    slug: 'alice-slug-anth', baseUrl: upstream.url, originalKey: 'sk-real-upstream-key',
    protocolFormat: 'anthropic', ttlHours: 24,
  }, root.token);
  H.check('root 建 anthropic Key 免费且余额不变', keyAnthropic.status === 200 && keyAnthropic.json.charged === 0);

  const crossA = await H.req(S.base, 'POST', '/u/admin/alice-slug-anth/v1/chat/completions', {
    model: 'claude-test', messages: [{ role: 'system', content: 'be terse' }, { role: 'user', content: 'hi' }],
  });
  H.check('openai→anthropic 请求互译 200', crossA.status === 200, crossA.text.slice(0, 300));
  H.check('openai→anthropic 响应译回 openai 结构', crossA.json && crossA.json.choices && crossA.json.choices[0].message.content === 'hello from anthropic');
  const anthReq = seen.filter((s) => s.url.indexOf('/v1/messages') !== -1).pop();
  H.check('上游收到 anthropic 请求体（system 顶层 + max_tokens）', anthReq && anthReq.body.system === 'be terse' && anthReq.body.max_tokens >= 1);
  H.check('上游 anthropic 版本头自动补齐', anthReq && typeof anthReq.headers['anthropic-version'] === 'string');

  // ---------- 7. 跨协议：anthropic 客户端 → openai 上游 ----------
  const crossB = await H.req(S.base, 'POST', relayPath + '/v1/messages', {
    model: 'gpt-test', max_tokens: 64, system: 'be terse', messages: [{ role: 'user', content: 'hi' }],
  });
  H.check('anthropic→openai 请求互译 200', crossB.status === 200, crossB.text.slice(0, 300));
  H.check('anthropic→openai 响应译为 anthropic 结构', crossB.json && crossB.json.type === 'message' && crossB.json.content[0].text === 'hello from upstream');

  // ---------- 8. 跨协议：gemini ----------
  const keyGemini = await H.req(S.base, 'POST', '/api/keys', {
    slug: 'alice-slug-gem', baseUrl: upstream.url, originalKey: 'sk-real-upstream-key',
    protocolFormat: 'gemini', ttlHours: 24,
  }, root.token);
  H.check('root 建 gemini Key 成功', keyGemini.status === 200);
  const gem = await H.req(S.base, 'POST', '/u/admin/alice-slug-gem/v1/chat/completions', {
    model: 'gemini-test', messages: [{ role: 'user', content: 'hi' }],
  });
  H.check('openai→gemini 200 且译回 openai 结构', gem.status === 200 && gem.json.choices[0].message.content === 'hello from gemini', gem.text.slice(0, 300));
  const gemNative = await H.req(S.base, 'POST', '/u/admin/alice-slug-gem/v1beta/models/gemini-test:generateContent', {
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
  });
  H.check('gemini 原生同协议透传', gemNative.status === 200 && gemNative.json.candidates[0].content.parts[0].text === 'hello from gemini');

  // ---------- 9. 流式互译 ----------
  const streamA = await H.req(S.base, 'POST', '/u/admin/alice-slug-anth/v1/chat/completions', {
    model: 'claude-test', stream: true, messages: [{ role: 'user', content: 'hi' }],
  });
  H.check('openai 流式 → anthropic 上游：输出 openai SSE', streamA.status === 200 && streamA.text.indexOf('data: ') === 0);
  H.check('流式内容拼接正确', streamA.text.indexOf('Hel') !== -1 && streamA.text.indexOf('lo') !== -1);
  H.check('流式以 [DONE] 收尾', streamA.text.trim().endsWith('[DONE]'), streamA.text.slice(-80));

  const streamB = await H.req(S.base, 'POST', relayPath + '/v1/messages', {
    model: 'gpt-test', max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'hi' }],
  });
  H.check('anthropic 流式 → openai 上游：输出 anthropic SSE', streamB.status === 200 && streamB.text.indexOf('event: message_start') !== -1);
  H.check('anthropic 流式含 message_stop', streamB.text.indexOf('event: message_stop') !== -1);

  const streamC = await H.req(S.base, 'POST', '/u/admin/alice-slug-gem/v1/chat/completions', {
    model: 'gemini-test', stream: true, messages: [{ role: 'user', content: 'hi' }],
  });
  H.check('openai 流式 → gemini 上游 SSE 输出', streamC.status === 200 && streamC.text.indexOf('Hel') !== -1 && streamC.text.indexOf('[DONE]') !== -1);

  // ---------- 10. 统计 ----------
  await stats.flush();
  const statsMe = await H.req(S.base, 'GET', '/api/stats/overview', null, root.token);
  H.check('overview 含 me/keys/platform 四窗口', statsMe.status === 200 && ['24h', '3d', '7d', 'all'].every((w) => statsMe.json.me[w] && statsMe.json.platform[w]));
  const aliceOverview = await H.req(S.base, 'GET', '/api/stats/overview', null, alice.token);
  const aliceKeyTotals = aliceOverview.json.keys[keyId];
  H.check('Key 维度累计 token > 0', aliceKeyTotals && aliceKeyTotals.all.in + aliceKeyTotals.all.out > 0, JSON.stringify(aliceKeyTotals && aliceKeyTotals.all));
  H.check('Key 维度记录请求数', aliceKeyTotals && aliceKeyTotals.all.requests >= 1);

  const plat = await H.req(S.base, 'GET', '/api/public/stats');
  H.check('公开平台统计含请求计数', plat.status === 200 && plat.json.lifetime.requests >= 1);

  // ---------- 11. 限流 / 配额 ----------
  const rlKey = await H.req(S.base, 'POST', '/api/keys', {
    slug: 'alice-slug-rl', baseUrl: upstream.url, originalKey: 'sk-real-upstream-key',
    protocolFormat: 'openai', ttlHours: 24,
    ipLimit: { rpm: 2, tpm: 1000000 }, keyLimit: { rpm: 0, tpm: 0 },
  }, root.token);
  H.check('旧 ipLimit 仍可写入（兼容）', rlKey.status === 200 && rlKey.json.key.ipLimit.rpm === 2);
  const r1 = await H.req(S.base, 'POST', '/u/admin/alice-slug-rl/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'a' }] });
  const r2 = await H.req(S.base, 'POST', '/u/admin/alice-slug-rl/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'a' }] });
  const r3 = await H.req(S.base, 'POST', '/u/admin/alice-slug-rl/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'a' }] });
  H.check('IP 维度限流已停用（旧 ipLimit 不再拦请求）', r1.status === 200 && r2.status === 200 && r3.status === 200);
  const keyRl = await H.req(S.base, 'POST', '/api/keys', {
    slug: 'alice-slug-rl2', baseUrl: upstream.url, originalKey: 'sk-real-upstream-key',
    protocolFormat: 'openai', ttlHours: 24, keyLimit: { rpm: 2, tpm: 0 },
  }, root.token);
  H.check('建一条 keyLimit rpm=2 的 Key', keyRl.status === 200);
  const k1 = await H.req(S.base, 'POST', '/u/admin/alice-slug-rl2/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'a' }] });
  const k2 = await H.req(S.base, 'POST', '/u/admin/alice-slug-rl2/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'a' }] });
  const k3 = await H.req(S.base, 'POST', '/u/admin/alice-slug-rl2/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'a' }] });
  H.check('Key 维度 rpm=2 前两次通过', k1.status === 200 && k2.status === 200);
  H.check('Key 维度 rpm=2 第三次 429 且带 Retry-After', k3.status === 429 && Number(k3.headers.get('retry-after')) >= 1);

  const quotaKey = await H.req(S.base, 'POST', '/api/keys', {
    slug: 'alice-slug-quota', baseUrl: upstream.url, originalKey: 'sk-real-upstream-key',
    protocolFormat: 'openai', ttlHours: 24, totalLimit: { maxTokens: 1, maxCost: 0 },
  }, root.token);
  const q1 = await H.req(S.base, 'POST', '/u/admin/alice-slug-quota/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'a' }] });
  H.check('总量配额 1 token：已用 0 时放行', q1.status === 200);
  const q2 = await H.req(S.base, 'POST', '/u/admin/alice-slug-quota/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'a' }] });
  H.check('总量配额耗尽 → 403', q2.status === 403 && q2.json.error === 'total_token_limit_exceeded');

  // ---------- 12. 管理区 ----------
  const users = await H.req(S.base, 'GET', '/api/admin/users', null, root.token);
  H.check('admin/users 列出账号（无密码字段）', users.status === 200 && users.json.users.length >= 2 && users.text.indexOf('passwordHash') === -1);
  const status = await H.req(S.base, 'GET', '/api/admin/status', null, root.token);
  H.check('admin/status 含计数与平台统计', status.status === 200 && status.json.counts.keys >= 1 && status.json.platform.lifetime.requests >= 1);

  const aliceId = users.json.users.find((x) => x.username === 'alice').id;
  const promo = await H.req(S.base, 'POST', '/api/admin/users/' + aliceId + '/promote', {}, root.token);
  H.check('提升 alice 为 admin', promo.status === 200 && promo.json.role === 'admin');
  const demote = await H.req(S.base, 'POST', '/api/admin/users/' + aliceId + '/demote', {}, root.token);
  H.check('降级 alice 且回报永久 Key 降级数', demote.status === 200 && demote.json.target.role === 'user' && typeof demote.json.downgradedKeys === 'number');

  // 普通用户越权
  const forbidden = await H.req(S.base, 'GET', '/api/admin/users', null, alice.token);
  H.check('普通用户访问 admin 接口 → 403', forbidden.status === 403);

  // ---------- 13. 令牌管理 ----------
  const tokList = await H.req(S.base, 'GET', '/api/auth/tokens', null, alice.token);
  H.check('GET tokens 只列访问令牌（网页登录不占名额）', tokList.status === 200 && tokList.json.tokens.length === 0);
  const newTok = await H.req(S.base, 'POST', '/api/auth/tokens', { scopes: ['keys:read'], label: 'readonly' }, alice.token);
  H.check('创建受限令牌', newTok.status === 200 && newTok.json.scopes.length === 1);
  const readOnlyKeys = await H.req(S.base, 'GET', '/api/keys', null, newTok.json.token);
  H.check('受限令牌可读 Key', readOnlyKeys.status === 200);
  const readOnlyWrite = await H.req(S.base, 'POST', '/api/keys', {
    slug: 'x-slug-12345', baseUrl: upstream.url, originalKey: 'k', protocolFormat: 'openai', ttlHours: 1,
  }, newTok.json.token);
  H.check('受限令牌写入 → 403', readOnlyWrite.status === 403);
  const patched = await H.req(S.base, 'PATCH', '/api/auth/tokens/' + newTok.json.tid, { scopes: ['keys:read', 'keys:write'] }, alice.token);
  H.check('修改令牌 scope', patched.status === 200 && patched.json.scopes.length === 2);
  const revoked = await H.req(S.base, 'DELETE', '/api/auth/tokens/' + newTok.json.tid, null, alice.token);
  H.check('撤销令牌', revoked.status === 200 && revoked.json.revoked === 1);
  const deadTok = await H.req(S.base, 'GET', '/api/auth/tokens', null, newTok.json.token);
  H.check('被撤销令牌失效（401）', deadTok.status === 401);

  // ---------- 14. Key 详情 / 限制更新 / reveal / 删除 ----------
  const detail = await H.req(S.base, 'GET', '/api/keys/' + keyId, null, alice.token);
  H.check('Key 详情含配额与用量', detail.status === 200 && detail.json.quota && typeof detail.json.totalUsage.in === 'number');
  H.check('Key 详情不泄露密文', detail.text.indexOf('encKey') === -1 && detail.text.indexOf('encBaseUrl') === -1);

  const reveal = await H.req(S.base, 'POST', '/api/keys/' + keyId + '/reveal', { slug: 'alice-slug-01' }, alice.token);
  H.check('reveal 凭 slug 取回 baseUrl', reveal.status === 200 && reveal.json.baseUrl === upstream.url);
  const revealBad = await H.req(S.base, 'POST', '/api/keys/' + keyId + '/reveal', { slug: 'wrongslug' }, alice.token);
  H.check('reveal 错 slug → 403', revealBad.status === 403);

  const limits = await H.req(S.base, 'PATCH', '/api/keys/' + keyId, { slug: 'alice-slug-01', ipLimit: { rpm: 5, tpm: 100 }, note: 'test' }, alice.token);
  H.check('更新 Key 限额', limits.status === 200 && limits.json.ipLimit.rpm === 5 && limits.json.note === 'test');

  const delOther = await H.req(S.base, 'DELETE', '/api/keys/' + keyAnthropic.json.key.id, null, alice.token);
  H.check('不能删他人 Key → 403', delOther.status === 403);

  // ---------- 15. 无凭证 / 错误路径 ----------
  const noSlug = await H.req(S.base, 'POST', '/u/alice/not-a-real-slug/v1/chat/completions', {});
  H.check('未知 slug → 401', noSlug.status === 401);
  const badJson = await H.req(S.base, 'POST', '/api/keys', '{bad json', root.token);
  H.check('非法 JSON → 400 invalid_json', badJson.status === 400 && badJson.json.error === 'invalid_json');
  const notFound = await H.req(S.base, 'GET', '/api/nope');
  H.check('未知 API → 404', notFound.status === 404);
  const traversal = await H.req(S.base, 'GET', '/../server.js');
  H.check('路径穿越被拦', traversal.status === 403 || traversal.status === 404);

  const options = await H.req(S.base, 'OPTIONS', relayPath + '/v1/chat/completions');
  H.check('CORS 预检 204 且带允许头', options.status === 204 && options.headers.get('access-control-allow-origin') === '*');

  // ---------- 16. 清理任务 ----------
  const before = (await H.req(S.base, 'GET', '/api/keys', null, root.token)).json.keys.length;
  const maint = await H.req(S.base, 'POST', '/api/admin/maintenance', { task: 'cleanup-expired' }, root.token);
  H.check('维护任务可手动触发', maint.status === 200 && typeof maint.json.expiredKeysRemoved === 'number');
  const maintInvites = await H.req(S.base, 'POST', '/api/admin/maintenance', { task: 'prune-invites' }, root.token);
  H.check('邀请码清理任务可手动触发', maintInvites.status === 200 && typeof maintInvites.json.prunedInvites === 'number');
  const after = (await H.req(S.base, 'GET', '/api/keys', null, root.token)).json.keys.length;
  H.check('维护任务不误删未过期 Key', before === after);

  await S.stop();
  await upstream.close();
  stats.stop();
  H.summary('flow');
}

main().catch((err) => {
  console.error('FATAL', err && (err.stack || err.message || err));
  process.exit(1);
});
