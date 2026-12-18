import { todayKey } from '../core/config.js';
import { getState, saveState } from '../data/repository.js';
import { getSupabase } from '../data/supabase.js';
import { queueAdd } from '../data/idb.js';

const DEVICE_KEY = 'smartpos-device-id-v1';
const DAILY_NAMESPACE = 'SMARTPOS_DAILY_REGISTER:';
export function getDeviceId() {
  let id = localStorage.getItem(DEVICE_KEY);
  if (!id) { id = crypto.randomUUID(); localStorage.setItem(DEVICE_KEY, id); }
  return id;
}

export async function getDailyRegisterId(date = todayKey()) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-1', new TextEncoder().encode(DAILY_NAMESPACE + date)));
  const hex = [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-5${hex.slice(13,16)}-8${hex.slice(17,20)}-${hex.slice(20,32)}`;
}

async function createOfflineRegister(askOpeningCash, clientError = null) {
  const state = getState();
  const businessDate = todayKey();
  if (state.currentShift?.business_date === businessDate) return state.currentShift;
  const openingCash = await askOpeningCash();
  if (openingCash === null) return null;
  const shiftId = await getDailyRegisterId(businessDate);
  const register = {
    shift_id:shiftId, business_date:businessDate, status:'OPEN', opening_cash:Number(openingCash),
    opened_at:new Date().toISOString(), closed_at:null, local_only:true
  };
  state.currentShift = register;
  await queueAdd({ type:'open-register', args:{ p_opening_cash:Number(openingCash), p_device_id:getDeviceId() }, businessDate });
  await saveState();
  if (clientError) console.warn('[SMART-POS] daily register queued for sync:', clientError.message || clientError);
  return register;
}

export async function ensureDailyRegister(askOpeningCash) {
  const state = getState();
  const businessDate = todayKey();
  const client = await getSupabase();
  if (!navigator.onLine || !client) return createOfflineRegister(askOpeningCash);

  const deviceId = getDeviceId();
  let opening = null;
  let result = await client.rpc('ensure_daily_register', { p_opening_cash:null, p_device_id:deviceId });
  if (result.error && String(result.error.message || '').includes('OPENING_CASH_REQUIRED')) {
    opening = await askOpeningCash();
    if (opening === null) return null;
    result = await client.rpc('ensure_daily_register', { p_opening_cash:Number(opening), p_device_id:deviceId });
  }
  if (result.error) {
    const message = String(result.error.message || result.error);
    if (/Failed to fetch|NetworkError|Network request failed|fetch failed|Load failed|timeout|ERR_INTERNET/i.test(message)) {
      return createOfflineRegister(opening === null ? askOpeningCash : async () => opening, result.error);
    }
    throw result.error;
  }
  const register = result.data;
  if (register.business_date !== businessDate) throw new Error('วันที่ทะเบียนเงินสดจากเซิร์ฟเวอร์ไม่ตรงกับวันที่ของร้าน');
  state.currentShift = register;
  await saveState();
  return register;
}
