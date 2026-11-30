// VeilRelay · lib/ratelimit.js —— 进程内滑动窗口限流（零 npm 依赖）。
//
// 用法：
//   const rl = require('./ratelimit');
//   const limiter = rl.create({ name: 'login', limit: 10, windowMs: 60000 });
//   const r = limiter.hit(ipHash);          // {ok, remaining, retryAfterSec, resetAt, used, limit}
//   const w = limiter.hit(ipHash, 1234);    // 加权（TPM 用：令牌数作为权重）
//
// 语义：
//   * 计数与拒绝【都】计入窗口（防「被拒绝的请求不消耗额度」被打成无限重试）；
//     与旧实现一致，但额外提供 peek() 用于在不计数的情况下读当前用量（响应头）。
//   * retryAfterSec 为「窗口内最早一条记录过期所需秒数」向上取整，最小 1。
//   * sweep() 清理过期条目；create 出来的实例都注册到全局表，startSweeper() 统一周期清理。
//   * 定时器 unref()：绝不阻止进程退出。
'use strict';

const DEFAULT_MAX_KEYS = 50000;

const registry = new Set();
let sweeperTimer = null;

class SlidingWindow {
  constructor(opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    this.name = typeof o.name === 'string' ? o.name : 'anon';
    this.limit = Number.isFinite(o.limit) && o.limit > 0 ? Math.floor(o.limit) : 0;
    this.windowMs = Number.isFinite(o.windowMs) && o.windowMs > 0 ? Math.floor(o.windowMs) : 60000;
    this.maxKeys = Number.isFinite(o.maxKeys) && o.maxKeys > 0 ? Math.floor(o.maxKeys) : DEFAULT_MAX_KEYS;
    // key -> [{ts, w}]（按 ts 升序）
    this.buckets = new Map();
  }

  // 内部：取出窗口内的条目（就地修剪）
  _live(key, now) {
    const arr = this.buckets.get(key);
    if (!arr || arr.length === 0) return null;
    const cutoff = now - this.windowMs;
    let drop = 0;
    while (drop < arr.length && arr[drop].ts <= cutoff) drop += 1;
    if (drop > 0) arr.splice(0, drop);
    if (arr.length === 0) {
      this.buckets.delete(key);
      return null;
    }
    return arr;
  }

  _used(arr) {
    if (!arr) return 0;
    let sum = 0;
    for (const e of arr) sum += e.w;
    return sum;
  }

  // 不计数读取当前用量
  peek(key) {
    const now = Date.now();
    const arr = this._live(String(key), now);
    const used = this._used(arr);
    return { used, limit: this.limit, remaining: Math.max(0, this.limit - used) };
  }

  // 计数一次（weight 为本次消耗额度，默认 1）
  hit(key, weight) {
    const k = String(key);
    const now = Date.now();
    const w = Number.isFinite(weight) && weight > 0 ? weight : 1;
    if (this.limit <= 0) {
      return { ok: true, used: 0, limit: 0, remaining: 0, retryAfterSec: 0, resetAt: now + this.windowMs };
    }
    let arr = this._live(k, now);
    const usedBefore = this._used(arr);
    const ok = usedBefore + w <= this.limit;
    if (!arr) {
      if (this.buckets.size >= this.maxKeys) this.sweep(now);
      arr = [];
      this.buckets.set(k, arr);
    }
    arr.push({ ts: now, w });
    const oldest = arr[0];
    const resetAt = oldest.ts + this.windowMs;
    return {
      ok,
      used: usedBefore + w,
      limit: this.limit,
      remaining: Math.max(0, this.limit - (usedBefore + w)),
      retryAfterSec: ok ? 0 : Math.max(1, Math.ceil((resetAt - now) / 1000)),
      resetAt,
    };
  }

  // 直接删除某 key 的窗口（Key 删除、解封等）
  reset(key) {
    this.buckets.delete(String(key));
  }

  // 清理全部过期条目，返回删除的 key 数
  sweep(nowArg) {
    const now = Number.isFinite(nowArg) ? nowArg : Date.now();
    let removed = 0;
    for (const k of this.buckets.keys()) {
      // _live 一次 splice 删除过期前缀；逐条 shift 会反复搬移整个数组。
      if (!this._live(k, now)) removed += 1;
    }
    return removed;
  }

  get size() {
    return this.buckets.size;
  }
}

function create(opts) {
  const w = new SlidingWindow(opts);
  registry.add(w);
  return w;
}

// 清理全部实例（周期任务调用）
function sweepAll() {
  let total = 0;
  for (const w of registry) total += w.sweep();
  return total;
}

// 签名: startSweeper(intervalMs?: number): void —— 幂等；定时器 unref()
function startSweeper(intervalMs) {
  if (sweeperTimer !== null) return;
  const ms = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 120000;
  sweeperTimer = setInterval(() => {
    try {
      sweepAll();
    } catch {
      /* 清理失败不影响主流程 */
    }
  }, ms);
  if (typeof sweeperTimer.unref === 'function') sweeperTimer.unref();
}

function stopSweeper() {
  if (sweeperTimer !== null) {
    clearInterval(sweeperTimer);
    sweeperTimer = null;
  }
}

module.exports = { SlidingWindow, create, sweepAll, startSweeper, stopSweeper, registry };
