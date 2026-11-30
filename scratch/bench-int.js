'use strict';
const N = 300000;

function viaLocale(v) {
  return Math.round(v).toLocaleString('en-US');
}

const GROUP_RE = /\B(?=(\d{3})+(?!\d))/g;
function viaRegex(v) {
  const n = Math.round(v);
  // 1e21 起 Number#toLocaleString 会展开所有位数，这里回退保证输出一致
  if (!isFinite(n)) return '—';
  if (Math.abs(n) >= 1e21) return n.toLocaleString('en-US');
  return String(n).replace(GROUP_RE, ',');
}

const nf = new Intl.NumberFormat('en-US');
function viaCachedIntl(v) {
  return nf.format(Math.round(v));
}

const nums = [0, -0, 1, 12, 123, 1234, 12345, 123456, 1234567, 12345678, -1234567, -1, 999999999, 1000000000, 1e15, 1e21, -0.4];
for (const [name, f] of [['locale', viaLocale], ['regex', viaRegex], ['cachedIntl', viaCachedIntl]]) {
  for (const v of nums) {
    const a = viaLocale(v);
    const b = f(v);
    if (a !== b) console.log('MISMATCH', name, v, JSON.stringify(a), JSON.stringify(b));
  }
}

for (const [name, f] of [['locale', viaLocale], ['regex', viaRegex], ['cachedIntl', viaCachedIntl]]) {
  for (let i = 0; i < 20000; i++) f(1234567);
  const t = process.hrtime.bigint();
  let sink = 0;
  for (let i = 0; i < N; i++) sink += f(i % 100000).length;
  const ms = Number(process.hrtime.bigint() - t) / 1e6;
  console.log(name, ms.toFixed(0) + 'ms', 'per-call ' + (ms * 1000 / N).toFixed(2) + 'µs', 'sink', sink);
}