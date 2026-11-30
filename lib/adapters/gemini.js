// VeilRelay · lib/adapters/gemini.js —— Gemini 协议适配器（零 npm 依赖）。
//
// 四个导出函数与 openai.js / anthropic.js 同构，内部统一委托 lib/adapters/core.js：
//   translateRequest(from, to, body)      → 目标协议请求体（支持 (body,to,from) 直调形态）
//   translateResponse(to, from, resBody)  → 目标协议响应体（同协议原样透传）
//   translateStreamChunk(to, from, line)  → string[]（SSE 行数组，恒返数组）
//   extractUsage(protocol, obj)           → {tokensIn, tokensOut, tokensCache}
//
// Gemini 要点：contents[{role:'user'|'model', parts:[{text}]}] + generationConfig；
// 流式端点 /v1beta/models/{model}:streamGenerateContent?alt=sse。
'use strict';

const core = require('./core');

// 兼容无状态逐行调用：每次调用新建一个翻译器（仅用于测试/工具场景，
// 代理热路径使用 lib/adapters/core.createStreamTranslator 的状态机版本）。
function translateStreamChunk(to, from, chunk) {
  const src = typeof from === 'string' ? from : 'gemini';
  const dst = typeof to === 'string' ? to : 'gemini';
  if (src === dst) {
    const text = String(chunk == null ? '' : chunk);
    return text === '' ? [''] : text.split('\n');
  }
  const translator = core.createStreamTranslator(src, dst, {});
  const out = translator.push(String(chunk == null ? '' : chunk));
  if (out === '') return [];
  return out.replace(/\n+$/, '').split('\n');
}

module.exports = {
  translateRequest(from, to, body) {
    return core.translateRequest(from, to, body);
  },
  translateResponse(to, from, resBody) {
    return core.translateResponse(to, from, resBody);
  },
  translateStreamChunk,
  extractUsage(protocol, obj) {
    return core.extractUsage(protocol, obj);
  },
};
