'use strict';
const assert = require('assert/strict');
const { SlidingWindow } = require('../lib/ratelimit');
const originalNow = Date.now;
let now = 1000;
Date.now = () => now;
try {
  const limiter = new SlidingWindow({ limit: 3, windowMs: 100 });
  assert.equal(limiter.hit('a', 2).ok, true);
  now = 1050;
  assert.equal(limiter.hit('a', 2).ok, false);
  assert.equal(limiter.peek('a').used, 4);
  console.log('PASS rejected weighted requests remain in the window');
  now = 1100;
  assert.equal(limiter.sweep(now), 0);
  assert.equal(limiter.peek('a').used, 2);
  assert.equal(limiter.hit('a').ok, true);
  console.log('PASS sweep removes only expired prefix at exact cutoff');
  now = 1200;
  assert.equal(limiter.sweep(now), 1);
  assert.equal(limiter.size, 0);
  assert.equal(limiter.peek('a').used, 0);
  console.log('PASS sweep deletes empty buckets and reports count');
  limiter.buckets.set('bulk', Array.from({ length: 100000 }, () => ({ ts: 1000, w: 1 })));
  limiter.buckets.set('live', [{ ts: 1200, w: 1 }]);
  assert.equal(limiter.sweep(now), 1);
  assert.equal(limiter.size, 1);
  assert.equal(limiter.peek('live').used, 1);
  console.log('PASS bulk expiry preserves other live buckets');
} catch (err) {
  console.error('FAIL', err);
  process.exitCode = 1;
} finally {
  Date.now = originalNow;
}
