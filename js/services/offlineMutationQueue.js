// 離線寫入佇列：登入雲端帳號時，如果 add／update／remove 這類寫入操作因為網路
// 問題失敗，cloudDb.js 不會直接讓錯誤往外丟、讓整頁跟著崩潰，而是把這筆操作
// 記在這裡的佇列裡，恢復網路連線後自動依序重送（見 cloudDb.js 的 flushQueue）。
//
// 這個檔案本身只負責「存」跟「查」，完全不知道 Supabase／網路這些事——佇列要
// 重送哪些操作、怎麼呼叫 Supabase，是 cloudDb.js 的責任，這裡單純是一個小小的
// 本機持久層，用獨立的 IndexedDB 資料庫（不跟 localDb.js／cloudCache.js 混在
// 一起），避免跟既有的本機模式資料／雲端鏡像快取混淆。
//
// tempId／idmap：離線時新增一筆資料（例如離線新增一本書），這筆資料在雲端
// 資料庫裡還不存在、沒有真正的 id，但使用者可能緊接著（還是離線狀態下）替這本
// 新書加筆記、加閱讀紀錄——這些後續操作當下也只能先引用這個「暫時 id」
// （格式固定是 tmp_ 開頭的字串，真正的 id 一律是資料庫 identity 欄位配的數字，
// 兩者不會混淆）。恢復網路、依序重送佇列時，每重送成功一筆「新增」，就把
// 「暫時 id → 真正 id」的對應記進這裡的 idmap，後面還在排隊、引用到同一個暫時
// id 的操作重送前都會先查一次這份對應表，換成真正的 id 再送出——跟
// bookDuplicate.js 複製書籍時 groupIdMap／nodeIdMap 的做法是同一個概念，只是
// 這裡要跨網路恢復前後兩個時間點、還要撐過中途重新整理頁面，所以存進 IndexedDB
// 而不是單純的記憶體變數。
const QUEUE_DB_NAME = 'MarginaliaOfflineQueue';
const QUEUE_DB_VERSION = 1;
const QUEUE_STORE = 'queue';
const IDMAP_STORE = 'idmap';

let dbPromise = null;

function openQueueDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(QUEUE_DB_NAME, QUEUE_DB_VERSION);
    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(QUEUE_STORE)) {
        db.createObjectStore(QUEUE_STORE, { keyPath: 'qid', autoIncrement: true });
      }
      if (!db.objectStoreNames.contains(IDMAP_STORE)) {
        db.createObjectStore(IDMAP_STORE, { keyPath: 'tempId' });
      }
    };
    request.onsuccess = (event) => resolve(event.target.result);
    request.onerror = (event) => reject(event.target.error);
  });
  return dbPromise;
}

// 離線新增時用來頂替真正 id 的暫時識別碼，刻意用 tmp_ 開頭的字串——跟真正的
// Postgres identity 欄位（永遠是數字）在型別上就不會混淆，remapValue() 靠這個
// 前綴判斷「這個欄位值是不是一個還沒解決的暫時 id」，不需要另外維護一份
// 「這個欄位是不是外鍵」的欄位清單（bookId／groupId／fromNodeId……全部通用）。
export function newTempId() {
  return `tmp_${crypto.randomUUID()}`;
}

export function isTempId(value) {
  return typeof value === 'string' && value.startsWith('tmp_');
}

export async function mapTempId(tempId, realId) {
  const db = await openQueueDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDMAP_STORE, 'readwrite');
    tx.objectStore(IDMAP_STORE).put({ tempId, realId });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// 還沒解決（對應的新增還沒重送成功）的話原樣傳回去——重送佇列時再試一次，
// 一旦排在前面的那筆「新增」重送成功，下一輪就能查到對應的真正 id 了。
export async function resolveId(value) {
  if (!isTempId(value)) return value;
  const db = await openQueueDB();
  const mapped = await new Promise((resolve, reject) => {
    const tx = db.transaction(IDMAP_STORE, 'readonly');
    const request = tx.objectStore(IDMAP_STORE).get(value);
    request.onsuccess = () => resolve(request.result?.realId);
    request.onerror = () => reject(request.error);
  });
  return mapped !== undefined ? mapped : value;
}

// 把一筆記錄裡「每一個」欄位值都檢查一次是不是暫時 id——不需要知道 bookId／
// groupId／fromNodeId／toNodeId 這些欄位名稱本身，字串格式本身就是辨識依據。
export async function remapRecordIds(record) {
  const out = {};
  for (const [key, value] of Object.entries(record)) {
    out[key] = await resolveId(value);
  }
  return out;
}

export async function enqueueMutation(entry) {
  const db = await openQueueDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(QUEUE_STORE, 'readwrite');
    const request = tx.objectStore(QUEUE_STORE).add({ ...entry, queuedAt: new Date().toISOString() });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// 依佇列順序（qid 由小到大＝先排隊先重送）取出最舊的一筆，沒有的話回傳 null。
export async function peekQueueHead() {
  const db = await openQueueDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(QUEUE_STORE, 'readonly');
    const request = tx.objectStore(QUEUE_STORE).openCursor();
    request.onsuccess = (event) => {
      const cursor = event.target.result;
      resolve(cursor ? cursor.value : null);
    };
    request.onerror = () => reject(request.error);
  });
}

export async function removeQueueEntry(qid) {
  const db = await openQueueDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(QUEUE_STORE, 'readwrite');
    tx.objectStore(QUEUE_STORE).delete(qid);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function countQueue() {
  const db = await openQueueDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(QUEUE_STORE, 'readonly');
    const request = tx.objectStore(QUEUE_STORE).count();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
