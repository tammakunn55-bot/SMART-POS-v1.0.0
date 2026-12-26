// ไฟล์หลัก: ประกอบโมดูลและเชื่อมเหตุการณ์ของหน้าจอทั้งหมด
import { initA11y } from './ui/a11y.js';
import { createBackup } from './features/backup.js';
import { createPurchasing } from './features/purchasing.js';
import { createCustomerPayments } from './features/customer-payments.js';
import { createSupplierPayments } from './features/supplier-payments.js';
import { createReturns } from './features/returns.js';
import { createCashManagement } from './features/cash-management.js';
import { createCart } from './features/cart.js';
import { showError, logError, getErrors, clearErrors, onErrorsChange } from './services/error-log.js';
import { APP_VERSION, SCHEMA_VERSION, money, newId, roundMoney, todayKey } from './core/config.js';
import { loadLocalState, saveState, getState, pullMasterData, addProduct, addCustomer, addSupplier, addCategory, addToCart, cartTotals, prepareLocalSale, commitSaleTransaction, commitOperationState, getDataVersion, bumpDataVersion, pruneSyncedBills } from './data/repository.js';
import { getSupabaseConfig, saveSupabaseConfig, getSupabase, getSession, signIn, signOut, bootstrapOwner } from './data/supabase.js';
import { getDeviceId } from './core/device.js';
import { enqueueOperation, flushSync, syncStatus, listQueuedOperations, retryQueuedOperation, removeQueuedOperation } from './services/sync-engine.js';
import { importImages } from './services/image-import.js';
import { queueList, queueClear, queueAdd, TABLES } from './data/idb.js';
import { createProducts } from './features/products.js';
import { createReportsFeature } from './features/reports.js';
import { playSoundEffect } from './services/sound-effects.js';
import { createSaleCatalog } from './features/sale-catalog.js';
import { createSales } from './features/sales.js';
import { bindAuthControls, loadSavedAuthConfig } from './features/auth-screen.js';

let downloadBackup, restoreBackup;
let renderPurchasing, addSupplierDialog, receiveGoodsDialog;
let animateCart, showCart, renderCart, updatePaymentFields;
const $ = id => document.getElementById(id);
const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
const state = getState();
let activePage = 'sale';
let ownerId = null;
const debounce = (fn, ms) => { let timer; return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), ms); }; };
let toastTimer;

const GROUP_STORAGE_KEY = 'smart-pos-product-groups';
function getProductGroups() {
  try { return JSON.parse(localStorage.getItem(GROUP_STORAGE_KEY) || '[]'); }
  catch { return []; }
}
function saveProductGroups(groups) {
  localStorage.setItem(GROUP_STORAGE_KEY, JSON.stringify(groups));
}

