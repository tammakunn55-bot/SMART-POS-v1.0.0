import test from 'node:test';
import assert from 'node:assert/strict';
import { addProduct, addCategory, addToCart, cartTotals, applyLocalSale, getState } from '../src/data/repository.js';
import { getDailyRegisterId } from '../src/services/daily-register.js';

const state = getState();

test('New catalog entities use UUIDs and preserve category parent relationship', () => {
  state.categories.length = 0;
  const root = addCategory({ name:'เครื่องดื่ม' });
  const child = addCategory({ name:'น้ำดื่ม', parentId:root.id });
  const product = addProduct({ name:'น้ำเปล่า', code:'WATER-01', price:10, costPrice:4, stock:24, categoryIds:[child.id] });
  assert.match(root.id, /^[0-9a-f-]{36}$/i);
  assert.equal(child.parentId, root.id);
  assert.deepEqual(product.categoryIds, [child.id]);
  assert.equal(product.variants[0].openingStock, 24);
  assert.equal(product.variants[0].stockSeeded, false);
});

test('Cart totals are rounded to two decimals and discount is capped', () => {
  state.cart.length = 0;
  const product = { id:'p1', name:'Item' };
  const variant = { id:'v1', name:'ปกติ', price:10.25, costPrice:3, stock:10 };
  addToCart(variant, product);
  addToCart(variant, product);
  assert.deepEqual(cartTotals(3), { subtotal:20.5, discountAmount:3, total:17.5 });
  assert.deepEqual(cartTotals(999), { subtotal:20.5, discountAmount:20.5, total:0 });
});

test('Daily register UUID is deterministic for the same Bangkok date', async () => {
  const first = await getDailyRegisterId('2026-12-19');
  const second = await getDailyRegisterId('2026-12-19');
  const next = await getDailyRegisterId('2026-12-20');
  assert.equal(first, second);
  assert.equal(first, '3a28ddff-fa9a-521b-8948-5e3d0eb2ce85');
  assert.notEqual(first, next);
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/i);
});


test('Local sale creates a server-compatible RPC payload and decrements stock once', () => {
  state.cart.length = 0;
  const product = addProduct({ name:'ทดสอบขาย', code:'TEST-SALE', price:12.5, costPrice:5, stock:10 });
  const variant = product.variants[0];
  addToCart(variant, product); addToCart(variant, product);
  const { bill, rpcArgs } = applyLocalSale({ billNumber:'TEST-BILL-1', method:'CASH', customerId:null, discount:2.5, shiftId:'shift-id', userId:'owner-id' });
  assert.equal(bill.total, 22.5);
  assert.equal(variant.stock, 8);
  assert.equal(rpcArgs.p_shift_id, 'shift-id');
  assert.equal(rpcArgs.p_expected_total, 22.5);
  assert.equal(rpcArgs.p_items[0].variant_id, variant.id);
  assert.equal(state.cart.length, 0);
});

test('Fraction sale converts the sold fraction to base-stock quantity', () => {
  state.cart.length = 0;
  const product = addProduct({ name:'แบ่งขาย', code:'TEST-FRACTION', price:40, costPrice:20, stock:10 });
  const variant = product.variants[0];
  const fraction = { id:'fraction-1', name:'ครึ่งหน่วย', ratio:2, price:25 };
  variant.fractions.push(fraction);
  addToCart(variant, product, fraction);
  const { rpcArgs } = applyLocalSale({ billNumber:'TEST-BILL-2', method:'CASH', customerId:null, discount:0, shiftId:'shift-id', userId:'owner-id' });
  assert.equal(variant.stock, 9.5);
  assert.equal(rpcArgs.p_items[0].fraction_id, 'fraction-1');
});

test('Missing sale price defaults to the entered cost price', () => {
  const product = addProduct({ name:'สินค้าไม่มีราคาขาย', code:'TEST-COST', costPrice:17.5, stock:2 });
  assert.equal(product.variants[0].price, 17.5);
  assert.equal(product.variants[0].costPrice, 17.5);
});
