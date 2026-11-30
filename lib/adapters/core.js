// VeilRelay · lib/adapters/core.js —— 四协议互译内核（OpenAI Chat / Anthropic / Gemini / OpenAI Responses）。
//
// 设计：不做两两翻译，而是「解析成统一中间表示（IR）→ 按目标协议重建」。
//   IR（请求）：{ model, system, messages:[{role:'user'|'assistant', content:string}],
//                maxTokens, temperature, topP, topK, stop:string[], stream:boolean }
//   IR（响应）：{ id, model, text, finishReason, usage:{in,out,cache} }
// 这样任意 client 协议 ↔ 任意上游协议都能通，新增协议只需实现 parse/build 四个函数。
//
// 版本段（/v1、/v2、/v4、/v1beta…）不参与协议判定：路径里出现哪个版本都按端点后缀识别协议，
// 上游该用哪个版本由代理按节点 baseUrl 决定（见 DEFAULT_VERSION / normalizeVersion）。
//
// 导出：
//   PROTOCOLS
//   DEFAULT_VERSION / normalizeVersion / findVersionSegment / versionOfPath
//   detectFromPath(path)                     → 'openai'|'anthropic'|'gemini'|'responses'
//   entryPath(protocol, {model, stream, version})  → 上游入口路径（gemini 含 model 与 :streamGenerateContent）
//   withVersion / insertVersion / modelsPath       → 版本段归一化（裸端点 /chat/completions 自动补 /vn）
//   adaptModelList(body, from, to)           → 模型清单在 gemini {models[]} ↔ 其余 {data[]} 之间转换
//   parseRequest(protocol, body)             → IR
//   buildRequest(protocol, ir)               → 该协议请求体
//   parseResponse(protocol, body)            → IR
//   buildResponse(protocol, ir)              → 该协议响应体
//   translateRequest(from, to, body)         → 目标协议请求体
//   translateResponse(to, from, body)        → 目标协议响应体（同协议原样返回）
//   createStreamTranslator(from, to, meta)   → {push(text), end(), usage()}
//   extractUsage(protocol, objOrBody)        → {tokensIn, tokensOut, tokensCache}
//   finishReason(from, to, reason)
//
// 安全：纯函数，无 IO；不记录任何请求内容。
'use strict';

const PROTOCOLS = ['openai', 'anthropic', 'gemini', 'responses'];

// 各协议默认的版本命名空间。客户端把 /v1 当「默认别名」时，代理会把它换成上游节点自己的版本
// （例如节点是 /v4，则 /v1/chat/completions → /v4/chat/completions）。
const DEFAULT_VERSION = {
  openai: 'v1',
  anthropic: 'v1',
  gemini: 'v1beta',
  responses: 'v1',
};

// v1 / v2 / v4 / v1beta / v2alpha …（不接受空串与任意垃圾段）
const VERSION_SEGMENT_RE = /^v\d+(?:alpha|beta)?$/i;
const PATH_VERSION_RE = /\/(v\d+(?:alpha|beta)?)(?=\/|:|$)/i;
// 协议探测用（按端点后缀，版本段无关）；模块级复用，避免每请求新建 RegExp
const ANTHROPIC_PATH_RE = /\/messages(?:\/count_tokens)?\/?$/i;
const RESPONSES_PATH_RE = /\/responses\/?$/i;
const GEMINI_GENERATE_RE = /:(?:stream)?generateContent\/?$/i;
const GEMINI_BETA_MODELS_RE = /\/v\d+beta\/models(?:\/|$)/i;

// 流式互译的待处理缓冲上限（字符）。translator 必须留着「还没等到换行」的尾部才能生成输出，
// 正常情况下上游每行一个事件、缓冲只有几百字节。如果上游持续不发送换行，缓冲会随流无限增长
// （进程内存被一条连接拖垮）：超过这个上限就主动收尾（发一个正常 finish 帧），
// 后续字节照旧读出来丢弃，客户端拿到的是「正常结束」而不是半个被截断的事件。
// 8MB 远大于任何合法单事件；需要更严格可用 VEIL_SSE_PENDING_MAX（字符，最小 64KB）压低。
function ssePendingLimit() {
  const raw = Number(process.env.VEIL_SSE_PENDING_MAX);
  const n = Number.isFinite(raw) && raw >= 64 * 1024 ? Math.floor(raw) : 8 * 1024 * 1024;
  return n;
}

function normalizeVersion(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  return VERSION_SEGMENT_RE.test(s) ? s.toLowerCase() : '';
}

// 路径里第一个版本段 → {version, index, length} | null（index 指向 '/'）
function findVersionSegment(path) {
  const p = String(path || '');
  const m = PATH_VERSION_RE.exec(p);
  if (!m) return null;
  return { version: m[1].toLowerCase(), index: m.index, length: m[0].length };
}

function versionOfPath(path) {
  const seg = findVersionSegment(path);
  return seg ? seg.version : '';
}

// ---- 小工具 ----

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function str(v) {
  return typeof v === 'string' ? v : '';
}

// 把 openai/anthropic 的 content（字符串或 part 数组）压平成纯文本
function flattenContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const item of content) {
    if (typeof item === 'string') {
      parts.push(item);
      continue;
    }
    if (!isObj(item)) continue;
    if (typeof item.text === 'string') parts.push(item.text);
    else if (typeof item.content === 'string') parts.push(item.content);
  }
  return parts.join('');
}

// gemini parts → 文本
function flattenParts(parts) {
  if (!Array.isArray(parts)) return '';
  const out = [];
  for (const p of parts) {
    if (typeof p === 'string') out.push(p);
    else if (isObj(p) && typeof p.text === 'string') out.push(p.text);
  }
  return out.join('');
}

// ---- 多模态内容（文本 + 图片）----
// IR 里每个 message 可带 parts: [{type:'text',text} | {type:'image',data,mimeType} | {type:'image',url,mimeType}]
// 文本仍放在 content，保持旧路径兼容；只有出现图片时才使用 parts。

function parseDataUrl(url) {
  const m = /^data:([^;,]+)?(?:;base64)?,(.*)$/s.exec(String(url || ''));
  if (!m) return null;
  return { mimeType: m[1] || 'image/png', data: m[2] };
}

function pushTextPart(parts, texts, text) {
  if (typeof text !== 'string' || text === '') return;
  texts.push(text);
  parts.push({ type: 'text', text });
}

function pushImagePart(parts, url, mimeType) {
  const s = String(url || '');
  if (s === '') return;
  const dataUrl = parseDataUrl(s);
  if (dataUrl) parts.push({ type: 'image', data: dataUrl.data, mimeType: mimeType || dataUrl.mimeType });
  else parts.push({ type: 'image', url: s, mimeType: mimeType || 'image/jpeg' });
}

function parseContentParts(protocol, content) {
  const parts = [];
  const texts = [];
  if (typeof content === 'string') return { text: content, parts: null };
  if (!Array.isArray(content)) return { text: '', parts: null };

  for (const item of content) {
    if (typeof item === 'string') {
      pushTextPart(parts, texts, item);
      continue;
    }
    if (!isObj(item)) continue;

    if (protocol === 'gemini') {
      // thought:true 的 part 是思维链，不能拼进正文（单独由 reasoningFromMessage 抽取）
      if (item.thought === true) continue;
      if (typeof item.text === 'string') pushTextPart(parts, texts, item.text);
      const inline = item.inline_data || item.inlineData;
      if (isObj(inline) && typeof inline.data === 'string') {
        parts.push({ type: 'image', data: inline.data, mimeType: inline.mime_type || inline.mimeType || 'image/png' });
        continue;
      }
      const file = item.file_data || item.fileData;
      if (isObj(file)) {
        const uri = file.file_uri || file.fileUri || file.url;
        const mime = file.mime_type || file.mimeType || 'image/jpeg';
        if (typeof uri === 'string') pushImagePart(parts, uri, mime);
      }
      continue;
    }

    if (protocol === 'anthropic') {
      if (item.type === 'image' && isObj(item.source)) {
        if (item.source.type === 'base64' && typeof item.source.data === 'string') {
          parts.push({ type: 'image', data: item.source.data, mimeType: item.source.media_type || 'image/png' });
        } else if (typeof item.source.url === 'string') {
          pushImagePart(parts, item.source.url, item.source.media_type);
        }
        continue;
      }
      if (typeof item.text === 'string') pushTextPart(parts, texts, item.text);
      continue;
    }

    // openai / responses
    if (item.type === 'image_url' || item.type === 'input_image') {
      const raw = item.image_url !== undefined ? item.image_url : item.url;
      const url = typeof raw === 'string' ? raw : raw && typeof raw.url === 'string' ? raw.url : '';
      pushImagePart(parts, url, raw && raw.mime_type);
      continue;
    }
    if (typeof item.text === 'string') pushTextPart(parts, texts, item.text);
  }

  const hasImage = parts.some((p) => p.type === 'image');
  return { text: texts.join(''), parts: hasImage ? parts : null };
}

