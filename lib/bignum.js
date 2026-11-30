// VeilRelay · lib/bignum.js —— 十进制大数运算（零依赖，无 BigInt）。
//
// 为什么需要它：
//   token 用量、请求数、花费这些只增不减、理论上可以永久累计的数字，一旦用 JS 的
//   Number 保存就会在 2^53 之后悄悄丢精度。本模块把它们统一表示为十进制字符串，
//   并用「小学竖式加法」逐位相加：**每 9 个数字切成一块**（10^9 进制），
//   块内用普通整数相加，块间只传递进位，因此无论累计多久都不会溢出。
//
// 导出：
//   normalizeInt(v)      -> 非负整数字符串（非法/负数/小数一律按 0 或截断处理）
//   addInt(a, b)         -> 九位分块竖式加法结果
//   addIntAll(list)      -> 逐个相加
//   cmpInt(a, b)         -> -1 | 0 | 1
//   isZeroInt(v)         -> boolean
//   normalizeDecimal(v)  -> 非负十进制字符串（最多 9 位小数，去掉多余的 0）
//   addDecimal(a, b)     -> 按位对齐后的竖式加法（整数部分同样九位分块）
//   cmpDecimal(a, b)     -> -1 | 0 | 1
//   toNumber(v)          -> 仅供界面/兼容旧接口展示，超出 2^53 会损失精度
//
// 约定：
//   * 输入输出都不带正负号（所有调用点都是「只增」计数）；
//   * 小数最多保留 9 位（金额按 1e-9 精度累计，展示时再转 Number）；
//   * 不做乘法/除法：请求级的 token 数很小，只有累计值需要大数相加。
'use strict';

const CHUNK_DIGITS = 9;               // 九个数字为一块
const CHUNK_BASE = 1000000000;        // 10^9
const MAX_FRACTION_DIGITS = 9;        // 金额累计精度：1e-9
const INT_RE = /^\+?\d+$/;
const DEC_RE = /^\+?(\d+)(?:\.(\d*))?$/;
const EXP_RE = /^\+?(\d+)(?:\.(\d+))?e([+-]?\d+)$/i;
// 热路径判定：统计/计数传入的值绝大多数已经是规范串，直接返回可省掉正则替换与切片。
const CANON_INT_RE = /^(?:0|[1-9]\d*)$/;
const SMALL_INT_RE = /^(?:0|[1-9]\d{0,14})$/; // ≤15 位：两数相加仍在 2^53 内，Number 精确
// 金额快速路径：整数部分 ≤6 位，放大 1e9 后相加仍 < 2^53（约 2e15）。
const CANON_DEC_RE = /^(?:0|[1-9]\d{0,5})(?:\.\d{1,9})?$/;
const DEC_SCALE = 1000000000;

// 把 "1e+21" / "6e-8" 这类科学计数法展开成纯数字串（Number#toString 对小/大数会这样输出）
function expandExponential(text) {
  const m = EXP_RE.exec(text);
  if (!m) return null;
  const intPart = m[1];
  const fracPart = m[2] || '';
  const exp = parseInt(m[3], 10);
  if (!Number.isInteger(exp) || exp > 1000 || exp < -1000) return null;
  const digits = intPart + fracPart;
  const pointAt = intPart.length + exp;
  if (pointAt >= digits.length) return digits + '0'.repeat(pointAt - digits.length);
  // 负指数：小数点落在最左侧之外，需要补 0（例如 6e-8 → 0.00000006）
  if (pointAt <= 0) return '0.' + '0'.repeat(-pointAt) + digits;
  return digits.slice(0, pointAt) + '.' + digits.slice(pointAt);
}

function trimLeadingZeros(text) {
  const s = String(text).replace(/^0+(?=\d)/, '');
  return s === '' ? '0' : s;
}

// 签名: normalizeInt(v) -> string —— 非负整数的规范十进制串
function normalizeInt(value) {
  if (typeof value === 'string') {
    let s = value.trim();
    if (s === '') return '0';
    if (CANON_INT_RE.test(s)) return s; // 已是规范串（最常见）
    if (!INT_RE.test(s)) {
      const expanded = expandExponential(s);
      if (expanded !== null) s = expanded;
      else {
        const n = Number(s);
        if (!Number.isFinite(n) || n <= 0) return '0';
        return normalizeInt(Math.floor(n));
      }
    }
    s = s.replace(/^\+/, '');
    if (s.indexOf('.') !== -1) s = s.slice(0, s.indexOf('.'));
    return trimLeadingZeros(s);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return '0';
    return normalizeInt(Math.floor(value).toString());
  }
  return '0';
}

// 非负十进制小数 → 规范串（最多 9 位小数，去掉末尾 0；0 统一为 "0"）
function normalizeDecimal(value) {
  let s;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return '0';
    s = String(value);
  } else if (typeof value === 'string') {
    s = value.trim();
    if (s === '') return '0';
  } else {
    return '0';
  }
  if (s.indexOf('e') !== -1 || s.indexOf('E') !== -1) {
    const expanded = expandExponential(s);
    if (expanded === null) return '0';
    s = expanded;
  }
  const m = DEC_RE.exec(s);
  if (!m) {
    // 兼容 "12abc" 之类：取前缀数字，实在没有就是 0
    const lead = /^\+?(\d+)/.exec(s);
    return lead ? trimLeadingZeros(lead[1]) : '0';
  }
  let intPart = trimLeadingZeros(m[1]);
  let fracPart = (m[2] || '').replace(/0+$/, '');
  if (fracPart.length > MAX_FRACTION_DIGITS) {
    fracPart = fracPart.slice(0, MAX_FRACTION_DIGITS).replace(/0+$/, '');
  }
  return fracPart === '' ? intPart : intPart + '.' + fracPart;
}

