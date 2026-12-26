import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectProductQuality, findDuplicateGroups, splitExistingNames } from '../src/features/product-health.js';
import { repairProductWhitespace } from '../src/features/products.js';

test('product health inspection reports missing price and cost without mutating data', () => {
  const products = [{ id:'p', name:'สินค้า A', variants:[{ id:'v', name:'ปกติ', price:0, costPrice:0 }] }];
  const findings = inspectProductQuality(products);
  assert.ok(findings.some(item => item.type === 'price-zero'));
  assert.ok(findings.some(item => item.type === 'cost-zero'));
  assert.equal(products[0].variants[0].price, 0);
});

test('duplicate analysis and name splitting use normalized product names', () => {
  const products = [{ id:'a', name:'ท่อ PVC 1/2', variants:[] }, { id:'b', name:'ท่อ  PVC 1/2', variants:[] }];
  assert.equal(findDuplicateGroups(products).length, 1);
  const split = splitExistingNames([{ id:'c', name:'ท่อ PVC 1/2' }, { id:'d', name:'กาว' }], products);
  assert.equal(split.fresh.length, 1);
  assert.equal(split.repeated.length, 1);
});

test('repairProductWhitespace trims product and variant names and marks changed rows dirty', () => {
  const products = [{ id:'p', name:' สินค้า ', variants:[{ id:'v', name:' รุ่น ' }] }];
  const result = repairProductWhitespace(products);
  assert.equal(result.repaired, 2);
  assert.equal(products[0].name, 'สินค้า');
  assert.equal(products[0].variants[0].name, 'รุ่น');
  assert.equal(products[0].dirty, true);
});
