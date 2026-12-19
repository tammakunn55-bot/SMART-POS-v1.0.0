import { newId, roundMoney } from '../core/config.js';
import { queueList, commitState, stateLoadSliced, dropLegacyStateIfStale } from './idb.js';
import { getSupabase } from './supabase.js';

const STATE_KEY = 'app-state-v1';
export const REMOVED_STATE_KEYS = ['currentShift', 'shiftHistory', 'dailySalesCacheShiftId', 'dailyReturnsCacheShiftId', 'cashLedgerCacheShiftId']; // shifts no longer exist
const emptyState = () => ({
  storeName: '', storeAddress: '', promptPayId: '',
  categories: [], products: [], customers: [], suppliers: [], bills: [], salesHistory:[], dailySalesCache:[], dailySalesCacheDate:null, dailyReturnsCache:[], dailyReturnsCacheDate:null, cashLedgerCache:[], cashLedgerCacheDate:null, pendingReturns:[], cashEntries:[], purchaseHistory:[], payables:[],
  cart: [], heldBills: [], activeCategoryId: null,
  settings: { preventNegativeStock: false }, lastPulledAt: null
});

let state = emptyState();
export const getState = () => state;
// saveState() compares every field of the state with what is on disk and writes only what changed.
// Hot paths can name the fields they touched, e.g. saveState('cart'), to skip comparing everything else.
export async function saveState(...fields) { await commitState(state, { only: fields.length ? fields : null }); }
// Atomically persists the changed state together with one queued sync operation.
export async function saveStateWithOperation(operation, fields = null) { return commitState(state, { operation, only: fields?.length ? fields : null }); }

// PostgREST caps every response (1000 rows by default), so large tables must be read page by page.
export async function fetchAllPages(makeQuery, orderBy = ['id'], pageSize = 500) {
  const rows = [];
  for (let from = 0; ; from += pageSize) {
    let query = makeQuery();
    for (const column of orderBy) query = query.order(column, { ascending:true });
    const { data, error } = await query.range(from, from + pageSize - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < pageSize) break;
  }
  return rows;
}
export const isCatalogStale = (maxAgeMs = 5 * 60 * 1000) => !state.lastPulledAt || Date.now() - state.lastPulledAt > maxAgeMs;
export async function loadLocalState() {
  const { state: stored, migratedFromLegacy } = await stateLoadSliced(STATE_KEY);
  Object.assign(state, emptyState(), stored || {});
  state.categories ||= []; state.products ||= []; state.customers ||= []; state.suppliers ||= [];
  state.bills ||= []; state.salesHistory ||= []; state.dailySalesCache ||= []; state.dailyReturnsCache ||= []; state.cashLedgerCache ||= []; state.pendingReturns ||= []; state.cashEntries ||= []; state.purchaseHistory ||= []; state.payables ||= []; state.cart ||= []; state.heldBills ||= []; state.settings ||= { preventNegativeStock: false };
  // Shifts (daily register) were removed: drop what older versions saved for them. The next save deletes these records from disk.
  for (const key of REMOVED_STATE_KEYS) delete state[key];
  // Old installs keep everything in one record: write it out in the new format right away. If this fails the
  // app still runs from memory and every later save retries the full write (the old record stays untouched).
  if (migratedFromLegacy) { try { await saveState(); } catch (error) { console.warn('[SMART-POS] state migration will be retried:', error.message || error); } }
  else dropLegacyStateIfStale(STATE_KEY).catch(() => {});
  return state;
}

const mergeSimple = (localRows, remoteRows) => {
  const localById = new Map((localRows || []).map(row => [row.id, row]));
  const merged = (remoteRows || []).map(row => {
    const local = localById.get(row.id);
    return local?.dirty ? { ...row, ...local } : { ...row, serverSynced:true, dirty:false };
  });
  const remoteIds = new Set((remoteRows || []).map(row => row.id));
  for (const local of localRows || []) if (!remoteIds.has(local.id) && (local.dirty || !local.serverSynced)) merged.push(local);
  return merged;
};