function notify(message, type = 'success') {
  if (type === 'warning') playSoundEffect('warning', state.settings.soundEnabled);
  if (!state.settings.notificationsEnabled) return;
  const toast = $('app-toast');
  toast.textContent = message;
  toast.className = `app-toast ${type}`;
  requestAnimationFrame(() => toast.classList.add('show'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 3200);
}

// รวมรายการซิงก์ที่ล้มเหลว (จากคิว) กับข้อผิดพลาดอื่น ๆ ไว้ที่เดียว และติดตัวเลขที่ปุ่มเมนู
async function renderErrorCenter() {
  const failed = (await listQueuedOperations()).filter(item => item.status === 'failed');
  const conflicts = state.products.filter(product => product.syncConflict);
  const rows = [
    ...(conflicts.length ? [{ source:'ข้อมูลสินค้าขัดแย้ง', message:`มีสินค้า ${conflicts.length} รายการที่ถูกแก้จากอุปกรณ์อื่นด้วย ระบบหยุดส่งข้อมูลสินค้ารายการเหล่านี้เพื่อป้องกันการเขียนทับ กรุณากดปุ่มซิงก์เพื่อเลือกข้อมูลที่จะใช้`, count:conflicts.length }] : []),
    ...failed.map(item => ({ source: 'รายการซิงก์ค้าง', message: item.lastError || 'ไม่ทราบสาเหตุ', count: 1 })),
    ...getErrors()
  ];
  $('error-center').innerHTML = rows.map(row => `<div class="notice error"><b>${esc(row.source)}</b>${row.count > 1 ? ` ×${row.count}` : ''}${row.at ? ` · ${new Date(row.at).toLocaleString('th-TH')}` : ''}<br>${esc(row.message)}</div>`).join('') || '<div class="muted">ไม่พบข้อผิดพลาด</div>';
  const nav = document.querySelector('.nav-btn[data-page="analyzer"] b');
  if (nav) nav.textContent = rows.length ? `⚠️${rows.length}` : '📊';
}

function showMessage(message, isError = false) {
  const node = $('auth-message');
  if (!node) return alert(message);
  node.textContent = message;
  node.classList.toggle('error', isError);
  node.classList.remove('hidden');
}

function setNetworkState() {
  const dot = $('network-dot'), label = $('network-label');
  if (!dot || !label) return;
  dot.className = `online ${navigator.onLine ? 'on' : 'off'}`;
  label.textContent = navigator.onLine ? 'ออนไลน์' : 'ออฟไลน์';
}

function openPage(name) {
  document.querySelectorAll('.nav-btn').forEach(b => b.dataset.page === name ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current'));
  activePage = name;
  document.querySelectorAll('.page').forEach(page => page.classList.toggle('active', page.id === `page-${name}`));
  document.querySelectorAll('.nav-btn').forEach(button => button.classList.toggle('active', button.dataset.page === name));
  if (name === 'products') productManagement.renderProducts();
  if (name === 'customers') renderCustomers();
  if (name === 'purchasing') renderPurchasing();
  if (name === 'reports') reportsFeature.renderReports();
  if (name === 'settings') renderSettings();
  if (name === 'analyzer') { renderSettings(); renderErrorCenter(); }
}

function renderCustomers() {
  const query = ($('customer-filter').value || '').trim().toLocaleLowerCase('th');
  const rows = state.customers.filter(c => [c.name,c.phone].some(x => String(x || '').toLocaleLowerCase('th').includes(query)));
  $('customer-table').innerHTML = rows.map(c => `<tr><td><b>${esc(c.name)}</b></td><td>${esc(c.phone || '-')}</td><td>${money(c.debt)}</td><td><button class="btn small" data-customer="${esc(c.id)}">รับชำระ</button></td></tr>`).join('') || '<tr><td colspan="4" class="empty">ไม่มีข้อมูลลูกค้า</td></tr>';
  $('customer-table').querySelectorAll('[data-customer]').forEach(button => button.addEventListener('click', () => receiveCustomerPayment(button.dataset.customer)));
}

function renderSettings() {
  $('prevent-negative-stock').checked = !!state.settings.preventNegativeStock;
  $('notifications-enabled').checked = state.settings.notificationsEnabled !== false;
  $('sound-enabled').checked = !!state.settings.soundEnabled;
  $('store-name').value = state.storeName || '';
  $('store-address').value = state.storeAddress || '';
  $('promptpay-id').value = state.promptPayId || '';
  const roots = state.categories.filter(c => !c.parentId);
  $('category-parent').innerHTML = '<option value="">หมวดหมู่หลัก</option>' + roots.map(c => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
  $('category-list').innerHTML = state.categories.map(c => `<div class="row between card" style="padding:9px 11px"><span>${c.parentId ? '↳ ' : ''}${esc(c.icon || '📁')} ${esc(c.name)}</span><button class="btn small danger" data-del-cat="${esc(c.id)}">ลบ</button></div>`).join('') || '<div class="muted">ยังไม่มีหมวดหมู่</div>';
  $('category-list').querySelectorAll('[data-del-cat]').forEach(button => button.addEventListener('click', async () => {
    if (!confirm('ลบหมวดหมู่นี้? สินค้าจะไม่ถูกลบ')) return;
    const id = button.dataset.delCat;
    state.categories = state.categories.filter(c => c.id !== id).map(c => c.parentId === id ? {...c,parentId:null,dirty:true} : c);
    const touchedProducts = [];
    state.products.forEach(p => { if ((p.categoryIds || []).includes(id)) { p.categoryIds = p.categoryIds.filter(x => x !== id); p.dirty = true; touchedProducts.push(p); } });
    saleCatalog.clearCategory(id);
    await enqueueOperation({ type:'delete-entity', args:{ p_kind:'category', p_id:id, p_note:'ลบหมวดหมู่จากหน้าตั้งค่า' } });
    bumpDataVersion();
    await saveState({ categories:true, products:touchedProducts, meta:false }); renderSettings(); renderCategories(); renderSaleProducts(); await safeSync();
  }));
  $('device-info').textContent = `รหัสอุปกรณ์: ${getDeviceId()} · SMART-POS ${APP_VERSION}`;
}

async function factoryResetKeepOwner() {
  const input = prompt('คำเตือน: การคืนค่าเริ่มต้นจะลบข้อมูลทั้งหมดในเครื่อง (สินค้า, หมวดหมู่, กลุ่มสินค้า, ลูกค้า, ผู้จำหน่าย, บิล, ประวัติการขาย, รายการเงินสด และคิวซิงก์)\n\nระบบจะคงไว้เฉพาะบัญชีเจ้าของร้านเท่านั้น\nพิมพ์คำว่า RESET เพื่อยืนยัน:');
  if (!input || input.trim().toUpperCase() !== 'RESET') return;

  const preservedOwnerId = state.ownerId;
  const preservedOwnerName = state.ownerName || '';

  state.products = [];
  state.categories = [];
  state.customers = [];
  state.suppliers = [];
  state.bills = [];
  state.salesHistory = [];
  state.cashEntries = [];
  state.purchaseHistory = [];
  state.payables = [];
  state.cart = [];
  state.heldBills = [];
  state.pendingReturns = [];
  state.pullCursors = {};
  state.reportCache = null;

  state.ownerId = preservedOwnerId;
  state.ownerName = preservedOwnerName;

  saleCatalog.clearSelection();
  localStorage.removeItem(GROUP_STORAGE_KEY);
  await queueClear();
  bumpDataVersion();
  await saveState({
    products: true, categories: true, customers: true, suppliers: true,
    bills: true, salesHistory: true, cashEntries: true, purchaseHistory: true, payables: true
  });
  updateCustomerSelect();
  renderCategories();
  renderSaleProducts();
  productManagement.renderProducts();
  renderCustomers();
  renderSettings();
  renderCart();
  refreshReportsIfVisible();
  notify('คืนค่าเริ่มต้นเรียบร้อยแล้ว (เหลือไว้เฉพาะบัญชีเจ้าของร้าน)');
}

function modalForm(title, fields, onSave) {
  const root = $('modal-root');
  root.innerHTML = `<div class="modal"><form class="modal-box stack" id="data-form"><div class="row between"><h2 style="margin:0;font-size:18px">${esc(title)}</h2><button type="button" class="btn small" id="modal-close">ปิด</button></div>${fields}<div id="form-error" class="notice error hidden"></div><button class="btn primary" type="submit">บันทึก</button></form></div>`;
  $('modal-close').onclick = () => root.innerHTML = '';
  $('data-form').onsubmit = async event => {
    event.preventDefault();
    try { await onSave(new FormData(event.currentTarget)); root.innerHTML = ''; }
    catch (error) { $('form-error').textContent = error.message || String(error); $('form-error').classList.remove('hidden'); }
  };
}

function addCustomerDialog() {
  modalForm('เพิ่มลูกค้า', `
    <label class="stack">ชื่อลูกค้า<input class="field" name="name" required></label>
    <label class="stack">เบอร์โทรศัพท์<input class="field" name="phone"></label>
    <label class="stack">ที่อยู่<textarea class="field" name="address" rows="2"></textarea></label>
    <label class="stack">วงเงินเครดิต<input class="field" name="limit" type="number" min="0" step="0.01" value="50000"></label>`, async form => {
      const customer = addCustomer({ name:form.get('name'), phone:form.get('phone'), address:form.get('address'), creditLimit:form.get('limit') });
      await saveState({ customers:[customer], meta:false }); updateCustomerSelect(); renderCustomers(); await safeSync();
    });
}

function updateCustomerSelect() {
  $('sale-customer').innerHTML = '<option value="">เลือกลูกค้า</option>' + state.customers.filter(c => c.active !== false).map(c => `<option value="${esc(c.id)}">${esc(c.name)} · หนี้ ${money(c.debt)}</option>`).join('');
}

async function openSyncFailureManager() {
  const operations = (await listQueuedOperations()).filter(item => item.status === 'failed');
  if (!operations.length) {
    const status = await syncStatus();
    if (status.lastError) { showError(`ซิงก์ข้อมูลหลักไม่สำเร็จ: ${status.lastError}`, 'ซิงก์'); return; }
    return safeSync();
  }
  const root = $('modal-root');
  root.innerHTML = `<div class="modal"><div class="modal-box stack"><div class="row between"><b>รายการซิงก์ที่มีปัญหา</b><button class="btn small" id="sync-fail-close">ปิด</button></div><div id="sync-fail-list" class="stack"></div></div></div>`;
  $('sync-fail-close').onclick = () => root.innerHTML = '';
  const list = $('sync-fail-list');
  for (const operation of operations) {
    const row = document.createElement('div'); row.className = 'card stack';
    const title = operation.type === 'sale' ? `บิล ${operation.billNumber}` : operation.type === 'return' ? `คืนสินค้าบิล ${operation.args.p_bill_id}` : ['cash-entry','customer-payment'].includes(operation.type) ? 'รายการเงินสด / รับชำระหนี้' : 'รายการข้อมูล';
    row.innerHTML = `<b>${esc(title)}</b><div class="notice error">${esc(operation.lastError || 'ไม่ทราบสาเหตุ')}</div><div class="row"><button class="btn primary grow" data-retry="${esc(operation.id)}">ลองซิงก์ใหม่</button>${['sale','cash-entry','customer-payment','return'].includes(operation.type) ? `<button class="btn danger" data-discard="${esc(operation.id)}">ยกเลิก</button>` : ''}</div>`;
    list.appendChild(row);
  }
  list.querySelectorAll('[data-retry]').forEach(button => button.onclick = async () => {
    button.disabled = true;
    try { await retryQueuedOperation(button.dataset.retry); await safeSync(); await openSyncFailureManager(); }
    catch (error) { showError(error); }
  });
  list.querySelectorAll('[data-discard]').forEach(button => button.onclick = async () => {
    const operation = operations.find(item => item.id === button.dataset.discard);
    if (!operation || !confirm('ยกเลิกรายการนี้หรือไม่? รายการจะไม่ถูกส่งไป Supabase')) return;
    const changes = { products:new Map(), customers:new Map(), salesHistory:new Map(), del:{ bills:[], cashEntries:[] } };
    const stockOf = (variantId) => {
      const product = state.products.find(p => p.variants.some(v => v.id === variantId));
      return { product, variant:product?.variants.find(v => v.id === variantId) };
    };
    if (operation.type === 'sale') {
      const bill = state.bills.find(row => row.billNumber === operation.billNumber);
      if (bill) {
        for (const item of bill.items) {
          const { product, variant } = stockOf(item.variant_id);
          const fraction = variant?.fractions?.find(f => f.id === item.fraction_id);
          if (variant) { variant.stock = Number(variant.stock || 0) + (item.fraction_id ? Number(item.quantity) / Number(fraction?.ratio || 1) : Number(item.quantity)); changes.products.set(product.id, product); }
        }
        if (bill.method === 'CREDIT' && bill.customerId) {
          const customer = state.customers.find(c => c.id === bill.customerId);
          if (customer) { customer.debt = roundMoney(Math.max(0, Number(customer.debt || 0) - bill.total)); changes.customers.set(customer.id, customer); }
        }
        state.bills = state.bills.filter(row => row !== bill);
        changes.del.bills.push(bill.id);
      }
    } else if (operation.type === 'cash-entry') {
      state.cashEntries = state.cashEntries.filter(row => row.id !== operation.localId);
      changes.del.cashEntries.push(operation.localId);
    } else if (operation.type === 'customer-payment') {
      const customer = state.customers.find(row => row.id === operation.args.p_customer_id);
      if (customer) { customer.debt = roundMoney(Number(customer.debt || 0) + Number(operation.args.p_amount || 0)); customer.dirty = true; changes.customers.set(customer.id, customer); }
      state.cashEntries = state.cashEntries.filter(row => row.id !== operation.localId);
      changes.del.cashEntries.push(operation.localId);
    } else if (operation.type === 'return') {
      state.pendingReturns = state.pendingReturns.filter(row => row.returnRef !== operation.args.p_return_ref);
      const bill = state.salesHistory.find(row => row.id === operation.args.p_bill_id);
      for (const item of operation.args.p_items || []) {
        const billItem = bill?.bill_items?.find(row => row.id === item.bill_item_id);
        if (billItem) billItem.returned_quantity = Math.max(0, Number(billItem.returned_quantity || 0) - Number(item.quantity || 0));
        const { product, variant } = stockOf(item.variant_id);
        const fraction = variant?.fractions?.find(f => f.id === item.fraction_id);
        if (variant) { variant.stock = Number(variant.stock || 0) - (item.fraction_id ? Number(item.quantity) / Number(fraction?.ratio || 1) : Number(item.quantity)); changes.products.set(product.id, product); }
      }
      if (bill) {
        if (bill.bill_items.every(item => Number(item.returned_quantity || 0) >= Number(item.quantity))) bill.status = 'COMPLETED';
        changes.salesHistory.set(bill.id, bill);
      }
    }
    await removeQueuedOperation(operation.id);
    await saveState({ products:[...changes.products.values()], customers:[...changes.customers.values()], salesHistory:[...changes.salesHistory.values()], del:changes.del });
    renderSaleProducts(); productManagement.renderProducts(); renderCustomers(); refreshReportsIfVisible();
    await openSyncFailureManager();
  });
}

async function openProductConflictManager() {
  const conflicts = state.products.filter(product => product.syncConflict);
  if (!conflicts.length) return;
  const root = $('modal-root');
  root.innerHTML = `<div class="modal"><div class="modal-box stack"><div class="row between"><b>ข้อมูลสินค้าที่แก้ไขจากหลายเครื่อง</b><button class="btn small" id="conflict-close">ปิด</button></div><div class="notice error">พบข้อมูลชนกัน ระบบยังไม่เขียนทับข้อมูลบนเซิร์ฟเวอร์จนกว่าจะเลือกแนวทางของแต่ละรายการ</div><div id="product-conflict-list" class="stack"></div></div></div>`;
  $('conflict-close').onclick = () => root.innerHTML = '';
  const list = $('product-conflict-list');
  for (const product of conflicts) {
    const conflict = product.syncConflict;
    const remote = conflict.remote || {};
    const row = document.createElement('div'); row.className = 'card stack';
    row.innerHTML = `<b>${esc(product.name || 'สินค้าไม่มีชื่อ')}</b><div class="muted">รหัส ${esc(product.code || '-')} · พบการแก้ไขจากอุปกรณ์อื่น</div><div class="notice">ข้อมูลบนเซิร์ฟเวอร์: ${esc(remote.name || '—')} · รหัส ${esc(remote.code || '—')}</div><div class="row"><button class="btn primary grow" data-conflict-remote="${esc(product.id)}">ใช้ข้อมูลเซิร์ฟเวอร์</button><button class="btn grow" data-conflict-local="${esc(product.id)}">เก็บข้อมูลเครื่องนี้</button></div>`;
    list.appendChild(row);
  }
  list.querySelectorAll('[data-conflict-remote]').forEach(button => button.onclick = async () => {
    const product = state.products.find(item => item.id === button.dataset.conflictRemote);
    const remote = product?.syncConflict?.remote;
    if (!product || !remote || !confirm(`แทนที่ข้อมูลในเครื่องด้วยข้อมูลเซิร์ฟเวอร์ของ ${product.name} ใช่หรือไม่?`)) return;
    for (const key of Object.keys(product)) if (!(key in remote)) delete product[key];
    Object.assign(product, remote); delete product.syncConflict;
    await saveState({ products:[product], meta:false });
    bumpDataVersion(); renderCategories(); renderSaleProducts(); productManagement.renderProducts();
    await openProductConflictManager();
  });
  list.querySelectorAll('[data-conflict-local]').forEach(button => button.onclick = async () => {
    const product = state.products.find(item => item.id === button.dataset.conflictLocal);
    if (!product || !confirm(`ยืนยันเก็บข้อมูลเครื่องนี้ของ ${product.name} และส่งขึ้นไปแทนข้อมูลบนเซิร์ฟเวอร์หรือไม่?`)) return;
    delete product.syncConflict; product.dirty = true; product.serverSynced = true; product.editRev = (product.editRev || 0) + 1;
    await saveState({ products:[product], meta:false });
    await safeSync();
    await openProductConflictManager();
  });
}

async function safeSync() {
  try {
    if (!navigator.onLine) return;
    const result = await flushSync();
    setNetworkState();
    const status = await syncStatus();
    renderErrorCenter().catch(console.warn);
    if (status.conflicts) $('sync-now').textContent = `ข้อมูลชนกัน ${status.conflicts}`;
    else if (status.failed) $('sync-now').textContent = `ส่งไม่สำเร็จ ${status.failed}`;
    else if (result.pending) $('sync-now').textContent = `ค้าง ${result.pending}`;
    else $('sync-now').textContent = lastPullError ? 'ดึงไม่สำเร็จ' : 'ส่งแล้ว';
    if (result.sent > 0) { if (activePage === 'purchasing') await renderPurchasing(); refreshReportsIfVisible(); }
  } catch (error) {
    $('sync-now').textContent = 'ส่งไม่สำเร็จ';
    $('sync-now').title = String(error.message || error);
    logError(error, 'ส่งข้อมูลขึ้นฐาน'); console.warn('[SMART-POS] sync deferred:', error.message || error);
  }
}

let lastRefreshAt = 0;
let lastPullError = '';
async function refreshFromServer({ force = false, throttleMs = 60000 } = {}) {
  if (!navigator.onLine) return false;
  if (!force && Date.now() - lastRefreshAt < throttleMs) return false;
  lastRefreshAt = Date.now();
  try {
    const result = await pullMasterData({ force });
    lastPullError = '';
    $('sync-now').title = `ดึงข้อมูลสำเร็จ · สินค้า ${state.products.length.toLocaleString('th-TH')} รายการ`;
    if (result.changed) {
      updateCustomerSelect(); renderCategories(); renderSaleProducts();
      if (activePage === 'products') productManagement.renderProducts();
      if (activePage === 'customers') renderCustomers();
    }
    return true;
  } catch (error) {
    lastRefreshAt = 0;
    lastPullError = String(error.message || error);
    $('sync-now').textContent = 'ดึงไม่สำเร็จ';
    $('sync-now').title = lastPullError;
    logError(error, 'ดึงข้อมูลจากฐาน'); console.warn('[SMART-POS] refresh deferred:', error.message || error);
    return false;
  }
}

async function openBarcodeScanner() {
  if (!window.Html5Qrcode) return alert('โหลดระบบสแกนบาร์โค้ดไม่สำเร็จ กรุณาเชื่อมต่ออินเทอร์เน็ตแล้วลองใหม่');
  const root = $('modal-root');
  root.innerHTML = `<div class="modal"><div class="modal-box stack"><div class="row between"><b>สแกนบาร์โค้ดสินค้า</b><button class="btn small" id="scanner-close">ปิด</button></div><div id="barcode-reader" style="width:100%;min-height:250px"></div><div class="muted" style="font-size:12px">หันกล้องไปที่บาร์โค้ดสินค้า ระบบจะเพิ่มสินค้าเข้าตะกร้าให้อัตโนมัติ</div></div></div>`;
  const scanner = new Html5Qrcode('barcode-reader');
  let closed = false, found = false;
  const close = async () => {
    if (closed) return; closed = true;
    try { if (scanner.isScanning) await scanner.stop(); } catch (error) { console.warn('scanner stop:', error.message || error); }
    try { await scanner.clear(); } catch (_) {}
    root.innerHTML = '';
  };
  $('scanner-close').onclick = close;
  try {
    await scanner.start({ facingMode:'environment' }, { fps:12, qrbox:{ width:260, height:150 }, aspectRatio:1.6 }, async decoded => {
      if (found || closed) return;
      const code = String(decoded || '').trim();
      const product = state.products.find(p => p.code === code || (p.variants || []).some(v => v.barcode === code || v.sku === code || (v.fractions || []).some(f => f.barcode === code)));
      if (!product) { $('sale-note').textContent = `ไม่พบรหัสสินค้า ${code}`; return; }
      found = true;
      const variant = product.variants.find(v => v.barcode === code || v.sku === code) || product.variants.find(v => (v.fractions || []).some(f => f.barcode === code)) || product.variants[0];
      const fraction = variant?.fractions?.find(f => f.barcode === code) || null;
      if (variant) { addToCart(variant, product, fraction); await saveState(); renderCart(); animateCart(); playSoundEffect('price', state.settings.soundEnabled); await close(); showCart(true); }
    }, () => {});
  } catch (error) {
    await close(); showError(`เปิดกล้องไม่สำเร็จ: ${error.message || error}`, 'กล้อง');
  }
}

async function startApp() {
  const client = await getSupabase();
  const session = await getSession();
  if (!session) { $('auth-screen').classList.remove('hidden'); $('app-shell').classList.add('hidden'); return; }
  let offlineMode = false;
  const isNetworkError = message => /Failed to fetch|NetworkError|Network request failed|fetch failed|Load failed|timeout|ERR_INTERNET/i.test(message);
  if (navigator.onLine) {
    const schemaCheck = await client.rpc('pos_schema_version');
    if (schemaCheck.error) {
      if (state.ownerId && isNetworkError(String(schemaCheck.error.message || schemaCheck.error))) offlineMode = true;
      else throw schemaCheck.error;
    } else if (Number(schemaCheck.data) !== SCHEMA_VERSION) throw new Error(`เวอร์ชันฐานข้อมูลไม่ตรงกับ SMART-POS v${APP_VERSION} (ได้รับ ${schemaCheck.data} ต้องเป็น ${SCHEMA_VERSION}) โปรดตรวจสอบ SQL Setup ให้คืนค่า schema version 102`);
    if (!offlineMode) {
      const ownerCheck = await client.rpc('is_pos_owner');
      if (ownerCheck.error) {
        if (!state.ownerId || !isNetworkError(String(ownerCheck.error.message || ownerCheck.error))) throw ownerCheck.error;
        offlineMode = true;
      } else if (!ownerCheck.data) {
        const name = prompt('ตั้งค่าครั้งแรก: ชื่อเจ้าของร้าน');
        if (!name) throw new Error('ยังไม่ได้ตั้งค่าบัญชีเจ้าของร้าน');
        const pin = prompt('กำหนด PIN เจ้าของร้านอย่างน้อย 6 หลัก');
        if (!pin || pin.length < 6) throw new Error('PIN ต้องมีอย่างน้อย 6 หลัก');
        await bootstrapOwner(name, pin);
      }
      if (!offlineMode) {
        const owner = await client.from('app_users').select('id,name').eq('auth_user_id', session.user.id).single();
        if (owner.error) throw owner.error;
        ownerId = owner.data.id;
        state.ownerId = ownerId;
        state.ownerName = owner.data.name || '';
        await saveState();
      }
    }
    if (offlineMode) ownerId = state.ownerId;
  } else {
    if (!state.ownerId) throw new Error('อุปกรณ์นี้ยังไม่เคยเข้าสู่ระบบออนไลน์ กรุณาเชื่อมต่ออินเทอร์เน็ตและเข้าสู่ระบบครั้งแรก');
    offlineMode = true;
    ownerId = state.ownerId;
  }
  $('auth-screen').classList.add('hidden'); $('app-shell').classList.remove('hidden');
  $('store-label').textContent = state.storeName || state.ownerName || 'ระบบขายสินค้า';
  updateCustomerSelect(); renderCategories(); renderSaleProducts(); renderCart(); renderSettings();
    // ทดลองดึงข้อมูลหลักทุกครั้งที่อุปกรณ์ออนไลน์
  // แม้การตรวจสอบ RPC ก่อนหน้าจะสะดุดชั่วคราว
  if (navigator.onLine) {
    if (!state.products.length) {
      $('sale-note').textContent = 'กำลังโหลดสินค้าครั้งแรก...';
    }

    const loaded = await refreshFromServer({ throttleMs: 0 });

    $('sale-note').textContent = !loaded
      ? `โหลดสินค้าจากเซิร์ฟเวอร์ไม่สำเร็จ: ${$('sync-now').title || 'กรุณาตรวจอินเทอร์เน็ต'}`
      : state.products.length
        ? ''
        : 'เชื่อมต่อได้ แต่ไม่พบสินค้าในฐานข้อมูลสำหรับบัญชีนี้';
    } else {
    $('sale-note').textContent = state.products.length
      ? 'กำลังใช้งานข้อมูลในเครื่อง (ออฟไลน์)'
      : 'ออฟไลน์และยังไม่มีสินค้าในเครื่อง';
  }
}

// ระบบธุรกรรมการขายแยกไว้ใน features/sales.js
// ระบบธุรกรรมการขายแยกไว้ใน features/sales.js
let salesOperations;
let holdCurrentBill, recallHeldBill, submitSale, receiveCustomerPayment, returnBill, addCashEntry, payPayable;

// สร้างระบบรายการสินค้าในหน้าขายที่แยกเป็นโมดูล
const saleCatalog = createSaleCatalog({
  $, esc, state, money, getDataVersion, getProductGroups, addToCart, playSoundEffect, saveState,
  renderCart: () => renderCart(), animateCart: () => animateCart(), notify
});
const { getVariantRows, renderCategories, renderSaleProducts, changeSalePage, handleSaleGridClick, selectCategory } = saleCatalog;

const productManagement = createProducts({
    $, esc, money, newId, roundMoney, debounce, state, addProduct, addCategory,
    saveState, bumpDataVersion, commitOperationState, listQueuedOperations,
    removeQueuedOperation, safeSync, refreshFromServer, renderCategories,
    renderSettings, renderSaleProducts, modalForm, getVariantRows,
    getProductGroups, saveProductGroups
});
const reportsFeature = createReportsFeature({
  $, esc, money, todayKey, state, queueList, saveState, getSupabase,
  isVisible: () => activePage === 'reports'
});

salesOperations = createSales({
  $, esc, state, newId, saveState, renderCart: () => renderCart(),
  showCart: open => showCart(open), money, cartTotals, notify, playSoundEffect, enqueueOperation,
  roundMoney, todayKey, getDeviceId, prepareLocalSale, commitSaleTransaction, ownerId: () => ownerId,
  safeSync, syncStatus, renderSaleProducts, updateCustomerSelect,
  refreshFromServer, refreshReportsIfVisible: () => refreshReportsIfVisible(),
  modalForm, reportsFeature, renderCustomers
});
({ holdCurrentBill, recallHeldBill, submitSale } = salesOperations);
({ receiveCustomerPayment } = createCustomerPayments({ state, newId, roundMoney, money, commitOperationState, saveState, renderCustomers, updateCustomerSelect, safeSync }));
({ returnBill } = createReturns({ state, modalForm, esc, todayKey, getDeviceId, commitOperationState, saveState, reportsFeature, renderSaleProducts, safeSync, refreshFromServer, refreshReportsIfVisible: () => refreshReportsIfVisible(), money }));
({ addCashEntry } = createCashManagement({ modalForm, roundMoney, newId, state, commitOperationState, saveState, safeSync, refreshReportsIfVisible: () => refreshReportsIfVisible() }));
({ payPayable } = createSupplierPayments({ state, newId, commitOperationState, saveState, safeSync, refreshReportsIfVisible: () => refreshReportsIfVisible(), renderPurchasing: () => renderPurchasing() }));

// ระบบย่อย: ประกอบหลังจากสิ่งที่ต้องพึ่งพาพร้อมแล้ว
({ animateCart, showCart, renderCart, updatePaymentFields } = createCart({ $, cartTotals, esc, money, playSoundEffect, saveState, state }));
({ renderPurchasing, addSupplierDialog, receiveGoodsDialog } = createPurchasing({ $, addSupplier, commitOperationState, esc, getSupabase, getVariantRows, listQueuedOperations, logError, modalForm, money, newId, productManagement, renderSaleProducts, safeSync, saveState, state, payPayable }));
({ downloadBackup, restoreBackup } = createBackup({ $, TABLES, bumpDataVersion, getProductGroups, productManagement, queueAdd, queueClear, queueList, refreshReportsIfVisible, renderCart: () => renderCart(), renderCategories, renderCustomers, renderSettings, renderSaleProducts, safeSync, saveProductGroups, saveState, state, todayKey }));

function refreshReportsIfVisible() {
  reportsFeature.refreshIfVisible();
}

async function init() {
  // หน้าลงชื่อเข้าใช้แยกเป็นโมดูล; ผูกปุ่มก่อนอ่าน IndexedDB
  bindAuthControls({
    $, saveSupabaseConfig, signIn, loadLocalState, startApp, showMessage
  });
  await loadSavedAuthConfig({ $, getSupabaseConfig, loadLocalState, showMessage });
  $('sign-out').onclick = async () => { await signOut(); location.reload(); };
  document.querySelectorAll('.nav-btn').forEach(button => button.addEventListener('click', () => openPage(button.dataset.page)));
  $('sale-search').addEventListener('input', debounce(() => { saleCatalog.resetPage(); renderSaleProducts(); }, 200));
  if ($('sale-page-size')) $('sale-page-size').onchange = () => { saleCatalog.resetPage(); renderSaleProducts(); };
  if ($('sale-group-back')) $('sale-group-back').onclick = () => { saleCatalog.clearGroup(); saleCatalog.resetPage(); renderSaleProducts(); };
  if ($('factory-reset')) $('factory-reset').onclick = () => factoryResetKeepOwner().catch(error => showError(error));
  $('sale-products').addEventListener('click', handleSaleGridClick);
  $('sale-categories').addEventListener('click', event => { const button = event.target.closest('[data-category]'); if (button) selectCategory(button.dataset.category); });
  $('sale-page-prev').onclick = () => changeSalePage(-1);
  $('sale-page-next').onclick = () => changeSalePage(1);
  $('sales-history').addEventListener('click', event => { const button = event.target.closest('[data-return-bill]'); if (button && !button.disabled) returnBill(button.dataset.returnBill); });
  $('history-more').onclick = () => reportsFeature.loadMoreHistory().catch(error => showError(error));
  $('product-grid-size').onchange = () => { $('sale-products').style.setProperty('--product-cols', $('product-grid-size').value); };
  $('customer-filter').addEventListener('input', renderCustomers);
  $('cart-fab').onclick = () => showCart(true);
  $('cart-close').onclick = () => showCart(false);
  $('cart-backdrop').onclick = () => showCart(false);
  $('cart-discount').addEventListener('input', renderCart);
  $('cash-received').addEventListener('input', updatePaymentFields);
  $('pay-method').addEventListener('change', updatePaymentFields);
  $('sale-submit').onclick = () => submitSale().catch(error => showError(error));
  $('hold-bill').onclick = () => holdCurrentBill();
  $('recall-bill').onclick = () => recallHeldBill();
  productManagement.init();
  onErrorsChange(() => renderErrorCenter().catch(console.warn));
  $('error-clear').onclick = () => clearErrors();
  $('error-sync').onclick = () => openSyncFailureManager().catch(error => showError(error, 'ซิงก์'));
  window.addEventListener('error', event => { if (event.message) logError(event.message, 'โปรแกรม'); });
  window.addEventListener('unhandledrejection', event => logError(event.reason, 'โปรแกรม'));
  renderErrorCenter().catch(console.warn);
  $('image-import').onclick = () => $('image-import-file').click();
  $('image-import-file').onchange = async event => {
    const files = [...event.target.files]; event.target.value = '';
    if (!files.length) return;
    const root = $('modal-root');
    root.innerHTML = '<div class="modal"><div class="modal-box stack"><b>นำเข้ารูปสินค้า</b><div id="image-progress">กำลังเตรียม...</div><div class="muted">รูปจะบันทึกในอุปกรณ์นี้เท่านั้น ไม่ส่งไป Supabase</div></div></div>';
    try {
      const r = await importImages({ files, products: state.products,
        save: products => saveState({ products, meta: false }), progress: text => { $('image-progress').textContent = text; } });
      bumpDataVersion(); renderSaleProducts(); productManagement.renderProducts();
      if (r.done) await safeSync();
      const report = [`สำเร็จ ${r.done} รูป · มีรูปอยู่แล้ว ${r.skipped} · จับคู่ไม่ได้ ${r.unmatched.length} · ผิดพลาด ${r.failed.length}`, ...r.failed, ...r.unmatched].join('\n');
      root.innerHTML = `<div class="modal"><div class="modal-box stack"><b>ผลการนำเข้ารูป</b><textarea class="field" rows="12" readonly>${esc(report)}</textarea><button class="btn primary" id="image-done">ปิด</button></div></div>`;
      $('image-done').onclick = () => { root.innerHTML = ''; };
    } catch (error) { root.innerHTML = ''; showError(error); }
  };
  $('customer-add').onclick = addCustomerDialog;
  $('supplier-add').onclick = addSupplierDialog;
  $('receive-goods').onclick = receiveGoodsDialog;
  $('category-add').onclick = async () => {
    try { const category = addCategory({ name:$('category-name').value, parentId:$('category-parent').value || null }); $('category-name').value=''; await saveState({ categories:[category], meta:false }); renderSettings(); renderCategories(); renderSaleProducts(); await safeSync(); }
    catch (error) { showError(error); }
  };
  $('backup-data').onclick = () => downloadBackup().catch(error => showError(error));
  $('restore-data').onclick = () => $('restore-file').click();
  $('restore-file').onchange = async event => { const file=event.target.files?.[0]; if (!file) return; try { await restoreBackup(file); } catch(error) { showError(error); } event.target.value=''; };
  $('prevent-negative-stock').onchange = async () => {
    const previous = !$('prevent-negative-stock').checked;
    state.settings.preventNegativeStock = $('prevent-negative-stock').checked;
    try { await saveState(); } catch (error) { state.settings.preventNegativeStock = previous; renderSettings(); showError(error); }
  };
  $('notifications-enabled').onchange = async () => {
    const previous = state.settings.notificationsEnabled !== false;
    state.settings.notificationsEnabled = $('notifications-enabled').checked;
    try { await saveState(); } catch (error) { state.settings.notificationsEnabled = previous; renderSettings(); showError(error); }
  };
  $('sound-enabled').onchange = async () => {
    const previous = !!state.settings.soundEnabled;
    state.settings.soundEnabled = $('sound-enabled').checked;
    try { await saveState(); } catch (error) { state.settings.soundEnabled = previous; renderSettings(); showError(error); }
  };
  $('sound-test').onclick = () => {
    if (!playSoundEffect('success', state.settings.soundEnabled)) notify('เปิดเสียงก่อนทดลอง หรืออุปกรณ์นี้ไม่รองรับเสียง', 'warning');
  };
  $('save-store').onclick = async () => { state.storeName=$('store-name').value.trim(); state.storeAddress=$('store-address').value.trim(); state.promptPayId=$('promptpay-id').value.trim(); await saveState(); $('store-label').textContent=state.storeName || 'ระบบขายสินค้า'; alert('บันทึกข้อมูลร้านแล้ว'); };
  $('cash-entry-add').onclick = () => addCashEntry();
  $('sync-now').onclick = async () => { const status = await syncStatus(); if (status.conflicts) await openProductConflictManager(); else if (status.failed) await openSyncFailureManager(); else { await safeSync(); await refreshFromServer({ throttleMs:0 }); } };
  $('full-refresh').onclick = async () => { if (!confirm('ดึงข้อมูลสินค้า/ลูกค้าทั้งหมดจากเซิร์ฟเวอร์ใหม่หรือไม่? (ใช้เมื่อข้อมูลในเครื่องไม่ตรงกับเซิร์ฟเวอร์)')) return; const ok = await refreshFromServer({ force:true, throttleMs:0 }); alert(ok ? 'ดึงข้อมูลใหม่เรียบร้อย' : 'ดึงข้อมูลไม่สำเร็จ กรุณาลองใหม่'); };
  $('scan-open').onclick = () => openBarcodeScanner();
  $('category-left').onclick = () => $('sale-categories').scrollBy({ left:-180, behavior:'smooth' });
  $('category-right').onclick = () => $('sale-categories').scrollBy({ left:180, behavior:'smooth' });
  $('sale-customer').addEventListener('change', updatePaymentFields);
  window.addEventListener('online', () => { setNetworkState(); safeSync().then(() => refreshFromServer()); });
  window.addEventListener('offline', setNetworkState);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && $('app-shell') && !$('app-shell').classList.contains('hidden')) safeSync().then(() => refreshFromServer()); });
  setNetworkState();
  // ลองส่งรายการค้างซ้ำทุก 1 นาที ไม่ต้องรอให้ผู้ใช้กดหรือเน็ตหลุดแล้วกลับมา
  setInterval(() => { if (!document.hidden && !$('app-shell').classList.contains('hidden')) safeSync(); }, 60000);
  navigator.storage?.persist?.().catch(() => {});
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./service-worker.js').catch(error => console.warn('Service Worker unavailable:', error));
  try { if (await getSession()) await startApp(); } catch (error) { showMessage(error.message || String(error), true); }
}

initA11y();
init().catch(error => { console.error(error); logError(error, 'เริ่มแอป'); showMessage(error.message || String(error), true); });
