// 仅供本地验证使用：对比两次 UI 抓取（DOM 归一化后逐字比对 + 截图像素容差比对）。
// 用法：node scratch/ui-verify.js --a scratch/ui-run5 --b scratch/ui-run7
'use strict';

const fs = require('fs');
const path = require('path');
const { diff } = require('./png-diff');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

const A = path.resolve(arg('a', 'scratch/ui-run5'));
const B = path.resolve(arg('b', 'scratch/ui-run7'));
// 允许的像素差比例（光标闪烁、滚动条、服务端运行时长/内存等实时指标）
const TOLERANCE = Number(arg('tolerance', '0.005'));
// admin 页包含运行时长/内存/存储占用等实时指标，只比对 DOM，不比对截图
const SKIP_PNG = new Set(['admin-1440.png', 'admin-390.png']);

// 归一化：只抹掉「每次抓取必然不同」的服务端实时指标与相对时间文案。
function normalize(html) {
  return String(html)
    .replace(/运行 \d+ (?:秒|分钟|小时|天)(?: \d+ (?:分|小时|秒))?/g, '运行 T')
    .replace(/>\d+ (?:秒|分钟|小时|天)(?: \d+ (?:分|小时|秒))?</g, '>T<')
    .replace(/(存储占用) [\d.]+ (?:B|KB|MB|GB)/g, '$1 N')
    .replace(/(内存占用) [\d.]+ (?:B|KB|MB|GB)（堆 [\d.]+ (?:B|KB|MB|GB)）/g, '$1 N')
    .replace(/>[\d.]+ (?:B|KB|MB|GB|TB)(?:（堆 [\d.]+ (?:B|KB|MB|GB)）)?</g, '>S<')
    .replace(/(更新于) \d\d:\d\d:\d\d/g, '$1 T')
    .replace(/(<dt>最近一次<\/dt><dd>)[^<]*(<\/dd>)/g, '$1T$2')
    // 页面按当前 origin 现算展示地址（不写死主机/端口）；两次抓取端口不同属预期
    .replace(/https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+/g, 'http://HOST')
    .replace(/\d+ (?:秒|分钟|小时|天|个月)前/g, 'R前');
}

function firstDiff(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  return i;
}

let failures = 0;
const rows = [];
const names = fs.readdirSync(A).filter((f) => f !== 'console.log').sort();

for (const name of names) {
  const pa = path.join(A, name);
  const pb = path.join(B, name);
  if (!fs.existsSync(pb)) {
    failures += 1;
    rows.push([name, 'MISSING', '-']);
    continue;
  }
  if (name.endsWith('.html')) {
    const na = normalize(fs.readFileSync(pa, 'utf8'));
    const nb = normalize(fs.readFileSync(pb, 'utf8'));
    if (na === nb) {
      rows.push([name, 'identical', na.length + ' chars']);
    } else {
      failures += 1;
      const at = firstDiff(na, nb);
      rows.push([name, 'DIFF', '@' + at + ' A=' + JSON.stringify(na.slice(at, at + 60)) + ' B=' + JSON.stringify(nb.slice(at, at + 60))]);
    }
  } else if (name.endsWith('.png')) {
    if (SKIP_PNG.has(name)) {
      rows.push([name, 'skipped (live metrics)', '-']);
      continue;
    }
    const r = diff(fs.readFileSync(pa), fs.readFileSync(pb));
    if (r.size) {
      failures += 1;
      rows.push([name, 'SIZE MISMATCH', r.a + ' vs ' + r.b]);
    } else if (r.ratio <= TOLERANCE) {
      rows.push([name, r.same ? 'identical' : 'within tolerance', 'diff=' + (r.ratio * 100).toFixed(3) + '%']);
    } else {
      failures += 1;
      rows.push([name, 'PIXEL DIFF', (r.ratio * 100).toFixed(3) + '% bbox=' + JSON.stringify(r.bbox)]);
    }
  }
}

for (const [name, status, detail] of rows) {
  console.log(String(name).padEnd(24) + String(status).padEnd(24) + detail);
}
console.log('\n' + (failures ? 'FAIL: ' + failures + ' 项不一致' : 'OK: 所有抓取一致（容差 ' + TOLERANCE * 100 + '%）'));
process.exitCode = failures ? 1 : 0;