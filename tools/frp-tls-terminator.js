// VeilRelay · tools/frp-tls-terminator.js —— frp.one 入口的本地 TLS 终结器（零依赖）。
//
// 背景：frp 的 `https2http` 插件会丢弃 PROXY 头，并把「frpc → frps 工作连接」的对端地址
// 塞进 X-Forwarded-For（那是 frps 的地址，不是客户端 IP）。所以想在同一域名下拿到真实 IP，
// 必须让 frpc 只做透传：
//
//   frpc 配置： type = https
//              custom_domains = <域名>
//              local_port = 127.0.0.1:7390        ← 本进程
//              proxy_protocol_version = v2        ← frpc 在本进程前追加 PROXY v2 头
//
//   本进程：   解析 PROXY v2/v1（缺失时按普通 TLS 处理）→ 用站点证书终止 TLS
//              → 以 HTTP 转发到 VeilRelay 的 frp 入口，并注入 X-Veil-Client-IP。
//
// 结构（两个监听都在 loopback）：
//   7390  net.Server：解析 PROXY 头，把「PROXY 头之后的字节」原样转给内部 TLS 端口；
//                     src 记在 Map<内部连接本地端口, 客户端 IP>。
//   7395  https.Server：内部 TLS 端口，只有 7390 会连；按 remotePort 取回 src，
//                     转发到 VeilRelay 时写入 X-Veil-Client-IP。
//
// 安全：只监听 loopback；转发前删掉客户端自带的 cf-connecting-ip / x-forwarded-for /
//       x-veil-client-ip，再写入本进程解析出的那一个头。
//
// 环境变量（都有默认值）：
//   VEIL_FRP_TERM_LISTEN    默认 127.0.0.1:7390（frpc 的 local_port 指这里）
//   VEIL_FRP_TERM_INTERNAL  默认 127.0.0.1:7395（进程内部 TLS 端口，不要对外开放）
//   VEIL_FRP_TERM_UPSTREAM  默认 127.0.0.1:7391（VeilRelay 的 frp 入口）
//   VEIL_FRP_TERM_CERT      默认 C:/Users/Windows/.vrfast-cert/vrfast.fullchain.pem
//   VEIL_FRP_TERM_KEY       默认 C:/Users/Windows/.vrfast-cert/vrfast.key.pem
'use strict';

const fs = require('node:fs');
const net = require('node:net');
const http = require('node:http');
const https = require('node:https');

const LISTEN = process.env.VEIL_FRP_TERM_LISTEN || '127.0.0.1:7390';
const INTERNAL = process.env.VEIL_FRP_TERM_INTERNAL || '127.0.0.1:7395';
const UPSTREAM = process.env.VEIL_FRP_TERM_UPSTREAM || '127.0.0.1:7391';
const CERT = process.env.VEIL_FRP_TERM_CERT || 'C:/Users/Windows/.vrfast-cert/vrfast.fullchain.pem';
const KEY = process.env.VEIL_FRP_TERM_KEY || 'C:/Users/Windows/.vrfast-cert/vrfast.key.pem';

const HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer',
  'trailers', 'transfer-encoding', 'upgrade',
]);
const STRIP_INBOUND = ['cf-connecting-ip', 'x-forwarded-for', 'x-real-ip', 'forwarded', 'x-veil-client-ip'];
const V2_SIG = Buffer.from('0d0a0d0a000d0a515549540a', 'hex');
const MAX_PREAMBLE = 2048;

function log(text) {
  console.log('[' + new Date().toISOString() + '] ' + text);
}

function splitHostPort(text, fallbackPort) {
  const m = /^\[([^\]]+)\]:(\d+)$/.exec(text) || /^([^:]+):(\d+)$/.exec(text) || /^([^:]+)$/.exec(text);
  if (!m) return { host: '127.0.0.1', port: fallbackPort };
  return { host: m[1], port: m[2] ? Number(m[2]) : fallbackPort };
}

// ---- PROXY protocol ----

// 返回 { state:'ok', length, src } / { state:'need_more' } / { state:'none' }（没有 PROXY 头，按裸 TLS 处理）
function parseProxy(buf) {
  if (buf.length === 0) return { state: 'need_more' };
  const sigLen = Math.min(buf.length, V2_SIG.length);
  for (let i = 0; i < sigLen; i += 1) {
    if (buf[i] !== V2_SIG[i]) {
      // 不是 v2；再看是否是 v1 文本（PROXY TCP4 src dst sport dport\r\n）
      if (buf[0] === 0x50 /* P */ && buf.slice(0, 6).toString('latin1') === 'PROXY ') {
        const end = buf.indexOf('\r\n');
        if (end === -1) return buf.length > MAX_PREAMBLE ? { state: 'none' } : { state: 'need_more' };
        const parts = buf.slice(6, end).toString('latin1').trim().split(/\s+/);
        if (parts[0] === 'UNKNOWN') return { state: 'ok', length: end + 2, src: null };
        return { state: 'ok', length: end + 2, src: parts.length >= 2 ? parts[1] : null };
      }
      return { state: 'none' };
    }
  }
  if (buf.length < 16) return { state: 'need_more' };
  if ((buf[12] >> 4) !== 2) return { state: 'none' };
  const fam = buf[13];
  const len = buf.readUInt16BE(14);
  if (buf.length < 16 + len) return buf.length > MAX_PREAMBLE + len ? { state: 'none' } : { state: 'need_more' };
  let src = null;
  if (fam === 0x11 && len >= 12) {
    src = buf[16] + '.' + buf[17] + '.' + buf[18] + '.' + buf[19];
  } else if (fam === 0x21 && len >= 36) {
    const groups = [];
    for (let i = 0; i < 8; i += 1) groups.push(buf.readUInt16BE(16 + i * 2).toString(16));
    src = groups.join(':');
  }
  return { state: 'ok', length: 16 + len, src };
}

