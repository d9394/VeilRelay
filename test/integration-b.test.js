'use strict';
/* test/integration-b.test.js — 集成验收 B（会话 17）：清理三级 / 永久 Key / 并发落盘 / register.html 断言 */
const fs = require('fs');
const path = require('path');
// 安全护栏：未显式指定临时数据目录时，绝不碰仓库里的真实 data/
{
  const o0 = require('os');
  const real = path.resolve(__dirname, '..', 'data');
  if (!process.env.VEIL_DATA_DIR || path.resolve(process.env.VEIL_DATA_DIR) === real) {
    process.env.VEIL_DATA_DIR = path.join(o0.tmpdir(), 'veilrelay-itg-b-' + process.pid + '-' + Date.now());
  }
}
const store = require('../lib/store');
const cryptoUtil = require('../lib/crypto-util');
const keyManager = require('../lib/key-manager');
const auth = require('../lib/auth');
const stats = require('../lib/stats');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.VEIL_DATA_DIR || path.join(ROOT, 'data');
let pass = 0, fail = 0;
const usageLedger = { in: 0, out: 0, cache: 0 };
function check(name, ok, detail) {
  if (ok) { pass++; console.log('PASS ' + name + (detail !== undefined ? ' (' + detail + ')' : '')); }
  else { fail++; console.log('FAIL ' + name + (detail !== undefined ? ' (' + detail + ')' : '')); }
}
function wipe(...names) { for (const n of names) { try { store.removeSync(n); } catch {} } }
function slugFor(n, tag) { return ('itb' + tag + n + 'abcdefghjkmnpqrstuvwxyz234567').slice(0, 12 + (n % 20)); }
function makeUser(id, role, lastProxyAt) {
  return { id, username: 'u_' + id, passwordHash: 'x:y', role, tokens: [{ token: 'a'.repeat(64), scopes: ['keys:read'], createdAt: Date.now(), expiresAt: Date.now() + 86400e3 }], lastProxyAt, createdAt: Date.now() };
}
function makeKeyRecord(user, slug, opts) {
  const o = opts || {};
  return {
    id: 'key-' + user.id + '-' + (o.tag || 'x'), userId: user.id, username: user.username,
    slugHash: cryptoUtil.slugHash(slug),
    encKey: cryptoUtil.encryptWithSlug(slug, 'sk-' + user.id),
    encBaseUrl: cryptoUtil.encryptWithSlug(slug, 'https://1.2.3.4/v1'),
    protocolFormat: 'openai',
    expiresAt: o.expiresAt === undefined ? null : o.expiresAt,
    createdAt: Date.now(), lastRefreshedAt: Date.now(),
    ipLimit: { rpm: 60, tpm: 200000 },
    totalLimit: { maxTokens: 10000000, maxCost: 100 },
    modelPricing: {}, models: [],
    totalUsage: { in: 0, out: 0, cache: 0, cost: 0 },
  };
}
function usage(keyId, userId, tin, tout) {
  stats.recordUsage({ keyId, userId, model: 'm', tokensIn: tin, tokensOut: tout, tokensCache: 0 });
  usageLedger.in += tin; usageLedger.out += tout;
}

