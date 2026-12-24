// จัดการการเชื่อมต่อ การเข้าสู่ระบบ และเจ้าของร้านบน Supabase
import { stateGet, stateSet } from './idb.js';

const CONFIG_KEY = 'supabase-config-v1';
let client = null;

export async function saveSupabaseConfig(url, key) {
  const config = { url: String(url || '').trim().replace(/\/$/, ''), key: String(key || '').trim() };
  let parsedUrl;
  try { parsedUrl = new URL(config.url); }
  catch { throw new Error('Supabase URL ไม่ถูกต้อง'); }
  if (parsedUrl.protocol !== 'https:' || !parsedUrl.hostname) throw new Error('Supabase URL ไม่ถูกต้อง');
  if (config.key.length < 20) throw new Error('Supabase anon/publishable key ไม่ถูกต้อง');
  await stateSet(CONFIG_KEY, config);
  client = null;
  return config;
}

export async function getSupabaseConfig() { return stateGet(CONFIG_KEY, null); }

export async function getSupabase() {
  if (client) return client;
  const config = await getSupabaseConfig();
  if (!config) return null;
  if (!window.supabase?.createClient) throw new Error('โหลด Supabase SDK ไม่สำเร็จ กรุณาตรวจอินเทอร์เน็ต');
  client = window.supabase.createClient(config.url, config.key, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
  });
  return client;
}

export async function signIn(email, password) {
  const supabase = await getSupabase();
  if (!supabase) throw new Error('กรุณาตั้งค่า Supabase ก่อน');
  const { data, error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
  if (error) throw error;
  return data;
}

export async function signOut() {
  const supabase = await getSupabase();
  if (supabase) {
    const { error } = await supabase.auth.signOut();
    if (error) throw error;
  }
}

export async function getSession() {
  const supabase = await getSupabase();
  if (!supabase) return null;
  const { data, error } = await supabase.auth.getSession();
  if (error) throw error;
  return data.session;
}

export async function hashOwnerPin(pin) {
  if (!crypto.subtle) throw new Error('อุปกรณ์นี้ไม่รองรับการเข้ารหัส PIN ที่ปลอดภัย');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(String(pin)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 150000, hash: 'SHA-256' }, key, 256);
  const hex = bytes => [...bytes].map(x => x.toString(16).padStart(2, '0')).join('');
  return `pbkdf2$150000$${hex(salt)}$${hex(new Uint8Array(bits))}`;
}

export async function bootstrapOwner(name, pin) {
  const supabase = await getSupabase();
  const pinHash = await hashOwnerPin(pin);
  const { data, error } = await supabase.rpc('bootstrap_first_owner', { p_name: name.trim(), p_pin: pinHash });
  if (error) throw error;
  return data;
}
