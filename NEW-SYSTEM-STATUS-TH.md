# SMART-POS v1.0.0 — New System Candidate

## สถานะ
ชุดนี้เป็น Candidate ระยะที่ 1 สำหรับปรับโครงสร้างระบบขาย โดยยึด `SMART-POS-v1.0.0-modules-reviewed` เป็นฐาน เพราะมี `auth-screen.js` และกำหนด `APP_VERSION = 1.0.0` อยู่แล้ว

## สิ่งที่ปรับในรอบนี้
1. รวมตัวควบคุมกระบวนการขายไว้ที่ `src/features/sales.js` (เปลี่ยนจาก `sales-operations.js`)
2. เพิ่ม `prepareLocalSale()` ใน `src/data/repository.js` เพื่อสร้างรายการขายและคำนวณสต็อก/ลูกหนี้แบบไม่แก้ state จริง
3. เพิ่ม `commitSaleTransaction()` เพื่อเขียนคิวขาย + บิล + สต็อก + ลูกหนี้ + การล้างตะกร้าใน IndexedDB transaction เดียว
4. ปรับ `submitSale()` ให้เตรียมข้อมูลก่อน แล้ว commit แบบ atomic ก่อนแสดงผลว่าได้บันทึกในเครื่อง
5. เปลี่ยนชื่อ cache ของ Service Worker เพื่อไม่ใช้ shell cache ชุดเดิม
6. เพิ่ม test ยืนยันว่า prepare sale ไม่แก้สต็อกและไม่ล้างตะกร้าก่อน commit

## หลักการทำงานของการขาย
- `sales.js` เป็นตัวควบคุม workflow ของการขาย
- `repository.js` เตรียมข้อมูลและ commit ข้อมูลในเครื่อง
- `idb.js` เป็นชั้น IndexedDB
- `sync-engine.js` ส่งคิวที่ commit แล้วไป Supabase ผ่าน RPC `create_sale`
- SQL เดิมยังคงใช้ schema version 102 ตามไฟล์ฐานเดิม ไม่ได้เปลี่ยนเลข schema โดยพลการ

## ข้อจำกัดที่ยังไม่ถือว่าเสร็จ
- ยังไม่ได้ทดสอบ IndexedDB transaction failure บน Safari/iPad จริง
- ยังไม่ได้ทดสอบการขายพร้อมกันจาก 2 เครื่องและการล็อกสต็อกที่ Supabase
- ยังไม่ได้ทดสอบการเชื่อมต่อ Supabase จริง
- ชุด Tax มีไฟล์ใหม่หลายตัวที่ต้องตรวจ dependency และ SQL ให้ครบก่อนเชื่อมเข้าหน้าจอจริง จึงยังไม่คัดลอกเข้ามาแบบไม่ตรวจ
- ยังไม่ได้รวม SQL patches เป็น `FULL-INSTALL.sql`; ไฟล์ SQL เดิมถูกเก็บไว้โดยไม่แก้ไข
- ยังไม่ได้ Deploy หรือแก้ไข GitHub/Supabase

## วิธีทดสอบ
จากโฟลเดอร์โครงการ รัน:
```bash
node --test
```
ผลทดสอบในสภาพแวดล้อมนี้: 13 tests ผ่าน, 0 failed
และตรวจ syntax JavaScript: 28 ไฟล์ผ่าน `node --check`

## คำเตือน
ไฟล์นี้เป็น Candidate สำหรับตรวจทานและทดสอบต่อ ไม่ใช่ชุดที่ยืนยันแล้วว่าสามารถนำไปทับ GitHub หรือรัน SQL บน Supabase production ได้ทันที

## ความคืบหน้ารอบที่ 2: ตรวจเส้นทางขายและความปลอดภัยฝั่ง Supabase

