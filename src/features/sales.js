// ========================================
// ระบบธุรกรรมการขาย
// ทำหน้าที่พักบิล คำนวณ/บันทึกการขาย และพิมพ์ใบเสร็จ
// ========================================
export function createSales(deps) {
  const {
    $, esc, state, newId, saveState, renderCart, showCart, money, cartTotals,
    notify, playSoundEffect, todayKey, getDeviceId,
    prepareLocalSale, commitSaleTransaction, ownerId: getOwnerId, safeSync, syncStatus, renderSaleProducts,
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
    const draft = prepareLocalSale({ billNumber, method, customerId, discount, userId:getOwnerId() });
    const { bill } = await commitSaleTransaction(draft, {
      id:newId(), type:'sale', billNumber, args:draft.rpcArgs
    });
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

  return { holdCurrentBill, recallHeldBill, submitSale, receiveCustomerPayment, returnBill, addCashEntry };
}