// IR parts → 目标协议 content/parts
function buildContentParts(protocol, message) {
  const parts = Array.isArray(message && message.parts) ? message.parts : null;
  if (!parts || !parts.length || !parts.some((p) => p.type === 'image')) return null;

  if (protocol === 'anthropic') {
    return parts.map((p) => {
      if (p.type === 'text') return { type: 'text', text: p.text };
      if (p.data) return { type: 'image', source: { type: 'base64', media_type: p.mimeType || 'image/png', data: p.data } };
      return { type: 'image', source: { type: 'url', url: p.url } };
    });
  }

  if (protocol === 'gemini') {
    return parts.map((p) => {
      if (p.type === 'text') return { text: p.text };
      if (p.data) return { inline_data: { mime_type: p.mimeType || 'image/png', data: p.data } };
      return { file_data: { mime_type: p.mimeType || 'image/jpeg', file_uri: p.url } };
    });
  }

  if (protocol === 'responses') {
    const isAssistant = message && message.role === 'assistant';
    return parts.map((p) => {
      if (p.type === 'text') return { type: isAssistant ? 'output_text' : 'input_text', text: p.text };
      const url = p.data ? 'data:' + (p.mimeType || 'image/png') + ';base64,' + p.data : p.url;
      return { type: 'input_image', image_url: url };
    });
  }

  return parts.map((p) => {
    if (p.type === 'text') return { type: 'text', text: p.text };
    const url = p.data ? 'data:' + (p.mimeType || 'image/png') + ';base64,' + p.data : p.url;
    return { type: 'image_url', image_url: { url } };
  });
}

function mapRoleToIR(role) {
  if (role === 'assistant' || role === 'model') return 'assistant';
  return 'user';
}

/* ---------- 思维链（reasoning / thinking / thought） ----------
 * 四种协议对思维链的叫法和位置都不一样，IR 里统一成 ir.reasoning（字符串）：
 *   openai    message.reasoning_content（DeepSeek / Kimi / GLM 惯例；少数上游用 message.reasoning）
 *   anthropic content[] 里的 {type:'thinking', thinking:'…'}
 *   gemini    parts[] 里的 {text:'…', thought:true}
 *   responses output[] 里的 {type:'reasoning', summary:[{type:'summary_text', text:'…'}]}
 *
 * 光接响应还不够：**请求里的开关也必须翻译**，否则上游压根不会产出思维链
 * （「OpenAI 兼容转 Anthropic 没思维链」就是这么来的：reasoning_effort 被丢掉，
 *  发出去的 Anthropic 请求里没有 thinking 字段，Anthropic 自然只回纯文本）。
 */
const EFFORT_TO_BUDGET = { minimal: 1024, low: 1024, medium: 4096, high: 8192, xhigh: 16384 };
const BUDGET_MIN = 1024;

function budgetFromEffort(effort) {
  const key = str(effort).toLowerCase();
  return Object.prototype.hasOwnProperty.call(EFFORT_TO_BUDGET, key) ? EFFORT_TO_BUDGET[key] : null;
}

function effortFromBudget(budget) {
  const b = Number(budget);
  if (!Number.isFinite(b) || b <= 0) return null;
  if (b >= 8192) return 'high';
  if (b >= 4096) return 'medium';
  return 'low';
}

// Anthropic 要求 budget_tokens < max_tokens，冲突时以 max_tokens 为准
function clampBudget(budget, maxTokens) {
  const b = Number(budget);
  if (!Number.isFinite(b) || b < BUDGET_MIN) return null;
  const max = Number(maxTokens);
  if (Number.isFinite(max) && max > BUDGET_MIN) {
    return Math.max(BUDGET_MIN, Math.min(Math.round(b), Math.round(max) - 1));
  }
  return Math.round(b);
}

// 从各家请求体里读出「要不要思维链、给多少预算」；没有就 null（保持原样，不主动加钱加延迟）
function parseThinkingConfig(protocol, body) {
  const b = isObj(body) ? body : {};
  if (protocol === 'anthropic') {
    const t = isObj(b.thinking) ? b.thinking : null;
    if (!t || t.type !== 'enabled') return null;
    const budget = num(t.budget_tokens);
    return budget !== null ? budget : 4096;
  }
  if (protocol === 'gemini') {
    const gc = isObj(b.generationConfig) ? b.generationConfig : {};
    const tc = isObj(gc.thinkingConfig) ? gc.thinkingConfig : null;
    if (!tc) return null;
    const budget = num(tc.thinkingBudget);
    if (budget !== null && budget > 0) return budget;
    return tc.includeThoughts === true ? 4096 : null;
  }
  if (protocol === 'responses') {
    const r = isObj(b.reasoning) ? b.reasoning : null;
    if (!r) return null;
    const budget = num(r.max_tokens);
    if (budget !== null) return budget;
    const byEffort = budgetFromEffort(r.effort);
    if (byEffort) return byEffort;
    return r.effort !== undefined || r.summary !== undefined ? 4096 : null;
  }
  // openai：自家 reasoning_effort；也兼容客户端直接塞 thinking / reasoning（GLM、Kimi 这类）
  if (isObj(b.thinking) && b.thinking.type === 'enabled') {
    const budget = num(b.thinking.budget_tokens);
    return budget !== null ? budget : 4096;
  }
  if (isObj(b.reasoning)) {
    const budget = num(b.reasoning.max_tokens);
    if (budget !== null) return budget;
    const byEffort = budgetFromEffort(b.reasoning.effort);
    if (byEffort) return byEffort;
  }
  return budgetFromEffort(b.reasoning_effort);
}

