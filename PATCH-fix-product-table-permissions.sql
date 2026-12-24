-- SMART-POS v1.0.0
-- แก้สิทธิ์การเข้าถึงตารางที่ระบบซิงก์และดึงข้อมูลหลักใช้งาน
-- รันใน Supabase Dashboard > SQL Editor ด้วยสิทธิ์เจ้าของโปรเจกต์
-- ไม่ลบข้อมูล ไม่แก้โครงสร้างตาราง และไม่ปิด RLS

BEGIN;

GRANT USAGE ON SCHEMA public TO authenticated;

-- แอปต้องอ่านและ upsert รุ่นสินค้า/ราคา/บาร์โค้ด
GRANT SELECT, INSERT, UPDATE
ON TABLE public.product_variants
TO authenticated;

-- แอปอ่านรายการสินค้าที่ถูกลบเพื่อให้ทุกอุปกรณ์ตรงกัน
GRANT SELECT
ON TABLE public.product_deletions
TO authenticated;

COMMIT;

-- ตรวจสอบสิทธิ์ระดับตาราง
SELECT table_name, privilege_type
FROM information_schema.role_table_grants
WHERE grantee = 'authenticated'
  AND table_schema = 'public'
  AND table_name IN ('product_variants', 'product_deletions')
ORDER BY table_name, privilege_type;

-- ตรวจสอบนโยบาย RLS ที่เกี่ยวข้อง
SELECT tablename, policyname, cmd, roles
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename IN ('product_variants', 'product_deletions')
ORDER BY tablename, policyname;
