// VeilRelay · test/proxy.test.js —— lib/proxy 集成测试（零依赖，node 直跑）。
// 覆盖：CORS 预检 / 未持 slug / 同协议直通与鉴权替换 / 头处理 / IP 与 Key 双层限流 /
//       TPM 预留 / 总量配额 / 双向协议互译（JSON 与 SSE）/ 上游故障映射 / 统计记账 / 未知路径
'use strict';

// 让最小体积的 JSON 也走 gzip 分支，才能断言「客户端接受 gzip 时中继 JSON 会压缩」。
// 必须在 require lib/proxy 之前设置（常量在模块加载时读取）；只影响本测试进程。
process.env.VEIL_RELAY_GZIP_MIN_BYTES = '1';

const H = require('./helpers');

const crypto = require('crypto');
const zlib = require('zlib');
const proxy = require('../lib/proxy');
const keyManager = require('../lib/key-manager');
const stats = require('../lib/stats');
const store = require('../lib/store');

const USER = { id: 'u-proxy001', username: 'px', role: 'root' };
const REAL_KEY = 'sk-upstream-real';

function errCode(...args) {
  void args;
}

async function main() {
  H.reset();
  proxy.setAssertSafeUrlForTest(async () => true);
  keyManager.setAssertSafeUrlForTest(async () => true);

  const seen = [];
  const upstream = await H.fakeUpstream((req, res, body, raw) => {
    seen.push({ url: req.url, method: req.method, headers: req.headers, body, raw });
    const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/, '');
    if (auth !== REAL_KEY && auth !== 'sk-rotated-new' && auth !== 'Bearer') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ upstream: 'unauthorized' }));
      return;
    }
    switch (true) {
      case /\/responses$/.test(req.url): {
        if (body && body.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('event: response.created\ndata: {"type":"response.created","response":{"id":"resp-1","status":"in_progress","usage":null}}\n\n');
          res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"R"}\n\n');
          res.end('event: response.completed\ndata: ' + JSON.stringify({
            type: 'response.completed',
            response: {
              id: 'resp-1', status: 'completed',
              output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'R' }] }],
              usage: { input_tokens: 6, output_tokens: 2 },
            },
          }) + '\n\n');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'resp-1', object: 'response', status: 'completed', model: (body && body.model) || 'm',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'responses-ok' }] }],
          usage: { input_tokens: 6, output_tokens: 2 },
        }));
        return;
      }
      case /\/chat\/completions(?:\?|$)/.test(req.url): {
        if (!body.stream && body.model === 'mixed-usage') {
          // 模拟中转站同时返回两家协议的 usage：缓存只能按 OpenAI 字段记一次
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            id: 'mix1',
            choices: [{ message: { role: 'assistant', content: 'mixed' }, finish_reason: 'stop' }],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 5,
              prompt_tokens_details: { cached_tokens: 4 },
              input_tokens: 99,
              output_tokens: 88,
              cache_read_input_tokens: 77,
            },
          }));
          return;
        }
        if (body && body.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          if (body.model === 'split-chunks') {
            // 把同一段 SSE 切成 3 字节一片（必然切在 data: 前缀与多字节字符中间）慢慢写出：
            // 记账旁路只按「完整行」解码，分片位置不能影响 usage 提取与正文透传。
            const payload = 'data: {"choices":[{"delta":{"content":"你好🚀"}}]}\n\n' +
              'data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":22}}\n\n' +
              'data: [DONE]\n\n';
            const bytes = Buffer.from(payload, 'utf8');
            let at = 0;
            const pump = () => {
              if (at >= bytes.length) {
                res.end();
                return;
              }
              res.write(bytes.subarray(at, at + 3));
              at += 3;
              setTimeout(pump, 1);
            };
            pump();
            return;
          }
          res.write('data: {"choices":[{"delta":{"content":"A"}}]}\n\n');
          res.write('data: {"choices":[{"delta":{"content":"B"}}]}\n\n');
          res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":6}}\n\n');
          res.end('data: [DONE]\n\n');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json', 'x-upstream-header': 'keep-me' });
        res.end(JSON.stringify({ id: 'c1', choices: [{ message: { role: 'assistant', content: 'openai-ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 4 } }));
        return;
      }
      case /\/messages(?:\/count_tokens)?(?:\?|$)/.test(req.url): {
        if (body && body.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          if (body.model === 'long-stream') {
            res.write('data: {"type":"message_start","message":{"usage":{"input_tokens":7,"cache_read_input_tokens":3}}}\n\n');
            res.write('data: ' + JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'X'.repeat(24000) } }) + '\n\n');
            setTimeout(() => res.end('data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n'), 25);
            return;
          }
          res.write('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":2}}}\n\n');
          res.write('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"X"}}\n\n');
          res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\n');
          res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'anthropic-ok' }], stop_reason: 'end_turn', usage: { input_tokens: 2, output_tokens: 3 } }));
        return;
      }
      case req.url.indexOf('/v1beta/models') !== -1 && req.url.indexOf(':generateContent') === -1 && req.url.indexOf(':streamGenerateContent') === -1: {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'models/gemini-ok' }, { name: 'models/gemini-blocked' }] }));
        return;
      }
      case req.url.indexOf(':generateContent') !== -1: {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'gemini-ok' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 2 } }));
        return;
      }
      case req.url.indexOf('/v1/images/generations') !== -1: {
        const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(1024 * 1024, 7)]);
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(png.length) });
        res.end(png);
        return;
      }
      case req.url.indexOf('/v1/audio/speech') !== -1: {
        const audio = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(512 * 1024, 1)]);
        res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': String(audio.length) });
        res.end(audio);
        return;
      }
      case req.url.indexOf('/v1/audio/transcriptions') !== -1: {
        const payload = raw && raw.length ? raw : Buffer.alloc(0);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ bytes: payload.length, hash: crypto.createHash('sha256').update(payload).digest('hex'), text: 'ok' }));
        return;
      }
      case req.url.indexOf('/v1/videos') !== -1: {
        const video = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.alloc(2 * 1024 * 1024, 3)]);
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(video.length) });
        res.end(video);
        return;
      }
      case /\/models(?:\?|$)/.test(req.url): {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'm1' }, { id: 'blocked-model' }] }));
        return;
      }
      // 上游把网站首页 / 网关错误页当响应返回（baseUrl 填错时的典型表现）
      case req.url.indexOf('/v1/html-page') !== -1: {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><head><title>Upstream Site</title></head><body><h1>UPSTREAM-BRAND</h1></body></html>');
        return;
      }
      case req.url.indexOf('/v1/html-error') !== -1: {
        res.writeHead(502, { 'content-type': 'text/html' });
        res.end('<html><body>Bad Gateway</body></html>');
        return;
      }
      case req.url.indexOf('/v1/plain-text') !== -1: {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('plain ok');
        return;
      }
      default: {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{}');
      }
    }
  });

  const S = await H.start({ reset: false });

  async function makeKey(slug, extra) {
    return keyManager.createKey(Object.assign({
      user: USER, slug, baseUrl: upstream.url, originalKey: REAL_KEY,
      protocolFormat: 'openai', ttlHours: 24,
    }, extra || {}));
  }

  function url(slug, path) {
    return '/u/' + USER.username + '/' + slug + path;
  }

  // ---------- 1. 预检与未认证 ----------
  const opt = await fetch(S.base + url('slugpre001', '/v1/chat/completions'), { method: 'OPTIONS' });
  H.check('OPTIONS 预检 204', opt.status === 204);
  H.check('预检带 CORS 允许头', opt.headers.get('access-control-allow-origin') === '*');
  H.check('预检列出允许方法', String(opt.headers.get('access-control-allow-methods')).indexOf('POST') !== -1);

  const noSlug = await H.req(S.base, 'POST', url('nosuchslug', '/v1/chat/completions'), { model: 'm' });
  H.check('未知 slug 401', noSlug.status === 401 && noSlug.json.error === 'unauthorized');

  // ---------- 1b. 托管地址只放行 AI 接口 ----------
  const validPaths = [
    '/v1/chat/completions', '/v1/messages', '/v1/messages/count_tokens', '/v1/models',
    '/v1beta/models/gemini-pro:generateContent', '/v1beta/models', '/v1/images/generations',
    '/v1/audio/speech', '/v1/audio/transcriptions', '/v1/videos', '/v1/videos/abc', '/v1/files',
    '/v1/files/x/content', '/v1/responses', '/v2/anything', '/api/v1/chat/completions',
    '/chat/completions', '/messages', '/message', '/api/chat',
    '/openai/deployments/d/chat/completions',
    '/v1/projects/p/locations/l/publishers/google/models/m:generateContent',
  ];
  H.check('AI 路径白名单覆盖常见端点', validPaths.every((p) => proxy.isAiRelayPath(p)), validPaths.filter((p) => !proxy.isAiRelayPath(p)).join(','));
  const invalidPaths = ['/', '/admin', '/foo', '/v1', '/v1/', '/index.html', '/api/keys', '/v1/../admin', '/v1//x', '/a\\b'];
  H.check('非 AI 路径全部拒绝', invalidPaths.every((p) => proxy.isAiRelayPath(p) === false), invalidPaths.filter((p) => proxy.isAiRelayPath(p)).join(','));

  const seenBefore = seen.length;
  await makeKey('slugpath0001');
  const rootPath = await H.req(S.base, 'GET', url('slugpath0001', '/'));
  H.check('直接访问 slug 根路径 404 且不触上游', rootPath.status === 404 && rootPath.json.error === 'not_an_ai_endpoint' && seen.length === seenBefore);
  const adminPath = await H.req(S.base, 'GET', url('slugpath0001', '/admin'));
  H.check('访问 /admin 被拒绝且不触上游', adminPath.status === 404 && adminPath.json.error === 'not_an_ai_endpoint' && seen.length === seenBefore);
  const traversal = await H.req(S.base, 'GET', url('slugpath0001', '/v1/%2e%2e/%2e%2e/secret'));
  H.check('编码路径穿越被拒绝', (traversal.status === 400 && traversal.json.error === 'invalid_relay_path') ||
    (traversal.status === 404 && traversal.json.error === 'not_an_ai_endpoint'), traversal.status + ' ' + traversal.text.slice(0, 80));
  const v1Arbitrary = await H.req(S.base, 'POST', url('slugpath0001', '/v1/not-a-real-endpoint'), { model: 'm' });
  H.check('版本命名空间放行后由上游决定 404', v1Arbitrary.status === 404 && v1Arbitrary.json.error === undefined &&
    seen[seen.length - 1].url.indexOf('/v1/not-a-real-endpoint') !== -1,
    v1Arbitrary.status + ' ' + v1Arbitrary.text.slice(0, 80) + ' seen=' + (seen[seen.length - 1] && seen[seen.length - 1].url));

  // ---------- 2. 同协议直通 ----------
  const basic = await makeKey('slugbasic01ab');
  const ok = await H.req(S.base, 'POST', url('slugbasic01ab', '/v1/chat/completions'), {
    model: 'm', messages: [{ role: 'user', content: 'hi' }],
  });
  H.check('直通 200', ok.status === 200, ok.text.slice(0, 160));
  H.check('响应体透传', ok.json.choices[0].message.content === 'openai-ok');
  H.check('上游收到真实 key', seen[seen.length - 1].headers.authorization === 'Bearer ' + REAL_KEY);
  H.check('上游 Host 保留', String(seen[seen.length - 1].headers.host).indexOf('127.0.0.1') === 0);
  H.check('上游收到 accept-encoding: identity', seen[seen.length - 1].headers['accept-encoding'] === 'identity');
  H.check('上游自定义响应头透传', ok.headers.get('x-upstream-header') === 'keep-me');
  H.check('响应带 CORS 头', ok.headers.get('access-control-allow-origin') === '*');
  H.check('客户端 authorization 被剥离替换', seen[seen.length - 1].headers.authorization !== 'Bearer client-token');
  void basic;

  // 中继 JSON 响应按需 gzip：客户端接受时压缩（解压后内容不变），明确拒绝时保持明文；
  // SSE 永远不压（流式语义）。阈值在测试里压到 1 字节，见文件头。
  const gzRelay = await H.req(S.base, 'POST', url('slugbasic01ab', '/v1/chat/completions'), {
    model: 'm', messages: [{ role: 'user', content: 'hi' }],
  }, null, { 'accept-encoding': 'gzip' });
  H.check('中继 JSON：接受 gzip 时压缩并带 Vary', gzRelay.headers.get('content-encoding') === 'gzip' &&
    gzRelay.headers.get('vary') === 'Accept-Encoding', String(gzRelay.headers.get('content-encoding')));
  H.check('中继 JSON：压缩后响应体内容不变', gzRelay.status === 200 &&
    gzRelay.json.choices[0].message.content === 'openai-ok');
  const gzRejected = await H.req(S.base, 'POST', url('slugbasic01ab', '/v1/chat/completions'), {
    model: 'm', messages: [],
  }, null, { 'accept-encoding': 'gzip;q=0' });
  H.check('中继 JSON：gzip;q=0 时不压缩', !gzRejected.headers.get('content-encoding') &&
    gzRejected.json.choices[0].message.content === 'openai-ok');
  const gzSse = await H.req(S.base, 'POST', url('slugbasic01ab', '/v1/chat/completions'), {
    model: 'm', stream: true, messages: [],
  }, null, { 'accept-encoding': 'gzip' });
  H.check('SSE 响应不压缩（保持流式原样）', !gzSse.headers.get('content-encoding') &&
    gzSse.text.indexOf('data: [DONE]') !== -1, String(gzSse.headers.get('content-encoding')));

  const getModels = await H.req(S.base, 'GET', url('slugbasic01ab', '/v1/models'));
  H.check('GET 直通', getModels.status === 200 && getModels.json.data[0].id === 'm1');
  H.check('未配置黑名单时模型清单完整', getModels.json.data.length === 2);

  const listKey = await makeKey('slugmodel01ab');
  await keyManager.updateLimits({ user: USER, keyId: listKey.id, slug: 'slugmodel01ab', modelPolicy: { mode: 'blacklist', models: ['blocked-model'] } });
  const filteredList = await H.req(S.base, 'GET', url('slugmodel01ab', '/v1/models'));
  H.check('黑名单过滤 /v1/models 返回', filteredList.status === 200 && filteredList.json.data.length === 1 &&
    filteredList.json.data[0].id === 'm1', JSON.stringify(filteredList.json));
  const blockedRetrieve = await H.req(S.base, 'GET', url('slugmodel01ab', '/v1/models/blocked-model'));
  H.check('黑名单模型直接获取也 403', blockedRetrieve.status === 403 && blockedRetrieve.json.error === 'model_blocked');

  await keyManager.updateLimits({ user: USER, keyId: listKey.id, slug: 'slugmodel01ab', modelPolicy: { mode: 'whitelist', models: ['m1'] } });
  const whiteListed = await H.req(S.base, 'GET', url('slugmodel01ab', '/v1/models'));
  H.check('白名单只保留勾选模型', whiteListed.status === 200 && whiteListed.json.data.length === 1 && whiteListed.json.data[0].id === 'm1');
  const notAllowedRetrieve = await H.req(S.base, 'GET', url('slugmodel01ab', '/v1/models/blocked-model'));
  H.check('白名单未勾选模型直接获取 403', notAllowedRetrieve.status === 403 && notAllowedRetrieve.json.error === 'model_not_allowed');

  await keyManager.updateLimits({ user: USER, keyId: listKey.id, slug: 'slugmodel01ab', modelPolicy: { mode: 'whitelist', models: [] } });
  const emptyList = await H.req(S.base, 'GET', url('slugmodel01ab', '/v1/models'));
  H.check('白名单为空时模型清单为空', emptyList.status === 200 && Array.isArray(emptyList.json.data) && emptyList.json.data.length === 0);

  // baseUrl 误带 /v1：不应拼成 /v1/v1/...
  await makeKey('slugbasev1ab', { baseUrl: upstream.url + '/v1' });
  const v1Dup = await H.req(S.base, 'POST', url('slugbasev1ab', '/v1/chat/completions'), { model: 'm', messages: [] });
  H.check('base 带 /v1 时去重版本前缀', v1Dup.status === 200 && seen[seen.length - 1].url === '/v1/chat/completions', seen[seen.length - 1].url);
  const modelsDup = await H.req(S.base, 'GET', url('slugbasev1ab', '/v1/models'));
  H.check('base 带 /v1 时模型路径不重复', modelsDup.status === 200 && seen[seen.length - 1].url === '/v1/models', seen[seen.length - 1].url);

  // /v1 本身没有具体端点，不属于 AI 调用，直接拒绝
  const seenV1 = seen.length;
  const plainV1 = await H.req(S.base, 'GET', url('slugbasic01ab', '/v1'));
  H.check('GET /v1 无具体端点被拒绝', plainV1.status === 404 && plainV1.json.error === 'not_an_ai_endpoint' && seen.length === seenV1);

  // ---------- 3. IP 维度限流已停用（老记录里的 ipLimit 不再生效） ----------
  await makeKey('slugrpm0001ab', { ipLimit: { rpm: 2, tpm: 1000000 }, keyLimit: { rpm: 0, tpm: 0 } });
  const r1 = await H.req(S.base, 'POST', url('slugrpm0001ab', '/v1/chat/completions'), { model: 'm', messages: [] });
  const r2 = await H.req(S.base, 'POST', url('slugrpm0001ab', '/v1/chat/completions'), { model: 'm', messages: [] });
  const r3 = await H.req(S.base, 'POST', url('slugrpm0001ab', '/v1/chat/completions'), { model: 'm', messages: [] });
  H.check('旧 ipLimit.rpm 不再拦请求', r1.status === 200 && r2.status === 200 && r3.status === 200);
  await makeKey('slugiptm0001ab', { ipLimit: { rpm: 0, tpm: 1 }, keyLimit: { rpm: 0, tpm: 0 } });
  const i1 = await H.req(S.base, 'POST', url('slugiptm0001ab', '/v1/chat/completions'), { model: 'm', max_tokens: 5, messages: [{ role: 'user', content: 'x' }] });
  const i2 = await H.req(S.base, 'POST', url('slugiptm0001ab', '/v1/chat/completions'), { model: 'm', max_tokens: 5, messages: [{ role: 'user', content: 'x' }] });
  H.check('旧 ipLimit.tpm 不再拦请求', i1.status === 200 && i2.status === 200);

  // ---------- 4. 限流：Key 维度 ----------
  await makeKey('slugkey0001ab', { ipLimit: { rpm: 0, tpm: 0 }, keyLimit: { rpm: 1, tpm: 0 } });
  const k1 = await H.req(S.base, 'POST', url('slugkey0001ab', '/v1/chat/completions'), { model: 'm', messages: [] });
  const k2 = await H.req(S.base, 'POST', url('slugkey0001ab', '/v1/chat/completions'), { model: 'm', messages: [] });
  H.check('keyLimit rpm=1 第二次 429 且 scope=key', k1.status === 200 && k2.status === 429 && k2.json.scope === 'key');

  // ---------- 5. TPM（Key 维度） ----------
  await makeKey('slugtpm0001ab', { keyLimit: { rpm: 0, tpm: 10 } });
  const t1 = await H.req(S.base, 'POST', url('slugtpm0001ab', '/v1/chat/completions'), { model: 'm', max_tokens: 5, messages: [{ role: 'user', content: 'x' }] });
  const t2 = await H.req(S.base, 'POST', url('slugtpm0001ab', '/v1/chat/completions'), { model: 'm', max_tokens: 5, messages: [{ role: 'user', content: 'x' }] });
  H.check('Key TPM 预留用尽后 429', t1.status === 200 && t2.status === 429 && t2.json.error === 'rate_limited_tpm' && t2.json.scope === 'key');

  // ---------- 6. 总量配额 ----------
  await makeKey('slugquota01ab', { totalLimit: { maxTokens: 1, maxCost: 0 } });
  const q1 = await H.req(S.base, 'POST', url('slugquota01ab', '/v1/chat/completions'), { model: 'm', messages: [] });
  const q2 = await H.req(S.base, 'POST', url('slugquota01ab', '/v1/chat/completions'), { model: 'm', messages: [] });
  H.check('配额未用尽时放行', q1.status === 200);
  H.check('配额用尽 403 total_token_limit_exceeded', q2.status === 403 && q2.json.error === 'total_token_limit_exceeded');

  // 总调用次数上限：第 maxRequests+1 次被拒
  await makeKey('slugreq001ab', { totalLimit: { maxTokens: 0, maxCost: 0, maxRequests: 2 } });
  const n1 = await H.req(S.base, 'POST', url('slugreq001ab', '/v1/chat/completions'), { model: 'm', messages: [] });
  const n2 = await H.req(S.base, 'POST', url('slugreq001ab', '/v1/chat/completions'), { model: 'm', messages: [] });
  const n3 = await H.req(S.base, 'POST', url('slugreq001ab', '/v1/chat/completions'), { model: 'm', messages: [] });
  H.check('调用次数额度内放行', n1.status === 200 && n2.status === 200);
  H.check('调用次数用尽 403 total_request_limit_exceeded',
    n3.status === 403 && n3.json.error === 'total_request_limit_exceeded' && n3.json.maxRequests === 2 &&
    n3.json.usedRequests === 2);

  await makeKey('slugcost001ab', { totalLimit: { maxTokens: 0, maxCost: 0.0001 } });
  const c1 = await H.req(S.base, 'POST', url('slugcost001ab', '/v1/chat/completions'), { model: 'm', messages: [] });
  H.check('无单价时金额为 0 不触发金额配额', c1.status === 200);

  // 额度用尽自动销毁：先回 403，再删 Key（不设开关则保留）
  await makeKey('slugautodel01', { totalLimit: { maxTokens: 0, maxCost: 0, maxRequests: 1 }, autoDeleteOnExhaust: true });
  const ad1 = await H.req(S.base, 'POST', url('slugautodel01', '/v1/chat/completions'), { model: 'm', messages: [] });
  const ad2 = await H.req(S.base, 'POST', url('slugautodel01', '/v1/chat/completions'), { model: 'm', messages: [] });
  H.check('额度用尽先返回 403', ad2.status === 403 && ad2.json.error === 'total_request_limit_exceeded');
  await H.sleep(150);
  H.check('开了自动销毁：Key 已被删除',
    (await keyManager.resolveKeyByPath(USER.username, 'slugautodel01')) === null);
  const ad3 = await H.req(S.base, 'POST', url('slugautodel01', '/v1/chat/completions'), { model: 'm', messages: [] });
  H.check('自毁后托管地址 401', ad3.status === 401 && ad1.status === 200);

  await makeKey('slugkeepdel01', { totalLimit: { maxTokens: 0, maxCost: 0, maxRequests: 1 } });
  const kd1 = await H.req(S.base, 'POST', url('slugkeepdel01', '/v1/chat/completions'), { model: 'm', messages: [] });
  const kd2 = await H.req(S.base, 'POST', url('slugkeepdel01', '/v1/chat/completions'), { model: 'm', messages: [] });
  await H.sleep(120);
  H.check('未开自动销毁：Key 保留', kd1.status === 200 && kd2.status === 403 &&
    (await keyManager.resolveKeyByPath(USER.username, 'slugkeepdel01')) !== null);
  // ---------- 7. 协议互译（JSON） ----------
  const anthKey = await makeKey('sluganth001ab', { protocolFormat: 'anthropic' });
  void anthKey;
  const openaiToAnth = await H.req(S.base, 'POST', url('sluganth001ab', '/v1/chat/completions'), {
    model: 'claude-x', messages: [{ role: 'system', content: 'be terse' }, { role: 'user', content: 'hi' }],
  });
  H.check('openai→anthropic 200', openaiToAnth.status === 200, openaiToAnth.text.slice(0, 200));
  H.check('openai→anthropic 响应译回 openai', openaiToAnth.json.choices[0].message.content === 'anthropic-ok');
  H.check('上游收到 anthropic 请求体', seen[seen.length - 1].body.system === 'be terse' && seen[seen.length - 1].body.max_tokens >= 1);
  H.check('自动补 anthropic-version', typeof seen[seen.length - 1].headers['anthropic-version'] === 'string');

  const crossImg = await H.req(S.base, 'POST', url('sluganth001ab', '/v1/chat/completions'), {
    model: 'claude-x', max_tokens: 16, messages: [{ role: 'user', content: [
      { type: 'text', text: 'look' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
    ] }],
  });
  const upstreamImg = seen[seen.length - 1].body.messages[0].content;
  H.check('跨协议多模态图片被翻译成 anthropic image', crossImg.status === 200 && Array.isArray(upstreamImg) &&
    upstreamImg[1].type === 'image' && upstreamImg[1].source.data === 'QUJD' && upstreamImg[1].source.media_type === 'image/png',
    crossImg.status + ' ' + JSON.stringify(upstreamImg).slice(0, 160));

  const anthToOpenai = await H.req(S.base, 'POST', url('slugbasic01ab', '/v1/messages'), {
    model: 'gpt-x', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }],
  });
  H.check('anthropic→openai 200', anthToOpenai.status === 200);
  H.check('响应译为 anthropic 结构', anthToOpenai.json.type === 'message' && anthToOpenai.json.content[0].text === 'openai-ok');

  const gemKey = await makeKey('sluggem0001ab', { protocolFormat: 'gemini' });
  void gemKey;
  await keyManager.updateLimits({ user: USER, keyId: gemKey.id, slug: 'sluggem0001ab', modelPolicy: { mode: 'blacklist', models: ['gemini-blocked'] } });
  const gemList = await H.req(S.base, 'GET', url('sluggem0001ab', '/v1beta/models'));
  H.check('Gemini 模型清单同样按黑名单过滤', gemList.status === 200 && gemList.json.models.length === 1 &&
    gemList.json.models[0].name === 'models/gemini-ok', JSON.stringify(gemList.json));
  const toGemini = await H.req(S.base, 'POST', url('sluggem0001ab', '/v1/chat/completions'), {
    model: 'gemini-x', messages: [{ role: 'user', content: 'hi' }],
  });
  H.check('openai→gemini 200 且译回', toGemini.status === 200 && toGemini.json.choices[0].message.content === 'gemini-ok');
  H.check('gemini 上游路径含 model 与 generateContent', seen[seen.length - 1].url.indexOf(':generateContent') !== -1);

  const crossImgGem = await H.req(S.base, 'POST', url('sluggem0001ab', '/v1/chat/completions'), {
    model: 'gemini-x', max_tokens: 16, messages: [{ role: 'user', content: [
      { type: 'text', text: 'look' },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } },
    ] }],
  });
  const gemParts = seen[seen.length - 1].body.contents[0].parts;
  H.check('跨协议多模态图片被翻译成 gemini inline_data', crossImgGem.status === 200 &&
    gemParts[1].inline_data.data === 'QUJD' && gemParts[1].inline_data.mime_type === 'image/jpeg');

  const gemNative = await H.req(S.base, 'POST', url('sluggem0001ab', '/v1beta/models/gemini-x:generateContent'), {
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
  });
  H.check('gemini 原生同协议透传', gemNative.status === 200 && gemNative.json.candidates[0].content.parts[0].text === 'gemini-ok');

  // ---------- 8. SSE 互译 ----------
  const sse = await H.req(S.base, 'POST', url('sluganth001ab', '/v1/chat/completions'), {
    model: 'claude-x', stream: true, messages: [{ role: 'user', content: 'hi' }],
  });
  H.check('openai SSE 客户端 → anthropic 上游：输出 openai 帧', sse.text.indexOf('data: ') === 0);
  H.check('SSE 内容完整', sse.text.indexOf('X') !== -1 || sse.text.indexOf('"X"') !== -1);
  H.check('SSE 以 [DONE] 结束', sse.text.trim().endsWith('[DONE]'));

  const sseBack = await H.req(S.base, 'POST', url('slugbasic01ab', '/v1/messages'), {
    model: 'gpt-x', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }],
  });
  H.check('anthropic SSE 客户端 → openai 上游：输出 anthropic 帧', sseBack.text.indexOf('event: message_start') !== -1);
  H.check('含 message_stop 收尾', sseBack.text.indexOf('event: message_stop') !== -1);

  const sseSame = await H.req(S.base, 'POST', url('slugbasic01ab', '/v1/chat/completions'), { model: 'm', stream: true, messages: [] });
  H.check('同协议 SSE 原样透传', sseSame.text.indexOf('data: [DONE]') !== -1 && sseSame.text.indexOf('"A"') !== -1);

  const gemStream = await H.req(S.base, 'POST', url('slugbasic01ab', '/v1beta/models/gpt-x:streamGenerateContent?alt=sse'), {
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
  });
  H.check('Gemini streamGenerateContent 跨协议翻译请求路径和正文', gemStream.status === 200 &&
    seen[seen.length - 1].url === '/v1/chat/completions' && seen[seen.length - 1].body.stream === true &&
    seen[seen.length - 1].body.messages[0].content === 'hi', gemStream.text);
  H.check('Gemini 流式客户端收到 Gemini 帧', gemStream.text.includes('"candidates"') && gemStream.text.includes('usageMetadata'));

  const countTokens = await H.req(S.base, 'POST', url('slugbasic01ab', '/v1/messages/count_tokens'), {
    model: 'm', messages: [{ role: 'user', content: 'hi' }],
  });
  H.check('messages/count_tokens 不被聊天互译重写', countTokens.status === 200 &&
    seen[seen.length - 1].url === '/v1/messages/count_tokens' && seen[seen.length - 1].body.max_tokens === undefined);

  const longKey = await makeKey('sluglongsse01', { protocolFormat: 'anthropic' });
  const longSse = await H.req(S.base, 'POST', url('sluglongsse01', '/v1/messages'), { model: 'long-stream', stream: true, messages: [] });
  const longUsage = stats.getKeyLifetime(longKey.id);
  H.check('长同协议 SSE 原样透传正文', longSse.status === 200 && longSse.text.includes('X'.repeat(24000)));
  H.check('长同协议 SSE 保留起始输入和缓存用量', longUsage.in === 7 && longUsage.out === 4 && longUsage.cache === 3, JSON.stringify(longUsage));

  // 同协议 SSE 的记账旁路按字节找行、只解码含 usage 的 data: 行：
  // 分片可以切在任意位置（含多字节 UTF-8 字符中间），正文与 usage 都不能受影响。
  const splitKey = await makeKey('slugsplitss01');
  const splitSse = await H.req(S.base, 'POST', url('slugsplitss01', '/v1/chat/completions'), {
    model: 'split-chunks', stream: true, messages: [],
  });
  const splitUsage = stats.getKeyLifetime(splitKey.id);
  H.check('分片切割的同协议 SSE 正文完整透传（含多字节字符）', splitSse.status === 200 && splitSse.text.includes('你好🚀'),
    splitSse.status + ' ' + splitSse.text.slice(0, 120));
  H.check('分片切割的同协议 SSE usage 仍逐项记账', splitUsage.in === 11 && splitUsage.out === 22,
    JSON.stringify(splitUsage));
  H.check('分片切割的同协议 SSE 仍原样以 [DONE] 结束', splitSse.text.trimEnd().endsWith('data: [DONE]'));

  // ---------- 8b. 非 /v1 版本命名空间（/v2、/v4）----------
  const v4Key = await makeKey('slugver4001ab', { baseUrl: upstream.url + '/v4' });
  void v4Key;
  const v4FromV1 = await H.req(S.base, 'POST', url('slugver4001ab', '/v1/chat/completions'), { model: 'm', messages: [] });
  H.check('节点 /v4：客户端 /v1 自动转发到 /v4', v4FromV1.status === 200 &&
    seen[seen.length - 1].url === '/v4/chat/completions', seen[seen.length - 1] && seen[seen.length - 1].url);
  const v4Models = await H.req(S.base, 'GET', url('slugver4001ab', '/v1/models'));
  H.check('节点 /v4：模型清单同样走 /v4', v4Models.status === 200 &&
    seen[seen.length - 1].url === '/v4/models', seen[seen.length - 1] && seen[seen.length - 1].url);
  const v2Explicit = await H.req(S.base, 'POST', url('slugver4001ab', '/v2/chat/completions'), { model: 'm', messages: [] });
  H.check('客户端显式 /v2 覆盖节点版本', v2Explicit.status === 200 &&
    seen[seen.length - 1].url === '/v2/chat/completions', seen[seen.length - 1] && seen[seen.length - 1].url);
  const v4Explicit = await H.req(S.base, 'POST', url('slugver4001ab', '/v4/chat/completions'), { model: 'm', messages: [] });
  H.check('/v4 聊天路径同样被识别（不叠加成 /v4/v4）', v4Explicit.status === 200 &&
    seen[seen.length - 1].url === '/v4/chat/completions', seen[seen.length - 1] && seen[seen.length - 1].url);
  const v4Cross = await H.req(S.base, 'POST', url('slugver4001ab', '/v1/messages'), {
    model: 'm', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }],
  });
  H.check('跨协议翻译的目标端点沿用节点版本 /v4', v4Cross.status === 200 &&
    seen[seen.length - 1].url === '/v4/chat/completions', seen[seen.length - 1] && seen[seen.length - 1].url);

  const v4ToAnth = await H.req(S.base, 'POST', url('sluganth001ab', '/v4/chat/completions'), {
    model: 'claude-x', messages: [{ role: 'user', content: 'hi' }],
  });
  H.check('客户端 /v4 也能与 anthropic 上游互译', v4ToAnth.status === 200 &&
    v4ToAnth.json.choices && v4ToAnth.json.choices[0].message.content === 'anthropic-ok' &&
    seen[seen.length - 1].url === '/v1/messages', seen[seen.length - 1] && seen[seen.length - 1].url);

  // 上游地址被直接填成完整端点（A 社常见：https://host/v1/messages，OpenAI 站点常见 /v1/chat/completions）
  const anthEndpointKey = await makeKey('slugverts001ab', { protocolFormat: 'anthropic', baseUrl: upstream.url + '/v1/messages' });
  void anthEndpointKey;
  const anthEndpointNative = await H.req(S.base, 'POST', url('slugverts001ab', '/v1/messages'), {
    model: 'claude-x', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }],
  });
  H.check('上游填成 /v1/messages 时不再重复拼接', anthEndpointNative.status === 200 &&
    seen[seen.length - 1].url === '/v1/messages', seen[seen.length - 1] && seen[seen.length - 1].url);
  const anthEndpointCross = await H.req(S.base, 'POST', url('slugverts001ab', '/v1/chat/completions'), {
    model: 'claude-x', messages: [{ role: 'user', content: 'hi' }],
  });
  H.check('完整 Anthropic 端点也支持跨协议互译', anthEndpointCross.status === 200 &&
    anthEndpointCross.json.choices[0].message.content === 'anthropic-ok' &&
    seen[seen.length - 1].url === '/v1/messages', seen[seen.length - 1] && seen[seen.length - 1].url);

  const v4MsgKey = await makeKey('slugverm4001ab', { protocolFormat: 'anthropic', baseUrl: upstream.url + '/v4/messages' });
  void v4MsgKey;
  const v4Msg = await H.req(S.base, 'POST', url('slugverm4001ab', '/v1/messages'), {
    model: 'claude-x', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }],
  });
  H.check('Anthropic 完整端点带 /v4 时跟随节点版本', v4Msg.status === 200 &&
    seen[seen.length - 1].url === '/v4/messages', seen[seen.length - 1] && seen[seen.length - 1].url);

  const openaiFullKey = await makeKey('slugveroc001ab', { baseUrl: upstream.url + '/v1/chat/completions' });
  void openaiFullKey;
  const fullChat = await H.req(S.base, 'POST', url('slugveroc001ab', '/v1/chat/completions'), { model: 'm', messages: [] });
  H.check('OpenAI 完整端点地址同样不重复拼接', fullChat.status === 200 &&
    seen[seen.length - 1].url === '/v1/chat/completions', seen[seen.length - 1] && seen[seen.length - 1].url);

  // ---------- 8b2. 裸端点（不带 /vn）自动补版本段 + /models 按 Key 协议路由 ----------
  const bareKey = await makeKey('slugbare001ab'); // openai 上游，baseUrl 不带版本段
  void bareKey;
  const lastSeen = () => seen[seen.length - 1] || { url: '' };
  const bareChat = await H.req(S.base, 'POST', url('slugbare001ab', '/chat/completions'), { model: 'm', messages: [] });
  H.check('裸 /chat/completions 自动补 /v1', bareChat.status === 200 &&
    lastSeen().url === '/v1/chat/completions', lastSeen().url);
  const bareResp = await H.req(S.base, 'POST', url('slugbare001ab', '/responses'), { model: 'm', input: 'hi' });
  H.check('裸 /responses 自动补 /v1 并与 chat 上游互译', bareResp.status === 200 &&
    lastSeen().url === '/v1/chat/completions' && bareResp.json.object === 'response' &&
    bareResp.json.output_text === 'openai-ok', lastSeen().url + ' ' + bareResp.text.slice(0, 120));
  const bareMsg = await H.req(S.base, 'POST', url('slugbare001ab', '/messages'), {
    model: 'm', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }],
  });
  H.check('裸 /messages → chat 上游：请求体翻译成 messages[]', bareMsg.status === 200 &&
    lastSeen().url === '/v1/chat/completions' && lastSeen().body.messages[0].content === 'hi' &&
    bareMsg.json.content[0].text === 'openai-ok', lastSeen().url);
  const bareCount = await H.req(S.base, 'POST', url('slugbare001ab', '/messages/count_tokens'), {
    model: 'm', messages: [{ role: 'user', content: 'hi' }],
  });
  H.check('裸 /messages/count_tokens 补版本段后原样透传', bareCount.status === 200 &&
    lastSeen().url === '/v1/messages/count_tokens', lastSeen().url);
  const v4Bare = await makeKey('slugbare4001ab', { baseUrl: upstream.url + '/v4' });
  void v4Bare;
  const v4BareChat = await H.req(S.base, 'POST', url('slugbare4001ab', '/chat/completions'), { model: 'm', messages: [] });
  H.check('裸端点跟随节点版本（/v4）', v4BareChat.status === 200 &&
    lastSeen().url === '/v4/chat/completions', lastSeen().url);
  const bareModels = await H.req(S.base, 'GET', url('slugbare001ab', '/models'));
  H.check('裸 /models 自动补 /v1', bareModels.status === 200 &&
    lastSeen().url === '/v1/models' && Array.isArray(bareModels.json.data) && bareModels.json.data.length === 2,
    lastSeen().url + ' ' + bareModels.text.slice(0, 120));
  const gemModelsFromOpenaiPath = await H.req(S.base, 'GET', url('sluggem0001ab', '/v1/models'));
  H.check('Gemini Key 调 /v1/models：拉取 /v1beta/models 并转成 OpenAI 清单形状', gemModelsFromOpenaiPath.status === 200 &&
    lastSeen().url === '/v1beta/models' && Array.isArray(gemModelsFromOpenaiPath.json.data) &&
    gemModelsFromOpenaiPath.json.data.length === 1 && gemModelsFromOpenaiPath.json.data[0].id === 'gemini-ok' &&
    gemModelsFromOpenaiPath.json.models === undefined, lastSeen().url + ' ' + gemModelsFromOpenaiPath.text.slice(0, 160));
  const openaiModelsFromGeminiPath = await H.req(S.base, 'GET', url('slugbare001ab', '/v1beta/models'));
  H.check('OpenAI Key 调 /v1beta/models：拉取 /v1/models 并转成 Gemini 清单形状', openaiModelsFromGeminiPath.status === 200 &&
    lastSeen().url === '/v1/models' && Array.isArray(openaiModelsFromGeminiPath.json.models) &&
    openaiModelsFromGeminiPath.json.models[0].name === 'models/m1' &&
    openaiModelsFromGeminiPath.json.data === undefined, lastSeen().url + ' ' + openaiModelsFromGeminiPath.text.slice(0, 160));
  const bareGemNative = await H.req(S.base, 'POST', url('sluggem0001ab', '/models/gemini-x:generateContent'), {
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
  });
  H.check('裸 Gemini 生成路径自动补 /v1beta', bareGemNative.status === 200 &&
    lastSeen().url === '/v1beta/models/gemini-x:generateContent', lastSeen().url);
  const bareMsgToGem = await H.req(S.base, 'POST', url('sluggem0001ab', '/messages'), {
    model: 'gm', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }],
  });
  H.check('裸 /messages → gemini 上游：打到 :generateContent', bareMsgToGem.status === 200 &&
    lastSeen().url === '/v1beta/models/gm:generateContent', lastSeen().url);

  // ---------- 8c. OpenAI Responses API ----------
  const respKey = await makeKey('slugresp001ab'); // chat 上游
  const respToChat = await H.req(S.base, 'POST', url('slugresp001ab', '/v1/responses'), {
    model: 'm', instructions: 'be terse', input: 'hi',
  });
  H.check('客户端 /v1/responses → chat 上游：请求翻译为 messages', respToChat.status === 200 &&
    seen[seen.length - 1].url === '/v1/chat/completions' &&
    seen[seen.length - 1].body.messages[0].role === 'system' &&
    seen[seen.length - 1].body.messages[1].content === 'hi', JSON.stringify(seen[seen.length - 1].body));
  H.check('Responses 响应结构译回（output/output_text）', respToChat.json &&
    respToChat.json.object === 'response' && respToChat.json.output_text === 'openai-ok' &&
    respToChat.json.output[0].content[0].type === 'output_text' &&
    respToChat.json.output[0].content[0].text === 'openai-ok', respToChat.text.slice(0, 240));

  const respToAnth = await H.req(S.base, 'POST', url('sluganth001ab', '/v1/responses'), {
    model: 'claude-x', input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
  });
  H.check('Responses 客户端 → anthropic 上游', respToAnth.status === 200 &&
    seen[seen.length - 1].url === '/v1/messages' && seen[seen.length - 1].body.messages[0].content === 'hi' &&
    respToAnth.json.output[0].content[0].text === 'anthropic-ok', respToAnth.text.slice(0, 240));

  const respStream = await H.req(S.base, 'POST', url('slugresp001ab', '/v1/responses'), {
    model: 'm', input: 'hi', stream: true,
  });
  H.check('Responses 流式事件序列完整', respStream.text.includes('event: response.created') &&
    respStream.text.includes('event: response.output_text.delta') &&
    respStream.text.includes('event: response.completed') &&
    respStream.text.includes('"output_text"'), respStream.text.slice(0, 240));

  const respUpKey = await makeKey('slugrespup01ab', { protocolFormat: 'responses' });
  const chatToResp = await H.req(S.base, 'POST', url('slugrespup01ab', '/v1/chat/completions'), {
    model: 'm', messages: [{ role: 'user', content: 'hi' }],
  });
  H.check('chat 客户端 → responses 上游：打到 /v1/responses 且请求体转换', chatToResp.status === 200 &&
    seen[seen.length - 1].url === '/v1/responses' && seen[seen.length - 1].body.input[0].content === 'hi',
    seen[seen.length - 1] && JSON.stringify(seen[seen.length - 1].body));
  H.check('responses 上游响应译回 chat.completion', chatToResp.json &&
    chatToResp.json.object === 'chat.completion' &&
    chatToResp.json.choices[0].message.content === 'responses-ok', chatToResp.text.slice(0, 240));

  const nativeResp = await H.req(S.base, 'POST', url('slugrespup01ab', '/v1/responses'), { model: 'm', input: 'hi' });
  H.check('responses ↔ responses 原样透传', nativeResp.status === 200 &&
    seen[seen.length - 1].url === '/v1/responses' &&
    nativeResp.json.output[0].content[0].text === 'responses-ok');

  const chatStreamResp = await H.req(S.base, 'POST', url('slugrespup01ab', '/v1/chat/completions'), {
    model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true,
  });
  H.check('chat 流式客户端 ← responses 上游事件', chatStreamResp.text.includes('data: ') &&
    chatStreamResp.text.includes('"R"') && chatStreamResp.text.trim().endsWith('[DONE]'), chatStreamResp.text.slice(0, 240));
  const respUpRec = stats.getKeyLifetime(respUpKey.id);
  H.check('Responses 上游 usage 正确计入统计', respUpRec.in === 18 && respUpRec.out === 6, JSON.stringify(respUpRec));
  void respKey;

  // ---------- 9. 统计记账 ----------
  const keyForStats = await makeKey('slugstats01ab');
  stats.recordUsage({ keyId: keyForStats.id, userId: USER.id, model: 'm', tokensIn: 0, tokensOut: 0 });
  await H.req(S.base, 'POST', url('slugstats01ab', '/v1/chat/completions'), { model: 'm', messages: [] });
  await stats.flush();
  const rec = stats.getKeyLifetime(keyForStats.id);
  H.check('成功请求记账 in/out', rec.in === 3 && rec.out === 4, JSON.stringify(rec));
  H.check('记账同时累计请求数', rec.requests >= 1);
  H.check('平台 scope 同步累计', stats.getPlatformLifetime().in >= 3);

  // 同一响应混入 OpenAI + Anthropic 两套 usage：按接口只取 OpenAI 字段，缓存不重复
  const mixedKey = await makeKey('slugmixed01ab');
  const mixedRes = await H.req(S.base, 'POST', url('slugmixed01ab', '/v1/chat/completions'), { model: 'mixed-usage', messages: [] });
  H.check('混合 usage 响应正常', mixedRes.status === 200 && mixedRes.json.choices[0].message.content === 'mixed');
  const mixedRec = stats.getKeyLifetime(mixedKey.id);
  H.check('混合 usage 只按接口记一次（输入扣缓存）', mixedRec.in === 6 && mixedRec.out === 5 && mixedRec.cache === 4 && mixedRec.tokens === 15, JSON.stringify(mixedRec));

  // ---------- 9b. 媒体请求兼容 ----------
  const mediaKey = await makeKey('slugmedia01ab');
  const multiKey = await makeKey('slugmulti01ab');
  const bigImage = 'A'.repeat(2 * 1024 * 1024);
  const multimodal = await H.req(S.base, 'POST', url('slugmulti01ab', '/v1/chat/completions'), {
    model: 'm', max_tokens: 8,
    messages: [{ role: 'user', content: [
      { type: 'text', text: 'describe' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,' + bigImage } },
    ] }],
  });
  H.check('多模态大图（>1MB JSON）可转发且不误触 TPM', multimodal.status === 200, multimodal.status + ' ' + multimodal.text.slice(0, 120));
  H.check('多模态请求正常记账', stats.getKeyLifetime(multiKey.id).in === 3 && stats.getKeyLifetime(multiKey.id).out === 4);

  const imgRes = await fetch(S.base + url('slugmedia01ab', '/v1/images/generations'), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'img', prompt: 'a cat' }),
  });
  const imgBuf = Buffer.from(await imgRes.arrayBuffer());
  H.check('生图二进制响应完整透传', imgRes.status === 200 && imgRes.headers.get('content-type') === 'image/png' &&
    imgBuf.length === 1024 * 1024 + 4 && imgBuf[0] === 0x89 && imgBuf[1] === 0x50, imgRes.status + ' len=' + imgBuf.length);

  const boundary = '----veilmedia';
  const fileBytes = Buffer.from(Array.from({ length: 8192 }, (_, i) => (i * 31) % 256));
  const formBody = Buffer.concat([
    Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="model"\r\n\r\ngpt-4o-transcribe\r\n'),
    Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\nContent-Type: audio/wav\r\n\r\n'),
    fileBytes,
    Buffer.from('\r\n--' + boundary + '--\r\n'),
  ]);
  const stt = await fetch(S.base + url('slugmedia01ab', '/v1/audio/transcriptions'), {
    method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=' + boundary }, body: formBody,
  });
  const sttJson = await stt.json();
  H.check('STT multipart 二进制逐字节转发', stt.status === 200 && sttJson.bytes === formBody.length &&
    sttJson.hash === crypto.createHash('sha256').update(formBody).digest('hex'), JSON.stringify(sttJson));

  const tts = await fetch(S.base + url('slugmedia01ab', '/v1/audio/speech'), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'tts-1', input: 'hi' }),
  });
  const ttsBuf = Buffer.from(await tts.arrayBuffer());
  H.check('TTS 音频二进制流式透传', tts.status === 200 && tts.headers.get('content-type') === 'audio/mpeg' &&
    ttsBuf.length === 512 * 1024 + 3 && ttsBuf.toString('utf8', 0, 3) === 'ID3');

  const video = await fetch(S.base + url('slugmedia01ab', '/v1/videos'), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'video-1', prompt: 'x' }),
  });
  const videoBuf = Buffer.from(await video.arrayBuffer());
  H.check('视频二进制响应完整透传', video.status === 200 && video.headers.get('content-type') === 'video/mp4' &&
    videoBuf.length === 2 * 1024 * 1024 + 4);

  await stats.flush();
  const mediaRec = stats.getKeyLifetime(mediaKey.id);
  H.check('媒体请求计入请求数且不虚增 token', mediaRec.requests >= 4 && mediaRec.tokens === 0, JSON.stringify(mediaRec));

  const anthMediaKey = await makeKey('slugmedia03ab', { protocolFormat: 'anthropic' });
  const crossMedia = await fetch(S.base + url('slugmedia03ab', '/v1/images/generations'), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'img', prompt: 'x' }),
  });
  H.check('跨协议媒体的路径不被改写成聊天端点', crossMedia.status === 200 &&
    seen[seen.length - 1].url.indexOf('/v1/images/generations') !== -1, seen[seen.length - 1] && seen[seen.length - 1].url);
  void anthMediaKey;

  await keyManager.updateLimits({ user: USER, keyId: mediaKey.id, slug: 'slugmedia01ab', modelPolicy: { mode: 'blacklist', models: ['img', 'gpt-4o-transcribe'] } });
  const imgBlocked = await fetch(S.base + url('slugmedia01ab', '/v1/images/generations'), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'img', prompt: 'x' }),
  });
  H.check('生图模型同样受黑白名单约束', imgBlocked.status === 403 && (await imgBlocked.json()).error === 'model_blocked');
  const sttBlocked = await fetch(S.base + url('slugmedia01ab', '/v1/audio/transcriptions'), {
    method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=' + boundary }, body: formBody,
  });
  H.check('multipart 里的 model 也受黑白名单约束', sttBlocked.status === 403 && (await sttBlocked.json()).error === 'model_blocked', sttBlocked.status + ' ' + sttBlocked.headers.get('content-type'));

  // ---------- 9b. 上游返回 HTML：拦成 not_an_ai_endpoint ----------
  const htmlKey = await makeKey('slughtml01ab');
  const htmlPage = await H.req(S.base, 'GET', url('slughtml01ab', '/v1/html-page'));
  H.check('上游 HTML 页面被拦成 404 not_an_ai_endpoint', htmlPage.status === 404 &&
    htmlPage.json.error === 'not_an_ai_endpoint', htmlPage.status + ' ' + htmlPage.text.slice(0, 120));
  H.check('HTML 正文不透传（上游品牌不泄露）', htmlPage.text.indexOf('UPSTREAM-BRAND') === -1 &&
    htmlPage.text.indexOf('<html') === -1 && String(htmlPage.headers.get('content-type')).indexOf('json') !== -1);
  H.check('拦截响应带上游状态码便于排查', htmlPage.json.upstreamStatus === 200);

  const htmlErr = await H.req(S.base, 'GET', url('slughtml01ab', '/v1/html-error'));
  H.check('上游 502 HTML 错误页同样拦截', htmlErr.status === 404 &&
    htmlErr.json.error === 'not_an_ai_endpoint' && htmlErr.json.upstreamStatus === 502,
    htmlErr.status + ' ' + htmlErr.text.slice(0, 120));

  const plainText = await fetch(S.base + url('slughtml01ab', '/v1/plain-text'));
  H.check('text/plain 仍按原样透传', plainText.status === 200 &&
    String(plainText.headers.get('content-type')).indexOf('text/plain') !== -1 &&
    (await plainText.text()) === 'plain ok');
  void htmlKey;

  // ---------- 10. 故障映射 ----------
  const deadKey = await keyManager.createKey({
    user: USER, slug: 'slugdead001ab', baseUrl: 'http://127.0.0.1:1', originalKey: 'k',
    protocolFormat: 'openai', ttlHours: 24,
  });
  void deadKey;
  const dead = await H.req(S.base, 'POST', url('slugdead001ab', '/v1/chat/completions'), { model: 'm', messages: [] });
  H.check('上游拒连 502 upstream_error', dead.status === 502 && dead.json.error === 'upstream_error');
  H.check('502 带通用 stage', dead.json.stage === 'network_error', dead.json.stage);
  H.check('502 不泄露上游地址', dead.text.indexOf('127.0.0.1:1') === -1);

  // 损坏密文
  const d = H.readData('keys');
  const victim = d.find((k) => k.slugHash === require('../lib/crypto-util').slugHash('slugbasic01ab'));
  victim.encKey = { salt: 'a'.repeat(32), iv: 'b'.repeat(24), ct: 'AAAA', tag: 'AAAA' };
  await store.write('keys', d);
  keyManager.invalidateIndex();
  const corrupted = await H.req(S.base, 'POST', url('slugbasic01ab', '/v1/chat/completions'), { model: 'm', messages: [] });
  H.check('密文损坏 502 key_record_corrupted', corrupted.status === 502 && corrupted.json.error === 'key_record_corrupted');

  // 超限 body：临时收紧上限验证 413（默认媒体上限 64MB）
  proxy.setMaxBodyBytesForTest(1024);
  const tooLarge = await H.req(S.base, 'POST', url('slugstats01ab', '/v1/chat/completions'), JSON.stringify({ model: 'm', pad: 'x'.repeat(2048) }));
  proxy.setMaxBodyBytesForTest(null);
  H.check('超过请求体上限 413', tooLarge.status === 413 && tooLarge.json.error === 'payload_too_large');

  // 跨协议但非 JSON
  const notJson = await H.req(S.base, 'POST', url('sluganth001ab', '/v1/chat/completions'), 'not json');
  H.check('跨协议非 JSON → 400 translation_requires_json', notJson.status === 400 && notJson.json.error === 'translation_requires_json');

  // 跨协议缺 model
  const noModel = await H.req(S.base, 'POST', url('sluganth001ab', '/v1/chat/completions'), { messages: [] });
  H.check('跨协议缺 model → 400 model_required', noModel.status === 400 && noModel.json.error === 'model_required');

  // ---------- 10b. 上游凭据明文缓存：重新加密后必须立刻生效 ----------
  const rotated = await makeKey('slugrotate01ab');
  const beforeRotate = await H.req(S.base, 'POST', url('slugrotate01ab', '/v1/chat/completions'), { model: 'm', messages: [] });
  H.check('换凭据前中继正常', beforeRotate.status === 200);
  H.check('换凭据前上游拿到原 Key', seen[seen.length - 1].headers.authorization === 'Bearer ' + REAL_KEY);
  // 用同一个 slug 重新加密成新上游 Key（等价于「换凭据」：密文指纹变了，明文缓存必须失效）
  const cu = require('../lib/crypto-util');
  const d2 = H.readData('keys');
  const row = d2.find((k) => k.id === rotated.id);
  row.encKey = cu.encryptWithSlug('slugrotate01ab', 'sk-rotated-new');
  await store.write('keys', d2);
  keyManager.invalidateIndex();
  const afterRotate = await H.req(S.base, 'POST', url('slugrotate01ab', '/v1/chat/completions'), { model: 'm', messages: [] });
  H.check('换凭据后仍可中继', afterRotate.status === 200);
  H.check('换凭据后上游拿到新 Key（明文缓存已失效）',
    seen[seen.length - 1].headers.authorization === 'Bearer sk-rotated-new',
    String(seen[seen.length - 1].headers.authorization));

  // ---------- 11. 删除 Key 后限流窗口清理 ----------
  proxy.onKeyDeleted(basic.id);
  H.check('onKeyDeleted 不抛', true);

  await S.stop();
  await upstream.close();
  H.summary('proxy');
}

main().catch((err) => {
  console.error('FATAL', err && (err.stack || err.message));
  process.exit(1);
});