// 响应侧：把「思维链」从各家响应里抽出来（正文另外抽，不能让思考混进答案，也不能整段丢掉）
function reasoningFromResponse(protocol, b) {
  if (protocol === 'anthropic') {
    let out = '';
    for (const block of Array.isArray(b.content) ? b.content : []) {
      if (isObj(block) && block.type === 'thinking' && typeof block.thinking === 'string') out += block.thinking;
    }
    return out;
  }
  if (protocol === 'gemini') {
    const cand = Array.isArray(b.candidates) && isObj(b.candidates[0]) ? b.candidates[0] : {};
    let out = '';
    for (const p of Array.isArray(cand.content && cand.content.parts) ? cand.content.parts : []) {
      if (isObj(p) && p.thought === true && typeof p.text === 'string') out += p.text;
    }
    return out;
  }
  if (protocol === 'responses') {
    let out = '';
    for (const item of Array.isArray(b.output) ? b.output : []) {
      if (!isObj(item) || item.type !== 'reasoning') continue;
      for (const s of Array.isArray(item.summary) ? item.summary : []) {
        if (isObj(s) && typeof s.text === 'string') out += s.text;
      }
      for (const c of Array.isArray(item.content) ? item.content : []) {
        if (isObj(c) && typeof c.text === 'string') out += c.text;
      }
    }
    return out;
  }
  const choice = Array.isArray(b.choices) && isObj(b.choices[0]) ? b.choices[0] : {};
  const msg = isObj(choice.message) ? choice.message : isObj(choice.delta) ? choice.delta : {};
  if (typeof msg.reasoning_content === 'string') return msg.reasoning_content;
  if (typeof msg.reasoning === 'string') return msg.reasoning;
  return '';
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function normalizeStop(v) {
  if (typeof v === 'string') return v === '' ? [] : [v];
  if (Array.isArray(v)) return v.filter((x) => typeof x === 'string' && x !== '');
  return [];
}

// ---- 路径 ----

// 按端点后缀判定客户端协议，版本段无关（/v1、/v2、/v4、/v1beta 都认）：
//   …/messages、…/messages/count_tokens → anthropic
//   …/responses                        → responses（OpenAI Responses API）
//   …/models/<id>:generateContent      → gemini（含 Vertex 的 projects/.../models/... 形式）
//   其余（含 …/chat/completions）       → openai
function detectFromPath(path) {
  const p = String(path || '');
  if (ANTHROPIC_PATH_RE.test(p)) return 'anthropic';
  if (RESPONSES_PATH_RE.test(p)) return 'responses';
  if (GEMINI_GENERATE_RE.test(p)) return 'gemini';
  if (GEMINI_BETA_MODELS_RE.test(p)) return 'gemini'; // /v1beta/models 列表
  return 'openai';
}

// 上游入口路径：翻译后必须打到目标协议自己的端点。
// version 由代理按节点 baseUrl 解析后传入；缺省用该协议的默认版本命名空间。
function entryPath(protocol, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const v = normalizeVersion(o.version) || DEFAULT_VERSION[protocol] || 'v1';
  if (protocol === 'anthropic') return '/' + v + '/messages';
  if (protocol === 'responses') return '/' + v + '/responses';
  if (protocol === 'gemini') {
    const model = encodeURIComponent(str(o.model) || 'gemini-1.5-flash');
    return o.stream
      ? '/' + v + '/models/' + model + ':streamGenerateContent?alt=sse'
      : '/' + v + '/models/' + model + ':generateContent';
  }
  return '/' + v + '/chat/completions';
}

// ---- 路径：版本段归一化 ----
//
// 客户端经常不写版本段（OpenAI SDK 的 base_url 已经带了 /v1，代码里再写 /chat/completions；
// 或者干脆把 base_url 填成裸域名）。这类「根级 AI 端点」发上游前必须补回版本命名空间，
// 否则会拼成 https://host/chat/completions 直接 404。
// 只认标准端点：Azure 的 /openai/deployments/…、Ollama 的 /api/… 一律不碰。
const BARE_AI_ENDPOINT_RE =
  /^\/(?:chat(?:\/completions)?|completions|complete|responses|messages(?:\/count_tokens)?|models(?:\/.*)?|embeddings|moderations|rerank|embed|generate|tags|show|images\/(?:generations|edits|variations)|audio\/(?:speech|transcriptions|translations)|videos?(?:\/.*)?|files(?:\/.*)?|batches(?:\/.*)?)\/?$/i;

// 路径里的版本段归一化：
//   已有版本段 → 换成目标版本（客户端写 /v1/models 但 Key 是 Gemini 时要发 /v1beta/models）
//   没有版本段 → 根级 AI 端点补在最前面（/chat/completions → /v1/chat/completions）
// 非根级路径（/api/chat、/openai/deployments/…）原样返回，避免破坏非标准上游。
function withVersion(path, version, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const p = String(path || '');
  const v = normalizeVersion(version) || DEFAULT_VERSION[o.protocol] || 'v1';
  const seg = findVersionSegment(p);
  if (seg) {
    if (seg.version === v) return p;
    return p.slice(0, seg.index) + '/' + v + p.slice(seg.index + seg.length);
  }
  if (!BARE_AI_ENDPOINT_RE.test(p)) return p;
  return '/' + v + p;
}

// 只补不改：客户端主动写了版本段（/v2、/v4…）就按客户端的来。
function insertVersion(path, version, opts) {
  const p = String(path || '');
  if (findVersionSegment(p)) return p;
  return withVersion(p, version, opts);
}

// 模型清单端点：按 Key 创建时选定的协议，路由到该协议自己的拉取路径
//   openai / responses / anthropic → /v1/models（节点是 /v4 就 /v4/models）
//   gemini                        → /v1beta/models（节点是 beta 命名空间就跟随节点）
function modelsPath(protocol, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const v = normalizeVersion(o.version) || DEFAULT_VERSION[protocol] || 'v1';
  return '/' + v + '/models';
}

// 模型清单跨协议适配：Gemini 是 {models:[{name:'models/x'}]}，OpenAI/Anthropic 是
// {data:[{id:'x'}]}。客户端按自己的协议解析才不会挂（Key 是 gemini 却调 /v1/models 等）。
// 单条（/models/<id>）也支持：Gemini {name:'models/x'} ↔ OpenAI {id:'x'}。
function adaptModelList(body, fromProtocol, toProtocol) {
  if (!isObj(body) || fromProtocol === toProtocol) return false;
  const geminiFrom = fromProtocol === 'gemini';
  const geminiTo = toProtocol === 'gemini';
  if (geminiFrom === geminiTo) return false;
  if (geminiFrom) {
    if (Array.isArray(body.models)) {
      const data = [];
      for (const item of body.models) {
        if (!isObj(item)) continue;
        const name = str(item.name);
        if (name === '') continue;
        const entry = { id: name.indexOf('models/') === 0 ? name.slice(7) : name, object: 'model', created: 0, owned_by: 'upstream' };
        const display = str(item.displayName);
        if (display !== '') entry.display_name = display;
        data.push(entry);
      }
      body.data = data;
      delete body.models;
      if (body.object === undefined) body.object = 'list';
      return true;
    }
    const name = str(body.name);
    if (name === '') return false;
    body.id = name.indexOf('models/') === 0 ? name.slice(7) : name;
    delete body.name;
    body.object = 'model';
    return true;
  }
  if (Array.isArray(body.data)) {
    const models = [];
    for (const item of body.data) {
      if (!isObj(item)) continue;
      const id = str(item.id) || str(item.model) || str(item.name);
      if (id === '') continue;
      const entry = { name: id.indexOf('models/') === 0 ? id : 'models/' + id };
      const display = str(item.display_name) || str(item.displayName);
      if (display !== '') entry.displayName = display;
      models.push(entry);
    }
    body.models = models;
    delete body.data;
    delete body.object;
    return true;
  }
  const id = str(body.id);
  if (id === '') return false;
  body.name = id.indexOf('models/') === 0 ? id : 'models/' + id;
  const display = str(body.display_name) || str(body.displayName);
  if (display !== '') body.displayName = display;
  delete body.id;
  delete body.object;
  return true;
}

// ---- 请求：解析 ----

/* ---------- 历史思维链：跨协议带回去 ----------
 * 响应侧的思维链是「给人看」的；历史里的思维链是「上下文」——客户端把上一轮的
 * reasoning_content / thinking 块塞回 messages 时，跨协议重建请求以前会整段丢掉。
 * 现在按目标协议分级携带（能不能安全接收，各协议不一样）：
 *   openai     assistant.reasoning_content —— DeepSeek/Kimi/GLM/vLLM 惯例，风险最低，总是带
 *   gemini     assistant 轮开头一个 {text, thought:true} part —— 与 Gemini 自己的返回形状对称
 *   responses  input 里消息前补一个 type:'reasoning' 条目 —— Responses 原生就有这种条目
 *   anthropic  content 数组开头的 {type:'thinking'} 块 —— **Anthropic 会校验签名**，无签名直接 400；
 *              所以默认只在源块自带 signature 时才带；自建的宽松上游可用 VEIL_REASONING_HISTORY=all 强带。
 * 环境变量 VEIL_REASONING_HISTORY = auto（默认）| all | off
 * 预算：单条无签名思维链最多 20000 字符（超了截断，有签名的绝不截——截断即失效），
 *       全历史合计 64000 字符，从最新往回分配，预算不够的整条丢弃（半截更容易误导模型）。
 */
const REASONING_HISTORY_MAX_CHARS = 20000;
const REASONING_HISTORY_TOTAL_CHARS = 64000;

function reasoningHistoryMode() {
  const raw = str(process.env.VEIL_REASONING_HISTORY).toLowerCase();
  if (raw === 'off' || raw === 'all') return raw;
  return 'auto';
}

// 返回 Map(messageIndex → { text, signature })，只包含「决定要带」的 assistant 消息
function planReasoningHistory(messages) {
  const plan = new Map();
  if (!Array.isArray(messages) || reasoningHistoryMode() === 'off') return plan;
  let left = REASONING_HISTORY_TOTAL_CHARS;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!isObj(m) || m.role !== 'assistant') continue;
    const text = str(m.reasoning);
    if (text === '') continue;
    const signature = str(m.signature);
    let body = text;
    if (signature === '' && body.length > REASONING_HISTORY_MAX_CHARS) {
      body = body.slice(0, REASONING_HISTORY_MAX_CHARS);
    }
    if (body.length > left) continue; // 预算不够：整条丢
    left -= body.length;
    plan.set(i, { text: body, signature });
  }
  return plan;
}

// 从一条历史消息里抽出思维链（各家位置不同），解析请求时用
function reasoningFromMessage(protocol, m) {
  if (!isObj(m)) return null;
  if (protocol === 'anthropic') {
    let text = '';
    let signature = '';
    for (const block of Array.isArray(m.content) ? m.content : []) {
      if (!isObj(block) || block.type !== 'thinking') continue;
      if (typeof block.thinking === 'string') text += block.thinking;
      if (typeof block.signature === 'string' && block.signature !== '') signature = block.signature;
    }
    if (text === '') return null;
    return signature === '' ? { text } : { text, signature };
  }
  if (protocol === 'gemini') {
    let text = '';
    for (const p of Array.isArray(m.parts) ? m.parts : []) {
      if (isObj(p) && p.thought === true && typeof p.text === 'string') text += p.text;
    }
    return text === '' ? null : { text };
  }
  // openai / responses 的消息对象
  if (typeof m.reasoning_content === 'string' && m.reasoning_content !== '') return { text: m.reasoning_content };
  if (typeof m.reasoning === 'string' && m.reasoning !== '') return { text: m.reasoning };
  return null;
}