ตรวจสอบ `sales.js` → `repository.js` → `idb.js` → `sync-engine.js` → `create_sale()` แล้วพบว่า SQL เดิมและ patch เดิมยังมีช่องว่างสำคัญ:
- `create_sale()` รุ่นเดิมไม่ป้องกันคำสั่งขายซ้ำในกรณีเซิร์ฟเวอร์บันทึกสำเร็จแต่เครื่องไม่ได้รับคำตอบ
- RPC เดิมไม่ได้บังคับใช้ `p_allow_negative` จึงอาจตัดสต็อกจนติดลบเมื่อขายจากหลายเครื่อง
- RPC เดิมไม่ได้ตรวจยอดรวมที่คำนวณจากฐานข้อมูลเทียบกับยอดที่เครื่องส่งมา
- การขายเชื่อควรล็อกแถวลูกค้าขณะตรวจวงเงิน เพื่อป้องกันการขายพร้อมกันเกินวงเงิน

จึงเพิ่ม `PATCH-sale-transaction-v1.sql` เป็น patch ทบทวนสำหรับแทนที่ `create_sale()` โดยเพิ่ม:
1. ตรวจเจ้าของและตรวจว่า `p_user_id` เป็นบัญชีเจ้าของที่กำลังล็อกอินจริง
2. ตรวจวิธีชำระ รายการ จำนวน ราคา ส่วนลด และยอดสุทธิ
3. ล็อก variant ตามลำดับ UUID ก่อนตัดสต็อก และตรวจสต็อกตาม `p_allow_negative`
4. ตรวจหน่วยย่อยว่าเป็นของ variant ที่ขายจริง
5. ล็อกลูกค้าและตรวจวงเงินก่อนเพิ่มหนี้
6. ใช้ `applied_operations` กันคำสั่งขายเดิมถูกประมวลผลซ้ำ
7. ปิด tax mode ไว้ที่ `NONE` ใน build นี้ จนกว่าจะรวมโมดูลภาษีและทดสอบครบ

### ผลทดสอบรอบที่ 2
- Node tests: 16 ผ่าน, 0 ล้มเหลว
- เพิ่ม static contract tests สำหรับเงื่อนไขความปลอดภัยของ `create_sale()`
- ยังไม่ได้รัน SQL บน PostgreSQL/Supabase จริง และยังไม่ได้ทดสอบพร้อมกันหลายเครื่อง
- `PATCH-sale-transaction-v1.sql` เป็นไฟล์ตรวจทาน ยังไม่ถูกรวมเข้ากับ `supabase_setup_sql.txt` และห้ามถือว่าเป็น SQL ติดตั้งสมบูรณ์
- ต้องทดสอบ SQL syntax และ transaction บน Supabase staging ก่อนนำไปใช้จริง

## ความคืบหน้ารอบที่ 3: ตัดทางขายเก่าและรวม SQL สำหรับตรวจทาน
- ลบ `applyLocalSale()` รุ่นเดิมที่แก้ state ทันทีออกจาก `repository.js` เพื่อให้เหลือเส้นทางเตรียมขาย `prepareLocalSale()` และ commit `commitSaleTransaction()` เท่านั้น
- ปรับ domain tests ให้ทดสอบ workflow ใหม่ ไม่ใช่ฟังก์ชันขายเก่าที่เลิกใช้แล้ว
- สร้าง `FULL-INSTALL-v1.0.0-DRAFT.sql` โดยรวม SQL ตาม dependency และทำให้ติดตั้งฐานใหม่ก่อนลงทะเบียนเจ้าของได้
- เพิ่ม `SQL-REVIEW-TH.md` อธิบายลำดับและข้อจำกัด
- เพิ่ม static contract tests สำหรับ SQL รวม

### ผลทดสอบรอบที่ 3
- Node tests: 20 tests ผ่าน, 0 failed
- SQL ยังไม่ได้ parse หรือ execute ด้วย PostgreSQL จริง จึงยังเป็น DRAFT เท่านั้น
- SQL draft นี้ใช้กับ Supabase project ใหม่เพื่อ staging เท่านั้น ไม่ใช่ migration สำหรับฐานที่มีข้อมูล

## รอบที่ 4: แยกโมดูลธุรกิจ