(async () => {
  // ========== 8. register 视图静态断言 ==========
  {
    const reg = fs.readFileSync(path.join(ROOT, 'public', 'views', 'register.html'), 'utf8');
    check('8 register 视图首位管理员用户名可自选且无内部账号名', reg.includes('id="init-username"') && !reg.includes('RootAdmin') && !/id="init-username"[^>]*disabled/.test(reg));
  }

  // ========== 9. 清理三级（lib 层，stats 经模块写入保证内存/磁盘一致） ==========
  {
    wipe('users', 'invites', 'keys', 'stats');
    const D = 86400e3;
    const user31 = makeUser('u-b1', 'user', Date.now() - 366 * D);
    user31.createdAt = Date.now() - 400 * D; // 两个变量：注册时间也得超过门槛才会被清（否则新账号不该删）
    const admin31 = makeUser('u-b2', 'admin', Date.now() - 366 * D);
    const root31 = makeUser('u-b3', 'root', Date.now() - 366 * D);
    const active = makeUser('u-b4', 'user', Date.now());
    await store.write('users', [user31, admin31, root31, active]);

    const kUser31 = makeKeyRecord(user31, slugFor(1, 'c1'), { tag: 't', expiresAt: Date.now() + 3600e3 });
    const kAdminPerm = makeKeyRecord(admin31, slugFor(2, 'c2'), { tag: 'p' });
    const kAdminExp = makeKeyRecord(admin31, slugFor(3, 'c3'), { tag: 'e', expiresAt: Date.now() - 3600e3 });
    const kRootPerm = makeKeyRecord(root31, slugFor(4, 'c4'), { tag: 'p' });
    const kRootExp = makeKeyRecord(root31, slugFor(5, 'c5'), { tag: 'e', expiresAt: Date.now() - 3600e3 });
    const kActiveExp = makeKeyRecord(active, slugFor(6, 'c6'), { tag: 'e', expiresAt: Date.now() - 3600e3 });
    await store.write('keys', [kUser31, kAdminPerm, kAdminExp, kRootPerm, kRootExp, kActiveExp]);

    // stats 经模块写入（内存/磁盘一致），覆盖每个 key 一条
    usage(kUser31.id, user31.id, 10, 10);
    usage(kAdminPerm.id, admin31.id, 20, 20);
    usage(kAdminExp.id, admin31.id, 1, 1);
    usage(kRootPerm.id, root31.id, 30, 30);
    usage(kRootExp.id, root31.id, 1, 1);
    usage(kActiveExp.id, active.id, 5, 5);
    await stats.flush();
    const statsBefore = store.readSync('stats') || {};
    const pBefore = JSON.stringify(statsBefore.buckets && statsBefore.buckets.p);

    // a/b/c) 365 天清理：只删 user 角色（默认门槛）
    const cr = await auth.cleanupInactiveUsers();
    check('9 cleanup 恰删 1 个（366d 的 user）', cr && cr.removed === 1, JSON.stringify(cr));
    const usersAfter = await store.read('users');
    const ids = usersAfter.map((u) => u.id);
    check('9a user31 已删（tokens 随用户记录级联）', ids.indexOf('u-b1') === -1);
    check('9b/9c admin31 与 root31 未删', ids.indexOf('u-b2') !== -1 && ids.indexOf('u-b3') !== -1);
    check('9 活跃 user 未删', ids.indexOf('u-b4') !== -1);
    const keysAfter1 = await store.read('keys');
    const kid = (k) => keysAfter1.find((x) => x && x.id === k.id);
    check('9a user31 的 key 级联删除', !kid(kUser31));
    check('9b admin31 永久+过期临时 key 全保留', Boolean(kid(kAdminPerm)) && Boolean(kid(kAdminExp)));
    check('9c root31 永久+过期临时 key 全保留', Boolean(kid(kRootPerm)) && Boolean(kid(kRootExp)));
    // stats：u:{user31} scope 被清（新格式走 purgeUser）
    await stats.flush();
    const statsAfter = store.readSync('stats') || {};
    check('9a stats 的 u:u-b1 scope 已清', !(statsAfter.lastProxyAt && statsAfter.lastProxyAt['u-b1']) && !(statsAfter.buckets && statsAfter.buckets['u:u-b1']));

    // d/e/f) cleanupExpired：所有过期临时 key 都删；永久 key 与平台匿名计数保留
    const ce = await keyManager.cleanupExpired();
    check('9d cleanupExpired 恰删 3（user/admin/root 过期临时）', ce === 3 || (ce && ce.removed === 3), JSON.stringify(ce));
    const keysAfter2 = await store.read('keys');
    check('9d user 过期临时 key 已删', !keysAfter2.find((x) => x && x.id === kActiveExp.id));
    check('9e admin 永久保留、过期临时已删', Boolean(keysAfter2.find((x) => x && x.id === kAdminPerm.id)) && !keysAfter2.find((x) => x && x.id === kAdminExp.id));
    check('9f root 永久保留、过期临时已删', Boolean(keysAfter2.find((x) => x && x.id === kRootPerm.id)) && !keysAfter2.find((x) => x && x.id === kRootExp.id));
    await stats.flush();
    const statsFinal = store.readSync('stats') || {};
    check('9d 平台匿名计数（p scope）保留', JSON.stringify(statsFinal.buckets && statsFinal.buckets.p) === pBefore);
  }

  // ========== 10. 永久 Key 专项（lib 层） ==========
  {
    wipe('keys');
    const plainUser = makeUser('u-b10', 'user', Date.now());
    const admin = makeUser('u-b11', 'admin', Date.now());
    let threw403 = false;
    try { await keyManager.createKey({ user: plainUser, slug: slugFor(10, 'pf'), baseUrl: 'https://1.2.3.4/v1', originalKey: 'sk-x', protocolFormat: 'openai', ttl: 'forever' }); }
    catch (e) { threw403 = e && e.code === 403; }
    check('10 user ttl=forever → 403', threw403);

    const slug = slugFor(11, 'pf');
    const perm = await keyManager.createKey({ user: admin, slug, baseUrl: 'https://1.2.3.4/v1', originalKey: 'sk-perm-b', protocolFormat: 'openai', ttl: 'forever' });
    check('10 admin 永久 expiresAt===null', perm.expiresAt === null, String(perm.expiresAt));
    const resolved = await keyManager.resolveKeyByPath(admin.username, slug);
    check('10 永久 resolveKeyByPath 非 null 且含 encKey/encBaseUrl', Boolean(resolved) && Boolean(resolved.encKey) && Boolean(resolved.encBaseUrl));
    let threw400 = false;
    try { await keyManager.refreshKey({ user: admin, keyId: perm.id, slug, ttlHours: 999 }); }
    catch (e) { threw400 = e && e.code === 400; }
    check('10 ttlHours=999 → 400', threw400);
    const r24 = await keyManager.refreshKey({ user: admin, keyId: perm.id, slug, ttlHours: 24 });
    const exp1 = r24 && (r24.expiresAt !== undefined ? r24.expiresAt : (r24.record && r24.record.expiresAt));
    const exp1Ms = typeof exp1 === 'number' ? exp1 : Date.parse(exp1);
    check('10 永久 refresh {ttlHours:24} ≈ now+24h', Number.isFinite(exp1Ms) && Math.abs(exp1Ms - (Date.now() + 24 * 3600e3)) < 60000, String(exp1));
    const rF = await keyManager.refreshKey({ user: admin, keyId: perm.id, slug, ttl: 'forever' });
    const exp2 = rF && (rF.expiresAt !== undefined ? rF.expiresAt : (rF.record && rF.record.expiresAt));
    check('10 再 refresh forever → null', exp2 === null, String(exp2));
  }

  // ========== 11. 并发 50 次 recordUsage → 模拟 SIGTERM flush → 重载不丢不乱 ==========
  {
    wipe('keys');
    const admin = makeUser('u-b12', 'admin', Date.now());
    const slug = slugFor(12, 'cc');
    await keyManager.createKey({ user: admin, slug, baseUrl: 'https://1.2.3.4/v1', originalKey: 'sk-cc', protocolFormat: 'openai', ttlHours: 24 });
    const keyId = 'key-' + admin.id + '-x';
    let batchIn = 0, batchOut = 0;
    await Promise.all(Array.from({ length: 50 }, (_, i) => {
      const tin = (i % 7) + 1, tout = (i % 5) + 1;
      batchIn += tin; batchOut += tout;
      usage(keyId, admin.id, tin, tout);
      return Promise.resolve();
    }));
    // 模拟 SIGTERM 关停序列：store.flushAll() + stats.flush()
    await store.flushAll();
    await stats.flush();
    const disk = store.readSync('stats') || {};
    const sDisk = JSON.stringify(disk);
    check('11 flush 后数据库有该 key scope', sDisk.indexOf('k:' + keyId) !== -1);
    // 重启模拟：清缓存重载 + await load
    const statsPath = require.resolve('../lib/stats.js');
    delete require.cache[statsPath];
    const stats2 = require('../lib/stats.js');
    await stats2.load();
    const pf = stats2.getPlatformStats('all');
    check('11 重启后 totals 与台账一致（不丢不乱）', pf.totals.in === usageLedger.in && pf.totals.out === usageLedger.out,
      'disk=' + pf.totals.in + '/' + pf.totals.out + ' ledger=' + usageLedger.in + '/' + usageLedger.out);
    if (stats2.stop) stats2.stop();
    void batchIn; void batchOut;
  }

  console.log('---');
  console.log('PASS: ' + pass + ' / FAIL: ' + fail);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
