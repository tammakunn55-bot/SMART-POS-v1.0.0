export const APP_NAME = 'SMART-POS';
export const APP_VERSION = '1.0.0';
export const DB_NAME = 'smart-pos-v100';
export const DB_VERSION = 1;
export const BUSINESS_TIME_ZONE = 'Asia/Bangkok';
export const money = value => new Intl.NumberFormat('th-TH', { style: 'currency', currency: 'THB' }).format(Number(value || 0));
export const roundMoney = value => Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
export const newId = () => crypto.randomUUID();
export const todayKey = (date = new Date()) => {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: BUSINESS_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
  return parts;
};
