# SMART-POS v1.0.0 — Code & Contract Report

## 1. เป้าหมายและขอบเขต

โค้ดชุดนี้เป็น Clean Rewrite แยกจากไฟล์ HTML monolith รุ่นเดิม ไม่มีการนำ script patch, compatibility bridge หรือ repair layer จากต้นฉบับมาโหลดซ้อน เป้าหมายฐานข้อมูลเป็นร้านเดียว เจ้าของร้านหนึ่งบัญชี และใช้งานบัญชีเดียวกันบนอุปกรณ์ประมาณ 2–3 เครื่อง

- Supabase เป็นแหล่งข้อมูลกลาง
- IndexedDB เป็นฐานข้อมูลในเครื่องและเก็บคิว offline
- แต่ละเครื่องมี Device ID แยกกัน
- ทุกเครื่องใช้ทะเบียนเงินสดรายวันเดียวกันตามวันที่ `Asia/Bangkok`
- การขาย/คืน/ปรับสต็อก/รับสินค้า/รับชำระ/เงินสดเข้าออกใช้ RPC และคิวซิงก์

## 2. โครงสร้างไฟล์

| ไฟล์ | หน้าที่ |
|---|---|
| `index.html` | UI, layout, page containers, PWA metadata |
| `src/app.js` | event wiring, renderers, modal flows, sale, purchase, returns, reports |
| `src/core/config.js` | version, IndexedDB namespace, Bangkok date, money helpers, UUID |
| `src/data/idb.js` | IndexedDB stores: `state` และ `queue`; queue ordering and retry state |
| `src/data/supabase.js` | config, Supabase client, Auth, owner bootstrap PIN hash |
| `src/data/repository.js` | local state, master-data pull/merge, product/category/customer/supplier CRUD, cart and local sale |
| `src/services/daily-register.js` | device identity and deterministic daily-register UUID |
| `src/services/sync-engine.js` | master-data upsert, stock/debt seed, ordered transaction queue, retries and failure status |
| `service-worker.js` | offline shell, SDK precache, public product-image cache |
| `manifest.webmanifest` | PWA metadata and icons |
| `SMART-POS-v1.0.0-FULL-INSTALL.sql` | complete Fresh Install schema, RLS, storage, RPC and grants |
| `DEPLOYMENT.md` | Supabase and HTTPS deployment steps |
| `tests/` | static contracts and local domain tests |

## 3. Application modules and important functions

### Application / UI (`src/app.js`)

- `init()` — โหลด local state, Supabase config, binds UI and registers Service Worker.
- `startApp()` — checks schema version, Auth owner, pulls master data and initializes daily register.
- `openPage()` — bottom navigation.
- `renderCategories()` / `renderSaleProducts()` — main/subcategory filtering and product cards.
- `renderProducts()` — product filtering, adjustable page size and stock actions.
- `editProduct()` / `addProductDialog()` — product, barcode, image, variant and fraction editor.
- `importProductsCsv()` / `parseCsv()` — CSV import; `product-export` handler exports CSV.
- `openBarcodeScanner()` — camera barcode scan via html5-qrcode.
- `holdCurrentBill()` / `recallHeldBill()` — local held-bill flow.
- `submitSale()` — stock/credit checks, local bill, RPC queue and receipt.
- `printReceipt()` — browser print / AirPrint layout.
- `returnBill()` — partial item returns with queued RPC.
- `addCashEntry()` — income/expense entry.
- `addSupplierDialog()` / `receiveGoodsDialog()` / `payPayable()` — supplier, receiving, delivery notes and AP.
- `receiveCustomerPayment()` — customer debt payment.
- `adjustStock()` — inventory adjustment.
- `renderReports()` — daily net sales, cash, transfer, expected cash, bill history and shift history.
- `closeBusinessDay()` — sync gate, cash count and `close_shift` RPC.
- `downloadBackup()` / `restoreBackup()` — local state + pending queue backup/restore.
- `openSyncFailureManager()` — retry and safe discard of selected failed queue types.

### Repository (`src/data/repository.js`)

- `pullMasterData()` fetches categories, products, product-category links, variants, fractions, customers and suppliers.
- Merge rules preserve dirty local master data and local stock/cost affected by queued offline transactions.
- Pending delete operations are hidden locally during the next pull until their RPC completes.
- `addProduct()`, `addCustomer()`, `addSupplier()`, `addCategory()` create UUID-based local records.
- `addToCart()`, `cartTotals()`, `applyLocalSale()` calculate local totals and stock movement.

