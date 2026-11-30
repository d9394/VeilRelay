'use strict';
const N = 200000;
function oldEsc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
const R = /[&<>"']/g;
const M = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function newEsc(s) {
  return String(s == null ? '' : s).replace(R, (c) => M[c]);
}
const plain = 'sk-abc123 demo key 1000 tokens 88.5%';
const html = '<div class="a">a & b < c > d "e" \'f\'</div>';
for (const [n, f] of [['oldEsc', oldEsc], ['newEsc', newEsc]]) {
  let t = process.hrtime.bigint();
  for (let i = 0; i < N; i++) f(plain);
  const d = Number(process.hrtime.bigint() - t) / 1e6;
  t = process.hrtime.bigint();
  for (let i = 0; i < N; i++) f(html);
  const d2 = Number(process.hrtime.bigint() - t) / 1e6;
  console.log(n, 'plain', d.toFixed(0) + 'ms', 'html', d2.toFixed(0) + 'ms');
}
const nf = new Intl.NumberFormat('en-US');
const vals = [0, -0, 1.5, -1.5, 1234, 1234567.89, -987654321, 1e21, Number.MAX_SAFE_INTEGER, 0.4, -0.4, -1234567];
for (const v of vals) {
  const a = Math.round(v).toLocaleString('en-US');
  const b = nf.format(Math.round(v));
  if (a !== b) console.log('MISMATCH', v, JSON.stringify(a), JSON.stringify(b));
}
let t = process.hrtime.bigint();
for (let i = 0; i < N; i++) Math.round(1234567).toLocaleString('en-US');
console.log('toLocale', (Number(process.hrtime.bigint() - t) / 1e6).toFixed(0) + 'ms');
t = process.hrtime.bigint();
for (let i = 0; i < N; i++) nf.format(1234567);
console.log('cached Intl', (Number(process.hrtime.bigint() - t) / 1e6).toFixed(0) + 'ms');