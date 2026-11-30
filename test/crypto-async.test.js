// VeilRelay · test/crypto-async.test.js —— crypto-util 异步/缓存/令牌哈希（零依赖，node 直跑）。
'use strict';

const H = require('./helpers');

const cryptoUtil = require('../lib/crypto-util');

async function main() {
  H.reset();

  // ---- 异步加解密与解密缓存 ----
  const payload = await cryptoUtil.encryptWithSlugAsync('AsyncSlug01', 'secret-value');
  H.check('异步加密返回载荷', payload && typeof payload.ct === 'string' && payload.salt.length === 32);
  const plain = await cryptoUtil.decryptWithSlugAsync('AsyncSlug01', payload);
  H.check('异步解密还原明文', plain === 'secret-value');
  const wrong = await cryptoUtil.decryptWithSlugAsync('WrongSlug01', payload);
  H.check('错 slug 异步解密 -> null', wrong === null);

  cryptoUtil.clearKeyCache();
  const first = await cryptoUtil.decryptWithSlugAsync('AsyncSlug01', payload);
  const statsAfterMiss = cryptoUtil.keyCacheStats();
  const second = await cryptoUtil.decryptWithSlugAsync('AsyncSlug01', payload);
  const statsAfterHit = cryptoUtil.keyCacheStats();
  H.check('首次解密未命中缓存', statsAfterMiss.misses >= 1);
  H.check('二次解密命中缓存且结果一致', statsAfterHit.hits >= 1 && first === 'secret-value' && second === 'secret-value');
  H.check('缓存条目有界', cryptoUtil.keyCacheStats().size <= 512);

  // 篡改密文 -> null（GCM 认证）
  const tampered = Object.assign({}, payload, { ct: Buffer.from('nope').toString('base64') });
  H.check('篡改密文 -> null', (await cryptoUtil.decryptWithSlugAsync('AsyncSlug01', tampered)) === null);

  // ---- 令牌哈希 ----
  const t1 = cryptoUtil.randomToken(32);
  const t2 = cryptoUtil.randomToken(32);
  H.check('randomToken 长度 64 hex', /^[0-9a-f]{64}$/.test(t1));
  H.check('randomToken 互不相同', t1 !== t2);
  const h1 = cryptoUtil.hashToken(t1);
  H.check('hashToken 为 64 hex 且确定', /^[0-9a-f]{64}$/.test(h1) && h1 === cryptoUtil.hashToken(t1));
  H.check('hashToken 不含明文', h1 !== t1);

  // ---- 口令哈希 ----
  const stored = await cryptoUtil.hashPassword('password123');
  H.check('hashPassword 形如 salt:hash(hex)', /^[0-9a-f]{32}:[0-9a-f]{128}$/.test(stored));
  H.check('正确口令校验通过', (await cryptoUtil.verifyPassword('password123', stored)) === true);
  H.check('错误口令校验失败', (await cryptoUtil.verifyPassword('password124', stored)) === false);
  H.check('垃圾存储串返回 false', (await cryptoUtil.verifyPassword('x', 'junk')) === false);
  H.check('空存储串返回 false', (await cryptoUtil.verifyPassword('x', '')) === false);

  // base64 历史编码兼容
  const salt = 'a'.repeat(32);
  const raw = require('crypto').scryptSync('legacy-pass', salt, 64, { N: 16384, r: 8, p: 1 });
  const legacy = salt + ':' + raw.toString('base64');
  H.check('兼容 base64 历史口令编码', (await cryptoUtil.verifyPassword('legacy-pass', legacy)) === true);

  // ---- pepper 稳定 ----
  H.check('pepper 稳定且为 64 hex', /^[0-9a-f]{64}$/.test(cryptoUtil.getPepper()) && cryptoUtil.getPepper() === cryptoUtil.getPepper());
  H.check('slugHash 使用 pepper（与裸 sha256 不同）', cryptoUtil.slugHash('x') !== require('crypto').createHash('sha256').update('x').digest('hex'));

  H.summary('crypto-async');
}

main().catch((err) => {
  console.error('FATAL', err && (err.stack || err.message));
  process.exit(1);
});
