// VeilRelay · test/crypto.test.js —— lib/crypto-util.js 单元测试（零依赖，node 直跑）。
// 运行：node test/crypto.test.js
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// 测试专用的 scrypt 降档（只影响本进程，生产代码路径不变）：
// 本文件验证的是「加解密协议」本身 —— marker 帧、GCM 认证、payload 形状、字段校验、
// 错 slug / 篡改密文一律 null、多字节明文字节保真 —— 这些与 scrypt 的代价参数（N）无关。
// 而同步 scrypt（N=16384）单次约 150ms，本文件有 200+ 次往返，一度占掉整个套件 1/3 的时间。
// 把 N 降到 1024 后断言一条不减（manualEncryptRaw 也走同一个被替换的函数，两边仍然一致）。
const realScryptSync = crypto.scryptSync.bind(crypto);
crypto.scryptSync = (password, salt, keylen, options) =>
  realScryptSync(password, salt, keylen, Object.assign({}, options, { N: 1024 }));

const {
  encryptWithSlug,
  decryptWithSlug,
  slugHash,
  validateSlug,
  getPepper,
} = require('../lib/crypto-util.js');

let passCount = 0;
let failCount = 0;

// 签名: check(name: string, ok: boolean, detail?: string): void
function check(name, ok, detail) {
  const suffix = detail ? ' (' + detail + ')' : '';
  if (ok) {
    passCount += 1;
    console.log('PASS ' + name + suffix);
  } else {
    failCount += 1;
    console.log('FAIL ' + name + suffix);
  }
}

// 返回 [threw, result]：用于断言「不抛 + 返回值」。
function run(fn) {
  try {
    return [false, fn()];
  } catch {
    return [true, undefined];
  }
}

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const B64 = ALNUM + '+/';

function randomSlug() {
  const len = 12 + crypto.randomInt(29); // 12..40
  let s = '';
  for (let i = 0; i < len; i += 1) s += ALNUM[crypto.randomInt(ALNUM.length)];
  return s;
}

// 随机明文：可打印 ASCII + 中文/emoji（含 astral 多字节 UTF-8）+ 控制字符；不含 '|'（帧分隔符）。
// 注意：必须按「码点」采样（Array.from 把 emoji 代理对作为整体单元），否则会生成
// 孤立代理项——它在 UTF-8 里不可表示（编码为 U+FFFD），往返必然失配，属测试数据缺陷。
function randomPlaintext() {
  const pool = Array.from('abcXYZ019 .,:;!?$%()[]{}<>-_/@#^&*=+~\n\t' + '中文测试·密钥令牌消息🚀🔐✓');
  const len = 1 + crypto.randomInt(200); // 1..200 码点
  let s = '';
  for (let i = 0; i < len; i += 1) s += pool[crypto.randomInt(pool.length)];
  return s;
}

// ---- 1. 往返 100 次：随机 slug + 随机明文，全对 ----
{
  let mismatches = 0;
  let lastDetail = '';
  for (let i = 0; i < 100; i += 1) {
    const slug = randomSlug();
    const pt = randomPlaintext();
    const payload = encryptWithSlug(slug, pt);
    const back = decryptWithSlug(slug, payload);
    if (back !== pt) {
      mismatches += 1;
      lastDetail = '#' + i + ' ptlen=' + pt.length + ' sluglen=' + slug.length;
    }
  }
  check('roundtrip 100x random slug+plaintext all match', mismatches === 0, lastDetail);
}

// 载荷形状：salt=hex32 / iv=hex24 / ct,tag=base64（tag 解出 16B）
{
  const p = encryptWithSlug('ShapeCheckSlug01', '形状校验');
  const ok =
    /^[0-9a-f]{32}$/.test(p.salt) &&
    /^[0-9a-f]{24}$/.test(p.iv) &&
    Buffer.from(p.ct, 'base64').length > 0 &&
    Buffer.from(p.tag, 'base64').length === 16;
  check('payload shape salt/iv/ct/tag formats', ok);
}

