// VeilRelay · test/store.test.js —— SQLite 持久化门面 + lib/logger 单元测试（零依赖）。
// 覆盖：读写/覆盖 / 版本签名 / 并发写入 / 坏输入 / flushAll / 名称校验 /
//       remove+exists / readSync / dirSize / 旧 JSON 自动迁移 / 只增数字以 TEXT 保存 / 日志脱敏与轮转。
'use strict';

const H = require('./helpers');

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const store = require('../lib/store');
const logger = require('../lib/logger');

const DATA = H.DATA_DIR;
const DB_FILE = path.join(DATA, 'veil.db');

async function main() {
  H.reset();

  // ---------- 1. 基本读写（任意名字走 docs 表） ----------
  H.check('读不存在的名字返回 {}', JSON.stringify(await store.read('missing')) === '{}');
  await store.write('t1', { a: 1 });
  H.check('写入后可读回', (await store.read('t1')).a === 1);
  H.check('数据库文件已生成', fs.existsSync(DB_FILE));
  H.check('不再生成 JSON 数据文件', !fs.existsSync(path.join(DATA, 't1.json')));

  await store.write('t1', { a: 2 });
  H.check('覆盖写生效', (await store.read('t1')).a === 2);

  // ---------- 2. 签名随写变化 ----------
  const sig1 = await store.signature('t1');
  await store.write('t1', { a: 3 });
  const sig2 = await store.signature('t1');
  H.check('签名随写递增', sig1 !== sig2);
  H.check('签名标明 sqlite 后端', sig2.indexOf('sqlite') !== -1);

  // ---------- 3. 并发与队列 ----------
  await Promise.all(Array.from({ length: 20 }, (_, i) => store.write('t3', { i })));
  H.check('并发写后仍是完整对象', typeof (await store.read('t3')).i === 'number');
  const order = [];
  const p1 = store.write('t4', { n: 1 }).then(() => order.push(1));
  const p2 = store.write('t4', { n: 2 }).then(() => order.push(2));
  await Promise.all([p1, p2]);
  H.check('同名写入按调用顺序执行', order.join(',') === '1,2' && (await store.read('t4')).n === 2);

  // 坏输入（循环引用）必须 reject，且不阻塞后续写
  await store.write('t5', { ok: 1 }).catch(() => {});
  const bad = store.write('t5', (() => { const o = {}; o.self = o; return o; })());
  const badErr = await bad.then(() => null, (e) => e);
  H.check('循环引用写入被拒绝', Boolean(badErr));
  await store.write('t5', { recovered: true });
  H.check('前驱失败不影响后续写', (await store.read('t5')).recovered === true);

  // flushAll 兼容（SQLite 同步写，应为立即完成）
  void store.write('t6', { x: 1 });
  await store.flushAll();
  H.check('flushAll 后数据可读', (await store.read('t6')).x === 1);

  // ---------- 4. 名称与删除 ----------
  let nameErr = null;
  try { await store.read('../evil'); } catch (e) { nameErr = e; }
  H.check('非法名（含斜杠）报 400', nameErr && nameErr.code === 400);
  await store.write('t7', { y: 1 });
  H.check('exists 命中', (await store.exists('t7')) === true);
  await store.remove('t7');
  H.check('remove 后 exists=false', (await store.exists('t7')) === false);
  H.check('remove 不存在的名字不抛', await store.remove('t7').then(() => true, () => false));

  H.check('readSync 可用', store.readSync('t1').a === 3);
  H.check('dirSize 为正数', (await store.dirSize()) > 0);

  // ---------- 5. 集合（users/keys/invites）与只增数字 ----------
  await store.write('users', [
    { id: 'u-1', username: 'alice', passwordHash: 'x:y', role: 'root', points: 3, tokens: [], pointsLog: [] },
  ]);
  H.check('users 集合可读回', (await store.read('users'))[0].username === 'alice');
  await store.write('users', []);
  H.check('空集合写入可读回空数组', (await store.read('users')).length === 0);

  await store.write('stats', {
    version: 2,
    buckets: { 'k:k1': { 1700000000000: { in: '10', out: '2', cache: '0', cost: '0.5', costKnown: true, req: '1' } } },
    lifetime: { 'k:k1': { in: '10', out: '2', cache: '0', cost: '0.5', costKnown: true, requests: '1' } },
    lastProxyAt: { 'u-1': 1700000000000 },
    counters: { startedAt: 1, requests: '1', errors: '0', byStatus: { '200': '1' } },
  });
  const diskStats = await store.read('stats');
  H.check('stats 读回仍是字符串计数', diskStats.lifetime['k:k1'].in === '10' && diskStats.counters.requests === '1');
  const raw = new DatabaseSync(DB_FILE, { readOnly: true });
  const types = raw
    .prepare('SELECT typeof(tokens_in) AS a, typeof(cost) AS b, typeof(requests) AS c FROM stat_lifetime WHERE scope = ?')
    .get('k:k1');
  raw.close();
  H.check('SQLite 中以 TEXT 保存只增数字', types && types.a === 'text' && types.b === 'text' && types.c === 'text', JSON.stringify(types));

  // ---------- 6. 旧 JSON 自动迁移 ----------
  store.close();
  for (const f of ['veil.db', 'veil.db-wal', 'veil.db-shm']) {
    try { fs.rmSync(path.join(DATA, f), { force: true }); } catch { /* ignore */ }
  }
  fs.writeFileSync(path.join(DATA, 'users.json'), JSON.stringify([
    { id: 'u-old', username: 'legacy', passwordHash: 'a:b', role: 'admin', points: 9, tokens: [] },
  ]));
  fs.writeFileSync(path.join(DATA, 'keys.json'), JSON.stringify([
    { id: 'key-old', userId: 'u-old', username: 'legacy', slugHash: 'f'.repeat(64), encKey: {}, encBaseUrl: {}, protocolFormat: 'openai', expiresAt: null, modelPricing: {}, models: [] },
  ]));
  const migratedUsers = await store.read('users');
  const migratedKeys = await store.read('keys');
  H.check('旧 users.json 自动导入', migratedUsers.length === 1 && migratedUsers[0].username === 'legacy');
  H.check('旧 keys.json 自动导入并补默认模型策略', migratedKeys.length === 1 && migratedKeys[0].modelPolicy.mode === 'blacklist');
  H.check('旧 JSON 已挪入 legacy-json 目录', fs.existsSync(path.join(DATA, 'legacy-json', 'users.json')) && !fs.existsSync(path.join(DATA, 'users.json')));

  // ---------- 7. logger ----------
  logger.info('unit_event', { k: 'v', n: 3 });
  const logText = () => fs.readFileSync(path.join(DATA, 'veil.log'), 'utf8');
  H.check('日志记录事件与字段', /INFO unit_event k=v n=3/.test(logText()));
  H.check('日志带 ISO 时间戳', /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(logText()));

  logger.info('redact_check', {
    slug: 'SecretSlug',
    originalKey: 'sk-real',
    password: 'pw',
    authorization: 'Bearer x',
    body: { password: 'inner' },
    nested: { array: [{ slug: 'deep' }, 'plain'] },
    keep: 'visible',
  });
  const redacted = logText().split('\n').filter((l) => l.indexOf('redact_check') !== -1)[0] || '';
  H.check('敏感键全部脱敏', redacted.indexOf('SecretSlug') === -1 && redacted.indexOf('sk-real') === -1 &&
    redacted.indexOf('Bearer x') === -1 && redacted.indexOf('inner') === -1 && redacted.indexOf('deep') === -1);
  H.check('非敏感字段保留', redacted.indexOf('keep=visible') !== -1);
  H.check('日志不抛异常（非对象 meta）', (() => { logger.warn('odd', null); logger.error('odd2', { e: new Error('x') }); return true; })());

  const h1 = await logger.ipHash('1.2.3.4');
  const h2 = await logger.ipHash('1.2.3.4');
  const h3 = await logger.ipHash('1.2.3.5');
  H.check('ipHash 为 16 hex 且稳定', /^[0-9a-f]{16}$/.test(h1) && h1 === h2);
  H.check('不同 IP 哈希不同', h1 !== h3);
  H.check('pepper 文件存在', fs.existsSync(path.join(DATA, '.secret')));

  // ---------- 8. 轮转 ----------
  const logFile = path.join(DATA, 'veil.log');
  fs.writeFileSync(logFile, 'x'.repeat(10 * 1024 * 1024 + 10));
  logger.info('after_rotate');
  // 轮转判定用「估算大小 + 每 64 行一次真实 fstat 校准」（每行 fstat 太贵），
  // 因此这里再多写几行，触发一次校准后即可轮转。
  for (let i = 0; i < 64; i += 1) logger.info('after_rotate_fill', { i });
  H.check('超过 10MB 轮转到 .1', fs.existsSync(logFile + '.1') && fs.statSync(logFile).size < 1024 * 1024);

  H.summary('store');
}

main().catch((err) => {
  console.error('FATAL', err && (err.stack || err.message));
  process.exit(1);
});