// 把整数字符串按「从右往左每 9 位」切块，低位在前
function toChunks(intText) {
  const s = normalizeInt(intText);
  const out = [];
  for (let end = s.length; end > 0; end -= CHUNK_DIGITS) {
    const start = Math.max(0, end - CHUNK_DIGITS);
    out.push(Number(s.slice(start, end)));
  }
  return out.length ? out : [0];
}

function chunksToInt(chunks) {
  let last = chunks.length - 1;
  while (last > 0 && chunks[last] === 0) last -= 1;
  let out = String(chunks[last]);
  for (let i = last - 1; i >= 0; i--) out += String(chunks[i]).padStart(CHUNK_DIGITS, '0');
  return trimLeadingZeros(out);
}

// 签名: addInt(a, b) -> string —— 九位一块的小学竖式加法
function addInt(a, b) {
  // 热路径：两边都是 ≤15 位规范整数串时，Number 加法在 2^53 内与竖式加法完全等价
  if (typeof a === 'string' && typeof b === 'string' && SMALL_INT_RE.test(a) && SMALL_INT_RE.test(b)) {
    return String(Number(a) + Number(b));
  }
  const left = toChunks(a);
  const right = toChunks(b);
  const len = Math.max(left.length, right.length);
  const out = new Array(len);
  let carry = 0;
  for (let i = 0; i < len; i++) {
    const sum = (left[i] || 0) + (right[i] || 0) + carry; // 每块 < 2e9，普通 Number 足够精确
    out[i] = sum % CHUNK_BASE;
    carry = Math.floor(sum / CHUNK_BASE);
  }
  if (carry > 0) out.push(carry);
  return chunksToInt(out);
}

function addIntAll(list) {
  if (!Array.isArray(list)) return '0';
  let acc = '0';
  for (const item of list) acc = addInt(acc, item);
  return acc;
}

function cmpInt(a, b) {
  const x = normalizeInt(a);
  const y = normalizeInt(b);
  if (x.length !== y.length) return x.length < y.length ? -1 : 1;
  if (x === y) return 0;
  return x < y ? -1 : 1;
}

function isZeroInt(value) {
  return normalizeInt(value) === '0';
}

function splitDecimal(value) {
  const s = normalizeDecimal(value);
  const dot = s.indexOf('.');
  if (dot === -1) return { int: s, frac: '' };
  return { int: s.slice(0, dot) || '0', frac: s.slice(dot + 1) };
}

// 按指定小数位数把十进制串变成整数串：12.3 / 2 位 → "1230"
function scaleToInt(intPart, fracPart, scale) {
  const padded = (fracPart || '').padEnd(scale, '0').slice(0, scale);
  return normalizeInt(intPart + padded);
}

// 规范十进制串 → 按 1e-9 放大后的整数（整数部分 ≤6 位，和 < 2^53，全程精确）
function decimalToScaled(text) {
  const dot = text.indexOf('.');
  if (dot === -1) return Number(text) * DEC_SCALE;
  return Number(text.slice(0, dot)) * DEC_SCALE + Number(text.slice(dot + 1).padEnd(9, '0'));
}

function scaledToDecimal(scaled) {
  const intPart = Math.floor(scaled / DEC_SCALE);
  const fracPart = String(scaled - intPart * DEC_SCALE).padStart(9, '0').replace(/0+$/, '');
  return fracPart === '' ? String(intPart) : intPart + '.' + fracPart;
}

// 签名: addDecimal(a, b) -> string —— 小数位对齐后，整数部分按九位一块相加
function addDecimal(a, b) {
  // 热路径：常规金额（整数 ≤6 位、小数 ≤9 位）走定标整数加法，避免逐段归一化
  if (typeof a === 'string' && typeof b === 'string' && CANON_DEC_RE.test(a) && CANON_DEC_RE.test(b)) {
    return scaledToDecimal(decimalToScaled(a) + decimalToScaled(b));
  }
  const left = splitDecimal(a);
  const right = splitDecimal(b);
  const scale = Math.max(left.frac.length, right.frac.length);
  if (scale === 0) return addInt(left.int, right.int);
  const sum = addInt(scaleToInt(left.int, left.frac, scale), scaleToInt(right.int, right.frac, scale));
  const padded = sum.padStart(scale + 1, '0');
  const intOut = trimLeadingZeros(padded.slice(0, padded.length - scale));
  const fracOut = padded.slice(padded.length - scale).replace(/0+$/, '');
  return fracOut === '' ? intOut : intOut + '.' + fracOut;
}

function cmpDecimal(a, b) {
  const left = splitDecimal(a);
  const right = splitDecimal(b);
  const scale = Math.max(left.frac.length, right.frac.length);
  return cmpInt(scaleToInt(left.int, left.frac, scale), scaleToInt(right.int, right.frac, scale));
}

// 仅供展示/兼容旧接口：超过 2^53 会丢精度，持久化永远用字符串
function toNumber(value) {
  const n = Number(normalizeDecimal(value));
  return Number.isFinite(n) ? n : 0;
}

module.exports = {
  CHUNK_DIGITS,
  CHUNK_BASE,
  MAX_FRACTION_DIGITS,
  normalizeInt,
  normalizeDecimal,
  addInt,
  addIntAll,
  cmpInt,
  isZeroInt,
  addDecimal,
  cmpDecimal,
  toNumber,
};