// 同 slug 同明文两次加密：salt/iv 随机 → 密文不同
{
  const slug = 'RandomnessCheck01';
  const a = encryptWithSlug(slug, 'same');
  const b = encryptWithSlug(slug, 'same');
  check('same slug+plaintext twice -> different salt/iv/ct', a.salt !== b.salt && a.iv !== b.iv && a.ct !== b.ct);
}

// ---- 2. 篡改 ct 一个 base64 字符 → null 且不抛（10 次随机位置）----
function tamperOneChar(b64) {
  const arr = b64.split('');
  let idx = crypto.randomInt(arr.length);
  while (arr[idx] === '=') idx = (idx + 1) % arr.length;
  let repl = B64[crypto.randomInt(B64.length)];
  while (repl === arr[idx]) repl = B64[crypto.randomInt(B64.length)];
  arr[idx] = repl;
  return arr.join('');
}
{
  let bad = 0;
  for (let i = 0; i < 10; i += 1) {
    const slug = randomSlug();
    const payload = encryptWithSlug(slug, 'tamper-target-' + i);
    const tampered = Object.assign({}, payload, { ct: tamperOneChar(payload.ct) });
    const [threw, out] = run(() => decryptWithSlug(slug, tampered));
    if (threw || out !== null) bad += 1;
  }
  check('tampered ct (1 base64 char) -> null, no throw x10', bad === 0);
}

// ---- 3. 错 slug → null 且不抛 ----
{
  let bad = 0;
  for (let i = 0; i < 10; i += 1) {
    const slug = randomSlug();
    let other = randomSlug();
    if (other === slug) other = slug + 'x'; // 保证不同
    const payload = encryptWithSlug(slug, 'wrong-slug-target-' + i);
    const [threw, out] = run(() => decryptWithSlug(other, payload));
    if (threw || out !== null) bad += 1;
  }
  check('wrong slug -> null, no throw x10', bad === 0);
}

// ---- 4. marker 校验：合法 GCM 密文但帧不符合约定 → null ----
// 用正确 slug 手工加密「不带 marker 包裹」的明文（同 KDF / 同参数 / 同字段格式）。
function manualEncryptRaw(slug, plaintext) {
  const saltBuf = crypto.randomBytes(16);
  const key = crypto.scryptSync(slug, saltBuf, 32, { N: 16384, r: 8, p: 1 });
  const ivBuf = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, ivBuf);
  const ctBuf = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    salt: saltBuf.toString('hex'),
    iv: ivBuf.toString('hex'),
    ct: ctBuf.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  };
}
{
  const slug = 'MarkerCheckSlug1';
  // a) 无 marker 包裹：解出明文 split('|') 只有 1 段 → null
  const raw = manualEncryptRaw(slug, 'raw-secret-no-marker');
  const [threwA, outA] = run(() => decryptWithSlug(slug, raw));
  check('valid GCM without marker wrap -> null', !threwA && outA === null);

  // b) parts[0] !== parts[2]（前后 marker 不同）→ null
  const m1 = crypto.randomBytes(16).toString('hex');
  let m2 = crypto.randomBytes(16).toString('hex');
  while (m2 === m1) m2 = crypto.randomBytes(16).toString('hex');
  const mixed = manualEncryptRaw(slug, m1 + '|secret-core|' + m2);
  const [threwB, outB] = run(() => decryptWithSlug(slug, mixed));
  check('valid GCM with mismatched markers -> null', !threwB && outB === null);

  // c) marker 相等但非 32 位小写 hex（短串 / 大写）→ null
  const short = manualEncryptRaw(slug, 'abcd|secret-core|abcd');
  const [threwC1, outC1] = run(() => decryptWithSlug(slug, short));
  const upper = manualEncryptRaw(slug, 'ABCDEF0123456789ABCDEF0123456789|secret-core|ABCDEF0123456789ABCDEF0123456789');
  const [threwC2, outC2] = run(() => decryptWithSlug(slug, upper));
  check('marker not 32 lowercase hex -> null', !threwC1 && outC1 === null && !threwC2 && outC2 === null);
}

