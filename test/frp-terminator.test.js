// VeilRelay · test/frp-terminator.test.js —— frp 本地 TLS 终结器的 PROXY 协议解析单测。
// 只测纯函数（require 不会起监听）：v2 IPv4/IPv6/v1/缺失/半包/垃圾输入。
'use strict';

const H = require('./helpers');
const { parseProxy } = require('../tools/frp-tls-terminator');

const V2_SIG = Buffer.from('0d0a0d0a000d0a515549540a', 'hex');

function v2Header(src, dst, sport, dport) {
  const body = Buffer.alloc(12);
  src.split('.').forEach((part, i) => { body[i] = Number(part); });
  dst.split('.').forEach((part, i) => { body[4 + i] = Number(part); });
  body.writeUInt16BE(sport, 8);
  body.writeUInt16BE(dport, 10);
  const head = Buffer.alloc(16);
  V2_SIG.copy(head, 0);
  head[12] = 0x21; // v2, PROXY
  head[13] = 0x11; // AF_INET + STREAM
  head.writeUInt16BE(body.length, 14);
  return Buffer.concat([head, body]);
}

function v2Header6(srcGroups, dstGroups, sport, dport) {
  const body = Buffer.alloc(36);
  srcGroups.forEach((g, i) => body.writeUInt16BE(parseInt(g, 16), i * 2));
  dstGroups.forEach((g, i) => body.writeUInt16BE(parseInt(g, 16), 16 + i * 2));
  body.writeUInt16BE(sport, 32);
  body.writeUInt16BE(dport, 34);
  const head = Buffer.alloc(16);
  V2_SIG.copy(head, 0);
  head[12] = 0x21;
  head[13] = 0x21; // AF_INET6 + STREAM
  head.writeUInt16BE(body.length, 14);
  return Buffer.concat([head, body]);
}

console.log('--- PROXY v2 ---');
const tlsHello = Buffer.from('16030100bd010000b90303', 'hex'); // 典型 TLS ClientHello 前缀
const h4 = v2Header('93.184.216.34', '10.0.0.2', 5064, 443);
const p4 = parseProxy(Buffer.concat([h4, tlsHello]));
H.check('v2 IPv4：解析出客户端地址', p4.state === 'ok' && p4.src === '93.184.216.34', p4.src);
H.check('v2 IPv4：长度覆盖整段前缀', p4.length === 28 && p4.length === h4.length);
H.check('v2 IPv4：半包要求更多数据', parseProxy(h4.slice(0, 20)).state === 'need_more');
H.check('v2 IPv4：只有签名也要求更多数据', parseProxy(V2_SIG).state === 'need_more');

const h6 = v2Header6(['2001', 'db8', '0', '0', '0', '0', '0', '5'],
  ['2001', 'db8', '0', '0', '0', '0', '0', '1'], 5064, 443);
const p6 = parseProxy(Buffer.concat([h6, tlsHello]));
H.check('v2 IPv6：解析出客户端地址', p6.state === 'ok' && p6.src === '2001:db8:0:0:0:0:0:5', p6.src);

console.log('--- PROXY v1 / 无头 ---');
const v1 = Buffer.from('PROXY TCP4 203.0.113.7 10.0.0.2 5064 443\r\n', 'latin1');
const pv1 = parseProxy(Buffer.concat([v1, tlsHello]));
H.check('v1：解析出客户端地址', pv1.state === 'ok' && pv1.src === '203.0.113.7' && pv1.length === v1.length);
H.check('v1：UNKNOWN 不报地址', parseProxy(Buffer.from('PROXY UNKNOWN\r\n', 'latin1')).src === null);
H.check('v1：半包要求更多数据', parseProxy(v1.slice(0, 12)).state === 'need_more');

H.check('无 PROXY 头（裸 TLS）判定为 none', parseProxy(tlsHello).state === 'none');
H.check('无 PROXY 头（HTTP 纯文本）判定为 none', parseProxy(Buffer.from('GET / HTTP/1.1\r\n')).state === 'none');
H.check('垃圾输入判定为 none', parseProxy(Buffer.from([0x00, 0x01, 0x02, 0x03])).state === 'none');
H.check('空输入要求更多数据', parseProxy(Buffer.alloc(0)).state === 'need_more');

H.summary();