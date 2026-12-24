// บันทึกข้อผิดพลาดทั้งระบบไว้จุดเดียว (แสดงในหน้าวิเคราะห์ข้อมูล)
const KEY = 'smart-pos-error-log';
const LIMIT = 50;
let listener = () => {};

export function getErrors() {
  try { return JSON.parse(localStorage.getItem(KEY)) || []; } catch { return []; }
}
function store(rows) {
  try { localStorage.setItem(KEY, JSON.stringify(rows.slice(0, LIMIT))); } catch { /* พื้นที่เต็ม: ข้าม */ }
  listener();
}
export function logError(error, source = 'ระบบ') {
  const message = String(error?.message || error || 'ไม่ทราบสาเหตุ');
  const rows = getErrors();
  const same = rows.findIndex(row => row.message === message && row.source === source);
  const count = same < 0 ? 1 : rows.splice(same, 1)[0].count + 1;
  store([{ message, source, count, at: Date.now() }, ...rows]);
  return message;
}
export function showError(error, source = 'การทำงาน') { alert(logError(error, source)); }
export const clearErrors = () => store([]);
export const onErrorsChange = fn => { listener = fn; };
