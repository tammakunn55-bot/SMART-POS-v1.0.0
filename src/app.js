import { showError, logError, getErrors, clearErrors, onErrorsChange } from './services/error-log.js';
import { APP_VERSION, SCHEMA_VERSION, money, newId, roundMoney, todayKey } from './core/config.js';
import { loadLocalState, saveState, getState, pullMasterData, addProduct, addCustomer, addSupplier, addCategory, addToCart, cartTotals, applyLocalSale, getDataVersion, bumpDataVersion, pruneSyncedBills } from './data/repository.js';
import { getSupabaseConfig, saveSupabaseConfig, getSupabase, getSession, signIn, signOut, bootstrapOwner } from './data/supabase.js';
import { getDeviceId } from './core/device.js';
import { enqueueOperation, flushSync, syncStatus, listQueuedOperations, retryQueuedOperation, removeQueuedOperation } from './services/sync-engine.js';
import { importImages } from './services/image-import.js';
import { queueList, queueClear, queueAdd, TABLES } from './data/idb.js';
import { createProductManagement } from './features/product-management.js';
import { createReportsFeature } from './features/reports.js';
import { playSoundEffect } from './services/sound-effects.js';
import { createSaleCatalog } from './features/sale-catalog.js';
import { createSalesOperations } from './features/sales-operations.js';

