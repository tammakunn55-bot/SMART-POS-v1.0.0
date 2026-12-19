export const APP_NAME = 'SMART-POS';
export const APP_VERSION = '1.0.0';
export const DB_NAME = 'smart-pos-v100';
export const DB_VERSION = 1;
export const BUSINESS_TIME_ZONE = 'Asia/Bangkok';
// Owner PIN: used to confirm sensitive actions (refund, stock adjustment, delete, discard, restore, close day).
export const PIN_MIN_LENGTH = 6;
export const PIN_MAX_ATTEMPTS = 5;      // wrong entries before the PIN prompt locks
export const PIN_LOCK_MS = 60 * 1000;   // how long it stays locked
export const PIN_GRACE_MS = 60 * 1000;  // a correct PIN is remembered this long so a short series of actions asks once
export const money = value => new Intl.NumberFormat('th-TH', { style: 'currency', currency: 'THB' }).format(Number(value || 0));
export const roundMoney = value => Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
export const newId = () => crypto.randomUUID();
const NETWORK_ERROR_PATTERN = /Failed to fetch|NetworkError|Network request failed|fetch failed|Load failed|timeout|timed out|ERR_INTERNET|ERR_NETWORK|abort/i;
const RETRYABLE_ERROR_PATTERN = /JWT expired|PGRST301|too many requests|bad gateway|service unavailable|gateway timeout|temporarily unavailable|connection (reset|refused|closed)/i;
const errorText = error => `${error?.message ?? error ?? ''} ${error?.code ?? ''}`;
export const isNetworkError = error => NETWORK_ERROR_PATTERN.test(errorText(error));
export const isMissingRpcError = (error, name) => new RegExp(`PGRST202|Could not find the function|function public\\.${name}.*does not exist`, 'i').test(errorText(error));
export const isRetryableError = error => isNetworkError(error) || RETRYABLE_ERROR_PATTERN.test(errorText(error));
export const todayKey = (date = new Date()) => {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: BUSINESS_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
  return parts;
};
// The shop's business day runs on Bangkok time (UTC+7, no daylight saving). Reports count what happened inside it.
export const businessDayRange = (key = todayKey()) => {
  const start = new Date(`${key}T00:00:00+07:00`);
  return { from: start.toISOString(), to: new Date(start.getTime() + 24 * 60 * 60 * 1000).toISOString() };
};
export const isBusinessToday = iso => !!iso && todayKey(new Date(iso)) === todayKey();

const DEVICE_KEY = 'smartpos-device-id-v1';
export function getDeviceId() {
  let id = localStorage.getItem(DEVICE_KEY);
  if (!id) { id = crypto.randomUUID(); localStorage.setItem(DEVICE_KEY, id); }
  return id;
}

