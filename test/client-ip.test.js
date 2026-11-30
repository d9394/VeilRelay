// VeilRelay · test/client-ip.test.js —— 边缘入口 IP 解析单测（零依赖，node 直跑）。
// 覆盖：直连 / Cloudflare / frp（聚合）/ frp-http（多级 XFF）/ frp-proxy（终结器注入）/
//       伪造头 / 头缺失 / 非法头 / 私网与保留地址 / 不可信对端 / IPv4-mapped 归一。
'use strict';

const H = require('./helpers');
const ip = require('../lib/client-ip');

function r(input) {
  return ip.resolve(Object.assign({ profile: 'direct', peer: '203.0.113.9', headers: {} }, input));
}

console.log('--- 1. IP 字面量与 CIDR ---');
H.check('normalizeIp 接受 IPv4', ip.normalizeIp('8.8.8.8') === '8.8.8.8');
H.check('normalizeIp 接受 IPv6 并小写', ip.normalizeIp('2606:4700::1111') === '2606:4700::1111');
H.check('normalizeIp 折平 IPv4-mapped', ip.normalizeIp('::ffff:203.0.113.9') === '203.0.113.9');
H.check('normalizeIp 去掉方括号', ip.normalizeIp('[::1]') === '::1');
H.check('normalizeIp 拒绝带端口的写法', ip.normalizeIp('1.2.3.4:5678') === null);
H.check('normalizeIp 拒绝 unknown / 空值 / 逗号串', ip.normalizeIp('unknown') === null &&
  ip.normalizeIp('') === null && ip.normalizeIp('1.2.3.4, 5.6.7.8') === null);
H.check('normalizeIp 去掉 IPv6 作用域', ip.normalizeIp('fe80::1%eth0') === 'fe80::1');
H.check('normalizeIp 拒绝超长输入', ip.normalizeIp('1'.repeat(80)) === null);
H.check('isPublicIp：公网为真', ip.isPublicIp('8.8.8.8') && ip.isPublicIp('2606:4700::1111'));
H.check('isPublicIp：回环/私网/保留为假', ['127.0.0.1', '10.1.2.3', '192.168.1.1', '169.254.1.1',
  '100.64.0.7', '::1', 'fc00::1', 'fe80::1', '2001:db8::5'].every((x) => ip.isPublicIp(x) === false));
H.check('ipInCidr：IPv4 前缀', ip.ipInCidr('10.1.2.3', '10.0.0.0/8') && !ip.ipInCidr('11.0.0.1', '10.0.0.0/8'));
H.check('ipInCidr：IPv6 前缀', ip.ipInCidr('::1', '::1/128') && ip.ipInCidr('2001:db8::5', '2001:db8::/32') &&
  !ip.ipInCidr('2001:db9::5', '2001:db8::/32'));
H.check('ipInCidr：家族不同不匹配', !ip.ipInCidr('8.8.8.8', '::/0') && !ip.ipInCidr('::1', '0.0.0.0/0'));
H.check('isValidCidr 校验配置项', ip.isValidCidr('127.0.0.1/32') && ip.isValidCidr('10.0.0.0/8') &&
  !ip.isValidCidr('10.0.0.0/33') && !ip.isValidCidr('nope'));

console.log('--- 2. direct：只信 socket ---');
const direct = r({ peak: 0, headers: { 'cf-connecting-ip': '1.1.1.1', 'x-forwarded-for': '2.2.2.2' } });
H.check('直连忽略所有代理头', direct.ip === '203.0.113.9' && direct.source === 'socket' && !direct.degraded);
H.check('直连 peer 为 IPv4-mapped 时归一', r({ peer: '::ffff:198.51.100.7' }).ip === '198.51.100.7');

console.log('--- 3. cloudflare ---');
const cfOk = r({ profile: 'cloudflare', peer: '127.0.0.1', headers: { 'cf-connecting-ip': '93.184.216.34' } });
H.check('CF：取 CF-Connecting-IP', cfOk.ip === '93.184.216.34' && cfOk.source === 'cf' && !cfOk.degraded);
const cfSpoof = r({
  profile: 'cloudflare', peer: '127.0.0.1',
  headers: { 'cf-connecting-ip': '93.184.216.34', 'x-forwarded-for': '9.9.9.9', 'x-real-ip': '8.8.4.4' },
});
H.check('CF：不读 X-Forwarded-For / X-Real-IP', cfSpoof.ip === '93.184.216.34' && cfSpoof.source === 'cf');
const cfMissing = r({ profile: 'cloudflare', peer: '127.0.0.1', headers: {} });
H.check('CF：头缺失 → 聚合降级', cfMissing.ip === 'edge:cloudflare' && cfMissing.degraded &&
  cfMissing.reason === 'cf_missing');
