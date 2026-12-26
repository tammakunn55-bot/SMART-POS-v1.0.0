import { captureState } from '../data/state-rollback.js';
// รับชำระหนี้ลูกค้า (Accounts Receivable)
export function createCustomerPayments({ state, newId, roundMoney, money, commitOperationState, saveState, renderCustomers, updateCustomerSelect, safeSync }) {
async function receiveCustomerPayment(customerId) {
  const customer = state.customers.find(c => c.id === customerId);
  if (!customer) return;
  const amount = Number(prompt(`รับชำระจาก ${customer.name}\nยอดหนี้ ${money(customer.debt)}\nจำนวนเงินที่รับ`, String(customer.debt)));
  if (!(amount > 0) || amount > customer.debt) return alert('จำนวนเงินไม่ถูกต้อง');
  const selectedMethod = prompt('วิธีรับชำระ: CASH หรือ TRANSFER', 'CASH');
  if (selectedMethod === null) return;
  const method = selectedMethod.toUpperCase();
  if (!['CASH','TRANSFER'].includes(method)) return alert('วิธีรับชำระไม่ถูกต้อง');
  const opRef = newId();
  const localId = newId();
  const at = new Date().toISOString();
  const rollback = captureState(customer, state.cashEntries);
  const entry = { id:localId, operationRef:opRef, type:'AR_PAYMENT', income:method === 'CASH' ? amount : 0, expense:0, description:`รับชำระหนี้ ${customer.name}`, createdAt:at, syncStatus:'pending' };
  customer.debt = roundMoney(customer.debt - amount); customer.dirty = true;
  state.cashEntries.unshift(entry);
  try { await commitOperationState({ type:'customer-payment', localId, args:{ p_customer_id:customerId, p_amount:amount, p_op_ref:opRef, p_payment_method:method, p_reference:`รับชำระหนี้ ${customer.name}`, p_at:at } }, { customers:[customer], cashEntries:[entry], meta:false }); } catch (error) { rollback(); throw error; }
  renderCustomers(); updateCustomerSelect(); await safeSync();
}


  return { receiveCustomerPayment };
}