เพิ่ม/แยกไฟล์ตามหน้าที่ดังนี้:
- `src/features/products.js` — โมดูลจัดการสินค้า (ย้ายจาก `product-management.js` และเปลี่ยน factory เป็น `createProducts`)
- `src/features/purchasing.js` — จัดซื้อและรับสินค้า
- `src/features/returns.js` — คืนสินค้า
- `src/features/customer-payments.js` — รับชำระหนี้ลูกค้า
- `src/features/supplier-payments.js` — จ่ายเจ้าหนี้
- `src/features/cash-management.js` — รายรับ/รายจ่าย
- `src/features/reports.js` — รายงาน (มีอยู่แล้ว คงไว้และเชื่อมต่อ)

`app.js` ทำหน้าที่ประกอบโมดูลและส่ง dependency ให้แต่ละโมดูล ส่วน `service-worker.js` เพิ่มไฟล์ใหม่ใน shell cache และเปลี่ยน cache key เพื่อไม่ใช้ JavaScript คนละรุ่นปะปนกัน

การตรวจสอบรอบนี้: `node --test` ผ่าน 22/22 และ `node --check` ผ่านทุกไฟล์ JavaScript ใน `src/` การทดสอบนี้ยืนยันสัญญาไฟล์และ syntax เท่านั้น ยังไม่ได้ทดสอบหน้าจอ Safari/iPad, IndexedDB จริง, Supabase จริง หรือการทำงานพร้อมกันหลายอุปกรณ์

ข้อจำกัดที่ยังต้องแก้ในรอบต่อไป: การคืนสินค้า, รับชำระหนี้, จ่ายเจ้าหนี้, รับสินค้า และบันทึกเงินสด ยังใช้การบันทึกคิวกับการบันทึก state แยกขั้นตอน และบางฟังก์ชันแก้ state ในหน่วยความจำก่อนบันทึกถาวร จึงยังไม่ถือว่าเป็น atomic transaction แบบเดียวกับการขาย


## รอบที่ 5: รวมการเขียนคิวซิงก์กับข้อมูลธุรกิจใน IndexedDB

เพิ่ม `buildStateWriteOps()` และ `commitOperationState()` ใน `src/data/repository.js` โดยใช้ `idbWrite()` ให้เขียนข้อมูลธุรกิจและคิวใน transaction เดียวกันของ IndexedDB

นำไปใช้กับการทำงานหลัก:
- รับสินค้า: คิว `receive-goods` + สต็อก + ประวัติรับสินค้า
- คืนสินค้า: คิว `return` + สต็อก + ประวัติการคืนในบิล
- รับชำระหนี้: คิว `customer-payment` + ยอดหนี้ลูกค้า + รายการเงินสด
- จ่ายเจ้าหนี้: คิว `pay-payable` + สถานะเจ้าหนี้ + รายการเงินสด
- รายรับ/รายจ่าย: คิว `cash-entry` + รายการเงินสด
- สินค้า: ปรับสต็อกหลายรายการ, ปรับสต็อกรายตัว, ปิดขาย/ลบสินค้า ใช้การ commit คิวและข้อมูลร่วมกัน

`commitOperationState()` รองรับงานซิงก์หนึ่งรายการหรือหลายรายการ และเพิ่มคิวพร้อมข้อมูลใน transaction เดียว หาก IndexedDB transaction abort จะไม่มีการบันทึกคิว/ข้อมูลธุรกิจเพียงบางส่วนในฐานข้อมูลภายในเครื่อง

### ผลตรวจสอบรอบที่ 5
- Node tests: 24 ผ่าน, 0 ล้มเหลว
- JavaScript syntax: ตรวจทุกไฟล์ใน `src/` และ `tests/` ผ่าน `node --check`
- เพิ่ม contract tests ตรวจว่าห้า workflow ธุรกิจใช้ atomic commit และ `app.js` ส่ง dependency ให้โมดูล
- เปลี่ยน Service Worker cache key เป็น `smart-pos-v100-modular-round5-atomic-queue`

