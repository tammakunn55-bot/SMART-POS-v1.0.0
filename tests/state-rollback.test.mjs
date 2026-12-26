import test from 'node:test';
import assert from 'node:assert/strict';
import { captureState } from '../src/data/state-rollback.js';

test('captureState restores nested objects and arrays in place', () => {
  const product = { id:'p1', variants:[{ id:'v1', stock:4, fractions:[{ id:'f1', ratio:2 }] }] };
  const rows = [{ id:'r1' }];
  const rollback = captureState(product, rows);
  product.variants[0].stock = 99;
  product.variants[0].fractions.push({ id:'f2', ratio:3 });
  product.extra = true;
  rows.unshift({ id:'r2' });
  rollback();
  assert.deepEqual(product, { id:'p1', variants:[{ id:'v1', stock:4, fractions:[{ id:'f1', ratio:2 }] }] });
  assert.deepEqual(rows, [{ id:'r1' }]);
});

test('captureState rollback is safe to call more than once', () => {
  const row = { amount:10 };
  const rollback = captureState(row);
  row.amount = 0;
  rollback();
  row.amount = 20;
  rollback();
  assert.equal(row.amount, 20);
});