// ---- 转发 ----

const upstreamTarget = splitHostPort(UPSTREAM, 7391);
const internalTarget = splitHostPort(INTERNAL, 7395);
const agent = new http.Agent({ keepAlive: true, maxSockets: 128 });

// 内部连接的「本地端口 → 客户端 IP」表。键在拨号成功时写入、连接关闭时删除，
// 与 https 侧 req.socket.remotePort 一一对应（同一进程、同一台机器）。
const srcByLocalPort = new Map();

function forward(req, res, clientIp) {
  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (HOP_HEADERS.has(name) || STRIP_INBOUND.indexOf(name) !== -1) continue;
    headers[name] = value;
  }
  if (clientIp) headers['x-veil-client-ip'] = clientIp;
  headers['x-forwarded-proto'] = 'https';

  const up = http.request({
    host: upstreamTarget.host,
    port: upstreamTarget.port,
    method: req.method,
    path: req.url,
    headers,
    agent,
  }, (upRes) => {
    const out = {};
    for (const [name, value] of Object.entries(upRes.headers)) {
      if (HOP_HEADERS.has(name)) continue;
      out[name] = value;
    }
    res.writeHead(upRes.statusCode || 502, out);
    upRes.pipe(res);
    upRes.on('error', () => res.destroy());
  });
  up.on('error', (err) => {
    log('upstream error: ' + (err && err.message));
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
      res.end('{"error":"terminator_upstream_unreachable"}');
    } else {
      res.destroy();
    }
  });
  req.pipe(up);
  req.on('aborted', () => up.destroy());
}

// ---- 入口 ----

function start() {
  const key = fs.readFileSync(KEY);
  const cert = fs.readFileSync(CERT);

  const tlsServer = https.createServer({ key, cert }, (req, res) => {
    const clientIp = srcByLocalPort.get(req.socket && req.socket.remotePort) || '';
    forward(req, res, clientIp);
  });
  tlsServer.on('tlsClientError', (err) => log('tls client error: ' + (err && err.message)));
  tlsServer.on('error', (err) => log('internal tls error: ' + (err && err.message)));

  const edge = net.createServer((client) => {
    let buf = Buffer.alloc(0);
    let failure = null;
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const parsed = parseProxy(buf);
      if (parsed.state === 'need_more') return;
      // 关键：先暂停再拨号。移除 data 监听不会自动暂停，从「解析完 PROXY 头」到
      // 「内部连接建立」之间到达的字节（通常是紧接着的 TLS ClientHello）会被丢掉。
      client.removeListener('data', onData);
      client.pause();
      if (parsed.state === 'ok') log('proxy_header src=' + (parsed.src || 'unknown'));

      const internal = net.connect(internalTarget.port, internalTarget.host);
      internal.once('error', (err) => {
        log('internal connect error: ' + (err && err.message));
        client.destroy();
      });
      internal.once('connect', () => {
        // 先登记再写字节：https 侧的请求不可能早于这里到达
        srcByLocalPort.set(internal.localPort, parsed.state === 'ok' ? parsed.src : null);
        const prefix = parsed.state === 'ok' ? buf.slice(parsed.length) : buf;
        if (prefix.length) internal.write(prefix);
        client.pipe(internal); // pipe 会恢复被 pause 的流
        internal.pipe(client);
      });
      const cleanup = () => {
        if (internal.localPort) srcByLocalPort.delete(internal.localPort);
      };
      internal.once('close', cleanup);
      client.once('close', () => { cleanup(); internal.destroy(); });
      client.once('error', () => { cleanup(); internal.destroy(); });
    };
    client.on('data', onData);
    client.on('error', () => client.destroy());
    client.setTimeout(120000, () => { failure = 'timeout'; client.destroy(); });
    client.once('close', () => { if (failure) log('client ' + failure); });
    client.once('error', () => {});
  });

  tlsServer.listen(internalTarget.port, internalTarget.host, () => {
    log('内部 TLS 端口已就绪: ' + internalTarget.host + ':' + internalTarget.port);
  });
  const target = splitHostPort(LISTEN, 7390);
  edge.listen(target.port, target.host, () => {
    log('frp TLS 终结器已启动: ' + target.host + ':' + target.port +
      ' → http://' + upstreamTarget.host + ':' + upstreamTarget.port +
      '（支持 PROXY v1/v2，缺失时按普通 TLS 处理）');
  });
  edge.on('error', (err) => {
    log('listen error: ' + (err && err.message));
    process.exitCode = 1;
  });
  return { edge, tlsServer };
}

if (require.main === module) {
  try {
    start();
  } catch (err) {
    log('启动失败: ' + (err && err.message));
    process.exitCode = 1;
  }
}

module.exports = { parseProxy };