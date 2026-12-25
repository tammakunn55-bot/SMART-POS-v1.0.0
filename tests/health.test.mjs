import test from 'node:test';
import assert from 'node:assert/strict';
import { autoFixProducts } from '../src/features/product-health.js';

test('auto fix changes only the selected variants', () => {
  const products = [{ id:'p', variants:[{ id:'a', name:'ถุง', price:0, costPrice:100 }, { id:'b', name:'ถุง', price:50, costPrice:100 }] }];
  const result = autoFixProducts(products, { price:true, names:true, profit:20, ids:new Set(['b']) });
  assert.equal(result.fixed, 2);
  assert.equal(products[0].variants[0].price, 0);
  assert.equal(products[0].variants[1].price, 120);
  assert.equal(products[0].variants[1].name, 'ถุง (2)');
});