function parseRequest(protocol, body) {
  const b = isObj(body) ? body : {};
  const ir = {
    model: str(b.model),
    system: '',
    messages: [],
    maxTokens: null,
    temperature: null,
    topP: null,
    topK: null,
    stop: [],
    stream: false,
    // 客户端要不要思维链：统一成 token 预算（null = 没提，别自作主张开）
    thinking: parseThinkingConfig(protocol, b),
  };

  if (protocol === 'anthropic') {
    ir.system = flattenContent(b.system);
    ir.maxTokens = num(b.max_tokens);
    ir.temperature = num(b.temperature);
    ir.topP = num(b.top_p);
    ir.topK = num(b.top_k);
    ir.stop = normalizeStop(b.stop_sequences);
    ir.stream = b.stream === true;
    for (const m of Array.isArray(b.messages) ? b.messages : []) {
      if (!isObj(m)) continue;
      const parsed = parseContentParts('anthropic', m.content);
      if (parsed.text === '' && !parsed.parts && m.role !== 'assistant') continue;
      const msg = { role: mapRoleToIR(m.role), content: parsed.text };
      if (parsed.parts) msg.parts = parsed.parts;
      // 历史里的 thinking 块（含 signature）要留给下游决定要不要带回去
      if (m.role === 'assistant') {
        const rsn = reasoningFromMessage('anthropic', m);
        if (rsn) {
          msg.reasoning = rsn.text;
          if (rsn.signature) msg.signature = rsn.signature;
        }
      }
      ir.messages.push(msg);
    }
    return ir;
  }

  if (protocol === 'gemini') {
    const sys = b.systemInstruction;
    ir.system = isObj(sys) ? flattenParts(sys.parts) : flattenContent(sys);
    const gc = isObj(b.generationConfig) ? b.generationConfig : {};
    ir.maxTokens = num(gc.maxOutputTokens);
    ir.temperature = num(gc.temperature);
    ir.topP = num(gc.topP);
    ir.topK = num(gc.topK);
    ir.stop = normalizeStop(gc.stopSequences);
    ir.stream = b.stream === true;
    for (const c of Array.isArray(b.contents) ? b.contents : []) {
      if (!isObj(c)) continue;
      const parsed = parseContentParts('gemini', c.parts);
      if (parsed.text === '' && !parsed.parts) continue;
      const msg = { role: mapRoleToIR(c.role), content: parsed.text };
      if (parsed.parts) msg.parts = parsed.parts;
      // Gemini 把思维链放在 model 轮的 thought part 里；parseContentParts 已把它排除在正文外
      if (mapRoleToIR(c.role) === 'assistant') {
        const rsn = reasoningFromMessage('gemini', c);
        if (rsn) msg.reasoning = rsn.text;
      }
      ir.messages.push(msg);
    }
    return ir;
  }

  // OpenAI Responses API：instructions + input（字符串或 item 数组）
  if (protocol === 'responses') {
    ir.maxTokens = num(b.max_output_tokens) !== null ? num(b.max_output_tokens)
      : num(b.max_completion_tokens) !== null ? num(b.max_completion_tokens) : num(b.max_tokens);
    ir.temperature = num(b.temperature);
    ir.topP = num(b.top_p);
    ir.stop = normalizeStop(b.stop);
    ir.stream = b.stream === true;

    const sysParts = [];
    if (typeof b.instructions === 'string') sysParts.push(b.instructions);
    else if (Array.isArray(b.instructions)) sysParts.push(flattenContent(b.instructions));

    const items = typeof b.input === 'string' ? [{ role: 'user', content: b.input }]
      : Array.isArray(b.input) ? b.input
        : isObj(b.input) ? [b.input]
          : [];
    // Responses 里思维链是**独立条目**（type:'reasoning'），出现在对应的 assistant 消息之前，
    // 解析时先存起来，挂到下一条 assistant 消息上（否则整段丢）
    let pendingReasoning = '';
    for (const item of items) {
      if (typeof item === 'string') {
        if (item !== '') ir.messages.push({ role: 'user', content: item });
        continue;
      }
      if (!isObj(item)) continue;
      if (item.type === 'reasoning') {
        for (const s of Array.isArray(item.summary) ? item.summary : []) {
          if (isObj(s) && typeof s.text === 'string') pendingReasoning += s.text;
        }
        for (const c of Array.isArray(item.content) ? item.content : []) {
          if (isObj(c) && typeof c.text === 'string') pendingReasoning += c.text;
        }
        continue;
      }
      // function_call / function_call_output 等条目在 IR 里没有对应表示，直接丢弃
      const role = str(item.role);
      if (role === '') continue;
      const parsed = parseContentParts('openai', item.content !== undefined ? item.content : item.text);
      if (role === 'system' || role === 'developer') {
        if (parsed.text !== '') sysParts.push(parsed.text);
        continue;
      }
      if (parsed.text === '' && !parsed.parts && role !== 'assistant') continue;
      const msg = { role: mapRoleToIR(role), content: parsed.text };
      if (parsed.parts) msg.parts = parsed.parts;
      if (msg.role === 'assistant') {
        const rsn = reasoningFromMessage('openai', item);
        const text = rsn ? rsn.text : '';
        const merged = pendingReasoning + text;
        if (merged !== '') msg.reasoning = merged;
        pendingReasoning = '';
      }
      ir.messages.push(msg);
    }
    ir.system = sysParts.join('\n');
    return ir;
  }

  // openai
  ir.maxTokens = num(b.max_tokens) !== null ? num(b.max_tokens) : num(b.max_completion_tokens);
  ir.temperature = num(b.temperature);
  ir.topP = num(b.top_p);
  ir.stop = normalizeStop(b.stop);
  ir.stream = b.stream === true;
  const sysParts = [];
  for (const m of Array.isArray(b.messages) ? b.messages : []) {
    if (!isObj(m)) continue;
    if (m.role === 'system' || m.role === 'developer') {
      const t = flattenContent(m.content);
      if (t !== '') sysParts.push(t);
      continue;
    }
    const parsed = parseContentParts('openai', m.content);
    if (parsed.text === '' && !parsed.parts && m.role !== 'assistant') continue;
    const msg = { role: mapRoleToIR(m.role), content: parsed.text };
    if (parsed.parts) msg.parts = parsed.parts;
    // 客户端会把上一轮的 reasoning_content 原样塞回来，别再丢
    if (msg.role === 'assistant') {
      const rsn = reasoningFromMessage('openai', m);
      if (rsn) msg.reasoning = rsn.text;
    }
    ir.messages.push(msg);
  }
  ir.system = sysParts.join('\n');
  return ir;
}

// ---- 请求：重建 ----

function buildRequest(protocol, irInput) {
  const ir = irInput && typeof irInput === 'object' ? irInput : {};
  const messages = Array.isArray(ir.messages) ? ir.messages : [];
  const model = str(ir.model);
  const system = str(ir.system);
  const stop = Array.isArray(ir.stop) ? ir.stop : [];
  const stream = ir.stream === true;
  // 历史思维链：一次算好（含预算裁剪），四种目标协议共用；不改动 IR 本身
  const hist = planReasoningHistory(messages);
  const allowUnsignedThinking = reasoningHistoryMode() === 'all';

  if (protocol === 'anthropic') {
    const out = {
      model,
      max_tokens: Number.isFinite(ir.maxTokens) ? ir.maxTokens : 1024,
      messages: messages.map((m, i) => {
        const rich = buildContentParts('anthropic', m);
        let content = rich || str(m.content);
        const plan = m.role === 'assistant' ? hist.get(i) : null;
        // Anthropic 会校验 thinking 块的 signature：有签名才带；无签名只在 VEIL_REASONING_HISTORY=all
        // （自建的宽松上游）时带，否则宁可丢也不让整个请求 400。
        if (plan && (plan.signature !== '' || allowUnsignedThinking)) {
          const block = { type: 'thinking', thinking: plan.text };
          if (plan.signature !== '') block.signature = plan.signature;
          const rest = Array.isArray(content) ? content : [{ type: 'text', text: str(m.content) }];
          content = [block, ...rest];
        }
        return { role: m.role === 'assistant' ? 'assistant' : 'user', content };
      }),
    };
    if (system !== '') out.system = system;
    if (Number.isFinite(ir.temperature)) out.temperature = ir.temperature;
    if (Number.isFinite(ir.topP)) out.top_p = ir.topP;
    if (Number.isFinite(ir.topK)) out.top_k = ir.topK;
    if (stop.length > 0) out.stop_sequences = stop;
    if (stream) out.stream = true;
    // 客户端要思维链 → Anthropic 必须显式开 thinking，否则上游只回纯文本
    const budget = clampBudget(ir.thinking, out.max_tokens);
    if (budget !== null) {
      // Anthropic 硬性要求 budget_tokens < max_tokens。上游没给 max_tokens 时这里会补 1024，
      // 而思维链预算往往远大于它（比如 Gemini 的 thinkingBudget=8000），不抬上去就会 400。
      if (!(out.max_tokens > budget)) out.max_tokens = budget + 1024;
      out.thinking = { type: 'enabled', budget_tokens: budget };
      // 开 thinking 时 Anthropic 不接受改采样参数（会直接 400），只能退回默认值
      delete out.temperature;
      delete out.top_p;
      delete out.top_k;
    }
    return out;
  }

  if (protocol === 'gemini') {
    const out = {
      contents: messages.map((m, i) => {
        const base = buildContentParts('gemini', m) || [{ text: str(m.content) }];
        const plan = m.role === 'assistant' ? hist.get(i) : null;
        // Gemini 自己的返回就是 {text, thought:true} 的 part，原样放回 model 轮最自然
        return {
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: plan ? [{ text: plan.text, thought: true }, ...base] : base,
        };
      }),
    };
    if (system !== '') out.systemInstruction = { parts: [{ text: system }] };
    const gc = {};
    if (Number.isFinite(ir.maxTokens)) gc.maxOutputTokens = ir.maxTokens;
    if (Number.isFinite(ir.temperature)) gc.temperature = ir.temperature;
    if (Number.isFinite(ir.topP)) gc.topP = ir.topP;
    if (Number.isFinite(ir.topK)) gc.topK = ir.topK;
    if (stop.length > 0) gc.stopSequences = stop;
    // Gemini：thinkingBudget 控制预算，includeThoughts 才把 thought part 一起返回
    if (Number.isFinite(ir.thinking) && ir.thinking > 0) {
      gc.thinkingConfig = { thinkingBudget: Math.round(ir.thinking), includeThoughts: true };
    }
    if (Object.keys(gc).length > 0) out.generationConfig = gc;
    return out;
  }

  // OpenAI Responses API：system 走 instructions，历史消息走 input
  if (protocol === 'responses') {
    const input = [];
    messages.forEach((m, i) => {
      const isAssistant = m.role === 'assistant';
      const plan = isAssistant ? hist.get(i) : null;
      // Responses 的思维链是独立条目，排在同一条 assistant 消息之前
      if (plan) input.push({ type: 'reasoning', summary: [{ type: 'summary_text', text: plan.text }] });
      const rich = buildContentParts('responses', m);
      input.push({ role: isAssistant ? 'assistant' : 'user', content: rich || str(m.content) });
    });
    const out = { model, input };
    if (system !== '') out.instructions = system;
    if (Number.isFinite(ir.maxTokens)) out.max_output_tokens = ir.maxTokens;
    if (Number.isFinite(ir.temperature)) out.temperature = ir.temperature;
    if (Number.isFinite(ir.topP)) out.top_p = ir.topP;
    if (stream) out.stream = true;
    const effort = effortFromBudget(ir.thinking);
    if (effort) out.reasoning = { effort };
    return out;
  }

  // openai
  const msgs = [];
  if (system !== '') msgs.push({ role: 'system', content: system });
  messages.forEach((m, i) => {
    const isAssistant = m.role === 'assistant';
    const rich = buildContentParts('openai', m);
    const msg = { role: isAssistant ? 'assistant' : 'user', content: rich || str(m.content) };
    const plan = isAssistant ? hist.get(i) : null;
    // OpenAI 圈子的事实标准字段，DeepSeek / Kimi / GLM / vLLM 都认
    if (plan) msg.reasoning_content = plan.text;
    msgs.push(msg);
  });
  const out = { model, messages: msgs };
  if (Number.isFinite(ir.maxTokens)) out.max_tokens = ir.maxTokens;
  if (Number.isFinite(ir.temperature)) out.temperature = ir.temperature;
  if (Number.isFinite(ir.topP)) out.top_p = ir.topP;
  if (stop.length > 0) out.stop = stop;
  if (stream) out.stream = true;
  const effort = effortFromBudget(ir.thinking);
  if (effort) out.reasoning_effort = effort;
  return out;
}

