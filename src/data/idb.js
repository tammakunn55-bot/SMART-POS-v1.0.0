// จัดเก็บข้อมูลภายในเครื่องด้วย IndexedDB
import { DB_NAME, DB_VERSION } from '../core/config.js';

// ตารางข้อมูลในเครื่อง: ชื่อ store => keyPath
// แต่ละตารางเขียนแยกกัน และเขียนเฉพาะแถวที่เปลี่ยน ไม่เขียนทั้งก้อนอีกต่อไป
export const TABLES = {
  products: 'id', categories: 'id', customers: 'id', suppliers: 'id',
  bills: 'id', salesHistory: 'id', cashEntries: 'id', purchaseHistory: 'clientRef', payables: 'id'
};

let dbPromise;
let queueClockReady = false;
let queueClockPromise = null;
let lastQueueTime = 0;
export function openDatabase() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('state')) db.createObjectStore('state');
      if (!db.objectStoreNames.contains('queue')) {
        const queue = db.createObjectStore('queue', { keyPath: 'id' });
        queue.createIndex('status_created', ['status', 'createdAt']);
      }
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
      if (!db.objectStoreNames.contains('images')) db.createObjectStore('images'); // Store พิเศษสำหรับรูปสินค้า (Blob)
      for (const [name, keyPath] of Object.entries(TABLES)) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath });
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); dbPromise = null; };
      resolve(db);
    };
    request.onerror = () => reject(request.error || new Error('เปิดฐานข้อมูลในเครื่องไม่สำเร็จ'));
    request.onblocked = () => reject(new Error('ฐานข้อมูลถูกเปิดค้างจากแท็บอื่น กรุณาปิดแท็บเก่าแล้วลองใหม่'));
  });
  return dbPromise;
}

export async function stateGet(key, fallback = null) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('state', 'readonly');
    const req = tx.objectStore('state').get(key);
    req.onsuccess = () => resolve(req.result ?? fallback);
    req.onerror = () => reject(req.error);
  });
}

export async function stateSet(key, value) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('state', 'readwrite');
    tx.objectStore('state').put(value, key);
    tx.oncomplete = () => resolve(value);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('บันทึกข้อมูลในเครื่องไม่สำเร็จ'));
  });
}

export async function stateDelete(key) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('state', 'readwrite');
    tx.objectStore('state').delete(key);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}

// ฟังก์ชันเฉพาะสำหรับรูปสินค้าแยกเก็บเป็น Blob เพื่อความลื่นไหลของระบบ
export async function imageGet(productId) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('images', 'readonly');
    const req = tx.objectStore('images').get(productId);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function imageSet(productId, blob) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('images', 'readwrite');
    tx.objectStore('images').put(blob, productId);
    tx.oncomplete = () => resolve(blob);
    tx.onerror = () => reject(tx.error);
  });
}

export async function imageDelete(productId) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('images', 'readwrite');
    tx.objectStore('images').delete(productId);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}

// อ่านทุกตารางในทรานแซกชันเดียว (ใช้ตอนเปิดแอป)
export async function readAllLocal() {
  const db = await openDatabase();
  const names = ['meta', ...Object.keys(TABLES)];
  return new Promise((resolve, reject) => {
    const tx = db.transaction(names, 'readonly');
    const reqs = {};
    for (const name of names) {
      const store = tx.objectStore(name);
      reqs[name] = name === 'meta' ? { keys: store.getAllKeys(), vals: store.getAll() } : store.getAll();
    }
    tx.oncomplete = () => {
      const out = {};
      for (const name of names) {
        out[name] = name === 'meta'
          ? Object.fromEntries(reqs.meta.keys.result.map((key, i) => [key, reqs.meta.vals.result[i]]))
          : reqs[name].result;
      }
      resolve(out);
    };
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('อ่านข้อมูลในเครื่องไม่สำเร็จ'));
  });
}

// เขียนหลายตารางในทรานแซกชันเดียว (สำเร็จทั้งหมดหรือไม่เขียนเลย)
// op: { store, clear?, put?: row[], del?: key[], entries?: {k:v} (เฉพาะ meta) }
export async function idbWrite(ops) {
  const list = (ops || []).filter(op => op.clear || op.put?.length || op.del?.length || (op.entries && Object.keys(op.entries).length));
  if (!list.length) return;
  const db = await openDatabase();
  const names = [...new Set(list.map(op => op.store))];
  return new Promise((resolve, reject) => {
    const tx = db.transaction(names, 'readwrite');
    for (const op of list) {
      const store = tx.objectStore(op.store);
      if (op.clear) store.clear();
      for (const row of op.put || []) store.put(row);
      for (const [key, value] of Object.entries(op.entries || {})) store.put(value, key);
      for (const key of op.del || []) store.delete(key);
    }
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('บันทึกข้อมูลในเครื่องไม่สำเร็จ'));
  });
}

export async function queueAdd(operation) {
  const db = await openDatabase();
  if (!queueClockReady) {
    if (!queueClockPromise) {
      queueClockPromise = queueList()
        .then(existing => {
          lastQueueTime = Math.max(0, ...existing.map(row => Number(row.createdAt || 0)));
          queueClockReady = true;
        })
        .finally(() => { queueClockPromise = null; });
    }
    await queueClockPromise;
  }
  lastQueueTime = Math.max(Date.now(), lastQueueTime + 1);
  const item = { ...operation, id: operation.id || crypto.randomUUID(), status: 'pending', tries: 0, createdAt: lastQueueTime };
  return new Promise((resolve, reject) => {
    const tx = db.transaction('queue', 'readwrite');
    tx.objectStore('queue').add(item);
    tx.oncomplete = () => resolve(item);
    tx.onerror = () => reject(tx.error);
  });
}

export async function queueList() {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('queue', 'readonly');
    const req = tx.objectStore('queue').getAll();
    req.onsuccess = () => resolve(req.result.sort((a, b) => a.createdAt - b.createdAt));
    req.onerror = () => reject(req.error);
  });
}

export async function queueUpdate(item) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('queue', 'readwrite');
    tx.objectStore('queue').put(item);
    tx.oncomplete = () => resolve(item);
    tx.onerror = () => reject(tx.error);
  });
}

export async function queueDelete(id) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('queue', 'readwrite');
    tx.objectStore('queue').delete(id);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}

export async function queueClear() {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('queue', 'readwrite');
    tx.objectStore('queue').clear();
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}
