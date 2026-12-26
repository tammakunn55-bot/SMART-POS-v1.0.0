// แยกข้อผิดพลาดที่ควรลองซิงก์ใหม่ออกจากข้อผิดพลาดที่ต้องให้เจ้าของตรวจสอบ
const NETWORK_ERROR = /Failed to fetch|NetworkError|Network request failed|fetch failed|Load failed|timeout|ERR_INTERNET|Bad Gateway|Service Unavailable|Gateway Time|Too Many Requests/i;

export function isRetryableSyncError(error, tries = 1) {
  const message = String(error?.message || error || '');
  if (NETWORK_ERROR.test(message)) return true;

  const status = Number(error?.status ?? error?.statusCode ?? error?.response?.status ?? 0);
  if ([408, 425, 429].includes(status) || status >= 500) return true;

  const code = String(error?.code || error?.hint?.code || '').toUpperCase();
  // SQLSTATE กลุ่ม connection, transaction rollback, resource unavailable
  if (/^(08|40|53|54|57P0)/.test(code)) return true;

  // ความขัดแย้งจาก unique key อาจเกิดจากอีกคำขอที่ใช้ operation ref เดียวกัน
  // ลองซ้ำได้จำกัด 2 ครั้ง เพื่อให้ RPC คืนผลเดิม; หากยังเกิดซ้ำให้ผู้ใช้ตรวจสอบ
  if ((code === '23505' || status === 409) && Number(tries) <= 2) return true;

  return false;
}

export function describeSyncError(error) {
  const message = String(error?.message || error || 'Unknown error');
  const status = error?.status ?? error?.statusCode ?? error?.response?.status;
  const code = error?.code;
  const details = [status ? `HTTP ${status}` : '', code ? `code ${code}` : ''].filter(Boolean).join(', ');
  return details ? `${message} (${details})` : message;
}
