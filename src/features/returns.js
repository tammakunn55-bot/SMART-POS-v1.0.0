import { captureState } from '../data/state-rollback.js';
// คืนสินค้าและคืนเงินจากบิลขาย
export function createReturns({ state, modalForm, esc, todayKey, getDeviceId, commitOperationState, saveState, reportsFeature, renderSaleProducts, safeSync, refreshFromServer, refreshReportsIfVisible, money }) {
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
    const touchedProducts = new Map();
    for (const item of returnItems) { const product = state.products.find(p => p.variants.some(v => v.id === item.variant_id)); if (product) touchedProducts.set(product.id, product); }
    const rollback = captureState(bill, state.pendingReturns, ...touchedProducts.values());
    state.pendingReturns.push({ returnRef, billId:bill.id, total:netReturn, method:bill.payment_method, createdAt:at });
    for (const item of returnItems) {
      const billItem = items.find(row => row.id === item.bill_item_id);
      const product = touchedProducts.get(state.products.find(p => p.variants.some(v => v.id === item.variant_id))?.id);
      const variant = product?.variants.find(v => v.id === item.variant_id);
      const fraction = variant?.fractions?.find(f => f.id === item.fraction_id);
      if (variant) { variant.stock = Number(variant.stock || 0) + (item.fraction_id ? item.quantity / Number(fraction?.ratio || 1) : item.quantity); touchedProducts.set(product.id, product); }
      billItem.returned_quantity = Number(billItem.returned_quantity || 0) + item.quantity;
    }
    if (items.every(item => Number(item.returned_quantity || 0) >= Number(item.quantity))) bill.status = 'REFUNDED';
    try {
      await commitOperationState({ type:'return', args }, { products:[...touchedProducts.values()], salesHistory:[bill] });
    } catch (error) { rollback(); throw error; }
    reportsFeature.renderHistory(); renderSaleProducts();
    await safeSync();
    if (bill.payment_method === 'CREDIT') await refreshFromServer({ throttleMs:0 });
    refreshReportsIfVisible();
    const how = bill.payment_method === 'CASH' ? 'คืนเงินสดให้ลูกค้า' : bill.payment_method === 'TRANSFER' ? 'โอนคืนลูกค้า' : 'ลดหนี้ลูกค้า (ส่วนที่เกินหนี้คืนเป็นเงินสด)';
    alert(`บันทึกการคืนสินค้าแล้ว · ${how} ${money(netReturn)}`);
  });
}


  return { returnBill };
}
