// 仅供本地验证使用：同协议 SSE「usage 旁路」两种实现的等价性与耗时对比。
//
// 背景：中继把上游 SSE 原样 pipe 给客户端，同时旁路逐行找 usage 事件做记账。
//   A 字符串版（生产实现）：StringDecoder 每 chunk 解码一次 → 行切分用 V8 sliced string
//                          → 逐行 indexOf('usage') 预筛，只解析命中行。
//   B 字节版（曾尝试、已否决）：按字节找 0x0A 切行 → 只对命中行 toString。
// 结论（本机实测，240–340KB / 2000 事件、8KB 分块）：B 比 A 慢 3–5 倍。
//   B 每行都要建一个 Buffer.subarray 视图对象，且 Buffer.indexOf(字符串) 每次都会把
//   参数编码成 UTF-8 字节；A 每 chunk 只解码一次，切片是零拷贝的 sliced string。
// 因此生产代码保留 A；本脚本留作「别再改回去」的证据与回归基准。
//
// 用法：node scratch/bench-sse-usage.js [--rounds 200] [--events 2000]
'use strict';

const { StringDecoder } = require('string_decoder');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

const ROUNDS = Number(arg('rounds', '200'));
const EVENTS = Number(arg('events', '2000'));

// 与 lib/proxy.js 的 mergeSseUsageLine 同语义的极简版：只关心「有没有 usage / 三个数字」
function usageOfLine(line, protocol) {
  const text = String(line).trim();
  if (text.indexOf('data:') !== 0) return null;
  const payload = text.slice(5).trim();
  if (!payload || payload === '[DONE]') return null;
  if (payload.indexOf('usage') === -1) return null;
  let obj = null;
  try {
    obj = JSON.parse(payload);
  } catch {
    return null;
  }
  const u = obj && obj.usage;
  if (!u) return null;
  const out = { in: null, out: null, cache: null };
  if (Number.isFinite(u.prompt_tokens)) out.in = u.prompt_tokens;
  if (Number.isFinite(u.completion_tokens)) out.out = u.completion_tokens;
  if (u.prompt_tokens_details && Number.isFinite(u.prompt_tokens_details.cached_tokens)) out.cache = u.prompt_tokens_details.cached_tokens;
  return out;
}

// ---- A 字符串版（生产实现） ----
function makeOldScanner(protocol) {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let pos = 0;
  let skippingLine = false;
  const usage = { in: 0, out: 0, cache: 0 };
  let saw = false;
  return {
    consume(chunk) {
      const text = decoder.write(chunk);
      let input = text;
      if (skippingLine) {
        const end = input.indexOf('\n');
        if (end === -1) return;
        input = input.slice(end + 1);
        skippingLine = false;
      }
      if (pos > 0) {
        pending = pending.slice(pos);
        pos = 0;
      }
      pending += input;
      let nl;
      while ((nl = pending.indexOf('\n', pos)) !== -1) {
        const line = pending.slice(pos, nl);
        pos = nl + 1;
        if (line.indexOf('usage') === -1) continue;
        const n = usageOfLine(line, protocol);
        if (!n) continue;
        saw = true;
        for (const f of ['in', 'out', 'cache']) if (n[f] !== null) usage[f] = n[f];
      }
      if (pending.length - pos > 1024 * 1024) {
        pending = '';
        pos = 0;
        skippingLine = true;
      }
    },
    end() {
      this.consume(Buffer.from(decoder.end() + '\n', 'utf8'));
      return { saw, usage };
    },
    result() {
      return { saw, usage: Object.assign({}, usage) };
    },
  };
}

