// 校验 countUp：实时刷新时从上次的值接着滚，而不是每次从 0 重播。
import fs from 'node:fs';
import vm from 'node:vm';

const src = fs.readFileSync('public/js/ui.js', 'utf8');
let now = 1000;
let raf = null;

const win = {
  matchMedia: () => ({ matches: false }),
  requestAnimationFrame: (fn) => { raf = fn; return 1; },
  performance: { now: () => now },
  setInterval: () => 0,
  clearInterval: () => {},
  setTimeout: () => 0,
  clearTimeout: () => {},
};
const doc = {
  createElement: () => ({ style: {}, setAttribute() {}, appendChild() {}, addEventListener() {}, classList: { add() {}, remove() {} }, focus() {} }),
  createTextNode: () => ({}),
  body: { appendChild() {}, removeChild() {} },
  addEventListener() {},
  removeEventListener() {},
  querySelector: () => null,
  querySelectorAll: () => [],
  execCommand: () => true,
};

const ctx = vm.createContext({ window: win, document: doc, performance: win.performance, requestAnimationFrame: win.requestAnimationFrame, console });
vm.runInContext(src, ctx);

const U = win.VeilUI;
if (!U || typeof U.countUp !== 'function') {
  console.error('FAIL countUp 未导出');
  process.exit(1);
}

const node = { textContent: '' };
// 第一次：从 0 滚到 1000（首屏动画），直接把帧跑到结束
U.countUp(node, 1000, { duration: 700 });
now += 700;
raf && raf(now);
const first = node.textContent;

function parseNum(text) {
  const s = String(text).trim();
  const m = /^([0-9.]+)\s*([KMB]?)$/.exec(s);
  if (!m) return NaN;
  const mul = m[2] === 'K' ? 1e3 : m[2] === 'M' ? 1e6 : m[2] === 'B' ? 1e9 : 1;
  return Number(m[1]) * mul;
}

// 第二次：目标 2000，中途取一帧看它是从 1000 起还是从 0 起
U.countUp(node, 2000, { duration: 700 });
const startAt = now;
now = startAt + 350; // 一半时长
raf && raf(now);
const mid = parseNum(node.textContent);

// 第三次：目标不变（2000），应当直接写最终值、不重播
now = startAt + 700;
raf && raf(now);
const done = String(node.textContent);
U.countUp(node, 2000, { duration: 700 });
const sameTarget = String(node.textContent);

const ok = {
  firstFromZero: first !== '' && first !== '0',
  continuous: mid > 1000,
  sameNoFlash: sameTarget === done,
};
console.log(JSON.stringify({ first, mid, done, sameTarget, ...ok }, null, 2));
const pass = ok.continuous && ok.sameNoFlash;
console.log(pass ? 'PASS 数字滚动连续、同值不重播' : 'FAIL 仍然从 0 重播或同值闪烁');
process.exitCode = pass ? 0 : 1;