### ข้อจำกัดที่ยังเหลือ
- ยังไม่มีการทดสอบ IndexedDB จริงด้วย Safari/iPad หรือจำลอง transaction abort ใน browser
- โมดูลบางจุดยังแก้ object ในหน่วยความจำก่อนเริ่ม commit; ถ้า commit ล้มเหลวต้องเพิ่ม rollback ของ state ใน memory เพื่อให้หน้าจอกลับมาตรงกับข้อมูลถาวรทันที
- การแก้ไขข้อมูลหลักสินค้า/หมวดหมู่/ผู้จำหน่ายบางรายการยังใช้ master-data sync แยกจากคิวธุรกรรม
- ยังไม่ได้ทดสอบ Supabase staging, PostgreSQL concurrency หรือการทำงานพร้อมกัน 2–3 อุปกรณ์
- SQL ยังเป็น DRAFT; ไม่มีการ deploy หรือแก้ฐานข้อมูลจริง

## รอบที่ 6: คืนค่า state เมื่อบันทึกไม่สำเร็จ และแก้ dependency รับสินค้า

แก้ไขเพิ่มเติมจากการตรวจโค้ดรอบที่ 5:
- เพิ่ม `src/data/state-rollback.js` สำหรับเก็บสำเนาข้อมูลก่อนแก้ไข และคืนค่า object/array เดิมเมื่อการบันทึกถาวรล้มเหลว
- เพิ่ม rollback ในการรับสินค้า, คืนสินค้า, รับชำระหนี้, จ่ายเจ้าหนี้, บันทึกรายรับ/รายจ่าย และการแก้ไข/ปรับสต็อกสินค้า
- แก้ `createPurchasing()` ให้รับ `commitOperationState` ผ่าน dependency injection จริง เพราะเดิม app ส่งให้แต่ factory ไม่ได้ประกาศรับ ทำให้เส้นทางรับสินค้าเรียกตัวแปรที่ไม่มีอยู่
- ปรับการยกเลิกคิวลบสินค้าเดิมตอนเปิดขายใหม่ ให้ลบคิวและบันทึกสถานะสินค้าใน IndexedDB transaction เดียวกัน
- เพิ่มไฟล์ rollback ลง Service Worker shell และเปลี่ยน cache key เป็น `smart-pos-v100-modular-round6-rollback`
- เพิ่ม tests สำหรับ rollback, dependency รับสินค้า และการลบคิวใน transaction เดียว

### ผลตรวจสอบรอบที่ 6
- Node tests: 29 ผ่าน, 0 ล้มเหลว
- JavaScript syntax: ตรวจไฟล์ `.js` และ `.mjs` ใน `src/` และ `tests/` ด้วย `node --check`

### ข้อจำกัดที่ยังเหลือ
- rollback นี้ทดสอบด้วย unit test ของการคืน object/array ไม่ใช่การจำลอง IndexedDB transaction abort บน Safari จริง
- ยังไม่ได้ทดสอบ PWA บน iPad/iPhone, Supabase staging, PostgreSQL concurrency หรือการทำงานพร้อมกัน 2–3 อุปกรณ์
- การแนบไฟล์ใบส่งสินค้าขึ้น Storage ก่อน commit อาจเหลือไฟล์แนบที่ไม่ได้ถูกอ้างอิง หากการบันทึกธุรกรรมในเครื่องล้มเหลว
- การแก้ไข master data บางประเภท เช่น เพิ่ม/แก้ข้อมูลสินค้าและหมวดหมู่ ยังมีเส้นทางบันทึก/ซิงก์แยกจากคิวธุรกรรม ต้องตรวจต่อ
- SQL ยังคงเป็น DRAFT; ไม่มีการ deploy หรือแก้ไข GitHub/Supabase

## รอบที่ 7: แยกข้อผิดพลาดซิงก์ที่ลองใหม่ได้กับข้อผิดพลาดที่ต้องตรวจสอบ

