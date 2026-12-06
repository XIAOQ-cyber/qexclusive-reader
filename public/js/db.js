// 极简 IndexedDB 封装：articles / words / meta 三个仓库
const DB_NAME = 'jingchuan-reading';
const DB_VERSION = 4;
let dbp = null;

export function openDB() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('articles')) db.createObjectStore('articles', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('words')) db.createObjectStore('words', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'k' });
      if (!db.objectStoreNames.contains('trans')) db.createObjectStore('trans', { keyPath: 'k' });
      if (!db.objectStoreNames.contains('writings')) db.createObjectStore('writings', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('collections')) db.createObjectStore('collections', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

async function tx(store, mode, fn) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    let out;
    try {
      out = fn(s);
    } catch (e) {
      reject(e);
      return;
    }
    t.oncomplete = () => resolve(out && out.result !== undefined ? out.result : out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export const dbAll = (store) => tx(store, 'readonly', (s) => s.getAll());
export const dbGet = (store, key) => tx(store, 'readonly', (s) => s.get(key));
const STAMPED = new Set(['articles', 'words', 'collections']);

// 普通写入：自动打上修改时间，便于多设备合并
export async function dbPut(store, val) {
  // 直接写在调用方对象上，保证内存里的副本与库里的时间戳一致（同步合并要用）
  if (STAMPED.has(store) && val && typeof val === 'object') val.updatedAt = Date.now();
  const out = await tx(store, 'readwrite', (s) => s.put(val));
  notify();
  return out;
}

// 同步用：保留原始时间戳，避免来回覆盖
export async function dbPutRaw(store, val) {
  const out = await tx(store, 'readwrite', (s) => s.put(val));
  return out;
}

export async function dbDel(store, key) {
  const out = await tx(store, 'readwrite', (s) => s.delete(key));
  notify();
  return out;
}

function notify() {
  try { window.dispatchEvent(new Event('dbchange')); } catch {}
}
export const dbClear = (store) => tx(store, 'readwrite', (s) => s.clear());

export async function metaGet(key, fallback = null) {
  const row = await dbGet('meta', key);
  return row ? row.v : fallback;
}
export async function metaSet(key, v) {
  return dbPut('meta', { k: key, v });
}

export function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}