// ---- 结束原因映射 ----

const FINISH_TO_CANON = {
  // openai
  stop: 'stop',
  length: 'length',
  content_filter: 'content_filter',
  tool_calls: 'tool_use',
  function_call: 'tool_use',
  // anthropic
  end_turn: 'stop',
  max_tokens: 'length',
  stop_sequence: 'stop',
  tool_use: 'tool_use',
  // gemini
  STOP: 'stop',
  MAX_TOKENS: 'length',
  SAFETY: 'content_filter',
  RECITATION: 'content_filter',
  OTHER: 'stop',
  FINISH_REASON_UNSPECIFIED: 'stop',
};

const CANON_TO_FINISH = {
  openai: { stop: 'stop', length: 'length', content_filter: 'content_filter', tool_use: 'tool_calls' },
  anthropic: { stop: 'end_turn', length: 'max_tokens', content_filter: 'end_turn', tool_use: 'tool_use' },
  gemini: { stop: 'STOP', length: 'MAX_TOKENS', content_filter: 'SAFETY', tool_use: 'OTHER' },
};

function toCanonFinish(reason) {
  if (typeof reason !== 'string' || reason === '') return 'stop';
  return FINISH_TO_CANON[reason] || 'stop';
}

function fromCanonFinish(protocol, canon) {
  const table = CANON_TO_FINISH[protocol] || CANON_TO_FINISH.openai;
  return table[canon] || table.stop;
}

// ---- usage ----
//
// 统一口径（IR）：
//   in    = 未命中的输入 token（不含缓存）
//   out   = 输出 token
//   cache = 命中的缓存 token
// 三种协议的字段语义不同，必须按「这次请求使用的接口」解析，绝不能把同一响应里的
// OpenAI 与 Anthropic 字段混在一起相加，否则缓存会被多记一遍：
//   * OpenAI：prompt_tokens 已包含 cached_tokens，所以 in = prompt_tokens - cached_tokens；
//     Responses / Embeddings 没有 prompt_tokens，回退读 input_tokens / output_tokens
//     （缓存同理回退 input_tokens_details.cached_tokens）。
//   * Gemini：promptTokenCount 已包含 cachedContentTokenCount，同样相减；
//   * Anthropic：input_tokens 本身不含缓存，cache = cache_read + cache_creation。
// 每个协议只读取自己协议的字段，外来字段一律忽略。

function usageInt(v) {
  const x = Number(v);
  return Number.isFinite(x) && x >= 0 ? Math.floor(x) : null;
}

// 判断一个对象里是否含有该协议的 usage 字段（用于在多个候选对象中挑对的那个）
function hasUsageFields(protocol, u) {
  if (!isObj(u)) return false;
  if (protocol === 'anthropic') {
    return (
      usageInt(u.input_tokens) !== null ||
      usageInt(u.output_tokens) !== null ||
      usageInt(u.cache_read_input_tokens) !== null ||
      usageInt(u.cache_creation_input_tokens) !== null
    );
  }
  if (protocol === 'gemini') {
    return usageInt(u.promptTokenCount) !== null || usageInt(u.candidatesTokenCount) !== null || usageInt(u.cachedContentTokenCount) !== null;
  }
  return usageInt(u.prompt_tokens) !== null || usageInt(u.completion_tokens) !== null ||
    usageInt(u.input_tokens) !== null || usageInt(u.output_tokens) !== null ||
    isObj(u.prompt_tokens_details) || isObj(u.input_tokens_details);
}

// 按协议从候选对象中选 usage（第一个含本协议字段的对象）
function pickUsageObject(protocol, candidates) {
  for (const candidate of candidates) {
    if (hasUsageFields(protocol, candidate)) return candidate;
  }
  return null;
}

// 签名: normalizeUsage(protocol, u) → {in,out,cache} | null（缺项为 null，便于流式合并）
function normalizeUsage(protocol, u) {
  if (!isObj(u)) return null;
  const p = protocol === 'anthropic' ? 'anthropic' : protocol === 'gemini' ? 'gemini' : 'openai';
  let tin = null;
  let tout = null;
  let tcache = null;

  if (p === 'openai') {
    // Chat Completions 用 prompt/completion_tokens；Responses / Embeddings 用 input/output_tokens
    const promptRaw = usageInt(u.prompt_tokens);
    const prompt = promptRaw !== null ? promptRaw : usageInt(u.input_tokens);
    const details = isObj(u.prompt_tokens_details) ? u.prompt_tokens_details
      : isObj(u.input_tokens_details) ? u.input_tokens_details : null;
    const cachedRaw = details ? usageInt(details.cached_tokens) : null;
    const cached = prompt !== null && cachedRaw !== null ? Math.min(cachedRaw, prompt) : cachedRaw;
    if (prompt !== null) tin = Math.max(0, prompt - (cached || 0));
    if (cached !== null) tcache = cached;
    const completionRaw = usageInt(u.completion_tokens);
    tout = completionRaw !== null ? completionRaw : usageInt(u.output_tokens);
  } else if (p === 'anthropic') {
    tin = usageInt(u.input_tokens);
    tout = usageInt(u.output_tokens);
    const cr = usageInt(u.cache_read_input_tokens);
    const cc = usageInt(u.cache_creation_input_tokens);
    if (cr !== null || cc !== null) tcache = (cr || 0) + (cc || 0);
  } else {
    const prompt = usageInt(u.promptTokenCount);
    const cachedRaw = usageInt(u.cachedContentTokenCount);
    const cached = prompt !== null && cachedRaw !== null ? Math.min(cachedRaw, prompt) : cachedRaw;
    if (prompt !== null) tin = Math.max(0, prompt - (cached || 0));
    if (cached !== null) tcache = cached;
    tout = usageInt(u.candidatesTokenCount);
  }

  if (tin === null && tout === null && tcache === null) return null;
  return { in: tin, out: tout, cache: tcache };
}

// 签名: eventUsage(protocol, obj) → {in,out,cache}|null
//   流式事件里 usage 可能位于 obj.usage / obj.message.usage / obj.usageMetadata；
//   只取本协议的那一份，避免把另一家协议的 usage 也吃进来。
function eventUsage(protocol, obj) {
  if (!isObj(obj)) return null;
  let candidates;
  if (protocol === 'anthropic') {
    candidates = [obj.usage, obj.message && obj.message.usage, obj];
  } else if (protocol === 'gemini') {
    candidates = [obj.usageMetadata, obj];
  } else {
    // Responses API 的流式事件把 usage 放在 response.completed 的 response.usage 里
    candidates = [obj.usage, obj.response && obj.response.usage, obj];
  }
  const usage = pickUsageObject(protocol, candidates);
  return usage ? normalizeUsage(protocol, usage) : null;
}

// 签名: extractUsage(protocol, objOrBody) → {tokensIn, tokensOut, tokensCache}（缺项 0）
function extractUsage(protocol, input) {
  const zero = { tokensIn: 0, tokensOut: 0, tokensCache: 0 };
  try {
    const n = eventUsage(protocol, isObj(input) ? input : {});
    if (!n) return zero;
    return { tokensIn: n.in || 0, tokensOut: n.out || 0, tokensCache: n.cache || 0 };
  } catch {
    return zero;
  }
}