const $ = id => document.getElementById(id);
const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
const state = getState();
let activePage = 'sale';
let ownerId = null;
const debounce = (fn, ms) => { let timer; return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), ms); }; };
let toastTimer;
let saleSubmitting = false;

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
  const rows = [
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

function animateCart() { const button = $('cart-fab'); button.classList.remove('pop'); void button.offsetWidth; button.classList.add('pop'); }

function showCart(open = true) {
  $('cart-panel').classList.toggle('open', open);
  $('cart-backdrop').classList.toggle('show', open);
}

// ระบบแสดงสินค้าในหน้าขายแยกอยู่ที่ features/sale-catalog.js
function renderCart() {
  const totals = cartTotals($('cart-discount').value);
  $('cart-count').textContent = state.cart.reduce((n, line) => n + line.qty, 0);
  $('cart-total').textContent = money(totals.total);
  $('cart-subtotal').textContent = money(totals.subtotal);
  $('cart-grand').textContent = money(totals.total);
  $('cart-lines').innerHTML = state.cart.length ? state.cart.map(line => `
    <div class="cart-line"><div><b>${esc(line.name)}</b><div class="muted" style="font-size:12px">${esc(line.variantName)} · ${money(line.price)} / ${esc(line.unitName)}</div></div>
      <div class="stack" style="justify-items:end"><b>${money(line.qty * line.price)}</b><div class="qty"><button data-qty="-1" data-key="${esc(line.key)}">−</button><b>${line.qty}</b><button data-qty="1" data-key="${esc(line.key)}">+</button><button class="btn small danger" data-remove="${esc(line.key)}">×</button></div></div></div>`).join('') : '<div class="empty">ยังไม่มีสินค้าในตะกร้า</div>';
  $('cart-lines').querySelectorAll('[data-qty]').forEach(button => button.addEventListener('click', () => {
    const line = state.cart.find(x => x.key === button.dataset.key);
    if (line) { line.qty += Number(button.dataset.qty); if (line.qty <= 0) state.cart = state.cart.filter(x => x !== line); saveState(); renderCart(); playSoundEffect('price', state.settings.soundEnabled); }
  }));
  $('cart-lines').querySelectorAll('[data-remove]').forEach(button => button.addEventListener('click', () => {
    state.cart = state.cart.filter(x => x.key !== button.dataset.remove); saveState(); renderCart();
  }));
  updatePaymentFields();
}

function updatePaymentFields() {
  const method = $('pay-method').value;
  $('sale-customer').classList.toggle('hidden', method !== 'CREDIT');
  $('cash-received-wrap').classList.toggle('hidden', method !== 'CASH');
  const total = cartTotals($('cart-discount').value).total;
  const received = Number($('cash-received').value || 0);
  $('cash-change').textContent = `เงินทอน ${money(Math.max(0, received - total))}`;
}

function renderCustomers() {
  const query = ($('customer-filter').value || '').trim().toLocaleLowerCase('th');
  const rows = state.customers.filter(c => [c.name,c.phone].some(x => String(x || '').toLocaleLowerCase('th').includes(query)));
  $('customer-table').innerHTML = rows.map(c => `<tr><td><b>${esc(c.name)}</b></td><td>${esc(c.phone || '-')}</td><td>${money(c.debt)}</td><td><button class="btn small" data-customer="${esc(c.id)}">รับชำระ</button></td></tr>`).join('') || '<tr><td colspan="4" class="empty">ไม่มีข้อมูลลูกค้า</td></tr>';
  $('customer-table').querySelectorAll('[data-customer]').forEach(button => button.addEventListener('click', () => receiveCustomerPayment(button.dataset.customer)));
}

async function renderPurchasing() {
  $('supplier-table').innerHTML = state.suppliers.map(s => `<tr><td>${esc(s.name)}</td><td>${esc(s.phone || '-')}</td><td>${esc(s.address || '-')}</td></tr>`).join('') || '<tr><td colspan="3" class="empty">ยังไม่มีผู้จำหน่าย</td></tr>';
  if (navigator.onLine) {
    try {
      const client = await getSupabase();
      const [apResult, poResult] = await Promise.all([
        client.from('accounts_payable').select('id,doc_ref,amount,credit_terms,status,created_at,supplier_id').order('created_at',{ascending:false}).limit(100),
        client.from('purchase_orders').select('id,client_ref,doc_ref,total,received_at,status').order('received_at',{ascending:false}).limit(100)
      ]);
      if (apResult.error) throw apResult.error;
      if (poResult.error) throw poResult.error;
      const pendingPayableIds = new Set((await listQueuedOperations()).filter(op => op.type === 'pay-payable').map(op => op.args.p_payable_id));
      state.payables = (apResult.data || []).map(ap => pendingPayableIds.has(ap.id) ? {...ap,status:'PAID_PENDING'} : ap);
      const supplierNames = new Map(state.suppliers.map(s => [s.id,s.name]));
      $('payables-table').innerHTML = state.payables.map(ap => `<tr><td>${esc(ap.doc_ref || ap.id.slice(0,8))}<div class="muted">${esc(supplierNames.get(ap.supplier_id) || '')}</div></td><td>${money(ap.amount)}</td><td>${Number(ap.credit_terms || 0)} วัน</td><td>${esc(ap.status)}</td><td>${ap.status === 'UNPAID' ? `<button class="btn small" data-pay-ap="${esc(ap.id)}">ชำระ</button>` : '-'}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">ไม่มีเจ้าหนี้ค้างชำระ</td></tr>';
      const serverClientRefs = new Set((poResult.data || []).map(po => po.client_ref));
      const localPending = state.purchaseHistory.filter(po => po.syncStatus === 'pending' && !serverClientRefs.has(po.clientRef));
      const purchaseRows = [...localPending.map(po => ({ doc_ref:po.docRef || po.clientRef, received_at:po.receivedAt, total:po.total, status:'รอซิงก์' })), ...(poResult.data || [])];
      $('purchase-history').innerHTML = purchaseRows.map(po => `<tr><td>${esc(po.doc_ref || po.client_ref)}</td><td>${new Date(po.received_at).toLocaleDateString('th-TH')}</td><td>${money(po.total)}</td><td>${esc(po.status)}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">ยังไม่มีประวัติรับสินค้า</td></tr>';
      $('payables-table').querySelectorAll('[data-pay-ap]').forEach(button => button.addEventListener('click', () => payPayable(button.dataset.payAp)));
    } catch (error) { logError(error, 'จัดซื้อ'); console.warn('[SMART-POS] purchasing data unavailable:', error.message || error); }
  } else {
    $('payables-table').innerHTML = state.payables.map(ap => `<tr><td>${esc(ap.doc_ref || ap.id)}</td><td>${money(ap.amount)}</td><td>${Number(ap.credit_terms || 0)} วัน</td><td>${esc(ap.status)}</td><td>-</td></tr>`).join('') || '<tr><td colspan="5" class="empty">ไม่มีข้อมูลเจ้าหนี้ที่บันทึกไว้</td></tr>';
    $('purchase-history').innerHTML = state.purchaseHistory.map(po => `<tr><td>${esc(po.docRef || po.clientRef)}</td><td>${new Date(po.receivedAt).toLocaleDateString('th-TH')}</td><td>${money(po.total)}</td><td>${esc(po.syncStatus)}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">ยังไม่มีประวัติรับสินค้า</td></tr>';
  }
}

function addSupplierDialog() {
  modalForm('เพิ่มผู้จำหน่าย', `
    <label class="stack">ชื่อผู้จำหน่าย<input class="field" name="name" required></label>
    <label class="stack">โทรศัพท์<input class="field" name="phone"></label>
    <label class="stack">ที่อยู่<textarea class="field" name="address" rows="2"></textarea></label>`, async form => {
      const supplier = addSupplier({ name:form.get('name'), phone:form.get('phone'), address:form.get('address') });
      await saveState({ suppliers:[supplier], meta:false }); await safeSync(); await renderPurchasing();
    });
}

function receiveGoodsDialog() {
  if (!state.suppliers.length) return alert('กรุณาเพิ่มผู้จำหน่ายก่อนรับสินค้า');
  const variants = getVariantRows();
  if (!variants.length) return alert('กรุณาเพิ่มสินค้าก่อนรับสินค้าเข้า');
  modalForm('รับสินค้าเข้า', `
    <label class="stack">ผู้จำหน่าย<select class="field" name="supplier" required>${state.suppliers.map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('')}</select></label>
    <div class="form-grid"><label class="stack">เลขที่เอกสาร<input class="field" name="docRef"></label><label class="stack">เครดิต (วัน)<input class="field" name="terms" type="number" min="0" value="30"></label></div>
    <label class="stack">วันรับสินค้า<input class="field" name="receivedAt" type="datetime-local" value="${new Date(Date.now() - new Date().getTimezoneOffset()*60000).toISOString().slice(0,16)}"></label>
    <div class="stack"><b>รายการสินค้า</b>${variants.map(({product,variant}) => `<div class="card stack" style="padding:10px"><label class="row"><input type="checkbox" name="variantIds" value="${esc(variant.id)}"><span class="grow"><b>${esc(product.name)}</b><span class="muted"> · ${esc(variant.name)}</span></span></label><div class="form-grid"><label class="stack">จำนวน<input class="field" name="qty_${esc(variant.id)}" type="number" min="0" step="0.0001" value="0"></label><label class="stack">ทุนต่อหน่วย<input class="field" name="cost_${esc(variant.id)}" type="number" min="0" step="0.0001" value="${Number(variant.costPrice || 0)}"></label></div></div>`).join('')}</div>
    <label class="stack">ใบส่งสินค้า / เอกสารแนบ<input class="field" name="notes" type="file" multiple accept="image/*,application/pdf"></label>`, async form => {
      const supplierId = String(form.get('supplier') || '');
      const selected = form.getAll('variantIds');
      if (!selected.length) throw new Error('กรุณาเลือกสินค้าอย่างน้อย 1 รายการ');
      const items = selected.map(variantId => {
        const found = variants.find(row => row.variant.id === variantId);
        const quantity = Number(form.get(`qty_${variantId}`)), unitCost = Number(form.get(`cost_${variantId}`));
        if (!found || !(quantity > 0) || !Number.isFinite(unitCost) || unitCost < 0) throw new Error('จำนวนหรือราคาทุนของสินค้าที่เลือกไม่ถูกต้อง');
        return { product_id:found.product.id, variant_id:variantId, quantity, unit_cost:unitCost, localProductId:found.product.id };
      });
      const clientRef = newId();
      const files = form.getAll('notes').filter(file => file && file.size > 0);
      let paths = [];
      if (files.length) {
        if (!navigator.onLine) throw new Error('แนบใบส่งสินค้าได้เมื่อออนไลน์เท่านั้น');
        const client = await getSupabase();
        for (const file of files) {
          const path = `notes/${clientRef}/${Date.now()}-${file.name.replace(/[^a-zA-Z0-9._-]/g,'_')}`;
          const { error } = await client.storage.from('delivery-notes').upload(path, file, { upsert:false, contentType:file.type || 'application/octet-stream' });
          if (error) throw error;
          paths.push(path);
        }
      }
      const args = { p_client_ref:clientRef, p_supplier_id:supplierId, p_doc_ref:String(form.get('docRef') || '').trim() || null, p_terms:Number(form.get('terms') || 0), p_received_at:new Date(form.get('receivedAt') || Date.now()).toISOString(), p_items:items.map(({product_id,variant_id,quantity,unit_cost}) => ({product_id,variant_id,quantity,unit_cost})), p_delivery_note_paths:paths };
      let total = 0;
      const touchedProducts = new Map();
      for (const item of items) {
        const product = state.products.find(p => p.id === item.product_id);
        const variant = product?.variants.find(v => v.id === item.variant_id);
        if (!variant) continue;
        const oldQty = Math.max(Number(variant.stock || 0),0), oldCost = Number(variant.costPrice || 0);
        variant.stock = Number(variant.stock || 0) + item.quantity;
        variant.costPrice = oldQty + item.quantity > 0 ? Number((((oldQty * oldCost) + (item.quantity * item.unit_cost)) / (oldQty + item.quantity)).toFixed(4)) : item.unit_cost;
        total += item.quantity * item.unit_cost;
        touchedProducts.set(product.id, product);
      }
      const purchase = { clientRef, docRef:args.p_doc_ref, receivedAt:args.p_received_at, total, syncStatus:'pending' };
      state.purchaseHistory.unshift(purchase);
      await enqueueOperation({ type:'receive-goods', args });
      await saveState({ products:[...touchedProducts.values()], purchaseHistory:[purchase], meta:false });
      productManagement.renderProducts(); renderSaleProducts();
      await safeSync(); await renderPurchasing();
    });
}

async function payPayable(payableId) {
  const payable = state.payables.find(row => row.id === payableId);
  if (!payable || payable.status !== 'UNPAID') return;
  const method = (prompt('วิธีชำระ: CASH หรือ TRANSFER', 'CASH') || 'CASH').toUpperCase();
  if (!['CASH','TRANSFER'].includes(method)) return alert('วิธีชำระไม่ถูกต้อง');
  const opRef = newId(), localId = newId(), at = new Date().toISOString();
  const entry = { id:localId, operationRef:opRef, type:'AP_PAYMENT', income:0, expense:method === 'CASH' ? Number(payable.amount || 0) : 0, description:`จ่ายเจ้าหนี้ ${payable.doc_ref || payable.id}`, createdAt:at, syncStatus:'pending' };
  state.cashEntries.unshift(entry);
  payable.status = 'PAID_PENDING';
  await enqueueOperation({ type:'pay-payable', localId, args:{ p_payable_id:payableId, p_op_ref:opRef, p_payment_method:method, p_at:at } });
  await saveState({ cashEntries:[entry], payables:[payable], meta:false });
  await safeSync();
  if (navigator.onLine) await renderPurchasing();
  refreshReportsIfVisible();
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

async function safeSync() {
  try {
    if (!navigator.onLine) return;
    const result = await flushSync();
    setNetworkState();
    const status = await syncStatus();
    renderErrorCenter().catch(console.warn);
    if (status.failed) $('sync-now').textContent = `ผิดพลาด ${status.failed}`;
    else if (result.pending) $('sync-now').textContent = `ค้าง ${result.pending}`;
    else $('sync-now').textContent = 'ซิงก์แล้ว';
    if (result.sent > 0) { if (activePage === 'purchasing') await renderPurchasing(); refreshReportsIfVisible(); }
  } catch (error) {
    $('sync-now').textContent = 'ซิงก์ไม่สำเร็จ';
    $('sync-now').title = String(error.message || error);
    logError(error, 'ส่งข้อมูลขึ้นฐาน'); console.warn('[SMART-POS] sync deferred:', error.message || error);
  }
}

let lastRefreshAt = 0;
async function refreshFromServer({ force = false, throttleMs = 60000 } = {}) {
  if (!navigator.onLine) return false;
  if (!force && Date.now() - lastRefreshAt < throttleMs) return false;
  lastRefreshAt = Date.now();
  try {
    const result = await pullMasterData({ force });
    if (result.changed) {
      updateCustomerSelect(); renderCategories(); renderSaleProducts();
      if (activePage === 'products') productManagement.renderProducts();
      if (activePage === 'customers') renderCustomers();
    }
    return true;
  } catch (error) {
    lastRefreshAt = 0;
    $('sync-now').textContent = 'ซิงก์ไม่สำเร็จ';
    $('sync-now').title = String(error.message || error);
    logError(error, 'ดึงข้อมูลจากฐาน'); console.warn('[SMART-POS] refresh deferred:', error.message || error);
    return false;
  }
}

async function downloadBackup() {
  const payload = { format:'SMART-POS-BACKUP', version:100, exportedAt:new Date().toISOString(), state:structuredClone(state), productGroups:getProductGroups(), queue:await queueList() };
  const blob = new Blob([JSON.stringify(payload,null,2)], {type:'application/json'});
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a'); link.href=url; link.download=`SMART-POS-backup-${todayKey()}.json`; link.click();
  URL.revokeObjectURL(url);
}

async function restoreBackup(file) {
  const backup = JSON.parse(await file.text());
  if (backup?.format !== 'SMART-POS-BACKUP' || !backup.state || !Array.isArray(backup.state.products) || !Array.isArray(backup.state.categories)) throw new Error('ไฟล์สำรองไม่ใช่รูปแบบ SMART-POS ที่รองรับ');
  if (!confirm('กู้คืนข้อมูลจากไฟล์นี้หรือไม่? ข้อมูลปัจจุบันในเครื่องจะถูกแทนที่ แต่ข้อมูลบน Supabase จะไม่ถูกลบ')) return;
  const currentOwnerId = state.ownerId;
  const restored = structuredClone(backup.state);
  Object.assign(state, restored);
  state.ownerId = currentOwnerId || restored.ownerId;
  state.categories = (state.categories || []).map(c => ({ ...c, dirty:true, serverSynced:false }));
  state.products = (state.products || []).map(p => ({ ...p, dirty:true, serverSynced:false, variants:(p.variants || []).map(v => ({ ...v, openingStock:Number(v.openingStock ?? v.stock ?? 0), openingCostPrice:Number(v.openingCostPrice ?? v.costPrice ?? 0), stockSeeded:false })) }));
  state.customers = (state.customers || []).map(c => ({ ...c, openingDebt:Number(c.openingDebt ?? c.debt ?? 0), dirty:true, serverSynced:false, debtSeeded:false }));
  state.suppliers = (state.suppliers || []).map(s => ({ ...s, dirty:true, serverSynced:false }));
  for (const name of Object.keys(TABLES)) state[name] ||= [];
  state.cart ||= []; state.heldBills ||= []; state.pendingReturns ||= [];
  state.pullCursors = {}; state.reportCache = null;
  if (Array.isArray(backup.productGroups)) saveProductGroups(backup.productGroups);
  bumpDataVersion();
  await queueClear();
  for (const operation of (backup.queue || [])) await queueAdd({ ...operation, id:undefined, status:'pending', tries:0, createdAt:Date.now() });
  await saveState({ products:true, categories:true, customers:true, suppliers:true, bills:true, salesHistory:true, cashEntries:true, purchaseHistory:true, payables:true });
  renderCategories(); renderSaleProducts(); productManagement.renderProducts(); renderCustomers(); renderSettings(); renderCart(); refreshReportsIfVisible();
  await safeSync();
  alert('กู้คืนข้อมูลในเครื่องแล้ว ระบบจะซิงก์รายการที่รองรับขึ้น Supabase');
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
    } else if (Number(schemaCheck.data) !== SCHEMA_VERSION) throw new Error(`เวอร์ชันฐานข้อมูลไม่ตรงกับ SMART-POS v${APP_VERSION} (ได้รับ ${schemaCheck.data} ต้องเป็น ${SCHEMA_VERSION}) กรุณารันไฟล์ PATCH-1.0.1-to-1.0.2.sql`);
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
  if (!offlineMode) {
    if (!state.products.length) $('sale-note').textContent = 'กำลังโหลดสินค้าครั้งแรก...';
    const loaded = await refreshFromServer({ throttleMs: 0 });
    $('sale-note').textContent = !loaded ? `โหลดสินค้าจากเซิร์ฟเวอร์ไม่สำเร็จ: ${$('sync-now').title || 'กรุณาตรวจอินเทอร์เน็ต'}`
      : state.products.length ? '' : 'เชื่อมต่อได้ แต่ไม่พบสินค้าในฐานข้อมูลสำหรับบัญชีนี้';
  }
  await safeSync();
  pruneSyncedBills().catch(error => console.warn('[SMART-POS] prune:', error.message || error));
}

// ระบบธุรกรรมการขายแยกไว้ใน features/sales-operations.js
let salesOperations;
let holdCurrentBill, recallHeldBill, printReceipt, submitSale, receiveCustomerPayment, returnBill, addCashEntry;

// สร้างระบบรายการสินค้าในหน้าขายที่แยกเป็นโมดูล
const saleCatalog = createSaleCatalog({
  $, esc, state, money, getDataVersion, getProductGroups, addToCart, playSoundEffect, saveState,
  renderCart: () => renderCart(), animateCart: () => animateCart(), notify
});
const { getVariantRows, renderCategories, renderSaleProducts, changeSalePage, handleSaleGridClick, selectCategory } = saleCatalog;

const productManagement = createProductManagement({
    $, esc, money, newId, roundMoney, debounce, state, addProduct, addCategory,
    saveState, bumpDataVersion, enqueueOperation, listQueuedOperations,
    removeQueuedOperation, safeSync, refreshFromServer, renderCategories,
    renderSettings, renderSaleProducts, modalForm, getVariantRows,
    getProductGroups, saveProductGroups
});
const reportsFeature = createReportsFeature({
  $, esc, money, todayKey, state, queueList, saveState, getSupabase,
  isVisible: () => activePage === 'reports'
});

salesOperations = createSalesOperations({
  $, esc, state, newId, saveState, renderCart: () => renderCart(),
  showCart, money, cartTotals, notify, playSoundEffect, enqueueOperation,
  roundMoney, todayKey, getDeviceId, applyLocalSale, ownerId: () => ownerId,
  safeSync, syncStatus, renderSaleProducts, updateCustomerSelect,
  refreshFromServer, refreshReportsIfVisible: () => refreshReportsIfVisible(),
  modalForm, reportsFeature, renderCustomers
});
({ holdCurrentBill, recallHeldBill, printReceipt, submitSale, receiveCustomerPayment, returnBill, addCashEntry } = salesOperations);

function refreshReportsIfVisible() {
  reportsFeature.refreshIfVisible();
}

async function init() {
  // ผูกปุ่มยืนยันตัวตนก่อนอ่าน IndexedDB เพื่อไม่ให้ปุ่มค้างเมื่อฐานข้อมูลในเครื่องอ่านไม่สำเร็จ
  $('save-config').onclick = async () => {
    const button = $('save-config');
    button.disabled = true;
    try {
      await saveSupabaseConfig($('cfg-url').value, $('cfg-key').value);
      showMessage('บันทึกการตั้งค่าในเครื่องแล้ว กรุณากดเข้าสู่ระบบ');
    } catch (error) {
      showMessage(error?.message || 'บันทึกการเชื่อมต่อไม่สำเร็จ', true);
    } finally {
      button.disabled = false;
    }
  };
  $('sign-in').onclick = async () => {
    const button = $('sign-in');
    button.disabled = true;
    try {
      await signIn($('auth-email').value, $('auth-password').value);
      await loadLocalState();
      await startApp();
    } catch (error) {
      showMessage(error?.message || String(error) || 'เข้าสู่ระบบไม่สำเร็จ', true);
    } finally {
      button.disabled = false;
    }
  };

  // โหลดข้อมูลเดิมหลังจากปุ่มพร้อมใช้งานแล้ว และแจ้งเหตุหาก IndexedDB มีปัญหา
  try {
    await loadLocalState();
    const config = await getSupabaseConfig();
    if (config) { $('cfg-url').value = config.url; $('cfg-key').value = config.key; }
  } catch (error) {
    showMessage(`เริ่มต้นฐานข้อมูลในเครื่องไม่สำเร็จ: ${error?.message || error}`, true);
    console.error('SMART-POS startup/local database error:', error);
  }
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
  $('image-import').onclick = () => navigator.onLine ? $('image-import-file').click() : alert('ต้องออนไลน์ก่อนนำเข้ารูป');
  $('image-import-file').onchange = async event => {
    const files = [...event.target.files]; event.target.value = '';
    if (!files.length) return;
    const root = $('modal-root');
    root.innerHTML = '<div class="modal"><div class="modal-box stack"><b>นำเข้ารูปสินค้า</b><div id="image-progress">กำลังเตรียม...</div><div class="muted">เปิดหน้านี้ค้างไว้และอย่าให้จอดับ</div></div></div>';
    try {
      await refreshFromServer({ throttleMs: 0 });
      const r = await importImages({ files, products: state.products, client: await getSupabase(),
        save: products => saveState({ products, meta: false }), progress: text => { $('image-progress').textContent = text; } });
      bumpDataVersion(); renderSaleProducts(); productManagement.renderProducts();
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
  $('sync-now').onclick = async () => { const status = await syncStatus(); if (status.failed) await openSyncFailureManager(); else { await safeSync(); await refreshFromServer({ throttleMs:0 }); } };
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

init().catch(error => { console.error(error); logError(error, 'เริ่มแอป'); showMessage(error.message || String(error), true); });