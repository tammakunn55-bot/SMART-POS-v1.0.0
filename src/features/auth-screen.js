// ระบบหน้าลงชื่อเข้าใช้: ผูกปุ่มบันทึก Supabase และเข้าสู่ระบบ พร้อมแสดงข้อผิดพลาด
export function bindAuthControls({ $, saveSupabaseConfig, signIn, loadLocalState, startApp, showMessage }) {
  const saveButton = $('save-config');
  const signInButton = $('sign-in');

  if (!saveButton || !signInButton) {
    throw new Error('ไม่พบปุ่มบันทึกการเชื่อมต่อหรือเข้าสู่ระบบใน index.html');
  }

  // ผูกปุ่มก่อนโหลดฐานข้อมูลในเครื่อง เพื่อไม่ให้หน้าล็อกอินค้าง
  saveButton.onclick = async () => {
    saveButton.disabled = true;
    try {
      await saveSupabaseConfig($('cfg-url').value, $('cfg-key').value);
      showMessage('บันทึกการตั้งค่าในเครื่องแล้ว กรุณากดเข้าสู่ระบบ');
    } catch (error) {
      showMessage(error?.message || 'บันทึกการเชื่อมต่อไม่สำเร็จ', true);
    } finally {
      saveButton.disabled = false;
    }
  };

  signInButton.onclick = async () => {
    signInButton.disabled = true;
    try {
      await signIn($('auth-email').value, $('auth-password').value);
      await loadLocalState();
      await startApp();
    } catch (error) {
      showMessage(error?.message || String(error) || 'เข้าสู่ระบบไม่สำเร็จ', true);
    } finally {
      signInButton.disabled = false;
    }
  };
}

// โหลดค่าการเชื่อมต่อเดิม; หากฐานข้อมูลในเครื่องมีปัญหาให้แจ้ง แต่ไม่ยกเลิกปุ่มที่ผูกไว้แล้ว
export async function loadSavedAuthConfig({ $, getSupabaseConfig, loadLocalState, showMessage }) {
  try {
    await loadLocalState();
    const config = await getSupabaseConfig();
    if (config) {
      $('cfg-url').value = config.url;
      $('cfg-key').value = config.key;
    }
    return true;
  } catch (error) {
    showMessage(`เริ่มต้นฐานข้อมูลในเครื่องไม่สำเร็จ: ${error?.message || error}`, true);
    console.error('SMART-POS startup/local database error:', error);
    return false;
  }
}