function buildUsage(protocol, usage) {
  const u = usage && typeof usage === 'object' ? usage : {};
  const tin = Number.isFinite(u.in) ? u.in : 0;
  const tout = Number.isFinite(u.out) ? u.out : 0;
  const tcache = Number.isFinite(u.cache) ? u.cache : 0;
  if (protocol === 'anthropic') {
    const out = { input_tokens: tin, output_tokens: tout };
    if (tcache > 0) out.cache_read_input_tokens = tcache;
    return out;
  }
  if (protocol === 'gemini') {
    const out = {
      promptTokenCount: tin + tcache, // Gemini 的 prompt 计数包含缓存
      candidatesTokenCount: tout,
      totalTokenCount: tin + tcache + tout,
    };
    if (tcache > 0) out.cachedContentTokenCount = tcache;
    return out;
  }
  if (protocol === 'responses') {
    // Responses 的 input_tokens 与 Chat 的 prompt_tokens 同口径（含缓存）
    return {
      input_tokens: tin + tcache,
      input_tokens_details: { cached_tokens: tcache },
      output_tokens: tout,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: tin + tcache + tout,
    };
  }
  const out = { prompt_tokens: tin + tcache, completion_tokens: tout, total_tokens: tin + tcache + tout };
  if (tcache > 0) out.prompt_tokens_details = { cached_tokens: tcache };
  return out;
}

// ---- 响应 ----

function parseResponse(protocol, body) {
  const b = isObj(body) ? body : {};
  const ir = { id: str(b.id) || '', model: str(b.model) || str(b.modelVersion) || '', text: '', reasoning: '', finishReason: 'stop', usage: { in: 0, out: 0, cache: 0 } };
  // 思维链单独抽（四种协议位置都不同），正文抽取逻辑保持原样
  ir.reasoning = reasoningFromResponse(protocol, b);

  if (protocol === 'anthropic') {
    // 只把 text 块拼进正文：thinking 块必须走 reasoning，混进正文会污染答案
    let text = '';
    for (const block of Array.isArray(b.content) ? b.content : []) {
      if (isObj(block) && typeof block.text === 'string' && block.type !== 'thinking') text += block.text;
    }
    ir.text = text !== '' ? text : flattenContent(b.content);
    ir.finishReason = toCanonFinish(b.stop_reason);
    const u = eventUsage('anthropic', b);
    if (u) ir.usage = { in: u.in || 0, out: u.out || 0, cache: u.cache || 0 };
    return ir;
  }

  if (protocol === 'gemini') {
    const cand = Array.isArray(b.candidates) && isObj(b.candidates[0]) ? b.candidates[0] : {};
    // thought:true 的 part 是思维链，以前被 flattenParts 拼进正文，等于把思考当成答案
    let text = '';
    for (const p of Array.isArray(cand.content && cand.content.parts) ? cand.content.parts : []) {
      if (typeof p === 'string') { text += p; continue; }
      if (!isObj(p) || typeof p.text !== 'string') continue;
      if (p.thought !== true) text += p.text;
    }
    ir.text = text;
    ir.finishReason = toCanonFinish(cand.finishReason);
    const u = eventUsage('gemini', b);
    if (u) ir.usage = { in: u.in || 0, out: u.out || 0, cache: u.cache || 0 };
    return ir;
  }

  // responses：output[].content[].output_text 才是正文（SDK 里的 output_text 是派生字段）
  if (protocol === 'responses') {
    let text = '';
    if (Array.isArray(b.output)) {
      for (const item of b.output) {
        if (!isObj(item)) continue;
        if (typeof item.type === 'string' && item.type !== 'message') continue;
        if (!Array.isArray(item.content)) continue;
        for (const part of item.content) {
          if (!isObj(part)) continue;
          if (typeof part.text !== 'string') continue;
          if (part.type === undefined || part.type === 'output_text' || part.type === 'text') text += part.text;
        }
      }
    }
    if (text === '' && typeof b.output_text === 'string') text = b.output_text;
    ir.text = text;
    const incomplete = isObj(b.incomplete_details) ? str(b.incomplete_details.reason) : '';
    ir.finishReason = b.status === 'incomplete' && incomplete === 'max_output_tokens' ? 'length' : 'stop';
    const u = eventUsage('responses', b);
    if (u) ir.usage = { in: u.in || 0, out: u.out || 0, cache: u.cache || 0 };
    return ir;
  }

  // openai
  const choice = Array.isArray(b.choices) && isObj(b.choices[0]) ? b.choices[0] : {};
  const msg = isObj(choice.message) ? choice.message : isObj(choice.delta) ? choice.delta : {};
  ir.text = flattenContent(msg.content);
  ir.finishReason = toCanonFinish(choice.finish_reason);
  const u = eventUsage('openai', b);
  if (u) ir.usage = { in: u.in || 0, out: u.out || 0, cache: u.cache || 0 };
  return ir;
}

function buildResponse(protocol, irInput) {
  const ir = irInput && typeof irInput === 'object' ? irInput : {};
  const text = str(ir.text);
  const reasoning = str(ir.reasoning);
  const model = str(ir.model);
  const id = str(ir.id) || 'relay-' + Math.random().toString(36).slice(2, 12);
  const finish = ir.finishReason || 'stop';
  const usage = ir.usage || { in: 0, out: 0, cache: 0 };

  if (protocol === 'anthropic') {
    // 有思维链就按 Anthropic 的形状放在正文前面（不带 signature：跨协议没有可用的签名，
    // 带上假签名反而会被严格客户端拒；只回显内容，展示用足够）
    const content = [];
    if (reasoning !== '') content.push({ type: 'thinking', thinking: reasoning });
    content.push({ type: 'text', text });
    return {
      id,
      type: 'message',
      role: 'assistant',
      model,
      content,
      stop_reason: fromCanonFinish('anthropic', finish),
      stop_sequence: null,
      usage: buildUsage('anthropic', usage),
    };
  }
  if (protocol === 'gemini') {
    const parts = [];
    if (reasoning !== '') parts.push({ text: reasoning, thought: true });
    parts.push({ text });
    return {
      candidates: [
        {
          content: { parts, role: 'model' },
          finishReason: fromCanonFinish('gemini', finish),
          index: 0,
        },
      ],
      usageMetadata: buildUsage('gemini', usage),
      modelVersion: model,
    };
  }
  if (protocol === 'responses') {
    const itemId = 'msg_' + id.replace(/[^A-Za-z0-9]/g, '').slice(0, 24);
    const item = {
      id: itemId,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text, annotations: [] }],
    };
    // 正文条目保持在 output[0]（客户端普遍按 output[0] 取答案），思维链条目跟在后面
    const output = [item];
    if (reasoning !== '') {
      output.push({
        id: 'rs_' + id.replace(/[^A-Za-z0-9]/g, '').slice(0, 24),
        type: 'reasoning',
        summary: [{ type: 'summary_text', text: reasoning }],
      });
    }
    return {
      id,
      object: 'response',
      created_at: Math.floor(Date.now() / 1000),
      status: 'completed',
      error: null,
      incomplete_details: null,
      model,
      output,
      output_text: text,
      usage: buildUsage('responses', usage),
    };
  }
  const message = { role: 'assistant', content: text };
  // OpenAI 圈子的事实标准是 reasoning_content（DeepSeek / Kimi / GLM / vLLM 都是这个字段）
  if (reasoning !== '') message.reasoning_content = reasoning;
  return {
    id,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: fromCanonFinish('openai', finish),
      },
    ],
    usage: buildUsage('openai', usage),
  };
}

// ---- 兼容旧签名 ----

// 签名: translateRequest(from, to, body) → 目标协议请求体
//   兼容 proxy 旧直调形态 translateRequest(body, to, from[, path])。
function translateRequest(a, b, c) {
  let from = a;
  let to = b;
  let body = c;
  if (isObj(a) && typeof b === 'string' && typeof c === 'string') {
    // (body, to, from)
    body = a;
    to = b;
    from = c;
  }
  if (typeof from !== 'string' || PROTOCOLS.indexOf(from) === -1) from = 'openai';
  if (typeof to !== 'string' || PROTOCOLS.indexOf(to) === -1) to = 'openai';
  const ir = parseRequest(from, body);
  return buildRequest(to, ir);
}

// 签名: translateResponse(to, from, body)
function translateResponse(to, from, body) {
  if (typeof to !== 'string' || PROTOCOLS.indexOf(to) === -1) to = 'openai';
  if (typeof from !== 'string' || PROTOCOLS.indexOf(from) === -1) from = 'openai';
  if (to === from) return body; // 同协议原样透传
  return buildResponse(to, parseResponse(from, body));
}

// ---- 流式翻译 ----

function sseBlock(protocol, eventName, dataObj) {
  const json = JSON.stringify(dataObj);
  if (protocol === 'anthropic' || protocol === 'responses') {
    const name = str(eventName) || str(dataObj && dataObj.type);
    return 'event: ' + name + '\ndata: ' + json + '\n\n';
  }
  return 'data: ' + json + '\n\n';
}