async function pullMasterDataOnce() {
  const client = await getSupabase();
  if (!client) return false;
  const names = ['categories','products','product_categories','product_variants','product_fractions','customers','suppliers'];
  const orderByTable = { product_categories:['product_id', 'category_id'] };
  const tables = await Promise.all(names.map(name => fetchAllPages(() => client.from(name).select('*'), orderByTable[name] || ['id'])));
  const [cats, products, links, variants, fractions, customers, suppliers] = tables;
  const queue = await queueList();
  const pendingVariantIds = new Set();
  const pendingCostVariantIds = new Set();
  const pendingDeleted = new Map();
  for (const operation of queue) if (operation.type === 'delete-entity') {
    const kind = operation.args?.p_kind;
    if (!pendingDeleted.has(kind)) pendingDeleted.set(kind,new Set());
    pendingDeleted.get(kind).add(operation.args.p_id);
  }
  for (const operation of queue) {
    if (operation.type === 'sale' || operation.type === 'return') {
      for (const item of operation.args?.p_items || []) if (item.variant_id) pendingVariantIds.add(item.variant_id);
    } else if (operation.type === 'adjust-stock') {
      if (operation.args?.p_variant_id) pendingVariantIds.add(operation.args.p_variant_id);
    } else if (operation.type === 'receive-goods') {
      for (const item of operation.args?.p_items || []) if (item.variant_id) { pendingVariantIds.add(item.variant_id); pendingCostVariantIds.add(item.variant_id); }
    }
  }
  const linksByProduct = new Map();
  for (const link of links) {
    if (!linksByProduct.has(link.product_id)) linksByProduct.set(link.product_id, []);
    linksByProduct.get(link.product_id).push(link.category_id);
  }
  const fractionsByVariant = new Map();
  for (const fraction of fractions) {
    if (!fractionsByVariant.has(fraction.variant_id)) fractionsByVariant.set(fraction.variant_id, []);
    fractionsByVariant.get(fraction.variant_id).push({ id:fraction.id, name:fraction.fraction_name, ratio:Number(fraction.quantity_ratio), price:Number(fraction.price), barcode:fraction.barcode || '' });
  }
  const localProducts = new Map(state.products.map(p => [p.id,p]));
  const variantsByProduct = new Map();
  for (const variant of variants) {
    if (!variantsByProduct.has(variant.product_id)) variantsByProduct.set(variant.product_id, []);
    const localVariant = localProducts.get(variant.product_id)?.variants?.find(v => v.id === variant.id);
    const keepLocalStock = pendingVariantIds.has(variant.id) && localVariant;
    variantsByProduct.get(variant.product_id).push({
      id:variant.id, name:variant.variant_name, barcode:variant.barcode || '', sku:variant.sku || '',
      price:Number(variant.price), costPrice:pendingCostVariantIds.has(variant.id) && localVariant ? Number(localVariant.costPrice) : Number(variant.cost_price), stock:keepLocalStock ? Number(localVariant.stock) : Number(variant.stock_quantity),
      openingStock:Number(variant.stock_quantity), stockSeeded:!!variant.stock_seeded, active:variant.is_active !== false,
      fractions:fractionsByVariant.get(variant.id) || []
    });
  }
  const remoteProducts = products.filter(p => !pendingDeleted.get('product')?.has(p.id)).map(p => {
    const remote = {
      id:p.id, code:p.sku || '', name:p.name, imageUrl:localProducts.get(p.id)?.imageLocalData || p.image_url || '', imageLocalData:localProducts.get(p.id)?.imageLocalData || '', imageRemoteUrl:p.image_url || '', minStockAlert:Number(p.min_stock_alert || 0),
      active:p.is_active !== false, categoryIds:linksByProduct.get(p.id) || [], variants:(variantsByProduct.get(p.id) || []).map(v => pendingDeleted.get('variant')?.has(v.id) ? {...v,active:false} : v),
      serverSynced:true, dirty:false
    };
    const local = localProducts.get(p.id);
    if (!local?.dirty) return remote;
    const mergedVariants = remote.variants.map(rv => {
      const lv = local.variants?.find(v => v.id === rv.id);
      return lv ? { ...rv, ...lv, stock:pendingVariantIds.has(rv.id) ? lv.stock : rv.stock, openingStock:rv.openingStock, stockSeeded:rv.stockSeeded } : rv;
    });
    for (const lv of local.variants || []) if (!remote.variants.some(rv => rv.id === lv.id)) mergedVariants.push(lv);
    return { ...remote, ...local, variants:mergedVariants };
  });
  const remoteCategories = cats.filter(c => !pendingDeleted.get('category')?.has(c.id)).map(c => ({ id:c.id, parentId:c.parent_id || null, name:c.name, icon:c.icon, color:c.color, displayOrder:c.display_order, serverSynced:true, dirty:false }));
  state.categories = mergeSimple(state.categories, remoteCategories);
  const remoteProductIds = new Set(remoteProducts.map(p => p.id));
  state.products = remoteProducts;
  for (const local of localProducts.values()) if (!remoteProductIds.has(local.id) && (local.dirty || !local.serverSynced)) state.products.push(local);
  state.customers = mergeSimple(state.customers, customers.filter(c => !pendingDeleted.get('customer')?.has(c.id)).map(c => ({ id:c.id, name:c.name, phone:c.phone || '', address:c.address || '', creditLimit:Number(c.credit_limit || 0), debt:Number(c.debt || 0), openingDebt:Number(c.debt || 0), debtSeeded:!!c.debt_seeded, active:c.is_active !== false, serverSynced:true, dirty:false })));
  state.suppliers = mergeSimple(state.suppliers, suppliers.filter(s => !pendingDeleted.get('supplier')?.has(s.id)).map(s => ({ id:s.id, name:s.name, phone:s.phone || '', address:s.address || '', serverSynced:true, dirty:false })));
  state.lastPulledAt = Date.now();
  await saveState('categories', 'products', 'customers', 'suppliers', 'lastPulledAt');
  return true;
}

// One pull at a time: overlapping pulls would each replace state.products.
let pullInFlight = null;
export function pullMasterData() {
  if (!pullInFlight) pullInFlight = pullMasterDataOnce().finally(() => { pullInFlight = null; });
  return pullInFlight;
}

