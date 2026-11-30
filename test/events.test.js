// VeilRelay · test/events.test.js —— SSE 事件总线（ticket / 订阅 / 按用户与管理员隔离 / 上限）。
'use strict';

const H = require('./helpers');
const { EventEmitter } = require('events');
const events = require('../lib/events');

function fakeConn() {
  const req = new EventEmitter();
  const res = new EventEmitter();
  res.chunks = [];
  res.headers = null;
  res.ended = false;
  res.writeHead = (status, headers) => { res.status = status; res.headers = headers; };
  res.flushHeaders = () => {};
  res.write = (s) => { res.chunks.push(String(s)); return true; };
  res.end = () => { res.ended = true; res.emit('close'); };
  return { req, res, text: () => res.chunks.join('') };
}

console.log('--- 1. ticket ---');
const t1 = events.issueTicket({ user: { id: 'u-ticket', role: 'user' } });
H.check('ticket 可签发', typeof t1.ticket === 'string' && t1.ticket.length >= 32 && t1.expiresIn > 0);
const consumed = events.consumeTicket(t1.ticket);
H.check('ticket 可兑换一次', consumed && consumed.userId === 'u-ticket' && consumed.isAdmin === false);
H.check('ticket 一次性（第二次失效）', events.consumeTicket(t1.ticket) === null);
H.check('ticket 无效值被拒', events.consumeTicket('nope') === null && events.consumeTicket('') === null);
const adminTicket = events.issueTicket({ user: { id: 'u-admin', role: 'admin' } });
H.check('admin 角色标记为 admin', events.consumeTicket(adminTicket.ticket).isAdmin === true);

console.log('--- 2. 订阅与推送隔离 ---');
const mine = fakeConn();
const other = fakeConn();
const adm = fakeConn();
const s1 = events.subscribe(mine.req, mine.res, { userId: 'u-1', isAdmin: false });
const s2 = events.subscribe(other.req, other.res, { userId: 'u-2', isAdmin: false });
const s3 = events.subscribe(adm.req, adm.res, { userId: 'u-3', isAdmin: true });
H.check('三路订阅成功', s1.ok && s2.ok && s3.ok);
H.check('建流即发 hello', mine.text().indexOf('event: hello') !== -1);
H.check('SSE 响应头正确', String(mine.res.headers['content-type']).indexOf('text/event-stream') === 0 &&
  mine.res.headers['cache-control'].indexOf('no-store') !== -1);

const nKeys = events.publishKeys('u-1', 'created', 'key-1');
H.check('keys 事件只发给属主', nKeys === 1 && mine.text().indexOf('event: keys') !== -1 &&
  other.text().indexOf('event: keys') === -1);
events.publishUsage('u-1');
H.check('stats 事件带 data', mine.text().indexOf('event: stats') !== -1 && mine.text().indexOf('"at"') !== -1);
const beforeOther = other.text().length;
events.publishUsage('u-1');
H.check('stats 事件按用户节流（1 秒内不重复）', other.text().length === beforeOther);
H.check('admin 事件只发给管理员', events.publishAdmin('stats') >= 1 && adm.text().indexOf('event: admin') !== -1 &&
  mine.text().indexOf('event: admin') === -1);

console.log('--- 3. 断开清理与上限 ---');
s1.close();
const beforeClosed = mine.text().length;
events.publishKeys('u-1', 'created', 'key-2');
H.check('关闭后不再收到事件', mine.text().length === beforeClosed);
const extra = [];
for (let i = 0; i < events.MAX_PER_USER; i += 1) {
  const c = fakeConn();
  extra.push({ c, sub: events.subscribe(c.req, c.res, { userId: 'u-flood', isAdmin: false }) });
}
const extraSub = extra.filter((x) => x.sub.ok).length;
const overflow = events.subscribe(fakeConn().req, fakeConn().res, { userId: 'u-flood', isAdmin: false });
H.check('同一用户并发流有上限', extraSub === events.MAX_PER_USER && overflow.ok === false &&
  overflow.reason === 'too_many_streams', 'ok=' + extraSub + ' reason=' + overflow.reason);
for (const x of extra) if (x.sub.ok) x.sub.close();
s2.close();
s3.close();

H.check('无订阅者时 publish 零成本返回', events.publishKeys('u-none', 'created', 'k') === 0);

console.log('--- 4. 公开流与账号事件 ---');
const pub = fakeConn();
const pubSub = events.subscribePublic(pub.req, pub.res, { ip: 'ip-a' });
H.check('公开流可订阅并即时收到 hello', pubSub.ok && pub.text().indexOf('event: hello') !== -1);
H.check('公开流是 text/event-stream', String(pub.res.headers['content-type']).indexOf('text/event-stream') === 0);
H.check('公开目录变化推给匿名流', events.publishPublic('keys') >= 1 && pub.text().indexOf('event: public') !== -1);
const beforeStats = pub.text().length;
H.check('公开 stats 事件首次可发', events.publishPublic('stats') >= 1 && pub.text().length > beforeStats);
const afterStats = pub.text().length;
H.check('公开 stats 事件按 4 秒节流', events.publishPublic('stats') === 0 && pub.text().length === afterStats);

const p2 = fakeConn();
const p3 = fakeConn();
const p4 = fakeConn();
const s2p = events.subscribePublic(p2.req, p2.res, { ip: 'ip-a' });
const s3p = events.subscribePublic(p3.req, p3.res, { ip: 'ip-a' });
const s4p = events.subscribePublic(p4.req, p4.res, { ip: 'ip-a' });
H.check('同一 IP 的公开流有上限', s2p.ok && s3p.ok && s4p.ok === false && s4p.reason === 'too_many_streams');
if (s2p.ok) s2p.close();
if (s3p.ok) s3p.close();

const acc = fakeConn();
const accSub = events.subscribe(acc.req, acc.res, { userId: 'u-acc', isAdmin: false });
H.check('account 事件只发给本人', events.publishAccount('u-acc', 'points') === 1 &&
  acc.text().indexOf('event: account') !== -1 && pub.text().indexOf('event: account') === -1);
accSub.close();

const beforeClose = pub.text().length;
pubSub.close();
events.publishPublic('keys');
H.check('关闭后匿名流不再收到事件', pub.text().length === beforeClose);

events.shutdown();
H.check('shutdown 后流已结束', other.res.ended === true);

H.summary();