// 从上游事件里抽出 IR 级事件
function classifyEvent(protocol, obj) {
  if (!isObj(obj)) return null;
  if (protocol === 'anthropic') {
    const type = str(obj.type);
    if (type === 'message_start') {
      const u = eventUsage('anthropic', obj);
      return { kind: 'start', usage: u };
    }
    if (type === 'content_block_delta') {
      const d = isObj(obj.delta) ? obj.delta : {};
      if (d.type === 'text_delta' && typeof d.text === 'string') return { kind: 'text', text: d.text };
      // Anthropic 的思维链增量叫 thinking_delta，字段是 .thinking
      if (d.type === 'thinking_delta' && typeof d.thinking === 'string' && d.thinking !== '') {
        return { kind: 'reasoning', text: d.thinking };
      }
      return null;
    }
    if (type === 'message_delta') {
      const u = eventUsage('anthropic', obj);
      const reason = isObj(obj.delta) ? obj.delta.stop_reason : null;
      return { kind: 'finish', reason: toCanonFinish(reason), usage: u };
    }
    if (type === 'message_stop') return { kind: 'end' };
    return null;
  }
  if (protocol === 'gemini') {
    const cand = Array.isArray(obj.candidates) && isObj(obj.candidates[0]) ? obj.candidates[0] : null;
    const u = eventUsage('gemini', obj);
    if (cand) {
      // 一个事件里可能同时带 thought part（思维链）与普通 part（正文），要分开送
      let text = '';
      let reasoning = '';
      for (const p of Array.isArray(cand.content && cand.content.parts) ? cand.content.parts : []) {
        if (typeof p === 'string') { text += p; continue; }
        if (!isObj(p) || typeof p.text !== 'string') continue;
        if (p.thought === true) reasoning += p.text;
        else text += p.text;
      }
      const reason = typeof cand.finishReason === 'string' ? cand.finishReason : null;
      if (text !== '' || reasoning !== '') {
        return { kind: 'text', text, reasoning, usage: u, reason: reason ? toCanonFinish(reason) : null };
      }
      if (reason) return { kind: 'finish', reason: toCanonFinish(reason), usage: u };
    }
    if (u) return { kind: 'usage', usage: u };
    return null;
  }
  if (protocol === 'responses') {
    const type = str(obj.type);
    if (type === 'response.created' || type === 'response.in_progress' ||
      type === 'response.output_item.added' || type === 'response.content_part.added') {
      return { kind: 'start', usage: eventUsage('responses', obj) };
    }
    if (type === 'response.output_text.delta') {
      const text = typeof obj.delta === 'string' ? obj.delta : '';
      return text === '' ? null : { kind: 'text', text, usage: eventUsage('responses', obj) };
    }
    // Responses 的思维链：summary 增量（新版）与 reasoning_text 增量（旧版）都认
    if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
      const text = typeof obj.delta === 'string' ? obj.delta : '';
      return text === '' ? null : { kind: 'reasoning', text, usage: eventUsage('responses', obj) };
    }
    if (type === 'response.completed' || type === 'response.incomplete') {
      const response = isObj(obj.response) ? obj.response : {};
      const incomplete = isObj(response.incomplete_details) ? str(response.incomplete_details.reason) : '';
      const reason = response.status === 'incomplete' && incomplete === 'max_output_tokens' ? 'length' : 'stop';
      return { kind: 'finish', reason, usage: eventUsage('responses', obj) };
    }
    if (type === 'response.failed' || type === 'error') {
      const response = isObj(obj.response) ? obj.response : {};
      return { kind: 'finish', reason: 'stop', usage: eventUsage('responses', { usage: response.usage }) };
    }
    return null;
  }
  // openai
  const choice = Array.isArray(obj.choices) && isObj(obj.choices[0]) ? obj.choices[0] : null;
  const u = eventUsage('openai', obj);
  if (choice) {
    const delta = isObj(choice.delta) ? choice.delta : isObj(choice.message) ? choice.message : {};
    // 思维链增量（DeepSeek / Kimi / GLM / vLLM 都发 reasoning_content；少数发 reasoning）
    const rsn = typeof delta.reasoning_content === 'string' && delta.reasoning_content !== ''
      ? delta.reasoning_content
      : typeof delta.reasoning === 'string' ? delta.reasoning : '';
    if (rsn !== '') return { kind: 'reasoning', text: rsn, usage: u };
    if (typeof delta.content === 'string' && delta.content !== '') {
      return { kind: 'text', text: delta.content, usage: u, reason: choice.finish_reason ? toCanonFinish(choice.finish_reason) : null };
    }
    if (choice.finish_reason) return { kind: 'finish', reason: toCanonFinish(choice.finish_reason), usage: u };
  }
  if (u) return { kind: 'usage', usage: u };
  return null;
}

