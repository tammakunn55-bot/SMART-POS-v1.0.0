// ตั้งค่ากลางของโปรแกรม เช่น เวอร์ชัน รูปแบบตัวเลข และวันที่
export const APP_NAME = 'SMART-POS';
export const APP_VERSION = '1.0.2';
// ชื่อฐานข้อมูลในเครื่องคงเดิมเพื่อให้ข้อมูลและคิวที่ค้างอยู่ยังอยู่ครบ (ย้ายข้อมูลอัตโนมัติตอนเปิดครั้งแรก)
export const DB_NAME = 'smart-pos-v100';
export const DB_VERSION = 3;
// ต้องตรงกับ pos_schema_version() ในฐานข้อมูล
export const SCHEMA_VERSION = 102;
export const BUSINESS_TIME_ZONE = 'Asia/Bangkok';
export const money = value => new Intl.NumberFormat('th-TH', { style: 'currency', currency: 'THB' }).format(Number(value || 0));
export const roundMoney = value => Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
export const newId = () => crypto.randomUUID();
export const todayKey = (date = new Date()) => {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: BUSINESS_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
  return parts;
};
