// เก็บภาพข้อมูลก่อนแก้ไข เพื่อคืนค่าหน้าจอหากบันทึก IndexedDB ไม่สำเร็จ
const clone = value => typeof structuredClone === 'function'
  ? structuredClone(value)
  : JSON.parse(JSON.stringify(value));

export function captureState(...targets) {
  const snapshots = targets.filter(Boolean).map(target => ({ target, value:clone(target), array:Array.isArray(target) }));
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    for (const { target, value, array } of snapshots) {
      if (array) target.splice(0, target.length, ...value);
      else {
        for (const key of Object.keys(target)) delete target[key];
        Object.assign(target, value);
      }
    }
  };
}
