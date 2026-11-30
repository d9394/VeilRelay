// 仅供本地验证使用：起一个假上游，创建一把指向它的 Key，然后压测中继（普通 JSON 与 SSE）。
// 用法：node scratch/bench-relay.js --base http://127.0.0.1:7411 --token <web token> [--n 400] [--c 4]
'use strict';

const http = require('http');
const { URL } = require('url');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

const BASE = new URL(arg('base', 'http://127.0.0.1:7411'));
const TOKEN = arg('token', '');
const N = Number(arg('n', '400'));
const C = Number(arg('c', '4'));
const SLUG = arg('slug', 'benchrelay' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));

const JSON_BODY = JSON.stringify({
  id: 'chatcmpl-bench',
  object: 'chat.completion',
  created: 1700000000,
  model: 'bench-model',
  choices: [{ index: 0, message: { role: 'assistant', content: 'hello from bench' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
});
const STREAM_EVENTS = (() => {
  const parts = [];
  for (let i = 0; i < 30; i += 1) {
    parts.push('data: ' + JSON.stringify({ id: 'chatcmpl-bench', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'tok' + i + ' ' }, finish_reason: null }] }) + '\n\n');
  }
  parts.push('data: ' + JSON.stringify({ id: 'chatcmpl-bench', object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 10, completion_tokens: 30, total_tokens: 40 } }) + '\n\n');
  parts.push('data: [DONE]\n\n');
  return parts.join('');
})();

function startUpstream() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        if (body.indexOf('"stream":true') !== -1) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          res.end(STREAM_EVENTS);
        } else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON_BODY);
        }
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

function api(method, path, body, token) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const req = http.request({
      hostname: BASE.hostname, port: BASE.port, path, method,
      headers: Object.assign(
        { Accept: 'application/json' },
        payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {},
        token ? { authorization: 'Bearer ' + token } : {}
      ),
    }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let data = null;
        try { data = JSON.parse(text); } catch { data = text; }
        if (res.statusCode >= 400) reject(new Error(method + ' ' + path + ' -> ' + res.statusCode + ' ' + text));
        else resolve(data);
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const agent = new http.Agent({ keepAlive: true, maxSockets: C + 2 });

function relayOnce(path, body) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(body, 'utf8');
    const t0 = process.hrtime.bigint();
    const req = http.request({
      hostname: BASE.hostname, port: BASE.port, path, method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': payload.length,
        accept: 'application/json',
        authorization: 'Bearer client-token',
      },
      agent,
    }, (res) => {
      let bytes = 0;
      res.on('data', (c) => { bytes += c.length; });
      res.on('end', () => resolve({ ms: Number(process.hrtime.bigint() - t0) / 1e6, status: res.statusCode, bytes }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(payload);
  });
}

async function measure(paths, body) {
  const lat = [];
  const per = Math.max(1, Math.round(N / C));
  const t0 = process.hrtime.bigint();
  await Promise.all(Array.from({ length: C }, async () => {
    for (let i = 0; i < per; i += 1) {
      const r = await relayOnce(paths, body);
      if (r.status !== 200) throw new Error('relay status ' + r.status);
      lat.push(r.ms);
    }
  }));
  const secs = Number(process.hrtime.bigint() - t0) / 1e9;
  lat.sort((a, b) => a - b);
  const pick = (p) => lat[Math.min(lat.length - 1, Math.floor((p / 100) * lat.length))].toFixed(2);
  return { rps: Math.round(lat.length / secs), p50: pick(50), p95: pick(95) };
}

(async () => {
  const srv = await startUpstream();
  const upstreamPort = srv.address().port;
  try {
    try {
      // 上一轮压测留下的同名 Key 指向已关闭的旧上游端口：先删掉再建
      const list = await api('GET', '/api/keys', undefined, TOKEN);
      for (const k of (list && list.keys) || []) {
        if (k && k.note === 'bench-relay-key') {
          await api('DELETE', '/api/keys/' + encodeURIComponent(k.id), undefined, TOKEN);
        }
      }
      await api('POST', '/api/keys', {
        slug: SLUG,
        baseUrl: 'http://127.0.0.1:' + upstreamPort + '/v1',
        originalKey: 'sk-bench-upstream',
        protocolFormat: 'openai',
        ttlHours: 24,
        note: 'bench-relay-key',
        ipLimit: { rpm: 0, tpm: 0 },
        keyLimit: { rpm: 0, tpm: 0 },
        totalLimit: { maxTokens: 0, maxCost: 0 },
      }, TOKEN);
    } catch (err) {
      if (String(err && err.message).indexOf('slug_already_exists') === -1) throw err;
    }

    const path = '/u/demo/' + SLUG + '/v1/chat/completions';
    // 预热
    for (let i = 0; i < 100; i += 1) await relayOnce(path, JSON.stringify({ model: 'bench-model', messages: [{ role: 'user', content: 'hi' }] }));

    const plain = await measure(path, JSON.stringify({ model: 'bench-model', messages: [{ role: 'user', content: 'hi' }] }));
    const stream = await measure(path, JSON.stringify({ model: 'bench-model', stream: true, messages: [{ role: 'user', content: 'hi' }] }));
    console.log('base=' + BASE.origin + ' n=' + N + ' c=' + C + ' upstream=' + upstreamPort);
    console.log('relay-json   ' + String(plain.rps).padStart(7) + ' req/s  p50 ' + String(plain.p50).padStart(7) + 'ms  p95 ' + String(plain.p95).padStart(7) + 'ms');
    console.log('relay-sse    ' + String(stream.rps).padStart(7) + ' req/s  p50 ' + String(stream.p50).padStart(7) + 'ms  p95 ' + String(stream.p95).padStart(7) + 'ms');
  } finally {
    agent.destroy();
    srv.close();
  }
})().catch((err) => {
  console.error('bench-relay failed: ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});