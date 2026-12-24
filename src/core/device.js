// จัดการรหัสประจำอุปกรณ์ที่ใช้กับระบบ
const DEVICE_KEY = 'smartpos-device-id-v1';
export function getDeviceId() {
  let id = localStorage.getItem(DEVICE_KEY);
  if (!id) { id = crypto.randomUUID(); localStorage.setItem(DEVICE_KEY, id); }
  return id;
}
