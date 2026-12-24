// ========================================
// ระบบธุรกรรมการขาย
// ทำหน้าที่พักบิล รับชำระเงิน พิมพ์ใบเสร็จ คืนสินค้า และบันทึกรายรับรายจ่าย
// ========================================
export function createSalesOperations(deps) {
  const {
    $, esc, state, newId, saveState, renderCart, showCart, money, cartTotals,
    notify, playSoundEffect, enqueueOperation, roundMoney, todayKey, getDeviceId,
    applyLocalSale, ownerId: getOwnerId, safeSync, syncStatus, renderSaleProducts,
    updateCustomerSelect, refreshFromServer, refreshReportsIfVisible, modalForm,
    reportsFeature, renderCustomers
  } = deps;
  let saleSubmitting = false;

async function holdCurrentBill() {
  if (!state.cart.length) return alert('ตะกร้ายังไม่มีสินค้า');
  state.heldBills.unshift({ id:newId(), items:structuredClone(state.cart), discount:Number($('cart-discount').value || 0), method:$('pay-method').value, customerId:$('sale-customer').value || null, createdAt:new Date().toISOString() });
  state.cart = [];
  $('cart-discount').value = '0';
  await saveState(); renderCart(); showCart(false);
  alert('พักบิลไว้ในเครื่องแล้ว');
}

async function recallHeldBill() {
  if (!state.heldBills.length) return alert('ไม่มีบิลที่พักไว้');
  if (state.cart.length && !confirm('ตะกร้าปัจจุบันมีสินค้า ต้องการแทนที่ด้วยบิลที่พักไว้หรือไม่?')) return;
  const choices = state.heldBills.map((bill,index) => `${index + 1}. ${new Date(bill.createdAt).toLocaleString('th-TH')} · ${bill.items.length} รายการ · ${money(bill.items.reduce((sum,line) => sum + line.qty * line.price,0) - bill.discount)}`).join('\n');
  const selected = Number(prompt(`เลือกบิลที่ต้องการเรียกคืน\n${choices}`, '1')) - 1;
  if (!Number.isInteger(selected) || !state.heldBills[selected]) return;
  const [bill] = state.heldBills.splice(selected,1);
  state.cart = bill.items; $('cart-discount').value = String(bill.discount || 0); $('pay-method').value = bill.method || 'CASH'; $('sale-customer').value = bill.customerId || '';
  await saveState(); renderCart(); showCart(true);
}

function printReceipt(bill, received = 0) {
  const root = $('modal-root');
  const lines = bill.items.map(item => `<div class="rline"><span>${esc(item.item_name)} × ${item.quantity}</span><b>${money(item.quantity * item.unit_price)}</b></div>`).join('');
  const methodLabel = ({ CASH:'เงินสด', TRANSFER:'โอนเงิน', CREDIT:'ขายเชื่อ' })[bill.method] || bill.method;
  const change = bill.method === 'CASH' ? Math.max(0, Number(received || 0) - bill.total) : 0;
  root.innerHTML = `<div id="receipt-print" class="hidden"><h2>${esc(state.storeName || 'SMART-POS')}</h2><div style="text-align:center;font-size:11px">${esc(state.storeAddress || '')}</div><div class="rline"><span>เลขที่</span><b>${esc(bill.billNumber)}</b></div><div class="rline"><span>วันที่</span><b>${new Date(bill.createdAt).toLocaleString('th-TH')}</b></div>${lines}<div class="rline"><span>รวม</span><b>${money(bill.subtotal)}</b></div><div class="rline"><span>ส่วนลด</span><b>${money(bill.discountAmount)}</b></div><div class="rline"><strong>ยอดสุทธิ</strong><strong>${money(bill.total)}</strong></div><div class="rline"><span>ชำระโดย</span><b>${methodLabel}</b></div>${bill.method === 'CASH' ? `<div class="rline"><span>รับเงิน</span><b>${money(received)}</b></div><div class="rline"><span>เงินทอน</span><b>${money(change)}</b></div>` : ''}${bill.method === 'TRANSFER' && state.promptPayId ? `<div class="rcenter">PromptPay: ${esc(state.promptPayId)}</div>` : ''}<div class="rcenter">ขอบคุณที่ใช้บริการ</div></div>`;
  const cleanup = () => { root.innerHTML = ''; };
  window.addEventListener('afterprint', cleanup, { once: true });
  setTimeout(() => { if ($('receipt-print')) cleanup(); }, 15000);
  window.print();
}

async function submitSale() {
  if (saleSubmitting) return;
  saleSubmitting = true;
  $('sale-submit').disabled = true;
  try {
    if (!state.cart.length) return alert('กรุณาเลือกสินค้าก่อน');
    const requiredByVariant = new Map();
    for (const line of state.cart) {
      if (!Number.isFinite(Number(line.qty)) || Number(line.qty) <= 0 || !Number.isFinite(Number(line.ratio)) || Number(line.ratio) <= 0) {
        return notify(`จำนวนหรือหน่วยสินค้าไม่ถูกต้อง: ${line.name}`, 'warning');
      }
      requiredByVariant.set(line.variantId, (requiredByVariant.get(line.variantId) || 0) + (line.fractionId ? line.qty / line.ratio : line.qty));
    }
    if (state.settings.preventNegativeStock) {
      for (const [variantId, required] of requiredByVariant) {
        const product = state.products.find(p => p.variants.some(v => v.id === variantId));
        const variant = product?.variants.find(v => v.id === variantId);
        if (!variant) return notify('ไม่พบข้อมูลสต็อกสินค้ารายการนี้', 'warning');
        if (Number(variant.stock || 0) < required) return notify(`สต็อกไม่เพียงพอ: ${product.name} (คงเหลือ ${variant.stock})`, 'warning');
      }
    }
    const method = $('pay-method').value;
    const customerId = $('sale-customer').value || null;
    if (method === 'CREDIT' && !customerId) return notify('การขายเชื่อต้องเลือกลูกค้า', 'warning');
    const discount = $('cart-discount').value;
    const totals = cartTotals(discount);
    if (method === 'CREDIT') {
      const customer = state.customers.find(c => c.id === customerId && c.active !== false);
      if (!customer) return notify('ไม่พบข้อมูลลูกค้าที่เลือก', 'warning');
      if (Number(customer.debt || 0) + totals.total > Number(customer.creditLimit || 0)) return notify('วงเงินเครดิตไม่เพียงพอ', 'warning');
    }
    const receivedAmount = Number($('cash-received').value || 0);
    if (method === 'CASH' && (!Number.isFinite(receivedAmount) || receivedAmount < totals.total)) return notify('จำนวนเงินที่รับมายังไม่ครบ', 'warning');
    const billNumber = `S-${todayKey().replaceAll('-','')}-${getDeviceId().slice(0,8)}-${Date.now().toString(36)}`;
    const { bill, rpcArgs, products, customers } = applyLocalSale({ billNumber, method, customerId, discount, userId:getOwnerId() });
    await enqueueOperation({ type:'sale', billNumber, args:rpcArgs });
    await saveState({ bills:[bill], products, customers });
    renderCart(); renderSaleProducts(); showCart(false);
    if (method === 'CREDIT') updateCustomerSelect();
    $('sale-note').textContent = 'บันทึกในเครื่องแล้ว กำลังส่งข้อมูลขึ้นเซิร์ฟเวอร์';
    await safeSync();
    const status = await syncStatus();
    $('sale-note').textContent = status.failed ? `บันทึกในเครื่องแล้ว · ซิงก์ไม่สำเร็จ ${status.failed} รายการ` : status.pending ? `บันทึกในเครื่องแล้ว · รอซิงก์ ${status.pending} รายการ` : 'บันทึกและซิงก์เรียบร้อย';
    $('cash-received').value = '';
    notify(status.failed ? 'บันทึกการขายแล้ว แต่มีรายการซิงก์ไม่สำเร็จ' : 'บันทึกการขายเรียบร้อย');
    playSoundEffect('success', state.settings.soundEnabled);
    printReceipt(bill, receivedAmount);
  } finally {
    saleSubmitting = false;
    $('sale-submit').disabled = false;
  }
}

async function receiveCustomerPayment(customerId) {
  const customer = state.customers.find(c => c.id === customerId);
  if (!customer) return;
  const amount = Number(prompt(`รับชำระจาก ${customer.name}\nยอดหนี้ ${money(customer.debt)}\nจำนวนเงินที่รับ`, String(customer.debt)));
  if (!(amount > 0) || amount > customer.debt) return alert('จำนวนเงินไม่ถูกต้อง');
  const method = (prompt('วิธีรับชำระ: CASH หรือ TRANSFER', 'CASH') || 'CASH').toUpperCase();
  if (!['CASH','TRANSFER'].includes(method)) return alert('วิธีรับชำระไม่ถูกต้อง');
  const opRef = newId();
  const localId = newId();
  const at = new Date().toISOString();
  const entry = { id:localId, operationRef:opRef, type:'AR_PAYMENT', income:method === 'CASH' ? amount : 0, expense:0, description:`รับชำระหนี้ ${customer.name}`, createdAt:at, syncStatus:'pending' };
  customer.debt = roundMoney(customer.debt - amount); customer.dirty = true;
  state.cashEntries.unshift(entry);
  await enqueueOperation({ type:'customer-payment', localId, args:{ p_customer_id:customerId, p_amount:amount, p_op_ref:opRef, p_payment_method:method, p_reference:`รับชำระหนี้ ${customer.name}`, p_at:at } });
  await saveState({ customers:[customer], cashEntries:[entry], meta:false });
  renderCustomers(); updateCustomerSelect(); await safeSync();
}

async function returnBill(billId) {
  const bill = state.salesHistory.find(row => row.id === billId);
  if (!bill) return;
  if (Date.now() - new Date(bill.created_at) > 3 * 86400000) return alert('เกิน 3 วันแล้ว คืนสินค้าไม่ได้');
  const items = (bill.bill_items || []).filter(item => item.id && Number(item.returned_quantity || 0) < Number(item.quantity || 0));
  if (!items.length) return alert('บิลนี้ไม่มีรายการที่คืนได้');
  modalForm(`คืนสินค้าจากบิล ${bill.bill_number}`, items.map(item => {
    const remaining = Number(item.quantity) - Number(item.returned_quantity || 0);
    return `<div class="card stack"><div><b>${esc(item.item_name)}</b><div class="muted">ขาย ${item.quantity} · คืนแล้ว ${item.returned_quantity || 0} · คงคืนได้ ${remaining}</div></div><label class="stack">จำนวนที่คืน<input class="field" type="number" name="return_${esc(item.id)}" min="0" max="${remaining}" step="0.0001" value="0"></label></div>`;
  }).join(''), async form => {
    const returnItems = [];
    for (const item of items) {
      const quantity = Number(form.get(`return_${item.id}`) || 0);
      const remaining = Number(item.quantity) - Number(item.returned_quantity || 0);
      if (quantity < 0 || quantity > remaining) throw new Error(`จำนวนคืนไม่ถูกต้อง: ${item.item_name}`);
      if (quantity > 0) returnItems.push({ bill_item_id:item.id, variant_id:item.variant_id, fraction_id:item.fraction_id, quantity });
    }
    if (!returnItems.length) throw new Error('กรุณาระบุจำนวนสินค้าที่ต้องการคืน');
    const at = new Date().toISOString();
    const returnRef = `R-${todayKey().replaceAll('-','')}-${getDeviceId().slice(0,8)}-${Date.now().toString(36)}`;
    const args = { p_bill_id:bill.id, p_items:returnItems, p_full_return:false, p_return_ref:returnRef, p_at:at };
    const grossReturn = returnItems.reduce((sum,item) => { const source = items.find(row => row.id === item.bill_item_id); return sum + Number(source.unit_price || 0) * item.quantity; }, 0);
    const netReturn = bill.subtotal > 0 ? Number((grossReturn * Number(bill.total || 0) / Number(bill.subtotal)).toFixed(2)) : grossReturn;
    state.pendingReturns.push({ returnRef, billId:bill.id, total:netReturn, method:bill.payment_method, createdAt:at });
    const touchedProducts = new Map();
    for (const item of returnItems) {
      const billItem = items.find(row => row.id === item.bill_item_id);
      const product = state.products.find(p => p.variants.some(v => v.id === item.variant_id));
      const variant = product?.variants.find(v => v.id === item.variant_id);
      const fraction = variant?.fractions?.find(f => f.id === item.fraction_id);
      if (variant) { variant.stock = Number(variant.stock || 0) + (item.fraction_id ? item.quantity / Number(fraction?.ratio || 1) : item.quantity); touchedProducts.set(product.id, product); }
      billItem.returned_quantity = Number(billItem.returned_quantity || 0) + item.quantity;
    }
    if (items.every(item => Number(item.returned_quantity || 0) >= Number(item.quantity))) bill.status = 'REFUNDED';
    await enqueueOperation({ type:'return', args });
    await saveState({ products:[...touchedProducts.values()], salesHistory:[bill] });
    reportsFeature.renderHistory(); renderSaleProducts();
    await safeSync();
    if (bill.payment_method === 'CREDIT') await refreshFromServer({ throttleMs:0 });
    refreshReportsIfVisible();
    const how = bill.payment_method === 'CASH' ? 'คืนเงินสดให้ลูกค้า' : bill.payment_method === 'TRANSFER' ? 'โอนคืนลูกค้า' : 'ลดหนี้ลูกค้า (ส่วนที่เกินหนี้คืนเป็นเงินสด)';
    alert(`บันทึกการคืนสินค้าแล้ว · ${how} ${money(netReturn)}`);
  });
}

async function addCashEntry() {
  modalForm('บันทึกรายรับ / รายจ่าย', `
    <label class="stack">ประเภทรายการ<select class="field" name="kind"><option value="INCOME">รายรับ</option><option value="EXPENSE">รายจ่าย</option></select></label>
    <label class="stack">จำนวนเงิน<input class="field" name="amount" type="number" min="0.01" step="0.01" required></label>
    <label class="stack">รายละเอียด<input class="field" name="description" maxlength="500" required></label>`, async form => {
      const kind = form.get('kind'), amount = roundMoney(form.get('amount')), description = String(form.get('description') || '').trim();
      if (!(amount > 0) || !description) throw new Error('กรุณาระบุจำนวนเงินและรายละเอียด');
      const id = newId(), operationRef = newId(), at = new Date().toISOString();
      const entry = { id, operationRef, type:kind, income:kind === 'INCOME' ? amount : 0, expense:kind === 'EXPENSE' ? amount : 0, description, createdAt:at, syncStatus:'pending' };
      state.cashEntries.unshift(entry);
      await enqueueOperation({ type:'cash-entry', localId:id, args:{ p_type:kind, p_income:entry.income, p_expense:entry.expense, p_description:description, p_op_ref:operationRef, p_at:at } });
      await saveState({ cashEntries:[entry], meta:false });
      await safeSync(); refreshReportsIfVisible();
    });
}

  return { holdCurrentBill, recallHeldBill, printReceipt, submitSale, receiveCustomerPayment, returnBill, addCashEntry };\n}\n