export function addProduct({ name, code, barcode = '', price, costPrice, stock, categoryIds = [], variantName = 'ปกติ' }) {
  const product = {
    id:newId(), code:String(code || '').trim(), name:String(name || '').trim(), imageUrl:'', imageLocalData:'', imageRemoteUrl:'', minStockAlert:0,
    active:true, dirty:true, serverSynced:false, categoryIds:[...new Set(categoryIds)], variants:[{
      id:newId(), name:variantName, barcode:String(barcode || '').trim(), sku:'', price:roundMoney(Number(price || 0) > 0 ? price : (costPrice || 0)), costPrice:Number(costPrice || 0), openingCostPrice:Number(costPrice || 0),
      stock:Number(stock || 0), openingStock:Number(stock || 0), stockSeeded:false, active:true, fractions:[]
    }]
  };
  if (!product.name) throw new Error('กรุณาระบุชื่อสินค้า');
  if (!(product.variants[0].price >= 0) || !(product.variants[0].costPrice >= 0) || !(product.variants[0].stock >= 0)) throw new Error('ราคาหรือสต็อกไม่ถูกต้อง');
  state.products.unshift(product);
  return product;
}

export function addCustomer({ name, phone = '', address = '', creditLimit = 50000 }) {
  const customer = { id:newId(), name:String(name || '').trim(), phone, address, creditLimit:Number(creditLimit || 0), debt:0, openingDebt:0, debtSeeded:false, active:true, dirty:true, serverSynced:false };
  if (!customer.name) throw new Error('กรุณาระบุชื่อลูกค้า');
  if (!(customer.creditLimit >= 0)) throw new Error('วงเงินเครดิตไม่ถูกต้อง');
  state.customers.unshift(customer);
  return customer;
}

export function addSupplier({ name, phone = '', address = '' }) {
  const supplier = { id:newId(), name:String(name || '').trim(), phone, address, dirty:true, serverSynced:false };
  if (!supplier.name) throw new Error('กรุณาระบุชื่อซัพพลายเออร์');
  state.suppliers.unshift(supplier);
  return supplier;
}

export function addCategory({ name, parentId = null }) {
  const category = { id:newId(), name:String(name || '').trim(), parentId:parentId || null, icon:'📁', color:'#4f46e5', displayOrder:state.categories.length + 1, dirty:true, serverSynced:false };
  if (!category.name) throw new Error('กรุณาระบุชื่อหมวดหมู่');
  state.categories.push(category);
  return category;
}

export function addToCart(variant, product, fraction = null) {
  const key = `${variant.id}:${fraction?.id || ''}`;
  const line = state.cart.find(x => x.key === key);
  if (line) line.qty += 1;
  else state.cart.push({ key, productId:product.id, variantId:variant.id, fractionId:fraction?.id || null, name:product.name, variantName:variant.name, unitName:fraction?.name || variant.name || 'ชิ้น', qty:1, price:Number(fraction?.price ?? variant.price), costPrice:Number(variant.costPrice || 0), ratio:Number(fraction?.ratio || 1) });
}

export function cartTotals(discount = 0) {
  const subtotal = roundMoney(state.cart.reduce((sum, line) => sum + line.qty * line.price, 0));
  const discountAmount = Math.min(subtotal, Math.max(0, roundMoney(discount)));
  return { subtotal, discountAmount, total:roundMoney(subtotal - discountAmount) };
}

export function applyLocalSale({ billNumber, method, customerId, discount, userId }) {
  const totals = cartTotals(discount);
  const items = state.cart.map(line => ({
    product_id:line.productId, variant_id:line.variantId, fraction_id:line.fractionId,
    item_name:[line.name, line.variantName, line.fractionId ? `(${line.unitName})` : ''].filter(Boolean).join(' '),
    quantity:line.qty, unit_price:line.price, returnedQuantity:0, serverItemId:null
  }));
  const bill = { id:newId(), billNumber, customerId:customerId || null, method, ...totals, items, createdAt:new Date().toISOString(), syncStatus:'pending' };
  state.bills.unshift(bill);
  for (const line of state.cart) {
    const product = state.products.find(p => p.id === line.productId);
    const variant = product?.variants.find(v => v.id === line.variantId);
    if (variant) variant.stock = Number(variant.stock || 0) - (line.fractionId ? line.qty / line.ratio : line.qty);
  }
  if (method === 'CREDIT' && customerId) {
    const customer = state.customers.find(c => c.id === customerId);
    if (customer) { customer.debt = roundMoney(Number(customer.debt || 0) + totals.total); customer.dirty = true; }
  }
  state.cart = [];
  return { bill, rpcArgs: {
    p_bill_number:billNumber, p_customer_id:customerId || null, p_user_id:userId,
    p_discount_amount:totals.discountAmount, p_tax_amount:0, p_payment_method:method, p_items:items,
    p_allow_negative:!state.settings.preventNegativeStock, p_tax_mode:'NONE', p_expected_total:totals.total, p_created_at:bill.createdAt
  }};
}
