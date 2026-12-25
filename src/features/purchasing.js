// จัดซื้อ / รับสินค้า / จ่ายเจ้าหนี้
// รับสิ่งที่ต้องใช้ผ่านพารามิเตอร์ (dependency injection) ไม่อ้างตัวแปรของ app.js โดยตรง
export function createPurchasing({ $, addSupplier, enqueueOperation, esc, getSupabase, getVariantRows, listQueuedOperations, logError, modalForm, money, newId, productManagement, refreshReportsIfVisible, renderSaleProducts, safeSync, saveState, state }) {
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

  return { renderPurchasing, addSupplierDialog, receiveGoodsDialog };
}
