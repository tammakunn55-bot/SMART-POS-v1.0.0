import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const sql = readFileSync(new URL('../PATCH-sale-transaction-v1.sql', import.meta.url), 'utf8').toLowerCase();

test('sale RPC requires owner and validates payment/items/discount/expected total', () => {
  assert.match(sql, /if not is_pos_owner\(\) then/);
  assert.match(sql, /auth_user_id = auth\.uid\(\)/);
  assert.match(sql, /tax mode is not enabled in this build/);
  assert.match(sql, /p_payment_method not in \('cash', 'transfer', 'credit'\)/);
  assert.match(sql, /jsonb_typeof\(p_items\) <> 'array'/);
  assert.match(sql, /p_discount_amount > v_subtotal/);
  assert.match(sql, /abs\(v_total - p_expected_total\) > 0\.01/);
});

test('sale RPC is idempotent and locks stock before decrementing it', () => {
  assert.match(sql, /insert into applied_operations\(op_ref\)/);
  assert.match(sql, /on conflict \(op_ref\) do nothing/);
  assert.match(sql, /order by v\.id\s+for update/);
  assert.match(sql, /stock_quantity >= v_row\.required_stock/);
});

test('credit sales lock customer and enforce the credit limit server-side', () => {
  assert.match(sql, /for update/);
  assert.match(sql, /debt \+ v_total > credit_limit/);
  assert.match(sql, /update customers set debt = debt \+ v_total/);
});
