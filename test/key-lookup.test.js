// VeilRelay · test/key-lookup.test.js —— Key 查询（lib/key-lookup + POST /api/keys/lookup）。
//
// 覆盖：地址解析的各种写法（完整地址 / 站内路径 / 用户名+slug / 纯 slug / 红包领取链接 /
//       红包授权三段式 / 引号与查询串）/ 普通 Key 的登录与属主校验 / 过期 Key 仍能报「已过期」/
//       红包授权地址匿名可查且带份额信息 / 领取链接视图 / 各种错误的可照做提示 /
//       返回体不泄露 slug、上游地址与原始 Key。
'use strict';

// 测试固定用直连入口：本机 shell 环境带着生产用的 VEIL_EDGE_PROFILE，红包领取的 IP 去重会变。
process.env.VEIL_EDGE_PROFILE = 'direct';

const H = require('./helpers');

const keyManager = require('../lib/key-manager');
const keyLookup = require('../lib/key-lookup');
const store = require('../lib/store');

const UPSTREAM = 'https://1.2.3.4/v1';
const UPSTREAM_KEY = 'sk-lookup-upstream-secret';
const PW = 'password12345';

function expect(actual, expected) {
  return JSON.stringify(actual) === JSON.stringify(expected);
}

async function lookup(base, input, token) {
  return H.req(base, 'POST', '/api/keys/lookup', { input }, token);
}

