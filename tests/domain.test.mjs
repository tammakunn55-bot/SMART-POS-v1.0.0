import test from 'node:test';
import assert from 'node:assert/strict';
import { addProduct, addCategory, addToCart, cartTotals, prepareLocalSale, getState } from '../src/data/repository.js';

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

test('Sale preparation creates a server-compatible RPC payload without mutating live state', () => {
  state.cart.length = 0;
  const product = addProduct({ name:'ทดสอบขาย', code:'TEST-SALE', price:12.5, costPrice:5, stock:10 });
  const variant = product.variants[0];
  addToCart(variant, product); addToCart(variant, product);
  const beforeStock = variant.stock;
  const beforeCart = state.cart.length;
  const draft = prepareLocalSale({ billNumber:'TEST-BILL-1', method:'CASH', customerId:null, discount:2.5, userId:'owner-id' });
  assert.equal(draft.bill.total, 22.5);
  assert.equal(variant.stock, beforeStock);
  assert.equal(state.cart.length, beforeCart);
  assert.equal(draft.products[0].variants[0].stock, 8);
  assert.equal(draft.rpcArgs.p_expected_total, 22.5);
  assert.equal(draft.rpcArgs.p_items[0].variant_id, variant.id);
  assert.equal(draft.rpcArgs.p_payment_method, 'CASH');
  assert.equal(draft.rpcArgs.p_tax_mode, 'NONE');
});

test('Fraction sale converts the sold fraction to base-stock quantity in the draft', () => {
  state.cart.length = 0;
  const product = addProduct({ name:'แบ่งขาย', code:'TEST-FRACTION', price:40, costPrice:20, stock:10 });
  const variant = product.variants[0];
  const fraction = { id:'fraction-1', name:'ครึ่งหน่วย', ratio:2, price:25 };
  variant.fractions.push(fraction);
  addToCart(variant, product, fraction);
  const draft = prepareLocalSale({ billNumber:'TEST-BILL-2', method:'CASH', customerId:null, discount:0, userId:'owner-id' });
  assert.equal(variant.stock, 10, 'live stock must remain unchanged before commit');
  assert.equal(draft.products[0].variants[0].stock, 9.5);
  assert.equal(draft.rpcArgs.p_items[0].fraction_id, 'fraction-1');
});

test('Missing sale price defaults to the entered cost price', () => {
  const product = addProduct({ name:'สินค้าไม่มีราคาขาย', code:'TEST-COST', costPrice:17.5, stock:2 });
  assert.equal(product.variants[0].price, 17.5);
  assert.equal(product.variants[0].costPrice, 17.5);
});


test('Preparing a sale is side-effect free until the durable transaction is committed', () => {
  state.cart.length = 0;
  const product = addProduct({ name:'เตรียมขายไม่แก้ข้อมูล', code:'TEST-PREPARE', price:20, costPrice:8, stock:7 });
  const variant = product.variants[0];
  addToCart(variant, product);
  const originalStock = variant.stock;
  const originalCartLength = state.cart.length;
  const draft = prepareLocalSale({ billNumber:'TEST-PREPARE-1', method:'CASH', customerId:null, discount:0, userId:'owner-id' });
  assert.equal(variant.stock, originalStock, 'original stock must not change during preparation');
  assert.equal(state.cart.length, originalCartLength, 'cart must not clear during preparation');
  assert.equal(draft.products[0].variants[0].stock, originalStock - 1, 'draft contains the proposed stock change');
  assert.equal(draft.rpcArgs.p_expected_total, 20);
});

test('Legacy mutating sale API is no longer exported', async () => {
  const repository = await import('../src/data/repository.js');
  assert.equal('applyLocalSale' in repository, false);
  assert.equal(typeof repository.prepareLocalSale, 'function');
  assert.equal(typeof repository.commitSaleTransaction, 'function');
});