H.check('CF：可选拒绝模式置 reject', r({ profile: 'cloudflare', peer: '127.0.0.1', headers: {}, requireCfHeader: true }).reject === true);
H.check('CF：头非法（私网 / 回环 / 垃圾 / 逗号重复）一律降级', ['10.0.0.5', '::1', 'unknown', '1.2.3.4, 5.6.7.8'].every((v) => {
  const out = r({ profile: 'cloudflare', peer: '127.0.0.1', headers: { 'cf-connecting-ip': v } });
  return out.degraded === true && out.ip === 'edge:cloudflare';
}));
const cfUntrusted = r({ profile: 'cloudflare', peer: '192.168.1.50', headers: { 'cf-connecting-ip': '93.184.216.34' } });
H.check('CF：不可信对端带 CF 头 → 用 socket 地址且标记降级',
  cfUntrusted.ip === '192.168.1.50' && cfUntrusted.degraded && cfUntrusted.reason === 'untrusted_peer');

console.log('--- 4. frp（https2http，无可信客户端 IP）---');
const frp = r({ profile: 'frp', peer: '127.0.0.1', headers: { 'cf-connecting-ip': '1.1.1.1', 'x-forwarded-for': '2.2.2.2' } });
H.check('frp：不读任何头，用聚合身份', frp.ip === 'edge:frp' && frp.source === 'aggregate' && frp.degraded &&
  frp.reason === 'entry_has_no_client_ip');
H.check('frp：聚合身份与真实 IP 桶隔离', frp.ip !== '127.0.0.1' && ip.isPublicIp(frp.ip) === false);

console.log('--- 5. frp-http：X-Forwarded-For 右起取法 ---');
const trusted10 = ['10.0.0.0/8'];
const hop1 = r({ profile: 'frp-http', peer: '10.0.0.2', trusted: trusted10, headers: { 'x-forwarded-for': '93.184.216.31, 10.0.0.2' } });
H.check('frp-http：跳过可信代理，取最后一个真实客户端', hop1.ip === '93.184.216.31' && hop1.source === 'xff');
const hop2 = r({ profile: 'frp-http', peer: '10.0.0.2', trusted: trusted10, headers: { 'x-forwarded-for': '1.1.1.1, 93.184.216.32, 10.0.0.2' } });
H.check('frp-http：多级代理取最右非可信项，不取最左伪造值', hop2.ip === '93.184.216.32');
const hop3 = r({ profile: 'frp-http', peer: '10.0.0.2', trusted: trusted10, headers: { 'x-forwarded-for': '93.184.216.33, 192.168.9.9' } });
H.check('frp-http：最右非可信项是私网 → 停止并降级（不再往左找）',
  hop3.ip === 'edge:frp-http' && hop3.reason === 'xff_not_public');
const hop4 = r({ profile: 'frp-http', peer: '10.0.0.2', trusted: trusted10, headers: { 'x-forwarded-for': '10.1.1.1, 10.0.0.2' } });
H.check('frp-http：整条链都是可信代理 → 聚合降级', hop4.ip === 'edge:frp-http' && hop4.reason === 'xff_only_trusted');
H.check('frp-http：头缺失 → 聚合降级', r({ profile: 'frp-http', peer: '10.0.0.2', trusted: trusted10, headers: {} }).reason === 'xff_missing');
H.check('frp-http：对端不可信 → 不理头，用 socket 地址',
  r({ profile: 'frp-http', peer: '203.0.113.9', trusted: trusted10, headers: { 'x-forwarded-for': '1.1.1.1' } }).ip === '203.0.113.9');

console.log('--- 6. frp-proxy：只认本地终结器注入的头 ---');
H.check('frp-proxy：接受注入的真实 IP',
  r({ profile: 'frp-proxy', peer: '127.0.0.1', headers: { 'x-veil-client-ip': '93.184.216.34' } }).ip === '93.184.216.34');
H.check('frp-proxy：注入私网/回环 → 聚合降级', ['10.0.0.9', '127.0.0.1', '::1'].every((v) => {
  const out = r({ profile: 'frp-proxy', peer: '127.0.0.1', headers: { 'x-veil-client-ip': v } });
  return out.degraded && out.ip === 'edge:frp-proxy';
}));
H.check('frp-proxy：头缺失 → 聚合降级', r({ profile: 'frp-proxy', peer: '127.0.0.1', headers: {} }).reason === 'proxy_missing');
H.check('frp-proxy：对端不可信 → 忽略注入头',
  r({ profile: 'frp-proxy', peer: '203.0.113.9', headers: { 'x-veil-client-ip': '93.184.216.34' } }).ip === '203.0.113.9');

console.log('--- 7. 交叉约束 ---');
H.check('未知 profile 回落 direct', r({ profile: 'nope', headers: { 'cf-connecting-ip': '1.1.1.1' } }).ip === '203.0.113.9');
H.check('同一 CF 头解析稳定（可作限流键）',
  r({ profile: 'cloudflare', peer: '127.0.0.1', headers: { 'cf-connecting-ip': '93.184.216.34' } }).ip ===
  r({ profile: 'cloudflare', peer: '::1', headers: { 'cf-connecting-ip': '93.184.216.34' } }).ip);
H.check('XFF 解析保留非法项以便降级', ip.parseForwardedFor('1.2.3.4, 垃圾, 5.6.7.8').length === 3 &&
  ip.parseForwardedFor('1.2.3.4, 垃圾, 5.6.7.8')[1] === null);

H.summary();