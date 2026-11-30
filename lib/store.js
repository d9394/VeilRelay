// VeilRelay · lib/store.js —— 持久化门面（底层为 node:sqlite，见 lib/db.js）。
//
// 保留原来的调用契约，业务层不需要关心表结构：
//   store.read(name)            -> Promise<object|array>   读整份集合/文档；不存在返回 {}
//   store.write(name, value)    -> Promise<void>           原子替换整份集合/文档
//   store.signature(name)       -> Promise<string>         版本签名（写后必变），供上层缓存失效
//   store.remove(name)          -> Promise<void>           清空集合/删除文档
//   store.exists(name)          -> Promise<boolean>
//   store.readSync(name)        -> object                  同步读（测试 / 启动横幅等非热路径）
//   store.flushAll()            -> Promise<void>           SQLite 同步写，这里只做兼容
//   store.dirSize()             -> Promise<number>         数据目录占用字节数
//   store.close()               -> void                    关闭数据库连接（测试隔离用）
//
// 增量写（避免整表重写的领域专用入口，语义见 lib/db.js）：
//   store.applyStats(delta)         统计增量落盘（桶 / 生命周期 / recent / 计数器）
//   store.updateLastProxyAt(rows)   只改 users.last_proxy_at（[[userId, ts]]）
//   store.upsertKeys(list) / store.deleteKeys(ids)   Key 表行级写
//
// 说明：
//   * 不再有 .json / .tmp / .bak 文件；users / keys / invites / stats 各自对应真正的表。
//   * 写操作同步落到 SQLite，同一进程内天然串行；并发调用直接按调用顺序执行。
//   * 只增不减的统计数字以十进制字符串存放在 TEXT 列，累加由 lib/bignum.js 完成。
'use strict';

const db = require('./db');
const { DATA_DIR } = require('./paths');

const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

function assertName(name) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    const err = new Error('invalid_store_name');
    err.code = 400;
    throw err;
  }
  return name;
}

function read(name) {
  try {
    return Promise.resolve(db.read(assertName(name)));
  } catch (err) {
    return Promise.reject(err);
  }
}

function readSync(name) {
  return db.read(assertName(name));
}

function write(name, value) {
  let payload;
  try {
    assertName(name);
    // 提前验证可序列化：循环引用等坏输入必须显式失败，不能静默写坏数据。
    // 验证通过后直接交给 db.write（它内部同样按 JSON 文本落盘），
    // 不再 JSON.parse 深拷贝一次：写入路径（尤其 stats.flush）因此少一次全量反序列化。
    const text = JSON.stringify(value);
    if (typeof text !== 'string') throw new Error('store_write_non_serializable');
    payload = value;
  } catch (err) {
    return Promise.reject(err);
  }
  try {
    db.write(name, payload);
    return Promise.resolve();
  } catch (err) {
    return Promise.reject(err);
  }
}

function remove(name) {
  try {
    db.remove(assertName(name));
    return Promise.resolve();
  } catch (err) {
    return Promise.reject(err);
  }
}

function removeSync(name) {
  db.remove(assertName(name));
}

function exists(name) {
  try {
    return Promise.resolve(db.exists(assertName(name)));
  } catch (err) {
    return Promise.reject(err);
  }
}

function existsSync(name) {
  return db.exists(assertName(name));
}

function signature(name) {
  try {
    return Promise.resolve(db.signature(assertName(name)));
  } catch (err) {
    return Promise.reject(err);
  }
}

function flushAll() {
  // SQLite 每次写都是同步事务，没有需要等待的异步队列。
  return Promise.resolve();
}

// ---- 增量写（见文件头）----
function applyStats(delta) {
  try {
    return Promise.resolve(db.applyStats(delta));
  } catch (err) {
    return Promise.reject(err);
  }
}

function updateLastProxyAt(entries) {
  try {
    return Promise.resolve(db.updateLastProxyAt(entries));
  } catch (err) {
    return Promise.reject(err);
  }
}

function upsertKeys(list) {
  try {
    return Promise.resolve(db.upsertKeys(list));
  } catch (err) {
    return Promise.reject(err);
  }
}

function deleteKeys(ids) {
  try {
    return Promise.resolve(db.deleteKeys(ids));
  } catch (err) {
    return Promise.reject(err);
  }
}

function dirSize() {
  return db.dirSize();
}

function close() {
  db.close();
}

module.exports = {
  read,
  readSync,
  write,
  remove,
  removeSync,
  exists,
  existsSync,
  signature,
  flushAll,
  applyStats,
  updateLastProxyAt,
  upsertKeys,
  deleteKeys,
  dirSize,
  close,
  DATA_DIR,
};