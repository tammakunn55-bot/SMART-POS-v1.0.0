import { DB_NAME, DB_VERSION } from '../core/config.js';

let dbPromise;
let queueClockReady = false;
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
    };
    request.onsuccess = () => resolve(request.result);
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

export async function queueAdd(operation) {
  const db = await openDatabase();
  if (!queueClockReady) {
    const existing = await queueList();
    lastQueueTime = Math.max(0, ...existing.map(row => Number(row.createdAt || 0)));
    queueClockReady = true;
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