// ---- B 字节版（已否决，仅作对比） ----
function makeNewScanner(protocol) {
  let pending = null;
  const usage = { in: 0, out: 0, cache: 0 };
  let saw = false;
  return {
    consume(chunk) {
      if (chunk === null || chunk.length === 0) return;
      const buf = pending === null ? chunk : Buffer.concat([pending, chunk], pending.length + chunk.length);
      pending = null;
      let pos = 0;
      let nl = buf.indexOf(0x0a, pos);
      while (nl !== -1) {
        const line = buf.subarray(pos, nl);
        pos = nl + 1;
        if (line.length > 5) {
          let a = 0;
          let b = line.length;
          while (a < b && line[a] <= 0x20) a += 1;
          while (b > a && line[b - 1] <= 0x20) b -= 1;
          if (
            b - a > 5 &&
            line[a] === 0x64 && line[a + 1] === 0x61 && line[a + 2] === 0x74 && line[a + 3] === 0x61 && line[a + 4] === 0x3a &&
            line.indexOf('usage', a) !== -1
          ) {
            const n = usageOfLine(line.toString('utf8', a, b), protocol);
            if (n) {
              saw = true;
              for (const f of ['in', 'out', 'cache']) if (n[f] !== null) usage[f] = n[f];
            }
          }
        }
        nl = buf.indexOf(0x0a, pos);
      }
      if (pos < buf.length) {
        pending = pos === 0 ? buf : buf.subarray(pos);
        if (pending.length > 1024 * 1024) pending = null;
      }
    },
    end() {
      if (pending !== null) {
        const tail = pending;
        pending = null;
        this.consume(Buffer.concat([tail, Buffer.from([0x0a])]));
      }
      return { saw, usage };
    },
    result() {
      return { saw, usage: Object.assign({}, usage) };
    },
  };
}

// ---- 构造数据：每行一个 token 事件，末尾一条 usage 事件 ----
function buildStream(content, events) {
  const parts = [];
  for (let i = 0; i < events; i += 1) {
    parts.push('data: ' + JSON.stringify({
      id: 'chatcmpl-bench',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { content: content + i } }],
    }) + '\n\n');
  }
  parts.push('data: ' + JSON.stringify({
    id: 'chatcmpl-bench',
    choices: [],
    usage: { prompt_tokens: 1234, completion_tokens: 5678, prompt_tokens_details: { cached_tokens: 90 } },
  }) + '\n\n');
  parts.push('data: [DONE]\n\n');
  return Buffer.from(parts.join(''), 'utf8');
}

// 按 8KB 切片模拟 socket 分块（末片可能更小）
function chunksOf(buf, size) {
  const out = [];
  for (let at = 0; at < buf.length; at += size) out.push(buf.subarray(at, at + size));
  return out;
}

function timePass(make, chunks) {
  const t0 = process.hrtime.bigint();
  const s = make('openai');
  for (const c of chunks) s.consume(c);
  const r = s.end();
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  return { ms, r };
}

function runCase(label, content) {
  const stream = buildStream(content, EVENTS);
  const chunks = chunksOf(stream, 8192);
  // 预热
  for (let i = 0; i < 5; i += 1) {
    timePass(makeOldScanner, chunks);
    timePass(makeNewScanner, chunks);
  }
  const measure = (make) => {
    let best = Infinity;
    let last = null;
    for (let i = 0; i < ROUNDS; i += 1) {
      const { ms, r } = timePass(make, chunks);
      if (ms < best) best = ms;
      last = r;
    }
    return { best, last };
  };
  const oldR = measure(makeOldScanner);
  const newR = measure(makeNewScanner);
  const same = JSON.stringify(oldR.last) === JSON.stringify(newR.last) &&
    oldR.last.saw === true && oldR.last.usage.in === 1234 && oldR.last.usage.out === 5678 && oldR.last.usage.cache === 90;
  console.log(
    label.padEnd(16) +
    ' bytes=' + String(stream.length).padStart(7) +
    ' A(字符串) ' + oldR.best.toFixed(2).padStart(7) + ' ms' +
    ' B(字节) ' + newR.best.toFixed(2).padStart(7) + ' ms' +
    ' B/A ' + (newR.best / oldR.best).toFixed(2).padStart(5) + 'x' +
    ' usage一致=' + (same ? 'yes' : 'NO')
  );
}

console.log('events=' + EVENTS + ' rounds=' + ROUNDS + ' chunk=8KB');
runCase('ASCII', 'token-');
runCase('CJK(中文)', '逐字输出：');
runCase('长文本', 'lorem ipsum dolor sit amet consectetur adipiscing elit ');