### Sync Engine (`src/services/sync-engine.js`)

- `syncMasterData()` pushes only dirty/new master rows; it does not push stale local stock as a normal product update.
- Initial stock and opening customer debt are seeded separately using `seed_variant_stock` and `seed_customer_debt`.
- Product category links are replaced for dirty products so removed links do not remain on the server.
- `flushSync()` processes queue records by creation order and calls the corresponding RPC.
- Operation references are used for retry-safe sales, returns, cash entries, payments and receiving.
- Failed operations remain visible for retry; sale/cash/payment/return can be discarded with local reversal where supported.

### Daily Register (`src/services/daily-register.js`)

- `getDeviceId()` stores one stable ID per browser installation.
- `getDailyRegisterId()` derives the same UUID for all devices for the same Bangkok business date.
- `ensureDailyRegister()` uses the server register when online and creates a local queued register when offline.

## 4. SQL tables

The Fresh Install creates 21 tables:

`app_users`, `categories`, `products`, `product_categories`, `product_variants`, `product_fractions`, `customers`, `customer_ledger`, `suppliers`, `shifts`, `bills`, `bill_items`, `returns`, `return_items`, `inventory_movements`, `purchase_orders`, `purchase_order_items`, `accounts_payable`, `cash_ledger`, `audit_logs`, `device_sessions`.

Key contract fields include:

- `categories.parent_id` for category hierarchy.
- `product_categories` for many-to-many product categorization.
- `device_sessions.device_id` for per-device identity.
- `shifts.business_date` for one Bangkok daily register.
- `cash_ledger.operation_ref` for idempotent cash-entry retries.
- `product_variants.stock_seeded` and `customers.debt_seeded` for safe first-time seed operations.

## 5. SQL functions

17 functions are declared in the SQL:

`is_pos_owner`, `bootstrap_first_owner`, `protect_closed_shift`, `protect_closed_cash_ledger`, `pos_schema_version`, `ensure_daily_register`, `seed_variant_stock`, `seed_customer_debt`, `record_cash_entry`, `create_sale`, `process_return`, `receive_customer_payment`, `adjust_stock`, `receive_goods`, `close_shift`, `pay_payable`, `delete_entity`.

The app RPC calls are checked by `tests/app-contract.test.mjs` against SQL declarations and authenticated grants.

## 6. Daily register behavior

- One deterministic register ID per Bangkok date, shared by all devices.
- The first online device creates the register and supplies opening cash.
- Subsequent online devices retrieve the same register.
- If no close action occurs, `ensure_daily_register` closes prior open registers when the next business date is initialized and writes `AUTO_CLOSED_AT_NEXT_DAY` to the audit trail.
- A partial unique index allows only one open shift at a time.
- Closing cash is recalculated under a row lock in `close_shift`.

## 7. Tests run

Command:

```bash
npm run check
```

Latest result: **17 tests passed, 0 failed**. Coverage includes JavaScript syntax, static element IDs, app-to-SQL RPC names/grants, PWA precache files, no legacy runtime layers, category hierarchy, daily UUID determinism, cart totals, local sale payload, fraction stock conversion, missing-price fallback, Fresh Install safety and schema contract.

## 8. Not yet verified / limitations

This report does not claim production readiness. The current environment did not have access to the user's Supabase project or a PostgreSQL server, so the following have not been verified:

1. Running the SQL on a real Supabase PostgreSQL instance and confirming every DDL, trigger, policy and RPC executes successfully.
2. Full Auth/RLS/Storage behavior with the actual project and owner account.
3. Simultaneous online/offline activity on 2–3 physical devices, especially an offline device attempting to sync after another device closes the day.
4. iPad/iPhone camera permissions and barcode formats, and AirPrint printer compatibility.
5. Long-running offline storage quota, large image backups and full restore/recovery scenarios.
6. Backup/restore is a local-device snapshot of app state and pending queue; it is not a full Supabase database backup or a way to recreate historical server transactions in a new project.
7. The SQL file is a Fresh Install with collision guards. It must not be run against an existing shop database containing tables or buckets of the same names.

Before live sales, run the install and all transaction scenarios in a disposable Supabase project, then perform multi-device tests with sample data.
