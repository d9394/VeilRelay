// VeilRelay · test/adapters.test.js —— 三协议互译内核单元测试（零依赖，node 直跑）。
// 覆盖：路径探测 / 入口路径 / 请求解析与重建（6 方向）/ 响应互译 / SSE 状态机双向 /
//       usage 归一与映射 / 结束原因映射 / 同协议透传 / 三个协议模块 shim
'use strict';

const H = require('./helpers');
const core = require('../lib/adapters/core');
const openai = require('../lib/adapters/openai');
const anthropic = require('../lib/adapters/anthropic');
const gemini = require('../lib/adapters/gemini');

function main() {
  // ---------- 1. 路径探测与入口路径 ----------
  H.check('探测 anthropic 路径', core.detectFromPath('/v1/messages') === 'anthropic');
  H.check('探测 gemini 路径（v1beta）', core.detectFromPath('/v1beta/models/x:generateContent') === 'gemini');
  H.check('探测 gemini 路径（generateContent）', core.detectFromPath('/models/x:generateContent') === 'gemini');
  H.check('默认 openai', core.detectFromPath('/v1/chat/completions') === 'openai');
  H.check('空路径默认 openai', core.detectFromPath('') === 'openai');
  H.check('入口路径 openai', core.entryPath('openai', {}) === '/v1/chat/completions');
  H.check('入口路径 anthropic', core.entryPath('anthropic', {}) === '/v1/messages');
  H.check('入口路径 gemini 非流式', core.entryPath('gemini', { model: 'g-1' }) === '/v1beta/models/g-1:generateContent');
  H.check('入口路径 gemini 流式带 alt=sse', core.entryPath('gemini', { model: 'g-1', stream: true }) === '/v1beta/models/g-1:streamGenerateContent?alt=sse');
  H.check('gemini model 被编码', core.entryPath('gemini', { model: 'a/b' }).indexOf('a%2Fb') !== -1);

  // ---------- 2. 请求解析 ----------
  const oaiReq = {
    model: 'gpt', messages: [
      { role: 'system', content: 'sys1' },
      { role: 'developer', content: 'sys2' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [{ type: 'text', text: 'yo' }] },
      { role: 'user', content: [{ type: 'text', text: 'again' }] },
    ],
    max_tokens: 50, temperature: 0.3, top_p: 0.8, stop: 'END', stream: true, presence_penalty: 1,
  };
  const ir = core.parseRequest('openai', oaiReq);
  H.check('openai 解析：system 合并', ir.system === 'sys1\nsys2');
  H.check('openai 解析：消息压平', ir.messages.length === 3 && ir.messages[1].content === 'yo');
  H.check('openai 解析：参数归一', ir.maxTokens === 50 && ir.temperature === 0.3 && ir.stop[0] === 'END' && ir.stream === true);

  const anthReq = {
    model: 'claude', system: [{ type: 'text', text: 'sys' }], max_tokens: 99,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    stop_sequences: ['A', 'B'], top_k: 5, metadata: { x: 1 },
  };
  const irA = core.parseRequest('anthropic', anthReq);
  H.check('anthropic 解析 system/max/stop/top_k', irA.system === 'sys' && irA.maxTokens === 99 && irA.stop.length === 2 && irA.topK === 5);
  H.check('anthropic 解析 content blocks', irA.messages[0].content === 'hi');

  const gemReq = {
    systemInstruction: { parts: [{ text: 'gsys' }] },
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }, { role: 'model', parts: [{ text: 'yo' }] }],
    generationConfig: { maxOutputTokens: 7, temperature: 0.1, topP: 0.9, topK: 3, stopSequences: ['Z'] },
  };
  const irG = core.parseRequest('gemini', gemReq);
  H.check('gemini 解析 systemInstruction', irG.system === 'gsys');
  H.check('gemini 解析 parts 与角色映射', irG.messages[1].role === 'assistant' && irG.messages[0].content === 'hi');
  H.check('gemini 解析 generationConfig', irG.maxTokens === 7 && irG.stop[0] === 'Z' && irG.topK === 3);

  // ---------- 3. 请求重建 ----------
  const canon = {
    model: 'm', system: 'sys', messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' }],
    maxTokens: 64, temperature: 0.2, topP: 0.7, topK: 4, stop: ['S'], stream: true,
  };
  const toOai = core.buildRequest('openai', canon);
  H.check('openai 重建：system 置顶 + 参数名', toOai.messages[0].role === 'system' && toOai.max_tokens === 64 && toOai.stop[0] === 'S');
  H.check('openai 重建：stream', toOai.stream === true);

  const toAnth = core.buildRequest('anthropic', canon);
  H.check('anthropic 重建：顶层 system', toAnth.system === 'sys' && toAnth.stop_sequences[0] === 'S' && toAnth.top_k === 4);
  H.check('anthropic 重建：max_tokens 保持', toAnth.max_tokens === 64);

  const noMax = core.buildRequest('anthropic', Object.assign({}, canon, { maxTokens: null }));
  H.check('anthropic 缺 max_tokens 补 1024', noMax.max_tokens === 1024);

  const toGem = core.buildRequest('gemini', canon);
  H.check('gemini 重建：contents 与角色', toGem.contents[1].role === 'model' && toGem.contents[0].parts[0].text === 'hi');
  H.check('gemini 重建：generationConfig', toGem.generationConfig.maxOutputTokens === 64 && toGem.generationConfig.stopSequences[0] === 'S');
  H.check('gemini 重建：systemInstruction', toGem.systemInstruction.parts[0].text === 'sys');

  // 构建不修改入参
  H.check('构建不修改原 IR', canon.messages.length === 2 && canon.system === 'sys');

  // ---------- 4. translateRequest 六方向 ----------
  const pairs = [['openai', 'anthropic'], ['openai', 'gemini'], ['anthropic', 'openai'], ['anthropic', 'gemini'], ['gemini', 'openai'], ['gemini', 'anthropic']];
  for (const [from, to] of pairs) {
    let out = null;
    try {
      out = core.translateRequest(from, to, from === 'gemini' ? gemReq : from === 'anthropic' ? anthReq : oaiReq);
    } catch (err) {
      out = null;
    }
    H.check(from + ' → ' + to + ' 翻译产出请求体', out && typeof out === 'object' && (out.messages || out.contents));
  }
  H.check('代理旧签名 (body,to,from) 兼容', openai.translateRequest(oaiReq, 'anthropic', 'openai').system === 'sys1\nsys2');

  // ---------- 4b. 多模态图片互译 ----------
  const imgReq = {
    model: 'm',
    messages: [{ role: 'user', content: [
      { type: 'text', text: 'look' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
    ] }],
  };
  const anthImg = core.translateRequest('openai', 'anthropic', imgReq);
  H.check('OpenAI 图片 → Anthropic image block', Array.isArray(anthImg.messages[0].content) &&
    anthImg.messages[0].content[1].type === 'image' && anthImg.messages[0].content[1].source.type === 'base64' &&
    anthImg.messages[0].content[1].source.media_type === 'image/png' && anthImg.messages[0].content[1].source.data === 'QUJD');
  const backImg = core.translateRequest('anthropic', 'openai', anthImg);
  H.check('Anthropic image block → OpenAI image_url', Array.isArray(backImg.messages[0].content) &&
    backImg.messages[0].content[1].image_url.url === 'data:image/png;base64,QUJD');
  const gemImg = core.translateRequest('openai', 'gemini', imgReq);
  H.check('OpenAI 图片 → Gemini inline_data', gemImg.contents[0].parts[1].inline_data.data === 'QUJD' &&
    gemImg.contents[0].parts[1].inline_data.mime_type === 'image/png');
  const anthFromGem = core.translateRequest('gemini', 'anthropic', gemImg);
  H.check('Gemini inline_data → Anthropic 图片', anthFromGem.messages[0].content[1].source.data === 'QUJD');
  const urlImg = {
    model: 'm',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'see' }, { type: 'image_url', image_url: { url: 'https://x.test/a.jpg' } }] }],
  };
  const anthUrl = core.translateRequest('openai', 'anthropic', urlImg);
  H.check('远程图片 URL 保留为 url source', anthUrl.messages[0].content[1].source.type === 'url' &&
    anthUrl.messages[0].content[1].source.url === 'https://x.test/a.jpg');
  const textOnly = core.translateRequest('openai', 'anthropic', oaiReq);
  H.check('纯文本仍使用字符串 content', typeof textOnly.messages[0].content === 'string');

  // ---------- 5. 响应互译 ----------
  const anthResp = { type: 'message', role: 'assistant', model: 'c', content: [{ type: 'text', text: 'hey' }], stop_reason: 'max_tokens', usage: { input_tokens: 3, output_tokens: 4 } };
  const asOpenai = core.translateResponse('openai', 'anthropic', anthResp);
  H.check('anthropic 响应 → openai 文本', asOpenai.choices[0].message.content === 'hey');
  H.check('anthropic 响应 → openai 结束原因', asOpenai.choices[0].finish_reason === 'length');
  H.check('anthropic 响应 → openai usage', asOpenai.usage.prompt_tokens === 3 && asOpenai.usage.total_tokens === 7);

  const oaiResp = { id: 'x', choices: [{ message: { content: 'yo' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 2 } };
  const asAnth = core.translateResponse('anthropic', 'openai', oaiResp);
  H.check('openai 响应 → anthropic 结构', asAnth.type === 'message' && asAnth.content[0].text === 'yo');
  H.check('openai 响应 → anthropic 结束原因', asAnth.stop_reason === 'end_turn');

  const gemResp = { candidates: [{ content: { parts: [{ text: 'gee' }] }, finishReason: 'MAX_TOKENS' }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 6 } };
  const asGemToOai = core.translateResponse('openai', 'gemini', gemResp);
  H.check('gemini 响应 → openai', asGemToOai.choices[0].message.content === 'gee' && asGemToOai.choices[0].finish_reason === 'length');
  const asGem = core.translateResponse('gemini', 'openai', oaiResp);
  H.check('openai 响应 → gemini', asGem.candidates[0].content.parts[0].text === 'yo' && asGem.candidates[0].finishReason === 'STOP');

  H.check('同协议响应原样返回（同引用）', core.translateResponse('openai', 'openai', oaiResp) === oaiResp);

  // ---------- 6. usage ----------
  const u1 = core.extractUsage('openai', { usage: { prompt_tokens: 5, completion_tokens: 6, prompt_tokens_details: { cached_tokens: 2 } } });
  H.check('openai usage 归一（prompt 含 cache，输入需扣除）', u1.tokensIn === 3 && u1.tokensOut === 6 && u1.tokensCache === 2);
  const u2 = core.extractUsage('anthropic', { usage: { input_tokens: 7, output_tokens: 8, cache_read_input_tokens: 1, cache_creation_input_tokens: 2 } });
  H.check('anthropic usage 归一（cache 相加，input 不含 cache）', u2.tokensIn === 7 && u2.tokensCache === 3);
  const u3 = core.extractUsage('gemini', { usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 10, cachedContentTokenCount: 4 } });
  H.check('gemini usage 归一（prompt 含 cache，输入需扣除）', u3.tokensIn === 5 && u3.tokensOut === 10 && u3.tokensCache === 4);
  H.check('裸 usage 对象兼容', core.extractUsage('openai', { prompt_tokens: 1, completion_tokens: 2 }).tokensIn === 1);
  H.check('垃圾输入全 0', JSON.stringify(core.extractUsage('openai', null)) === '{"tokensIn":0,"tokensOut":0,"tokensCache":0}');

  // Responses / Embeddings：input_tokens / output_tokens / input_tokens_details
  const respU = core.extractUsage('openai', { usage: { input_tokens: 1000, output_tokens: 500, input_tokens_details: { cached_tokens: 400 } } });
  H.check('responses usage 归一', respU.tokensIn === 600 && respU.tokensOut === 500 && respU.tokensCache === 400, JSON.stringify(respU));
  const respStreamU = core.extractUsage('openai', {
    type: 'response.completed',
    response: { usage: { input_tokens: 1000, output_tokens: 500, input_tokens_details: { cached_tokens: 400 } } },
  });
  H.check('responses 流式 response.completed usage 归一', respStreamU.tokensIn === 600 && respStreamU.tokensOut === 500 && respStreamU.tokensCache === 400, JSON.stringify(respStreamU));
  const embU = core.extractUsage('openai', { usage: { prompt_tokens: 800, total_tokens: 800 } });
  H.check('embeddings usage 归一（只有输入）', embU.tokensIn === 800 && embU.tokensOut === 0 && embU.tokensCache === 0, JSON.stringify(embU));

  // 中转站可能同时塞入两家协议的 usage：必须按请求协议只看本家字段，缓存不能多记
  const mixedOpenai = core.extractUsage('openai', {
    usage: { prompt_tokens: 10, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 3 }, input_tokens: 99, cache_read_input_tokens: 77 },
  });
  H.check('openai 忽略 anthropic 字段', mixedOpenai.tokensIn === 7 && mixedOpenai.tokensOut === 4 && mixedOpenai.tokensCache === 3, JSON.stringify(mixedOpenai));
  const mixedAnthropic = core.extractUsage('anthropic', {
    usage: { input_tokens: 8, output_tokens: 2, cache_read_input_tokens: 3, prompt_tokens: 100, cached_tokens: 50 },
  });
  H.check('anthropic 忽略 openai 字段', mixedAnthropic.tokensIn === 8 && mixedAnthropic.tokensOut === 2 && mixedAnthropic.tokensCache === 3, JSON.stringify(mixedAnthropic));
  const mixedGemini = core.extractUsage('gemini', {
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, cachedContentTokenCount: 4, prompt_tokens: 99, input_tokens: 88 },
  });
  H.check('gemini 忽略其他协议字段', mixedGemini.tokensIn === 6 && mixedGemini.tokensOut === 2 && mixedGemini.tokensCache === 4, JSON.stringify(mixedGemini));
  const clampCache = core.extractUsage('openai', { usage: { prompt_tokens: 2, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 5 } } });
  H.check('缓存不可能超过 prompt（异常数据夹紧）', clampCache.tokensIn === 0 && clampCache.tokensCache === 2, JSON.stringify(clampCache));

  // 跨协议翻译后 usage 再解析，in/out/cache 应保持不变（避免来回翻倍）
  const anthWithCache = { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'x' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 4, cache_read_input_tokens: 2 } };
  const roundTrip = core.translateResponse('openai', 'anthropic', anthWithCache);
  H.check('anthropic→openai 缓存计入 prompt 但只出现一次', roundTrip.usage.prompt_tokens === 5 && roundTrip.usage.completion_tokens === 4 && roundTrip.usage.total_tokens === 9 && roundTrip.usage.prompt_tokens_details.cached_tokens === 2);
  const rt = core.extractUsage('openai', roundTrip);
  H.check('跨协议 usage 往返不翻倍', rt.tokensIn === 3 && rt.tokensOut === 4 && rt.tokensCache === 2, JSON.stringify(rt));

  // ---------- 7. 结束原因映射 ----------
  H.check('canon: end_turn → stop', core.toCanonFinish('end_turn') === 'stop');
  H.check('canon: MAX_TOKENS → length', core.toCanonFinish('MAX_TOKENS') === 'length');
  H.check('canon: SAFETY → content_filter', core.toCanonFinish('SAFETY') === 'content_filter');
  H.check('canon: 未知 → stop', core.toCanonFinish('weird') === 'stop');
  H.check('openai 映射 tool_use → tool_calls', core.fromCanonFinish('openai', 'tool_use') === 'tool_calls');
  H.check('anthropic 映射 length → max_tokens', core.fromCanonFinish('anthropic', 'length') === 'max_tokens');
  H.check('gemini 映射 content_filter → SAFETY', core.fromCanonFinish('gemini', 'content_filter') === 'SAFETY');

  // ---------- 8. SSE：openai → anthropic ----------
  let tr = core.createStreamTranslator('openai', 'anthropic', { model: 'c' });
  const s1 = tr.push('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
  H.check('首块产生 message_start', s1.indexOf('event: message_start') === 0);
  H.check('文本帧为 content_block_delta', s1.indexOf('event: content_block_delta') !== -1 && s1.indexOf('hi') !== -1);
  const s2 = tr.push('data: {"choices":[{"delta":{},"finish_reason":"length"}],"usage":{"prompt_tokens":2,"completion_tokens":3}}\n\n');
  H.check('结束帧 message_delta 带 stop_reason', s2.indexOf('event: message_delta') !== -1 && s2.indexOf('max_tokens') !== -1);
  H.check('结束帧含 message_stop', s2.indexOf('event: message_stop') !== -1);
  H.check('translator usage 收集', tr.usage().in === 2 && tr.usage().out === 3);
  H.check('[DONE] 后重复结束不重复输出', tr.push('data: [DONE]\n\n') === '');

  // ---------- 9. SSE：anthropic → openai ----------
  tr = core.createStreamTranslator('anthropic', 'openai', { model: 'g' });
  const a1 = tr.push('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":4}}}\n\n');
  H.check('message_start 先发 role 帧', a1.indexOf('"role":"assistant"') !== -1);
  const a2 = tr.push('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hey"}}\n\n');
  H.check('text_delta → openai delta', a2.indexOf('"content":"hey"') !== -1);
  const a3 = tr.push('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n');
  H.check('message_delta → finish_reason stop', a3.indexOf('"finish_reason":"stop"') !== -1);
  H.check('结束后自动补 [DONE]', a3.indexOf('data: [DONE]') !== -1);

  // ---------- 10. SSE：gemini 双向 ----------
  tr = core.createStreamTranslator('gemini', 'openai', {});
  const g1 = tr.push('data: {"candidates":[{"content":{"parts":[{"text":"gz"}]}}]}\n\n');
  H.check('gemini → openai 文本帧', g1.indexOf('"content":"gz"') !== -1);
  const g2 = tr.push('data: {"candidates":[{"content":{"parts":[{"text":""}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":1,"candidatesTokenCount":2}}\n\n');
  H.check('gemini 结束 → finish_reason + [DONE]', g2.indexOf('"finish_reason":"stop"') !== -1 && g2.indexOf('[DONE]') !== -1);

  tr = core.createStreamTranslator('openai', 'gemini', {});
  const g3 = tr.push('data: {"choices":[{"delta":{"content":"to-gem"}}]}\n\n');
  H.check('openai → gemini 文本帧', g3.indexOf('"text":"to-gem"') !== -1);
  const g4 = tr.end();
  H.check('gemini 收尾带 finishReason 与 usage', g4.indexOf('finishReason') !== -1 && g4.indexOf('usageMetadata') !== -1);

  // OpenAI 标准流：结束原因、usage-only、[DONE] 分开发送。
  for (const dst of ['anthropic', 'gemini']) {
    tr = core.createStreamTranslator('openai', dst, {});
    tr.push('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n');
    const beforeUsage = tr.push('data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n');
    H.check('OpenAI→' + dst + ' 不在 usage 前终止', !tr.finished() && beforeUsage === '');
    tr.push('data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":4,"prompt_tokens_details":{"cached_tokens":3}}}\n\n');
    const final = tr.push('data: [DONE]\n\n');
    const events = final.split('\n').filter((s) => s.startsWith('data: {')).map((s) => JSON.parse(s.slice(6)));
    const u = core.extractUsage(dst, events.find((o) => o.usage || o.usageMetadata));
    H.check('OpenAI→' + dst + ' 最终 usage 完整且缓存不翻倍', u.tokensIn === 7 && u.tokensOut === 4 && u.tokensCache === 3, final);
    H.check('OpenAI→' + dst + ' 保留 length 原因', final.includes(dst === 'anthropic' ? 'max_tokens' : 'MAX_TOKENS'));
  }
  tr = core.createStreamTranslator('anthropic', 'openai', {});
  tr.push('data: {"type":"message_start","message":{"usage":{"input_tokens":7,"cache_read_input_tokens":3}}}\n\n');
  const cacheEnd = tr.push('data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n');
  const cacheObj = cacheEnd.split('\n').filter((s) => s.startsWith('data: {')).map((s) => JSON.parse(s.slice(6))).find((o) => o.usage);
  const cacheU = core.extractUsage('openai', cacheObj);
  H.check('Anthropic→OpenAI SSE 缓存计入 prompt 且可还原', cacheU.tokensIn === 7 && cacheU.tokensOut === 4 && cacheU.tokensCache === 3, cacheEnd);

  // ---------- 10b. OpenAI Responses API ----------
  H.check('探测 responses 路径', core.detectFromPath('/v1/responses') === 'responses');
  H.check('探测非 /v1 的 responses 路径', core.detectFromPath('/v4/responses') === 'responses');
  H.check('探测非 /v1 的 anthropic 路径', core.detectFromPath('/v2/messages') === 'anthropic');
  H.check('入口路径 responses 带版本', core.entryPath('responses', { version: 'v4' }) === '/v4/responses');
  H.check('入口路径 openai 带版本', core.entryPath('openai', { version: 'v2' }) === '/v2/chat/completions');
  H.check('版本段识别', core.versionOfPath('/v4/chat/completions') === 'v4' &&
    core.versionOfPath('/api/v1beta/models/x') === 'v1beta' && core.versionOfPath('/chat/completions') === '');
  H.check('非法版本段被归一为空', core.normalizeVersion('v1/../x') === '' && core.normalizeVersion('V4') === 'v4');

  const respReq = {
    model: 'r1', instructions: 'be nice', max_output_tokens: 66, stream: true,
    input: [
      { role: 'developer', content: [{ type: 'input_text', text: 'sys2' }] },
      { role: 'user', content: [{ type: 'input_text', text: 'hi' }, { type: 'input_image', image_url: 'data:image/png;base64,QUJD' }] },
      { type: 'function_call', name: 'f', arguments: '{}' },
    ],
  };
  const irR = core.parseRequest('responses', respReq);
  H.check('responses 解析 instructions / input', irR.system === 'be nice\nsys2' && irR.messages.length === 1 && irR.messages[0].content === 'hi');
  H.check('responses 解析 max_output_tokens / stream', irR.maxTokens === 66 && irR.stream === true);
  H.check('responses 解析图片 part', irR.messages[0].parts && irR.messages[0].parts[1].data === 'QUJD');
  H.check('responses 丢弃无法映射的 function_call 条目', irR.messages.length === 1);

  const toResp = core.buildRequest('responses', canon);
  H.check('responses 重建：instructions + input', toResp.instructions === 'sys' &&
    toResp.input[0].content === 'hi' && toResp.max_output_tokens === 64 && toResp.stream === true, JSON.stringify(toResp));
  H.check('responses 重建不带 stop 字段', toResp.stop === undefined);
  const chatToRespReq = core.translateRequest('openai', 'responses', oaiReq);
  H.check('openai → responses 请求翻译', chatToRespReq.instructions === 'sys1\nsys2' && chatToRespReq.input[0].content === 'hi');
  const respToChatReq = core.translateRequest('responses', 'openai', respReq);
  H.check('responses → openai 请求翻译', respToChatReq.messages[0].role === 'system' &&
    respToChatReq.messages[1].content[0].text === 'hi' && respToChatReq.messages[1].content[1].type === 'image_url' &&
    respToChatReq.max_tokens === 66, JSON.stringify(respToChatReq));

  const respBody = {
    id: 'resp_1', object: 'response', status: 'completed', model: 'm',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] }],
    usage: { input_tokens: 10, output_tokens: 4, input_tokens_details: { cached_tokens: 3 } },
  };
  const irResp = core.parseResponse('responses', respBody);
  H.check('responses 响应解析正文', irResp.text === 'hello' && irResp.finishReason === 'stop');
  H.check('responses usage 解析（prompt 含缓存）', irResp.usage.in === 7 && irResp.usage.out === 4 && irResp.usage.cache === 3);
  const respToChat = core.buildResponse('openai', irResp);
  H.check('responses → chat 响应结构与 usage 还原', respToChat.choices[0].message.content === 'hello' &&
    respToChat.usage.prompt_tokens === 10 && respToChat.usage.prompt_tokens_details.cached_tokens === 3);
  const chatToRespBody = core.buildResponse('responses', core.parseResponse('openai', oaiResp));
  H.check('chat → responses 响应结构', chatToRespBody.object === 'response' && chatToRespBody.status === 'completed' &&
    chatToRespBody.output[0].content[0].text === 'yo' && chatToRespBody.output_text === 'yo', JSON.stringify(chatToRespBody));
  H.check('responses 结束原因 length', core.parseResponse('responses', {
    status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
    output: [{ type: 'message', content: [{ type: 'output_text', text: 'x' }] }],
  }).finishReason === 'length');

  // SSE：chat / anthropic 上游 → responses 客户端
  tr = core.createStreamTranslator('openai', 'responses', { model: 'r' });
  const rs1 = tr.push('data: {"choices":[{"delta":{"content":"he"}}]}\n\ndata: {"choices":[{"delta":{"content":"llo"}}]}\n\n');
  H.check('chat → responses：先发 response.created', rs1.indexOf('event: response.created') === 0);
  H.check('chat → responses：文本为 output_text.delta', rs1.indexOf('event: response.output_text.delta') !== -1 && rs1.indexOf('"he"') !== -1);
  const rs2 = tr.push('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":2}}\n\ndata: [DONE]\n\n');
  H.check('chat → responses：收尾 completed 事件', rs2.indexOf('event: response.completed') !== -1 &&
    rs2.indexOf('"output_text":"hello"') !== -1 && rs2.indexOf('"input_tokens":5') !== -1, rs2.slice(0, 200));
  H.check('chat → responses：usage 完整', tr.usage().in === 5 && tr.usage().out === 2);

  tr = core.createStreamTranslator('anthropic', 'responses', {});
  const rs3 = tr.push('data: {"type":"message_start","message":{"usage":{"input_tokens":2}}}\n\n' +
    'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"X"}}\n\n' +
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\n');
  H.check('anthropic → responses：事件与 usage', rs3.indexOf('event: response.completed') !== -1 &&
    rs3.indexOf('"output_tokens":3') !== -1 && tr.usage().in === 2 && tr.usage().out === 3);

  // SSE：responses 上游 → chat 客户端
  tr = core.createStreamTranslator('responses', 'openai', { model: 'r' });
  const rr1 = tr.push('event: response.created\ndata: {"type":"response.created","response":{"id":"r","usage":null}}\n\n' +
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"abc"}\n\n' +
    'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":3,"output_tokens":2}}}\n\n');
  H.check('responses → chat：文本帧', rr1.indexOf('"content":"abc"') !== -1);
  H.check('responses → chat：结束帧与 usage', rr1.indexOf('"finish_reason":"stop"') !== -1 &&
    rr1.indexOf('[DONE]') !== -1 && tr.usage().in === 3 && tr.usage().out === 2);
  H.check('responses 事件 usage 提取', JSON.stringify(core.extractUsage('responses', {
    usage: { input_tokens: 10, output_tokens: 4, input_tokens_details: { cached_tokens: 3 } },
  })) === JSON.stringify({ tokensIn: 7, tokensOut: 4, tokensCache: 3 }));

  // ---------- 11. 模块 shim ----------
  H.check('gemini.translateRequest 可用', gemini.translateRequest('openai', 'gemini', oaiReq).contents.length >= 1);
  H.check('gemini.translateResponse 可用', gemini.translateResponse('openai', 'gemini', gemResp).choices[0].message.content === 'gee');
  H.check('anthropic.translateStreamChunk 返回数组', Array.isArray(anthropic.translateStreamChunk('openai', 'anthropic', 'data: {"type":"message_stop"}')));
  H.check('openai.extractUsage 可用', openai.extractUsage('openai', { usage: { prompt_tokens: 1 } }).tokensIn === 1);
  H.check('gemini.extractUsage 可用', gemini.extractUsage('gemini', { usageMetadata: { promptTokenCount: 2 } }).tokensIn === 2);
  H.check('同协议逐行透传保持原样', JSON.stringify(gemini.translateStreamChunk('gemini', 'gemini', 'data: {"a":1}')) === '["data: {\\"a\\":1}"]');
  H.check('空行透传为 [""]', JSON.stringify(anthropic.translateStreamChunk('openai', 'openai', '')) === '[""]');

  /* ---------- 11b. 思维链（reasoning / thinking / thought） ----------
   * 以前互译层完全不认识思维链：请求里的开关被丢掉（OpenAI 的 reasoning_effort 不会变成
   *   Anthropic 的 thinking），响应里的思维链也无人接（Anthropic 的 thinking 块被丢、
   *   Gemini 的 thought part 反而被拼进正文）。这里把 4×4 两个方向都钉住。 */
  const RSN = '思考过程';
  const TEXT = '答案';
  const rsnSamples = {
    openai: { id: 'c1', model: 'm', choices: [{ message: { role: 'assistant', content: TEXT, reasoning_content: RSN }, finish_reason: 'stop' }] },
    anthropic: { id: 'a1', model: 'm', type: 'message', content: [{ type: 'thinking', thinking: RSN }, { type: 'text', text: TEXT }], stop_reason: 'end_turn' },
    gemini: { candidates: [{ content: { parts: [{ text: RSN, thought: true }, { text: TEXT }], role: 'model' }, finishReason: 'STOP' }] },
    responses: {
      id: 'r1', model: 'm',
      output: [
        { type: 'message', content: [{ type: 'output_text', text: TEXT }] },
        { type: 'reasoning', summary: [{ type: 'summary_text', text: RSN }] },
      ],
    },
  };
  const rsnHas = {
    openai: (body) => body.choices[0].message.reasoning_content === RSN,
    anthropic: (body) => body.content[0].type === 'thinking' && body.content[0].thinking === RSN &&
      body.content[1].text === TEXT,
    gemini: (body) => body.candidates[0].content.parts[0].thought === true &&
      body.candidates[0].content.parts[0].text === RSN && body.candidates[0].content.parts[1].text === TEXT,
    responses: (body) => body.output.some((x) => x.type === 'reasoning' &&
      x.summary[0].text === RSN) && body.output_text === TEXT,
  };

  let rsnBad = [];
  for (const from of core.PROTOCOLS) {
    for (const to of core.PROTOCOLS) {
      const ir = core.parseResponse(from, rsnSamples[from]);
      const body = core.buildResponse(to, ir);
      const okText = ir.text === TEXT;                 // 正文不能被思考污染
      const okRsn = ir.reasoning === RSN;              // IR 必须收到思维链
      const okOut = rsnHas[to](body);                  // 目标协议必须带出去
      if (!okText || !okRsn || !okOut) rsnBad.push(from + '→' + to + (okText ? '' : '(正文)' ) + (okRsn ? '' : '(IR)' ) + (okOut ? '' : '(输出)'));
    }
  }
  H.check('非流式：16 方向都保留思维链且不污染正文', rsnBad.length === 0, rsnBad.join(','));

  // 请求侧开关：客户端表达「要思维链」的各种写法都要翻译到目标协议
  const rsnReqs = {
    openai: { model: 'm', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'high', max_tokens: 20000 },
    anthropic: { model: 'm', messages: [{ role: 'user', content: 'hi' }], max_tokens: 20000, thinking: { type: 'enabled', budget_tokens: 8000 } },
    gemini: { model: 'm', contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generationConfig: { thinkingConfig: { thinkingBudget: 8000, includeThoughts: true } } },
    responses: { model: 'm', input: 'hi', reasoning: { effort: 'high' }, max_output_tokens: 20000 },
  };
  const rsnSwitch = {
    openai: (b) => typeof b.reasoning_effort === 'string' && b.reasoning_effort !== '',
    anthropic: (b) => b.thinking && b.thinking.type === 'enabled' &&
      b.thinking.budget_tokens >= 1024 && b.thinking.budget_tokens < b.max_tokens,
    gemini: (b) => b.generationConfig && b.generationConfig.thinkingConfig &&
      b.generationConfig.thinkingConfig.includeThoughts === true &&
      b.generationConfig.thinkingConfig.thinkingBudget > 0,
    responses: (b) => b.reasoning && typeof b.reasoning.effort === 'string' && b.reasoning.effort !== '',
  };
  rsnBad = [];
  for (const from of core.PROTOCOLS) {
    for (const to of core.PROTOCOLS) {
      const out = core.translateRequest(from, to, rsnReqs[from]);
      if (!rsnSwitch[to](out)) rsnBad.push(from + '→' + to);
    }
  }
  H.check('请求：16 方向都把「要思维链」翻译成目标协议的开关', rsnBad.length === 0, rsnBad.join(','));
  H.check('没有要求思维链时不擅自开启', (() => {
    const plain = core.translateRequest('openai', 'anthropic', { model: 'm', messages: [{ role: 'user', content: 'hi' }], max_tokens: 4096 });
    return plain.thinking === undefined;
  })());
  H.check('Anthropic 预算小于 max_tokens（否则上游 400）', (() => {
    const b = core.translateRequest('gemini', 'anthropic', rsnReqs.gemini);
    return b.thinking.budget_tokens < b.max_tokens && b.max_tokens > 1024;
  })());
  // Anthropic 开 thinking 后不接受 temperature / top_p / top_k，必须清掉
  H.check('开思维链时清掉 Anthropic 不接受的采样参数', (() => {
    const b = core.translateRequest('openai', 'anthropic', {
      model: 'm', messages: [{ role: 'user', content: 'hi' }], max_tokens: 8000,
      reasoning_effort: 'high', temperature: 0.2, top_p: 0.9,
    });
    return b.thinking && b.temperature === undefined && b.top_p === undefined;
  })());

  // 流式：16 方向都要把思维链送到目标协议的对应帧里
  const rsnStreams = {
    openai: [
      'data: {"choices":[{"delta":{"reasoning_content":"' + RSN + '"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"' + TEXT + '"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":2}}\n\ndata: [DONE]\n\n',
    ],
    anthropic: [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"' + RSN + '"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"' + TEXT + '"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ],
    gemini: [
      'data: {"candidates":[{"content":{"parts":[{"text":"' + RSN + '","thought":true}]}}]}\n\n',
      'data: {"candidates":[{"content":{"parts":[{"text":"' + TEXT + '"}]}}]}\n\n',
      'data: {"candidates":[{"content":{"parts":[{"text":""}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":1,"candidatesTokenCount":2}}\n\n',
    ],
    responses: [
      'event: response.created\ndata: {"type":"response.created","response":{"id":"r","status":"in_progress"}}\n\n',
      'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"' + RSN + '"}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"' + TEXT + '"}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r","status":"completed","usage":{"input_tokens":1,"output_tokens":2}}}\n\n',
    ],
  };
  const rsnFrames = {
    openai: (s) => s.indexOf('"reasoning_content":"' + RSN + '"') !== -1,
    anthropic: (s) => s.indexOf('"type":"thinking_delta"') !== -1 && s.indexOf('"thinking":"' + RSN + '"') !== -1,
    gemini: (s) => s.indexOf('"thought":true') !== -1 && s.indexOf(RSN) !== -1,
    responses: (s) => s.indexOf('response.reasoning_summary_text.delta') !== -1 && s.indexOf('"delta":"' + RSN + '"') !== -1,
  };
  rsnBad = [];
  for (const from of core.PROTOCOLS) {
    for (const to of core.PROTOCOLS) {
      const t = core.createStreamTranslator(from, to, { id: 'x', model: 'm' });
      let out = '';
      for (const chunk of rsnStreams[from]) out += t.push(chunk);
      out += t.end();
      const problems = [];
      if (!rsnFrames[to](out)) problems.push('思维链');
      if (out.indexOf(TEXT) === -1) problems.push('正文');
      // 思考不能串到正文通道里
      if (to === 'openai' && out.indexOf('"content":"' + RSN + '"') !== -1) problems.push('污染内容');
      if (to === 'anthropic' && out.indexOf('"text_delta","text":"' + RSN + '"') !== -1) problems.push('污染内容');
      if (problems.length) rsnBad.push(from + '→' + to + '(' + problems.join('/') + ')');
    }
  }
  H.check('流式：16 方向都送出思维链且不串进正文', rsnBad.length === 0, rsnBad.join(','));

  // Anthropic 目标的 content block 下标必须互不重复（思考块 0 / 正文块 1）
  (() => {
    const t = core.createStreamTranslator('openai', 'anthropic', {});
    let s = t.push('data: {"choices":[{"delta":{"reasoning_content":"' + RSN + '"}}]}\n\n');
    s += t.push('data: {"choices":[{"delta":{"content":"' + TEXT + '"}}]}\n\n');
    s += t.end();
    const idx = [...s.matchAll(/"content_block_start"[^\n]*?"index":(\d+)/g)].map((m) => m[1]);
    H.check('Anthropic 思考块与正文块下标不重号', idx.length === 2 && new Set(idx).size === 2 &&
      s.indexOf('"type":"content_block_stop","index":0') !== -1, JSON.stringify(idx));
  })();

  // 流式待处理缓冲的失控保护：上游持续不发换行时，translator 必须主动收尾而不是无限攒内存。
  // 收尾必须是「正常结束帧」（客户端可正常结束），后续字节一律丢弃。
  (() => {
    process.env.VEIL_SSE_PENDING_MAX = String(64 * 1024);
    try {
      const t = core.createStreamTranslator('openai', 'openai', { model: 'm' });
      const overflowOut = t.push('x'.repeat(96 * 1024)); // 没有换行 → 全部进缓冲，超上限
      const afterOverflow = t.push('data: [DONE]\n\n');
      const tail = t.end();
      H.check('流式缓冲超上限主动发正常结束帧', overflowOut.indexOf('data: [DONE]') !== -1,
        overflowOut.slice(-80));
      H.check('溢出后不再产出、end 不再重复收尾', afterOverflow === '' && tail === '');
      H.check('溢出后 usage 仍可读取', typeof t.usage().in === 'number' && typeof t.usage().out === 'number');
    } finally {
      delete process.env.VEIL_SSE_PENDING_MAX;
    }
    // 正常长流（每行都有换行）不受上限影响
    const ok = core.createStreamTranslator('openai', 'openai', {});
    let out = '';
    for (let i = 0; i < 200; i += 1) {
      out += ok.push('data: {"choices":[{"delta":{"content":"' + 'x'.repeat(600) + '"}}]}\n\n');
    }
    out += ok.end();
    H.check('正常长流不会被失控保护误伤', out.indexOf('data: [DONE]') !== -1 && out.split('\n\n').length > 200);
  })();

  // ---------- 11c. 历史思维链（跨协议带回去） ----------
  // 跨协议重建请求时，上一轮的 reasoning_content / thinking 块以前会被整段丢掉。
  // 现在按目标协议分级携带：openai / gemini / responses 直接带；anthropic 只在有 signature
  // 时带（Anthropic 会校验签名，无签名会 400），自建宽松上游用 VEIL_REASONING_HISTORY=all 强带。
  const histOai = {
    model: 'm',
    messages: [
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: 'a1', reasoning_content: '思考1' },
      { role: 'user', content: 'q2' },
    ],
  };
  H.check('历史思维链 → openai 目标：reasoning_content 带回去', (() => {
    const b = core.translateRequest('openai', 'openai', histOai);
    return b.messages[1].reasoning_content === '思考1' && b.messages[1].content === 'a1';
  })());
  H.check('历史思维链 → gemini 目标：thought part 带回去', (() => {
    const b = core.translateRequest('openai', 'gemini', histOai);
    const parts = b.contents[1].parts;
    return parts[0].thought === true && parts[0].text === '思考1' && parts[1].text === 'a1';
  })());
  H.check('历史思维链 → responses 目标：独立 reasoning 条目', (() => {
    const b = core.translateRequest('openai', 'responses', histOai);
    return b.input[1].type === 'reasoning' && b.input[1].summary[0].text === '思考1' &&
      b.input[2].role === 'assistant' && b.input[2].content === 'a1';
  })());
  H.check('历史思维链 → anthropic 目标：无签名默认不带（避免 400）', (() => {
    const b = core.translateRequest('openai', 'anthropic', histOai);
    return typeof b.messages[1].content === 'string' && JSON.stringify(b).indexOf('思考1') === -1;
  })());
  H.check('VEIL_REASONING_HISTORY=all 时 anthropic 也强带（无签名）', (() => {
    process.env.VEIL_REASONING_HISTORY = 'all';
    try {
      const b = core.translateRequest('openai', 'anthropic', histOai);
      const blocks = b.messages[1].content;
      return Array.isArray(blocks) && blocks[0].type === 'thinking' && blocks[0].thinking === '思考1' &&
        blocks[1].type === 'text' && blocks[1].text === 'a1';
    } finally {
      delete process.env.VEIL_REASONING_HISTORY;
    }
  })());
  H.check('带签名的 anthropic 历史：签名原样保留', (() => {
    const b = core.translateRequest('anthropic', 'anthropic', {
      model: 'm', max_tokens: 999,
      messages: [
        { role: 'user', content: 'q1' },
        { role: 'assistant', content: [{ type: 'thinking', thinking: '思考1', signature: 'sig-1' }, { type: 'text', text: 'a1' }] },
        { role: 'user', content: 'q2' },
      ],
    });
    const blocks = b.messages[1].content;
    return Array.isArray(blocks) && blocks[0].signature === 'sig-1' && blocks[1].text === 'a1';
  })());
  H.check('anthropic 历史 → openai 目标：thinking 变 reasoning_content', (() => {
    const b = core.translateRequest('anthropic', 'openai', {
      model: 'm', max_tokens: 999,
      messages: [
        { role: 'user', content: 'q1' },
        { role: 'assistant', content: [{ type: 'thinking', thinking: '思考1', signature: 'sig-1' }, { type: 'text', text: 'a1' }] },
      ],
    });
    return b.messages[1].reasoning_content === '思考1' && b.messages[1].content === 'a1';
  })());
  H.check('responses 历史的 reasoning 条目挂到 assistant 轮', (() => {
    const b = core.translateRequest('responses', 'openai', {
      model: 'm',
      input: [
        { role: 'user', content: 'q1' },
        { type: 'reasoning', summary: [{ type: 'summary_text', text: '思考1' }] },
        { role: 'assistant', content: [{ type: 'output_text', text: 'a1' }] },
      ],
    });
    return b.messages[1].reasoning_content === '思考1';
  })());
  H.check('gemini 历史的 thought part 转成 reasoning_content', (() => {
    const b = core.translateRequest('gemini', 'openai', {
      model: 'm',
      contents: [
        { role: 'user', parts: [{ text: 'q1' }] },
        { role: 'model', parts: [{ text: '思考1', thought: true }, { text: 'a1' }] },
      ],
    });
    return b.messages[1].reasoning_content === '思考1' && b.messages[1].content === 'a1';
  })());
  // 预算：单条无签名超长截断；有签名的绝不截（截断即失效）
  H.check('历史思维链超长时截断（无签名）', (() => {
    const b = core.translateRequest('openai', 'openai', {
      model: 'm',
      messages: [{ role: 'assistant', content: 'a', reasoning_content: 'x'.repeat(25000) }],
    });
    return b.messages[0].reasoning_content.length === 20000;
  })());
  H.check('VEIL_REASONING_HISTORY=off 时完全不带', (() => {
    process.env.VEIL_REASONING_HISTORY = 'off';
    try {
      const b = core.translateRequest('openai', 'openai', histOai);
      return b.messages[1].reasoning_content === undefined;
    } finally {
      delete process.env.VEIL_REASONING_HISTORY;
    }
  })());

  // ---------- 11d. 版本段归一化 + 模型清单跨协议适配 ----------
  H.check('insertVersion：裸 chat 补 /v1', core.insertVersion('/chat/completions', 'v1', { protocol: 'openai' }) === '/v1/chat/completions');
  H.check('insertVersion：裸 responses 补 /v1', core.insertVersion('/responses', 'v1', { protocol: 'responses' }) === '/v1/responses');
  H.check('insertVersion：裸 messages 补 /v1', core.insertVersion('/messages', 'v1', { protocol: 'anthropic' }) === '/v1/messages');
  H.check('insertVersion：裸 models 补 Gemini 默认 v1beta',
    core.insertVersion('/models', null, { protocol: 'gemini' }) === '/v1beta/models');
  H.check('insertVersion：gemini 生成路径补版本段',
    core.insertVersion('/models/gem-x:generateContent', 'v1beta', { protocol: 'gemini' }) === '/v1beta/models/gem-x:generateContent');
  H.check('insertVersion：已有版本段保持客户端指定',
    core.insertVersion('/v2/chat/completions', 'v1', { protocol: 'openai' }) === '/v2/chat/completions');
  H.check('insertVersion：非标准路径不补（Ollama /api）',
    core.insertVersion('/api/chat', 'v1', { protocol: 'openai' }) === '/api/chat');
  H.check('insertVersion：Azure deployments 路径不补',
    core.insertVersion('/openai/deployments/d/chat/completions', 'v1', { protocol: 'openai' }) === '/openai/deployments/d/chat/completions');
  H.check('withVersion：替换版本段（/v1/models → /v1beta/models）',
    core.withVersion('/v1/models', 'v1beta', { protocol: 'gemini' }) === '/v1beta/models');
  H.check('withVersion：裸 models 补版本段', core.withVersion('/models', 'v4', { protocol: 'openai' }) === '/v4/models');
  H.check('modelsPath：按协议默认版本', core.modelsPath('openai', {}) === '/v1/models' &&
    core.modelsPath('gemini', {}) === '/v1beta/models' && core.modelsPath('anthropic', {}) === '/v1/models');
  H.check('modelsPath：跟随节点版本', core.modelsPath('openai', { version: 'v4' }) === '/v4/models');

  const gemList = { models: [{ name: 'models/a', displayName: 'A' }, { name: 'models/b' }] };
  const adapted = JSON.parse(JSON.stringify(gemList));
  H.check('adaptModelList：gemini → data[]', core.adaptModelList(adapted, 'gemini', 'openai') === true &&
    Array.isArray(adapted.data) && adapted.data.length === 2 && adapted.data[0].id === 'a' &&
    adapted.data[0].display_name === 'A' && adapted.models === undefined && adapted.object === 'list');
  const back = JSON.parse(JSON.stringify(adapted));
  H.check('adaptModelList：data[] → gemini models', core.adaptModelList(back, 'openai', 'gemini') === true &&
    Array.isArray(back.models) && back.models[0].name === 'models/a' && back.data === undefined);
  H.check('adaptModelList：同协议不动', core.adaptModelList({ data: [{ id: 'x' }] }, 'openai', 'openai') === false);
  H.check('adaptModelList：anthropic → gemini 也转换',
    (() => {
      const b = { data: [{ id: 'c', display_name: 'C' }] };
      return core.adaptModelList(b, 'anthropic', 'gemini') && b.models[0].name === 'models/c' && b.models[0].displayName === 'C';
    })());
  H.check('adaptModelList：单条模型对象互转',
    (() => {
      const a = { name: 'models/x', displayName: 'X' };
      const b = { id: 'y' };
      return core.adaptModelList(a, 'gemini', 'openai') && a.id === 'x' && a.name === undefined &&
        core.adaptModelList(b, 'openai', 'gemini') && b.name === 'models/y' && b.id === undefined;
    })());

  // ---------- 12. 边界 ----------
  H.check('空对象解析不抛', core.parseRequest('openai', {}).messages.length === 0);
  H.check('null 解析不抛', core.parseRequest('gemini', null).messages.length === 0);
  H.check('非对象响应不抛', core.parseResponse('anthropic', null).text === '');
  H.check('未知协议参数回退 openai', core.translateResponse('nope', 'nope', oaiResp).choices.length === 1);

  H.summary('adapters');
}

try {
  main();
} catch (err) {
  console.error('FATAL', err && (err.stack || err.message));
  process.exit(1);
}