เพิ่ม `src/services/sync-policy.js` เพื่อไม่ให้ระบบตีความข้อผิดพลาดทุกชนิดเหมือนกัน:
- ปัญหาเครือข่าย, timeout, HTTP 408/425/429 และ HTTP 5xx จะคงคิวเป็น `pending` และหยุดรอบนั้นเพื่อรอลองใหม่
- SQLSTATE กลุ่ม connection/transaction/resource failure จะคงคิวไว้ลองใหม่
- HTTP 4xx ทั่วไป, สิทธิ์ไม่ผ่าน และข้อมูลไม่ถูกต้อง จะเป็น `failed` เพื่อให้เจ้าของตรวจสอบ ไม่วนส่งซ้ำไม่สิ้นสุด
- HTTP 409 หรือ SQLSTATE 23505 จะลองซ้ำได้จำกัด 2 ครั้ง เพราะอาจเป็นคำขอซ้ำที่อีกคำขอหนึ่งเพิ่งบันทึกสำเร็จแล้ว
- ข้อความข้อผิดพลาดเก็บ HTTP status และ database code เพิ่มเติม เพื่อช่วยตรวจสอบรายการซิงก์ที่ล้มเหลว
- JWT expired ไม่ถูกจัดเป็นปัญหาเครือข่ายอีกต่อไป แต่แสดงเป็นข้อผิดพลาดที่ต้องแก้การเข้าสู่ระบบก่อน

ตรวจ SQL idempotency จากไฟล์ DRAFT:
- การขายใช้ `applied_operations` ด้วย key จากเลขที่บิล
- การคืนสินค้าใช้ `applied_operations` และเก็บผลลัพธ์เดิมเพื่อคืนเมื่อมีการส่งซ้ำ
- การปรับสต็อก, รับชำระหนี้ และจ่ายเจ้าหนี้ใช้ `applied_operations`
- รับสินค้าใช้ unique `purchase_orders.client_ref`
- รายรับ/รายจ่ายใช้ unique `cash_entries.operation_ref`

ข้อควรระวัง: รับสินค้าและรายรับ/รายจ่ายอาศัย unique constraint เป็นตัวกันรายการซ้ำ หากเกิดการส่งพร้อมกันด้วย operation ref เดียวกัน อาจได้ unique-violation กลับมาหนึ่งครั้ง จึงเพิ่มการลองซ้ำแบบจำกัดไว้ใน sync policy; ยังต้องทดสอบ race condition บน PostgreSQL staging จริงก่อนใช้งาน

### ผลตรวจสอบรอบที่ 7
- Node tests: 37 ผ่าน, 0 ล้มเหลว
- JavaScript syntax: ตรวจทุกไฟล์ `.js` และ `.mjs` ใน `src/` และ `tests/`
- Service Worker เพิ่ม `sync-policy.js` ใน offline shell และเปลี่ยน cache key เป็น `smart-pos-v100-modular-round7-sync-policy`

### ข้อจำกัดที่ยังเหลือ
- การทดสอบรอบนี้เป็น unit/contract tests ไม่ได้จำลอง Supabase/PostgreSQL ตอบกลับช้าแล้ว commit สำเร็จจริง
- ยังไม่ได้ทดสอบ race condition จาก 2–3 อุปกรณ์
- ยังไม่ได้ทดสอบ Safari/iPad และ PWA จริง
- SQL ยังคงเป็น DRAFT และไม่มีการ Deploy หรือแก้ไข GitHub/Supabase


## รอบที่ 8: ตรวจจับข้อมูลสินค้าขัดแย้งระหว่างอุปกรณ์

