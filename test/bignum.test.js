// VeilRelay · test/bignum.test.js —— 九位分块大数加法单元测试（零依赖）。
// 覆盖：规范化 / 进位 / 超长数字 / 边界 / 小数金额 / 比较 / 与 BigInt 交叉验证。
'use strict';

const H = require('./helpers');
const big = require('../lib/bignum');

function check(name, ok, detail) {
  H.check(name, ok, detail);
}

// 仅测试用：用 BigInt 做独立参照（生产代码绝不使用 BigInt）
function refAdd(a, b) {
  return (BigInt(a) + BigInt(b)).toString();
}

function refAddDec(a, b) {
  const scale = 9;
  const toUnits = (v) => {
    const s = String(v);
    const dot = s.indexOf('.');
    const int = dot === -1 ? s : s.slice(0, dot);
    const frac = dot === -1 ? '' : s.slice(dot + 1);
    return BigInt(int + frac.padEnd(scale, '0').slice(0, scale));
  };
  const units = toUnits(a) + toUnits(b);
  const text = units.toString().padStart(scale + 1, '0');
  const int = text.slice(0, text.length - scale).replace(/^0+(?=\d)/, '');
  const frac = text.slice(text.length - scale).replace(/0+$/, '');
  return frac === '' ? int : int + '.' + frac;
}

async function main() {
  // ---------- 1. 规范化 ----------
  check('空串归零', big.normalizeInt('') === '0');
  check('负数归零', big.normalizeInt(-5) === '0');
  check('小数截断', big.normalizeInt(12.9) === '12');
  check('去前导零', big.normalizeInt('000123') === '123');
  check('字符串小数取整', big.normalizeInt('42.99') === '42');
  check('非法文本归零', big.normalizeInt('abc') === '0');
  check('科学计数法展开', big.normalizeInt('1e+21') === '1' + '0'.repeat(21));

  // ---------- 2. 基本加法 ----------
  check('0+0=0', big.addInt('0', '0') === '0');
  check('1+1=2', big.addInt('1', '1') === '2');
  check('999999999+1 进位', big.addInt('999999999', '1') === '1000000000');
  check('块边界 1e9-1 + 1', big.addInt('999999999999999999', '1') === '1000000000000000000');
  check('超过 2^53 仍精确', big.addInt('9007199254740993', '1') === '9007199254740994');
  check('多块进位', big.addInt('999999999999999999999999999999', '1') === '1000000000000000000000000000000');
  check('不同长度相加', big.addInt('12345678901234567890', '987654321') === '12345678902222222211');
  check('addIntAll 累加', big.addIntAll(['1', '2', '3', '4']) === '10');

  // ---------- 3. 随机交叉验证（BigInt 仅作测试参照） ----------
  let randomOk = true;
  let randomDetail = '';
  for (let i = 0; i < 300; i++) {
    const digitsA = 1 + Math.floor(Math.random() * 40);
    const digitsB = 1 + Math.floor(Math.random() * 40);
    const a = String(1 + Math.floor(Math.random() * 9)) + Array.from({ length: digitsA - 1 }, () => String(Math.floor(Math.random() * 10))).join('');
    const b = String(1 + Math.floor(Math.random() * 9)) + Array.from({ length: digitsB - 1 }, () => String(Math.floor(Math.random() * 10))).join('');
    const got = big.addInt(a, b);
    const want = refAdd(a, b);
    if (got !== want) {
      randomOk = false;
      randomDetail = a + ' + ' + b + ' = ' + got + ' (want ' + want + ')';
      break;
    }
  }
  check('300 组随机大数与 BigInt 参照一致', randomOk, randomDetail);

  // ---------- 4. 比较 ----------
  check('cmpInt 小于', big.cmpInt('12', '123') === -1);
  check('cmpInt 大于', big.cmpInt('9007199254740993', '9007199254740992') === 1);
  check('cmpInt 相等（去前导零）', big.cmpInt('0009', '9') === 0);
  check('isZeroInt', big.isZeroInt('000') === true && big.isZeroInt('1') === false);

  // ---------- 5. 金额小数 ----------
  check('金额 0.01+0.02', big.addDecimal('0.01', '0.02') === '0.03');
  check('金额整数+小数', big.addDecimal('40', '0.0000015') === '40.0000015');
  check('金额跨整数进位', big.addDecimal('0.999999999', '0.000000001') === '1');
  check('金额 9 位截断', big.normalizeDecimal('0.1234567891234') === '0.123456789');
  check('科学计数法小金额（6e-8）', big.normalizeDecimal(6e-8) === '0.00000006');
  check('科学计数法小金额累计', big.addDecimal(6e-8, 4e-8) === '0.0000001');
  check('金额末尾零清理', big.addDecimal('1.500', '2.500') === '4');
  check('金额大数累计', big.addDecimal('9007199254740993.5', '0.5') === '9007199254740994');
  check('cmpDecimal', big.cmpDecimal('1.000000001', '1') === 1 && big.cmpDecimal('2.5', '2.50') === 0);

  let decOk = true;
  let decDetail = '';
  for (let i = 0; i < 200; i++) {
    const a = (Math.random() * 1000).toFixed(1 + Math.floor(Math.random() * 8));
    const b = (Math.random() * 1000).toFixed(1 + Math.floor(Math.random() * 8));
    const got = big.addDecimal(a, b);
    const want = refAddDec(a, b);
    if (got !== want) {
      decOk = false;
      decDetail = a + ' + ' + b + ' = ' + got + ' (want ' + want + ')';
      break;
    }
  }
  check('200 组随机金额与定点参照一致', decOk, decDetail);

  // ---------- 6. 展示转换 ----------
  check('toNumber 正常', big.toNumber('123.456') === 123.456);
  check('toNumber 非法安全', big.toNumber('x') === 0);

  H.summary('bignum');
}

main().catch((err) => {
  console.error('FATAL', err && (err.stack || err.message));
  process.exit(1);
});