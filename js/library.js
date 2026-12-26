// 보관함: 만든 서명·도장을 이 브라우저(IndexedDB)에 저장한다. 서버로 보내지 않는다.

const DB_NAME = 'super-dojang';
const STORE = 'items';
const MAX_ITEMS = 60;

let dbPromise = null;

function openDb() {
  if (!('indexedDB' in window)) return Promise.reject(new Error('이 브라우저는 보관함을 지원하지 않아요.'));
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const store = req.result.createObjectStore(STORE, { keyPath: 'id' });
      store.createIndex('createdAt', 'createdAt');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx(mode, fn) {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const t = db.transaction(STORE, mode);
        const result = fn(t.objectStore(STORE));
        t.oncomplete = () => resolve(result?.result ?? result);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error ?? new Error('저장 공간이 부족해요.'));
      }),
  );
}

// Safari 는 사생활 보호 창에서 IndexedDB 에 Blob 을 저장하지 못한다. 그래서 바이트로 저장하고, 읽을 때 Blob 으로 되돌린다.
// (예전에 Blob 으로 저장한 항목도 그대로 읽힌다)
async function toRecord({ blob, ...rest }) {
  return { ...rest, bytes: await blob.arrayBuffer(), type: blob.type };
}
function fromRecord({ bytes, type, ...rest }) {
  return bytes ? { ...rest, blob: new Blob([bytes], { type }) } : rest;
}

/** @returns {Promise<Array<{id:string, kind:string, name:string, label:string, blob:Blob, createdAt:number}>>} 최신순 */
export async function listItems() {
  const items = await tx('readonly', (s) => s.getAll());
  return items.map(fromRecord).sort((a, b) => b.createdAt - a.createdAt);
}

export const LIBRARY_LIMIT = MAX_ITEMS;

export async function addItem({ kind, name, label, blob }) {
  const item = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, kind, name, label, blob, createdAt: Date.now() };
  const record = await toRecord(item);
  await tx('readwrite', (s) => s.put(record));
  // 오래된 항목부터 정리해 너무 커지지 않게 한다
  const all = await listItems();
  const removed = all.slice(MAX_ITEMS);
  if (removed.length) await tx('readwrite', (s) => removed.forEach((it) => s.delete(it.id)));
  return { item, removed }; // 지운 항목을 돌려줘 화면에서 알리고 되돌릴 수 있게 한다
}

export function removeItem(id) {
  return tx('readwrite', (s) => s.delete(id));
}

/** 삭제를 되돌릴 때: 지운 항목을 그대로 다시 넣는다 */
export async function restoreItem(item) {
  const record = await toRecord(item);
  return tx('readwrite', (s) => s.put(record));
}

export function clearItems() {
  return tx('readwrite', (s) => s.clear());
}