เพิ่มการตรวจจับกรณีสินค้าในเครื่องยังมีการแก้ไขค้างอยู่ แต่ `updated_at` บนเซิร์ฟเวอร์เปลี่ยนไปจากเวอร์ชันที่เครื่องเคยดึงมา:
- เก็บข้อมูลในเครื่องไว้ ไม่เขียนทับอัตโนมัติ
- เก็บ snapshot ของข้อมูลสินค้าจากเซิร์ฟเวอร์ไว้ใน `syncConflict`
- หลังซิงก์สินค้าและรุ่นสินค้าสำเร็จ จะอ่าน `updated_at` ที่เซิร์ฟเวอร์ยืนยันกลับมาเก็บเป็น baseline; เพิ่ม `editRev` ให้เส้นทางแก้ไขสินค้าที่เดิมไม่ได้เพิ่ม revision
- หยุดส่งสินค้าแถวนั้นใน `syncMasterData()` จนกว่าเจ้าของจะเลือกแนวทาง
- เพิ่มตัวเลขรายการขัดแย้งใน `syncStatus()` และแจ้งในศูนย์ข้อผิดพลาด
- เพิ่มหน้าต่างให้เลือก “ใช้ข้อมูลเซิร์ฟเวอร์” หรือ “เก็บข้อมูลเครื่องนี้” โดยต้องยืนยันก่อน
- กรณีรุ่นสินค้าถูกแก้จากอุปกรณ์อื่น จะดึงข้อมูลหน่วยย่อยล่าสุดมาประกอบ snapshot และตรวจชื่อ บาร์โค้ด SKU ราคา ทุน สถานะ และหน่วยย่อย
- เพิ่มการอัปโหลดรูปที่ค้างในเครื่องไปยัง Storage bucket `product-images` ที่ path `p/{productId}.jpg`; เมื่อบันทึกรายการสินค้าสำเร็จจึงเปลี่ยนเป็น public URL และล้าง Data URL ในเครื่อง
- การลบรูปจะส่ง `image_url: null` อย่างชัดเจน ส่วนสินค้าไม่มีการเปลี่ยนรูปจะไม่ส่งค่าว่างไปทับ URL เดิม
- การนำเข้ารูปจำนวนมากทำเครื่องหมายสินค้าเป็น dirty เพิ่ม revision และเรียกซิงก์หลังนำเข้า
- เพิ่มส่วนตั้งค่า bucket `product-images` ใน SQL DRAFT พร้อม policy ให้อ่านรูปแบบ public แต่ให้เฉพาะเจ้าของที่ผ่าน `is_pos_owner()` อัปโหลด/แก้ไข/ลบได้
- เปลี่ยน Service Worker cache key เป็น `smart-pos-v100-modular-round8-master-conflicts`

### ผลตรวจสอบรอบที่ 8
- เพิ่ม contract tests ตรวจการตรวจจับ conflict, การหยุด blind overwrite และตัวเลือกแก้ conflict
- Node tests: 44 ผ่าน, 0 ล้มเหลว
- JavaScript syntax: ตรวจไฟล์ `.js` และ `.mjs` ใน `src/` และ `tests/` ด้วย `node --check`

### ข้อจำกัด
- การตรวจ conflict ของแถวสินค้าใช้ `products.updated_at`; รุ่นสินค้าใช้ฟิลด์นิยามที่เปรียบเทียบจาก `product_variants.updated_at`
- ส่งข้อมูลสินค้าโดยใช้ snapshot ที่คงที่ ป้องกันการแก้ไขระหว่างส่งปะปนในคำขอเดียว และบันทึก timestamp ที่เซิร์ฟเวอร์ยืนยันหลัง upsert แถวแม่/รุ่นสินค้าแต่ละช่วง เพื่อไม่ให้การเขียนที่สำเร็จบางส่วนถูกเข้าใจผิดว่าเป็น conflict จากอุปกรณ์อื่น
- ยังไม่มี server-side compare-and-swap RPC สำหรับการป้องกัน race ระหว่างการตรวจและการเขียนจริง หากมีอีกเครื่องแก้หลังจากเครื่องนี้ตรวจ conflict แล้วแต่ก่อน upsert ยังมีช่อง race อยู่
- การจัดการ conflict ในรอบนี้ครอบคลุมสินค้า/รุ่นสินค้า ยังไม่ครอบคลุมหมวดหมู่ ลูกค้า และผู้จำหน่าย
- ยังไม่ได้ทดสอบบน Supabase/PostgreSQL จริง, Safari/iPad หรือ 2–3 อุปกรณ์พร้อมกัน
- SQL ยังคงเป็น DRAFT และไม่มีการ deploy หรือแก้ GitHub/Supabase
