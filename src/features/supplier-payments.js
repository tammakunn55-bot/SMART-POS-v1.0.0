import { captureState } from '../data/state-rollback.js';
// จ่ายชำระเจ้าหนี้ผู้จำหน่าย (Accounts Payable)
export function createSupplierPayments({ state, promptPaymentMethod = () => prompt('วิธีชำระ: CASH หรือ TRANSFER', 'CASH'), newId, commitOperationState, saveState, safeSync, refreshReportsIfVisible, renderPurchasing }) {
async function payPayable(payableId) {
  const payable = state.payables.find(row => row.id === payableId);
  if (!payable || payable.status !== 'UNPAID') return;
  const selectedMethod = promptPaymentMethod();
  if (selectedMethod === null) return;
  const method = String(selectedMethod || '').toUpperCase();
  if (!['CASH','TRANSFER'].includes(method)) return alert('วิธีชำระไม่ถูกต้อง');
  const opRef = newId(), localId = newId(), at = new Date().toISOString();
  const rollback = captureState(payable, state.cashEntries);
  const entry = { id:localId, operationRef:opRef, type:'AP_PAYMENT', income:0, expense:method === 'CASH' ? Number(payable.amount || 0) : 0, description:`จ่ายเจ้าหนี้ ${payable.doc_ref || payable.id}`, createdAt:at, syncStatus:'pending' };
  state.cashEntries.unshift(entry);
  payable.status = 'PAID_PENDING';
  try { await commitOperationState({ type:'pay-payable', localId, args:{ p_payable_id:payableId, p_op_ref:opRef, p_payment_method:method, p_at:at } }, { cashEntries:[entry], payables:[payable], meta:false }); } catch (error) { rollback(); throw error; }
  await safeSync();
  if (navigator.onLine) await renderPurchasing();
  refreshReportsIfVisible();
}


  return { payPayable };
}
