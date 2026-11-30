// VeilRelay · lib/adapters/openai.js —— OpenAI 协议适配器（零 npm 依赖）。
//
// 四个导出函数与 anthropic.js / gemini.js 同构，内部统一委托 lib/adapters/core.js：
//   translateRequest(from, to, body)      → 目标协议请求体（支持 (body,to,from) 直调形态）
//   translateResponse(to, from, resBody)  → 目标协议响应体（同协议原样透传同一引用）
//   translateStreamChunk(to, from, line)  → string[]（SSE 行数组，恒返数组）
//   extractUsage(protocol, obj)           → {tokensIn, tokensOut, tokensCache}
//
// 语义沿用旧实现：system 位置互换、max_tokens 缺省补 1024（anthropic 侧）、
// stop ↔ stop_sequences、content blocks 压平纯文本、不可映射字段静默丢弃；
// 另新增 gemini 方向（contents + generationConfig）。
'use strict';

const core = require('./core');

// 兼容无状态逐行调用：每次调用新建一个翻译器（测试/工具场景；
// 代理热路径使用 lib/adapters/core.createStreamTranslator 的状态机版本）。
function translateStreamChunk(to, from, chunk) {
  const src = typeof from === 'string' ? from : 'openai';
  const dst = typeof to === 'string' ? to : 'openai';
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
