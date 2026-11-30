'use strict';
// Browser API regressions without browser dependencies or real application data.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert/strict');
const source = fs.readFileSync(path.join(__dirname, '../public/js/api.js'), 'utf8');
function storage() {
  const items = new Map();
  return { getItem: (k) => items.get(k) || null, setItem: (k, v) => items.set(k, v), removeItem: (k) => items.delete(k) };
}
async function main() {
  let now = 1000;
  let calls = 0;
  let pending;
  let response = { username: 'alice', role: 'user' };
  const redirects = [];
  const context = {
    localStorage: storage(), sessionStorage: storage(),
    Date: { now: () => now },
    document: { currentScript: null, body: null },
    window: { location: { pathname: '/dashboard', search: '', replace: (url) => redirects.push(url) } },
    fetch: async () => { calls++; return pending ? pending : { ok: true, status: 200, text: async () => JSON.stringify(response) }; },
  };
  vm.runInNewContext(source, context);
  const api = context.window.VeilAPI;
  api.setAuth('alice-token', 'user');
  await api.getMe();
  await api.getMe();
  assert.equal(calls, 1);
  console.log('PASS getMe reuses cache within 30 seconds');
  now += 30001;
  await api.getMe();
  assert.equal(calls, 2);
  console.log('PASS getMe refreshes expired cache');
  api.clearAuth();
  api.setAuth('bob-token', 'admin');
  response = { username: 'bob', role: 'admin' };
  assert.equal((await api.getMe()).username, 'bob');
  console.log('PASS account switch invalidates cached identity');
  context.localStorage.setItem('veil.token', 'other-tab-token');
  response = { username: 'other-tab', role: 'user' };
  assert.equal((await api.getMe()).username, 'other-tab');
  console.log('PASS external token changes invalidate cached identity');
  let finish;
  pending = new Promise((resolve) => { finish = resolve; });
  const oldMe = api.getMe(true);
  api.setAuth('carol-token', 'user');
  finish({ ok: true, status: 200, text: async () => JSON.stringify({ username: 'bob', role: 'admin' }) });
  await oldMe;
  pending = null;
  response = { username: 'carol', role: 'user' };
  assert.equal((await api.getMe()).username, 'carol');
  console.log('PASS stale success does not repopulate another account cache');
  pending = new Promise((resolve) => { finish = resolve; });
  const stale = api.apiGet('/api/auth/me');
  api.setAuth('dave-token', 'user');
  finish({ ok: false, status: 401, text: async () => '{"error":"unauthorized"}' });
  await assert.rejects(stale);
  assert.equal(api.getToken(), 'dave-token');
  assert.equal(redirects.length, 0);
  console.log('PASS stale 401 preserves newer login and does not redirect');
  pending = Promise.resolve({ ok: false, status: 401, text: async () => '{"error":"unauthorized"}' });
  await assert.rejects(api.apiGet('/api/auth/me'));
  assert.equal(api.getToken(), '');
  assert.equal(redirects.length, 1);
  console.log('PASS current-session 401 still clears credentials and redirects');

  // 沙箱里没有 Date 构造器 / canvas：仍然只用静态字段算出指纹（不能抛错）
  assert.match(api.deviceFingerprint(), /^[0-9a-f]{16}$/);
  console.log('PASS device fingerprint works without Date/canvas primitives');

  // 有 Date 与最小 document 时：指纹是 16 位 hex、稳定，并注入到每个请求的 X-Veil-FP
  let captured = null;
  const ctx2 = {
    localStorage: storage(), sessionStorage: storage(),
    Date: Date,
    document: { currentScript: null, body: null, createElement: () => ({ getContext: () => null }) },
    window: { location: { pathname: '/', search: '', replace: () => {} } },
    fetch: async (url, init) => {
      captured = init;
      return { ok: true, status: 200, text: async () => '{}' };
    },
  };
  vm.runInNewContext(source, ctx2);
  const api2 = ctx2.window.VeilAPI;
  const fp = api2.deviceFingerprint();
  assert.match(fp, /^[0-9a-f]{16}$/);
  assert.equal(api2.deviceFingerprint(), fp);
  await api2.apiGet('/api/health');
  assert.equal(captured.headers['X-Veil-FP'], fp);
  console.log('PASS requests carry stable X-Veil-FP header');
}
main().catch((err) => { console.error('FAIL', err); process.exitCode = 1; });
