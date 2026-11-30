// VeilRelay · test/edge-ip.test.js —— 边缘入口（direct / cloudflare / frp）的 IP 解析与「只按 Key 限流」。
//
// 覆盖：
//   1. 三个监听端点（direct / cloudflare / frp）都能起，响应互不影响；
//   2. 老记录里的 ipLimit（每 IP rpm/tpm）已经不再生效——不管来多少请求、来自几个 IP；
//   3. Key 维度 rpm 仍然生效（scope=key 的 429）；
//   4. 解析出的客户端 IP 仍用于日志：不同 CF-Connecting-IP 落在不同 ipHash16，
//      聚合入口（frp）标记 ipSource=aggregate / ipDegraded=true；
//   5. 直连端点忽略一切代理头（不会被伪造头改写身份）。
'use strict';

const fs = require('fs');
const path = require('path');
const H = require('./helpers');

const proxy = require('../lib/proxy');
const keyManager = require('../lib/key-manager');

const USER = { id: 'u-edge0001', username: 'edge', role: 'root' };
const A = '93.184.216.34';
const B = '93.184.216.35';

async function main() {
  H.reset();
  proxy.setAssertSafeUrlForTest(async () => true);
  keyManager.setAssertSafeUrlForTest(async () => true);

  const upstream = await H.fakeUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-edge', object: 'chat.completion', created: 1, model: 'm',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
    }));
  });

  const server = require('../server');
  const srv = await server.startServer({
    port: 0,
    host: '127.0.0.1',
    maintenance: false,
    profile: 'direct',
    extraListeners: [
      { profile: 'cloudflare', host: '127.0.0.1', port: 0 },
      { profile: 'frp', host: '127.0.0.1', port: 0 },
    ],
  });

  const listeners = srv.edgeListeners || [];
  H.check('三个入口都已监听', listeners.length === 3 &&
    listeners[0].profile === 'direct' && listeners[1].profile === 'cloudflare' && listeners[2].profile === 'frp');
  const portDirect = listeners[0].address.port;
  const portCf = listeners[1].address.port;
  const portFrp = listeners[2].address.port;

  function call(port, slug, headers) {
    return fetch('http://127.0.0.1:' + port + '/u/' + USER.username + '/' + slug + '/v1/chat/completions', {
      method: 'POST',
      headers: Object.assign({ 'content-type': 'application/json' }, headers || {}),
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
    });
  }

  // ---------- 1. 旧 ipLimit 配置不再拦请求 ----------
  const oldCfg = await keyManager.createKey({
    user: USER, slug: 'edgeold001ab', baseUrl: upstream.url, originalKey: 'sk-edge',
    protocolFormat: 'openai', ttlHours: 24,
    ipLimit: { rpm: 1, tpm: 1 }, keyLimit: { rpm: 0, tpm: 0 },
  });
  H.check('老记录仍保留 ipLimit 字段（兼容）', oldCfg.ipLimit && oldCfg.ipLimit.rpm === 1);
  const o1 = await call(portCf, 'edgeold001ab', { 'cf-connecting-ip': A });
  const o2 = await call(portCf, 'edgeold001ab', { 'cf-connecting-ip': A });
  const o3 = await call(portCf, 'edgeold001ab', { 'x-forwarded-for': A });
  const o4 = await call(portFrp, 'edgeold001ab', { 'cf-connecting-ip': A });
  const o5 = await call(portCf, 'edgeold001ab', { 'cf-connecting-ip': B });
  H.check('同一个 IP 连打 3 次都放行（IP 维度已停用）', o1.status === 200 && o2.status === 200 && o3.status === 200);
  H.check('frp 入口同样不受 ipLimit 影响', o4.status === 200);
  H.check('换一个 CF IP 也放行', o5.status === 200);

  // ---------- 2. Key 维度限流仍生效 ----------
  await keyManager.createKey({
    user: USER, slug: 'edgekey001ab', baseUrl: upstream.url, originalKey: 'sk-edge',
    protocolFormat: 'openai', ttlHours: 24,
    keyLimit: { rpm: 2, tpm: 0 },
  });
  const k1 = await call(portCf, 'edgekey001ab', { 'cf-connecting-ip': A });
  const k2 = await call(portCf, 'edgekey001ab', { 'cf-connecting-ip': B });
  const k3 = await call(portCf, 'edgekey001ab', { 'cf-connecting-ip': '93.184.216.36' });
  H.check('换 IP 也不能绕过 Key 维度 rpm（第三次 429 scope=key）',
    k1.status === 200 && k2.status === 200 && k3.status === 429 && (await k3.json()).scope === 'key');

  // ---------- 3. 直连端点忽略代理头 ----------
  const d1 = await call(portDirect, 'edgeold001ab', { 'cf-connecting-ip': A });
  H.check('direct 入口照样放行（头不影响身份）', d1.status === 200);

  // ---------- 4. 日志仍能区分客户端 ----------
  const logPath = path.join(H.DATA_DIR, 'veil.log');
  const log = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
  const proxyLines = log.split('\n').filter((l) => l.indexOf('INFO proxy keyId=') !== -1);
  const oldKeyId = oldCfg.id;
  const oldLines = proxyLines.filter((l) => l.indexOf('keyId=' + oldKeyId + ' ') !== -1);
  const hashOf = (l) => (/ipHash16=([0-9a-f]{16})/.exec(l) || [])[1];
  const cfHashes = new Set(oldLines.filter((l) => l.indexOf('ipSource=cf') !== -1).map(hashOf).filter(Boolean));
  const aggHashes = new Set(oldLines.filter((l) => l.indexOf('ipSource=aggregate') !== -1).map(hashOf).filter(Boolean));
  H.check('CF 入口按 CF-Connecting-IP 记录指纹（两个 IP → 两个指纹）', cfHashes.size === 2, 'cf=' + cfHashes.size);
  // 两个聚合身份（edge:cloudflare = 缺 CF 头，edge:frp = https2http 入口）各自独立，且都不等于真实 IP 桶
  H.check('聚合入口与真实 IP 分开记账', aggHashes.size === 2 &&
    !Array.from(aggHashes).some((h) => cfHashes.has(h)), 'agg=' + aggHashes.size);
  H.check('日志标明解析策略 ipSource=cf', oldLines.some((l) => l.indexOf('ipSource=cf') !== -1));
  H.check('日志标明聚合入口 ipSource=aggregate / ipDegraded=true',
    oldLines.some((l) => l.indexOf('ipSource=aggregate') !== -1 && l.indexOf('ipDegraded=true') !== -1));
  H.check('中继事件不落 IP 明文',
    proxyLines.every((l) => l.indexOf(A) === -1 && l.indexOf('127.0.0.1') === -1));

  await new Promise((r) => srv.close(() => r()));
  for (const l of listeners.slice(1)) {
    await new Promise((r) => l.server.close(() => r()));
  }
  await upstream.close();
  H.summary();
}

main().catch((err) => {
  console.error('edge-ip.test failed: ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});