# ตรวจสอบ SQL — SMART-POS v1.0.0

## ไฟล์รวมสำหรับตรวจทาน
`FULL-INSTALL-v1.0.0-DRAFT.sql` รวมไฟล์ตามลำดับ dependency สำหรับ **Supabase project ใหม่เท่านั้น**:

1. `supabase_setup_sql.txt` — ตารางและ RPC พื้นฐาน
2. `PATCH-sync-safety.sql` — `applied_operations` และการกันคำสั่งซ้ำ
3. `PATCH-security-returns.sql` — snapshot หน่วยย่อย/ต้นทุน, RLS และสิทธิ์ RPC
4. `PATCH-refunds.sql` — ตารางคืนสินค้า, RPC คืนเงิน และรายงาน
5. `PATCH-sale-transaction-v1.sql` — RPC ขายรุ่นสุดท้ายที่ตรวจสต็อก/วงเงิน/ยอดรวม
6. `PATCH-fix-product-table-permissions.sql` — สิทธิ์อ่าน/เขียนตารางที่แอปต้องใช้

## การเปลี่ยนที่จำเป็นตอนรวม
- นำ guard ใน `PATCH-security-returns.sql` ที่บังคับว่าต้องมีเจ้าของก่อนรันออกจากฉบับรวม เพราะฐานใหม่ต้องติดตั้ง RLS และ `bootstrap_first_owner()` ก่อน แล้วจึงให้เจ้าของลงทะเบียนผ่านแอปภายหลัง
- ตัด `BEGIN/COMMIT` ภายในแต่ละไฟล์ออก แล้วครอบด้วย transaction เดียว
- คงไฟล์ SQL เดิมและ patch แยกไว้เพื่อการตรวจสอบย้อนกลับ

## สิ่งที่ยังไม่ได้ยืนยัน
- ยังไม่ได้รัน PostgreSQL parser หรือทดสอบกับ Supabase staging จริง
- ยังไม่ได้ตรวจสอบ schema ที่มีอยู่เดิม/ฐาน production; ไฟล์นี้ห้ามใช้เป็น migration สำหรับฐานเดิม
- ยังไม่ได้ทดสอบการสร้างเจ้าของครั้งแรก, RLS, grants, storage bucket และการซิงก์จาก Safari/iPad
- การรวมไฟล์ไม่ได้หมายความว่า SQL ปลอดภัยสำหรับ production แล้ว

## ขั้นตอนที่ห้ามข้าม
1. สร้าง Supabase project ใหม่สำหรับ staging
2. ตรวจค่า URL/anon key ให้เป็นของ staging
3. ตรวจและรัน SQL draft บน staging เท่านั้น
4. ลงทะเบียนเจ้าของผ่านหน้าแอป
5. ทดสอบเพิ่มสินค้า, ซิงก์สินค้า, ขายเงินสด, ขายเชื่อ, สต็อกไม่พอ, ส่งคำสั่งเดิมซ้ำ, คืนสินค้า และรายงาน
6. ตรวจ RLS ด้วย authenticated และ anon ก่อนพิจารณา production

**ห้ามรันไฟล์นี้บน Supabase ร้านจริงหรือฐานที่มีข้อมูลอยู่** จนกว่าจะผ่านการทดสอบ staging และตรวจ schema diff ครบถ้วน