// 签名: createStreamTranslator(from, to, meta) → {push(chunk), end(), usage()}
//   from = 上游协议；to = 客户端协议；meta = {id, model}
function createStreamTranslator(from, to, meta) {
  const src = PROTOCOLS.indexOf(from) === -1 ? 'openai' : from;
  const dst = PROTOCOLS.indexOf(to) === -1 ? 'openai' : to;
  const m = meta && typeof meta === 'object' ? meta : {};
  const id = str(m.id) || 'relay-' + Math.random().toString(36).slice(2, 12);
  const model = str(m.model);
  const created = Math.floor(Date.now() / 1000);
  const itemId = 'msg_' + id.replace(/[^A-Za-z0-9]/g, '').slice(0, 24);

  let buffer = '';
  let started = false;
  let finished = false;
  let pendingReason = null;
  let textAcc = '';
  let reasoningAcc = '';
  // Anthropic 的流是「每个 content block 一个自增下标」，思考块与正文块不能都写 0：
  // 思考先到就占 0，正文顺延到 1。别的目标协议不需要下标，这两个值会一直是 -1。
  let blockSeq = 0;
  let textBlockIdx = -1;
  let reasonBlockIdx = -1;
  const reasonItemId = 'rs_' + id.replace(/[^A-Za-z0-9]/g, '').slice(0, 24);
  let reasonItemOpen = false;
  const usage = { in: 0, out: 0, cache: 0 };

  function mergeUsage(u) {
    if (!u) return;
    if (Number.isFinite(u.in)) usage.in = u.in;
    if (Number.isFinite(u.out)) usage.out = u.out;
    if (Number.isFinite(u.cache)) usage.cache = u.cache;
  }

  function openFrame() {
    if (started) return '';
    started = true;
    if (dst === 'anthropic') {
      // 只发 message_start；content_block_start 由 emitReasoning / emitText 按需延迟开，
      // 这样「思考块在前、正文块在后」时下标能自动排成 0 / 1。
      return sseBlock('anthropic', 'message_start', {
        type: 'message_start',
        message: {
          id,
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: Object.assign(buildUsage('anthropic', usage), { output_tokens: 0 }),
        },
      });
    }
    if (dst === 'openai') {
      return sseBlock('openai', null, {
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
      });
    }
    if (dst === 'responses') {
      // Responses 的事件序列：created → output_item.added → content_part.added → *_delta → *_done → completed
      let out = sseBlock('responses', 'response.created', {
        type: 'response.created',
        response: {
          id,
          object: 'response',
          created_at: created,
          status: 'in_progress',
          model,
          output: [],
          error: null,
          incomplete_details: null,
          usage: null,
        },
      });
      out += sseBlock('responses', 'response.output_item.added', {
        type: 'response.output_item.added',
        output_index: 0,
        item: { id: itemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
      });
      out += sseBlock('responses', 'response.content_part.added', {
        type: 'response.content_part.added',
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      });
      return out;
    }
    // gemini：首帧由 text/finish 事件自然产生，无需空帧
    return '';
  }

  function emitText(text) {
    let out = openFrame();
    if (dst === 'anthropic') {
      if (textBlockIdx < 0) {
        textBlockIdx = blockSeq++;
        out += sseBlock('anthropic', 'content_block_start', {
          type: 'content_block_start',
          index: textBlockIdx,
          content_block: { type: 'text', text: '' },
        });
      }
      out += sseBlock('anthropic', 'content_block_delta', {
        type: 'content_block_delta',
        index: textBlockIdx,
        delta: { type: 'text_delta', text },
      });
      return out;
    }
    if (dst === 'openai') {
      out += sseBlock('openai', null, {
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
      });
      return out;
    }
    if (dst === 'responses') {
      textAcc += text;
      return out + sseBlock('responses', 'response.output_text.delta', {
        type: 'response.output_text.delta',
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        delta: text,
        logprobs: [],
      });
    }
    return out + sseBlock('gemini', null, {
      candidates: [{ content: { parts: [{ text }], role: 'model' }, index: 0 }],
    });
  }

  // 思维链增量：按目标协议各自的形状发出去（以前四家全靠「没有这个函数」把它丢了）
  function emitReasoning(text) {
    if (text === '') return '';
    let out = openFrame();
    reasoningAcc += text;
    if (dst === 'anthropic') {
      if (reasonBlockIdx < 0) {
        reasonBlockIdx = blockSeq++;
        out += sseBlock('anthropic', 'content_block_start', {
          type: 'content_block_start',
          index: reasonBlockIdx,
          content_block: { type: 'thinking', thinking: '' },
        });
      }
      out += sseBlock('anthropic', 'content_block_delta', {
        type: 'content_block_delta',
        index: reasonBlockIdx,
        delta: { type: 'thinking_delta', thinking: text },
      });
      return out;
    }
    if (dst === 'openai') {
      return out + sseBlock('openai', null, {
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta: { reasoning_content: text }, finish_reason: null }],
      });
    }
    if (dst === 'responses') {
      // 正文条目占用 output_index 0，思维链条目跟在 1（与 buildResponse 的顺序保持一致）
      if (!reasonItemOpen) {
        reasonItemOpen = true;
        out += sseBlock('responses', 'response.output_item.added', {
          type: 'response.output_item.added',
          output_index: 1,
          item: { id: reasonItemId, type: 'reasoning', summary: [] },
        });
        out += sseBlock('responses', 'response.reasoning_summary_part.added', {
          type: 'response.reasoning_summary_part.added',
          item_id: reasonItemId,
          output_index: 1,
          summary_index: 0,
          part: { type: 'summary_text', text: '' },
        });
      }
      return out + sseBlock('responses', 'response.reasoning_summary_text.delta', {
        type: 'response.reasoning_summary_text.delta',
        item_id: reasonItemId,
        output_index: 1,
        summary_index: 0,
        delta: text,
      });
    }
    return out + sseBlock('gemini', null, {
      candidates: [{ content: { parts: [{ text, thought: true }], role: 'model' }, index: 0 }],
    });
  }

  function emitFinish(reason) {
    if (finished) return '';
    finished = true;
    let out = openFrame();
    const canon = reason || 'stop';
    if (dst === 'anthropic') {
      // 先关思考块、再关正文块（下标各自不同，都按实际开过的关）
      if (reasonBlockIdx >= 0) {
        out += sseBlock('anthropic', 'content_block_stop', { type: 'content_block_stop', index: reasonBlockIdx });
        reasonBlockIdx = -1;
      }
      if (textBlockIdx >= 0) {
        out += sseBlock('anthropic', 'content_block_stop', { type: 'content_block_stop', index: textBlockIdx });
        textBlockIdx = -1;
      }
      out += sseBlock('anthropic', 'message_delta', {
        type: 'message_delta',
        delta: { stop_reason: fromCanonFinish('anthropic', canon), stop_sequence: null },
        usage: buildUsage('anthropic', usage),
      });
      out += sseBlock('anthropic', 'message_stop', { type: 'message_stop' });
      return out;
    }
    if (dst === 'openai') {
      out += sseBlock('openai', null, {
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: fromCanonFinish('openai', canon) }],
        usage: buildUsage('openai', usage),
      });
      out += 'data: [DONE]\n\n';
      return out;
    }
    if (dst === 'responses') {
      // 收尾事件：文本 done → content_part done → output_item done → response completed
      const incomplete = canon === 'length';
      const item = {
        id: itemId,
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: textAcc, annotations: [] }],
      };
      // 正文条目留在 output[0]，思维链条目跟在后面（与 buildResponse 顺序一致）
      const output = [item];
      if (reasoningAcc !== '') {
        output.push({ id: reasonItemId, type: 'reasoning', summary: [{ type: 'summary_text', text: reasoningAcc }] });
      }
      const response = {
        id,
        object: 'response',
        created_at: created,
        status: incomplete ? 'incomplete' : 'completed',
        error: null,
        incomplete_details: incomplete ? { reason: 'max_output_tokens' } : null,
        model,
        output,
        output_text: textAcc,
        usage: buildUsage('responses', usage),
      };
      // 思维链的收尾事件要在正文 done 之前发（与流的自然顺序一致）
      if (reasonItemOpen) {
        out += sseBlock('responses', 'response.reasoning_summary_text.done', {
          type: 'response.reasoning_summary_text.done',
          item_id: reasonItemId,
          output_index: 1,
          summary_index: 0,
          text: reasoningAcc,
        });
        out += sseBlock('responses', 'response.reasoning_summary_part.done', {
          type: 'response.reasoning_summary_part.done',
          item_id: reasonItemId,
          output_index: 1,
          summary_index: 0,
          part: { type: 'summary_text', text: reasoningAcc },
        });
        out += sseBlock('responses', 'response.output_item.done', {
          type: 'response.output_item.done',
          output_index: 1,
          item: { id: reasonItemId, type: 'reasoning', summary: [{ type: 'summary_text', text: reasoningAcc }] },
        });
        reasonItemOpen = false;
      }
      out += sseBlock('responses', 'response.output_text.done', {
        type: 'response.output_text.done',
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        text: textAcc,
      });
      out += sseBlock('responses', 'response.content_part.done', {
        type: 'response.content_part.done',
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        part: { type: 'output_text', text: textAcc, annotations: [] },
      });
      out += sseBlock('responses', 'response.output_item.done', {
        type: 'response.output_item.done',
        output_index: 0,
        item,
      });
      out += sseBlock('responses', incomplete ? 'response.incomplete' : 'response.completed', {
        type: incomplete ? 'response.incomplete' : 'response.completed',
        response,
      });
      return out;
    }
    return out + sseBlock('gemini', null, {
      candidates: [
        {
          content: { parts: [{ text: '' }], role: 'model' },
          finishReason: fromCanonFinish('gemini', canon),
          index: 0,
        },
      ],
      usageMetadata: buildUsage('gemini', usage),
    });
  }

  function handlePayload(payload) {
    if (payload === '[DONE]') return emitFinish(pendingReason || 'stop');
    let obj = null;
    try {
      obj = JSON.parse(payload);
    } catch {
      return '';
    }
    const ev = classifyEvent(src, obj);
    if (!ev) return '';
    if (ev.usage) mergeUsage(ev.usage);
    // OpenAI include_usage sends a separate usage-only chunk AFTER finish_reason.
    // Keep the reason, but do not terminate the destination stream before it arrives.
    if (src === 'openai' && (ev.kind === 'finish' || ev.kind === 'text' && ev.reason) && !ev.usage) {
      pendingReason = ev.reason || pendingReason;
      if (ev.kind !== 'text') return '';
      let out = ev.reasoning ? emitReasoning(ev.reasoning) : '';
      return ev.text ? out + emitText(ev.text) : out;
    }
    if (ev.kind === 'start') return openFrame(); // 上游开始：先把目标协议的起始帧发出去
    if (ev.kind === 'usage') return '';
    if (ev.kind === 'reasoning') return emitReasoning(ev.text);
    if (ev.kind === 'text') {
      // Gemini 一个事件里可能同时带思考与正文：先思考、后正文
      let out = ev.reasoning ? emitReasoning(ev.reasoning) : '';
      if (ev.text !== '') out += emitText(ev.text);
      if (ev.reason) out += emitFinish(ev.reason);
      return out;
    }
    if (ev.kind === 'finish') return emitFinish(ev.reason);
    if (ev.kind === 'end') return '';
    return '';
  }

  // 已消费到的下标：用游标代替「每行对剩余缓冲 slice 一次」，避免长流下的 O(n²) 拷贝。
  let bufferPos = 0;
  // 缓冲失控保护：超过上限主动收尾（见 ssePendingLimit 注释），之后 push 一律返回空串。
  const pendingLimit = ssePendingLimit();
  let overflowed = false;

  return {
    // 输入任意分片文本，返回可直接写回客户端的 SSE 文本
    push(chunk) {
      if (overflowed) return '';
      if (bufferPos > 0) {
        buffer = buffer.slice(bufferPos);
        bufferPos = 0;
      }
      buffer += String(chunk == null ? '' : chunk);
      let out = '';
      let nl = buffer.indexOf('\n', bufferPos);
      while (nl !== -1) {
        const line = buffer.slice(bufferPos, nl).replace(/\r$/, '');
        bufferPos = nl + 1;
        if (line.indexOf('data:') === 0) {
          out += handlePayload(line.slice(5).trim());
        }
        // event:/id:/retry:/注释行与空行一律丢弃（框架由我们重新生成）
        nl = buffer.indexOf('\n', bufferPos);
      }
      if (buffer.length - bufferPos > pendingLimit) {
        overflowed = true;
        buffer = '';
        bufferPos = 0;
        // 收尾事件照常发，客户端看到的是「正常结束」而不是半截 JSON
        out += emitFinish(pendingReason || 'stop');
      }
      return out;
    },
    end() {
      if (overflowed) return '';
      const rest = buffer.slice(bufferPos).trim();
      buffer = '';
      bufferPos = 0;
      let out = '';
      if (rest.indexOf('data:') === 0) out += handlePayload(rest.slice(5).trim());
      out += emitFinish(pendingReason || 'stop');
      return out;
    },
    usage() {
      return { in: usage.in, out: usage.out, cache: usage.cache };
    },
    finished() {
      return finished;
    },
  };
}

module.exports = {
  PROTOCOLS,
  DEFAULT_VERSION,
  normalizeVersion,
  findVersionSegment,
  versionOfPath,
  detectFromPath,
  entryPath,
  withVersion,
  insertVersion,
  modelsPath,
  adaptModelList,
  parseRequest,
  buildRequest,
  parseResponse,
  buildResponse,
  translateRequest,
  translateResponse,
  createStreamTranslator,
  extractUsage,
  normalizeUsage,
  eventUsage,
  toCanonFinish,
  fromCanonFinish,
  buildUsage,
  flattenContent,
  flattenParts,
};