// 明文含 '|'：帧解析非 3 段，按约定解密返回 null（实现头部约束 4）
{
  const slug = randomSlug();
  const [threw, out] = run(() => decryptWithSlug(slug, encryptWithSlug(slug, 'a|b|c')));
  check('plaintext containing "|" -> null (frame rule)', !threw && out === null);
}

// ---- 5. validateSlug 边界（4–60 位，[A-Za-z0-9_-]）----
check('validateSlug 3 chars -> false', validateSlug('a'.repeat(3)) === false);
check('validateSlug 4 chars -> true', validateSlug('a'.repeat(4)) === true);
check('validateSlug 5 chars -> true', validateSlug('a'.repeat(5)) === true);
check('validateSlug 60 chars -> true', validateSlug('A9'.repeat(30)) === true);
check('validateSlug 61 chars -> false', validateSlug('b'.repeat(61)) === false);
check('validateSlug contains "-" -> true', validateSlug('abcd-efgh-ijkl') === true);
check('validateSlug contains "_" -> true', validateSlug('abcd_efgh_ijkl') === true);
check('validateSlug contains "." -> false', validateSlug('abcd.efgh.ijkl') === false);
check('validateSlug non-string -> false', validateSlug(null) === false && validateSlug(123456789012) === false);

// ---- 附加：垃圾 payload / 非法 slug 全部 null 且不抛（catch 覆盖 deriveKey 全过程）----
{
  const slug = randomSlug();
  const payload = encryptWithSlug(slug, 'garbage-inputs');
  const cases = [
    () => decryptWithSlug(slug, null),
    () => decryptWithSlug(slug, undefined),
    () => decryptWithSlug(slug, 42),
    () => decryptWithSlug(slug, 'not-an-object'),
    () => decryptWithSlug(slug, {}),
    () => decryptWithSlug(slug, { salt: 'zz', iv: 'yy', ct: '!!', tag: '//' }),
    () => decryptWithSlug(slug, { salt: payload.salt, iv: payload.iv, ct: payload.ct }), // 缺 tag
    () => decryptWithSlug(slug, { salt: payload.salt, iv: payload.iv, ct: payload.ct, tag: payload.tag.slice(0, 8) + '==' }), // tag 非 16B
    () => decryptWithSlug(undefined, payload), // slug 非法 → scrypt 抛错必须被 catch
    () => decryptWithSlug(null, payload),
    () => decryptWithSlug(123, payload),
    () => decryptWithSlug({}, payload),
  ];
  let bad = 0;
  for (const fn of cases) {
    const [threw, out] = run(fn);
    if (threw || out !== null) bad += 1;
  }
  check('garbage payload / invalid slug -> null, no throw x12', bad === 0);
}

// ---- 6. slugHash / getPepper ----
{
  const s = 'HashStableSlug01';
  const h1 = slugHash(s);
  const h2 = slugHash(s);
  const okFormat = /^[0-9a-f]{64}$/.test(h1);
  check('slugHash 64-hex deterministic', okFormat && h1 === h2);
  let okPepper = false;
  try {
    const pepper = fs.readFileSync(path.join(process.env.VEIL_DATA_DIR || path.join(__dirname, '..', 'data'), '.secret'), 'utf8').trim();
    okPepper = h1 === crypto.createHash('sha256').update(s + pepper, 'utf8').digest('hex');
  } catch {
    /* .secret 读取失败按 FAIL 处理 */
  }
  check('slugHash uses data/.secret pepper', okPepper);
}
check('getPepper cached & stable across calls', getPepper() === getPepper() && /^[0-9a-f]{64}$/.test(getPepper()));

console.log('PASS: ' + passCount + ' / FAIL: ' + failCount);
process.exitCode = failCount === 0 ? 0 : 1;
