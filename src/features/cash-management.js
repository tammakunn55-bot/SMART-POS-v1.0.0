import { captureState } from '../data/state-rollback.js';
// บันทึกรายรับและรายจ่ายทั่วไป
export function createCashManagement({ modalForm, roundMoney, newId, state, commitOperationState, saveState, safeSync, refreshReportsIfVisible }) {
async function addCashEntry() {
  modalForm('บันทึกรายรับ / รายจ่าย', `
    <label class="stack">ประเภทรายการ<select class="field" name="kind"><option value="INCOME">รายรับ</option><option value="EXPENSE">รายจ่าย</option></select></label>
    <label class="stack">จำนวนเงิน<input class="field" name="amount" type="number" min="0.01" step="0.01" required></label>
    <label class="stack">รายละเอียด<input class="field" name="description" maxlength="500" required></label>`, async form => {
      const kind = form.get('kind'), amount = roundMoney(form.get('amount')), description = String(form.get('description') || '').trim();
      if (!(amount > 0) || !description) throw new Error('กรุณาระบุจำนวนเงินและรายละเอียด');
      const id = newId(), operationRef = newId(), at = new Date().toISOString();
      const rollback = captureState(state.cashEntries);
      const entry = { id, operationRef, type:kind, income:kind === 'INCOME' ? amount : 0, expense:kind === 'EXPENSE' ? amount : 0, description, createdAt:at, syncStatus:'pending' };
      state.cashEntries.unshift(entry);
      try { await commitOperationState({ type:'cash-entry', localId:id, args:{ p_type:kind, p_income:entry.income, p_expense:entry.expense, p_description:description, p_op_ref:operationRef, p_at:at } }, { cashEntries:[entry], meta:false }); } catch (error) { rollback(); throw error; }
      await safeSync(); refreshReportsIfVisible();
    });
}


  return { addCashEntry };
}