async function main() {
  const srv = await H.start();
  const base = srv.base;

  // ---------- 1. 纯解析（不触网） ----------
  console.log('--- 1. 地址解析 ---');
  H.check('完整地址 + 版本段 → 普通 Key',
    expect(keyLookup.parse('https://host.test/u/alice/slug1234/v1/chat/completions'),
      { kind: 'key', username: 'alice', slug: 'slug1234' }));
  H.check('站内路径 → 普通 Key',
    expect(keyLookup.parse('/u/alice/slug1234'), { kind: 'key', username: 'alice', slug: 'slug1234' }));
  H.check('用户名/slug → 普通 Key',
    expect(keyLookup.parse('alice/slug1234'), { kind: 'key', username: 'alice', slug: 'slug1234' }));
  H.check('纯 slug → 只能查自己的 Key',
    expect(keyLookup.parse('slug1234'), { kind: 'slug', slug: 'slug1234' }));
  H.check('红包领取链接 → 红包',
    expect(keyLookup.parse('https://host.test/red/0123456789abcdef'),
      { kind: 'packet', redPacketId: '0123456789abcdef' }));
  H.check('三段式授权地址（第二段 16 位 hex）→ 待解析路径',
    expect(keyLookup.parse('/u/alice/0123456789abcdef/grantSlug1'),
      { kind: 'path', username: 'alice', second: '0123456789abcdef', third: 'grantSlug1' }));
  H.check('两段式但第二段是 hex → 仍按路径实测（可能是普通 Key）',
    expect(keyLookup.parse('/u/alice/0123456789abcdef'),
      { kind: 'path', username: 'alice', second: '0123456789abcdef', third: '' }));
  H.check('引号包裹的地址能剥掉',
    expect(keyLookup.parse('"https://host.test/u/alice/slug1234"'),
      { kind: 'key', username: 'alice', slug: 'slug1234' }));
  H.check('带查询串的地址取 pathname',
    expect(keyLookup.parse('https://host.test/u/alice/slug1234?x=1#y'),
      { kind: 'key', username: 'alice', slug: 'slug1234' }));
  H.check('没写协议的整条地址也能认',
    expect(keyLookup.parse('host.test/u/alice/slug1234'), { kind: 'key', username: 'alice', slug: 'slug1234' }));
  H.check('URL 编码的段会解码',
    expect(keyLookup.parse('/u/alice%2Dname/slug1234'), { kind: 'key', username: 'alice-name', slug: 'slug1234' }));
  H.check('认不出来的内容 → null', keyLookup.parse('no') === null);
  H.check('缺少 slug 的路径 → null', keyLookup.parse('/u/alice') === null);
  H.check('slug 太短 → null', keyLookup.parse('/u/alice/ab') === null);
  H.check('未知路径 → null', keyLookup.parse('/docs/guide') === null);
  H.check('空输入 → null', keyLookup.parse('   ') === null);
  H.check('超长输入 → null', keyLookup.parse('/u/alice/' + 'a'.repeat(2100)) === null);
  H.check('非字符串 → null', keyLookup.parse({ a: 1 }) === null);

  // ---------- 2. 账号与普通 Key ----------
  console.log('--- 2. 普通 Key：登录与属主校验 ---');
  const root = await H.initRoot(base);
  const rootToken = (await H.login(base, root.username, root.password)).token;
  const alice = await H.makeUser(base, rootToken, 'alice', PW);
  const bob = await H.makeUser(base, rootToken, 'bob', PW);

  const keyRes = await H.req(base, 'POST', '/api/keys', {
    slug: 'lookup-key-01',
    baseUrl: UPSTREAM,
    originalKey: UPSTREAM_KEY,
    protocolFormat: 'openai',
    ttlHours: 24,
    totalLimit: { maxTokens: 1000, maxCost: 0, maxRequests: 0 },
  }, alice.token);
  H.check('源 Key 创建成功', keyRes.status === 200, keyRes.text.slice(0, 160));
  const keyId = keyRes.json && keyRes.json.key && keyRes.json.key.id;

  const own = await lookup(base, 'https://host.test/u/alice/lookup-key-01/v1', alice.token);
  H.check('属主凭完整地址查询 200', own.status === 200, own.text.slice(0, 160));
  H.check('识别为普通 Key', own.json && own.json.kind === 'key');
  H.check('状态为有效', own.json && own.json.status === 'active');
  H.check('属主与协议正确', own.json && own.json.username === 'alice' && own.json.protocolFormat === 'openai');
  H.check('返回剩余 token 额度', own.json && own.json.quota && own.json.quota.maxTokens === 1000 &&
    own.json.quota.remainingTokens === 1000);
  H.check('模型数量字段存在', own.json && typeof own.json.modelCount === 'number');

  const bySlug = await lookup(base, 'lookup-key-01', alice.token);
  H.check('只填 slug 也能查到自己的 Key', bySlug.status === 200 && bySlug.json.kind === 'key');
  const byPair = await lookup(base, 'alice/lookup-key-01', alice.token);
  H.check('用户名/slug 写法可用', byPair.status === 200 && byPair.json.status === 'active');

  const anon = await lookup(base, '/u/alice/lookup-key-01', null);
  H.check('匿名查普通 Key → 401', anon.status === 401 && anon.json.error === 'unauthorized');
  const other = await lookup(base, '/u/alice/lookup-key-01', bob.token);
  H.check('非属主 → 403', other.status === 403 && other.json.error === 'forbidden');
  const missing = await lookup(base, '/u/alice/nope-nope-01', alice.token);
  H.check('不存在的 slug → 404', missing.status === 404 && missing.json.error === 'key_not_found');
  const bogus = await lookup(base, 'not a url', alice.token);
  H.check('认不出的输入 → 400', bogus.status === 400 && bogus.json.error === 'invalid_input');

  // 返回体不泄露凭据：无 slug 明文、无上游地址、无原始 Key
  const wire = JSON.stringify(own.json || {});
  H.check('返回体不含 slug 明文', wire.indexOf('lookup-key-01') === -1);
  H.check('返回体不含上游地址', wire.indexOf('1.2.3.4') === -1 && wire.indexOf('baseUrl') === -1);
  H.check('返回体不含原始 Key', wire.indexOf(UPSTREAM_KEY) === -1);
  H.check('返回体不含 slugHash 与内部 id', wire.indexOf('slugHash') === -1 && wire.indexOf('userId') === -1);

  // ---------- 3. 过期 Key 仍能回答「已过期」 ----------
  console.log('--- 3. 过期 Key ---');
  const keysDoc = H.readData('keys');
  const keyRec = keysDoc.find((k) => k.id === keyId);
  keyRec.expiresAt = new Date(Date.now() - 1000).toISOString();
  await store.write('keys', keysDoc);
  keyManager.invalidateIndex();
  const expired = await lookup(base, '/u/alice/lookup-key-01', alice.token);
  H.check('过期 Key 查询 200（不是 404）', expired.status === 200 && expired.json.status === 'expired');
  H.check('过期 Key 仍带额度信息', expired.json && expired.json.quota && expired.json.quota.maxTokens === 1000);

  // ---------- 4. 红包授权地址（匿名可查） ----------
  console.log('--- 4. 红包授权地址 ---');
  // 用 root 的 Key 发红包（管理员免费），这样 alice 的 Key 过期不影响红包
  const rootKey = await H.req(base, 'POST', '/api/keys', {
    slug: 'lookup-root-01',
    baseUrl: UPSTREAM,
    originalKey: UPSTREAM_KEY,
    protocolFormat: 'openai',
    ttlHours: 24,
    totalLimit: { maxTokens: 5000, maxCost: 0, maxRequests: 0 },
  }, rootToken);
  H.check('root 源 Key 创建成功', rootKey.status === 200, rootKey.text.slice(0, 160));

  const rp = await H.req(base, 'POST', '/api/red-packets', {
    slug: 'lookup-root-01', type: 'normal', unit: 'tokens', perAmount: 500, count: 2,
    claimHours: 2, grantHours: 1, note: '查询测试',
  }, rootToken);
  H.check('红包创建成功', rp.status === 200, rp.text.slice(0, 160));
  const packetId = rp.json && rp.json.packet && rp.json.packet.id;
  H.check('红包编号为 16 位 hex', typeof packetId === 'string' && /^[0-9a-f]{16}$/.test(packetId));

  const cap = (await H.req(base, 'GET', '/api/auth/captcha')).json;
  const claim = await H.req(base, 'POST', '/api/red-packets/' + packetId + '/claim',
    Object.assign({ fp: 'lookupfp00000001' }, H.captchaBody(cap)), null);
  H.check('匿名领取成功', claim.status === 200, claim.text.slice(0, 160));
  const grantPath = claim.json && claim.json.path;
  const grantSlug = claim.json && claim.json.slug;
  const shareAmount = claim.json && claim.json.amount;
  H.check('领取返回三段式授权地址', typeof grantPath === 'string' &&
    grantPath === '/u/' + root.username + '/' + packetId + '/' + grantSlug);

  const grant = await lookup(base, 'https://host.test' + grantPath + '/v1', null);
  H.check('匿名查红包授权地址 200', grant.status === 200, grant.text.slice(0, 200));
  H.check('识别为红包 Key', grant.json && grant.json.kind === 'grant');
  H.check('授权地址状态有效', grant.json && grant.json.status === 'active');
  H.check('带这一份的额度', grant.json && grant.json.grant && grant.json.grant.share.amount === shareAmount);
  H.check('额度上限等于这一份', grant.json && grant.json.quota && grant.json.quota.maxTokens === shareAmount);
  H.check('额度尚未使用', grant.json && grant.json.quota.usedTokens === 0 &&
    grant.json.quota.remainingTokens === shareAmount);
  H.check('带红包摘要与份数', grant.json && grant.json.grant.packet &&
    grant.json.grant.packet.id === packetId && grant.json.grant.packet.count === 2 &&
    grant.json.grant.packet.claimed === 1 && grant.json.grant.packet.remaining === 1);
  H.check('带这一份的序号与发放者', grant.json && grant.json.grant.share.index === 1 &&
    grant.json.username === root.username);
  H.check('授权地址返回体不含 slug', JSON.stringify(grant.json).indexOf(grantSlug) === -1);
  H.check('授权地址返回体不含红包备注以外的内部字段', JSON.stringify(grant.json).indexOf('sealed') === -1);

  const trunc = await lookup(base, '/u/' + root.username + '/' + grantSlug, null);
  H.check('两段式截断红包地址 → 400 且提示补全', trunc.status === 400 &&
    trunc.json.error === 'grant_path_incomplete');
  const wrongRid = await lookup(base, '/u/' + root.username + '/ffffffffffffffff/' + grantSlug, null);
  H.check('红包编号对不上 → 404', wrongRid.status === 404 && wrongRid.json.error === 'key_not_found');
  const noSuchGrant = await lookup(base, '/u/' + root.username + '/' + packetId + '/nope-grant-01', null);
  H.check('授权 slug 不存在 → 404', noSuchGrant.status === 404 && noSuchGrant.json.error === 'key_not_found');

  const packetView = await lookup(base, '/red/' + packetId, null);
  H.check('红包领取链接 200', packetView.status === 200, packetView.text.slice(0, 160));
  H.check('领取链接给出份数与截止', packetView.json && packetView.json.kind === 'packet' &&
    packetView.json.packet.id === packetId && packetView.json.packet.claimed === 1 &&
    packetView.json.packet.remaining === 1);
  H.check('领取链接视图不含领取明细', packetView.json && packetView.json.packet.claims === undefined);
  const unknownPacket = await lookup(base, '/red/ffffffffffffffff', null);
  H.check('不存在的红包 → 404', unknownPacket.status === 404 &&
    unknownPacket.json.error === 'red_packet_not_found');

  // ---------- 5. 过期的授权地址同样回答「已过期」 ----------
  console.log('--- 5. 过期授权地址 ---');
  const doc2 = H.readData('keys');
  const grantRec = doc2.find((k) => k && k.redPacketId === packetId);
  H.check('授权 Key 落在 keys 里且带红包编号', !!grantRec);
  if (grantRec) {
    grantRec.expiresAt = new Date(Date.now() - 1000).toISOString();
    await store.write('keys', doc2);
    keyManager.invalidateIndex();
    const expiredGrant = await lookup(base, grantPath, null);
    H.check('过期授权地址 200 且状态为已过期', expiredGrant.status === 200 &&
      expiredGrant.json.status === 'expired');
    H.check('过期授权地址仍带份额信息', expiredGrant.json && expiredGrant.json.grant &&
      expiredGrant.json.grant.share.amount === shareAmount);
  }

  // ---------- 6. 保留字路径不会被当成 Key ----------
  console.log('--- 6. 边界 ---');
  const apiPath = await lookup(base, '/u/alice/lookup-key-01/refresh', alice.token);
  H.check('尾段是动作名时仍按普通 Key 解析', apiPath.status === 200 && apiPath.json.kind === 'key');
  const docsPath = await lookup(base, '/docs/guide', alice.token);
  H.check('文档路径 → 400', docsPath.status === 400 && docsPath.json.error === 'invalid_input');
  const emptyBody = await H.req(base, 'POST', '/api/keys/lookup', {}, null);
  H.check('缺输入 → 400', emptyBody.status === 400 && emptyBody.json.error === 'invalid_input');

  H.summary('key-lookup');
  await srv.stop();
}

main().catch(async (err) => {
  console.error('FATAL', err && (err.stack || err.message));
  process.exit(1);
});