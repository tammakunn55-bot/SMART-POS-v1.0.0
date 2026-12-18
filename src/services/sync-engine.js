import { getSupabase } from '../data/supabase.js';
import { getState, saveState, pullMasterData } from '../data/repository.js';
import { queueAdd, queueDelete, queueList, queueUpdate } from '../data/idb.js';

let running = false;
let lastError = '';
export async function enqueueOperation(operation) { return queueAdd(operation); }

async function upsertChunks(client, table, rows, conflict = 'id') {
  for (let i = 0; i < rows.length; i += 250) {
    const { error } = await client.from(table).upsert(rows.slice(i, i + 250), { onConflict:conflict });
    if (error) throw error;
  }
}

async function syncMasterData(client) {
  const state = getState();
  const dirtyCategories = state.categories.filter(c => c.dirty || !c.serverSynced).sort((a,b) => Number(!!a.parentId) - Number(!!b.parentId));
  const dirtyProducts = state.products.filter(p => p.dirty || !p.serverSynced);
  const dirtyCustomers = state.customers.filter(c => c.dirty || !c.serverSynced);
  const dirtySuppliers = state.suppliers.filter(s => s.dirty || !s.serverSynced);

  if (dirtyCategories.length) {
    const rows = dirtyCategories.map((c, i) => ({ id:c.id, parent_id:c.parentId || null, name:c.name, icon:c.icon || '📁', color:c.color || '#4f46e5', display_order:c.displayOrder ?? i + 1 }));
    await upsertChunks(client, 'categories', rows);
    for (const category of dirtyCategories) { category.dirty = false; category.serverSynced = true; }
    await saveState();
  }
  if (dirtyProducts.length) {
    for (const product of dirtyProducts) {
      const localImage = product.imageLocalData || product.imageUrl;
      if (String(localImage || '').startsWith('data:image/')) {
        const blob = await (await fetch(localImage)).blob();
        const path = `p/${product.id}.jpg`;
        const { error } = await client.storage.from('product-images').upload(path, blob, { upsert:true, contentType:'image/jpeg', cacheControl:'3600' });
        if (error) throw error;
        product.imageRemoteUrl = client.storage.from('product-images').getPublicUrl(path).data.publicUrl;
      }
    }
    const products = dirtyProducts.map(p => ({ id:p.id, sku:p.code || null, name:p.name, image_url:p.imageRemoteUrl || (String(p.imageUrl || '').startsWith('data:') ? null : p.imageUrl || null), min_stock_alert:Number(p.minStockAlert || 0), is_active:p.active !== false }));
    await upsertChunks(client, 'products', products);
    const ids = dirtyProducts.map(p => p.id);
    const { error:deleteLinksError } = await client.from('product_categories').delete().in('product_id', ids);
    if (deleteLinksError) throw deleteLinksError;
    const links = dirtyProducts.flatMap(p => (p.categoryIds || []).map(categoryId => ({ product_id:p.id, category_id:categoryId })));
    if (links.length) await upsertChunks(client, 'product_categories', links, 'product_id,category_id');
    const variants = dirtyProducts.flatMap(p => (p.variants || []).map(v => ({ id:v.id, product_id:p.id, variant_name:v.name || 'ปกติ', barcode:v.barcode || null, sku:v.sku || null, price:Number(v.price || 0), cost_price:Number(v.stockSeeded ? v.costPrice : (v.openingCostPrice ?? v.costPrice ?? 0)), is_active:v.active !== false })));
    if (variants.length) await upsertChunks(client, 'product_variants', variants);
    const fractions = dirtyProducts.flatMap(p => (p.variants || []).flatMap(v => (v.fractions || []).map(f => ({ id:f.id, variant_id:v.id, fraction_name:f.name, quantity_ratio:Number(f.ratio), price:Number(f.price || 0), barcode:f.barcode || null }))));
    if (fractions.length) await upsertChunks(client, 'product_fractions', fractions);
    for (const product of dirtyProducts) {
  if (product.imageRemoteUrl) {
    product.imageUrl = product.imageRemoteUrl;
    product.imageLocalData = '';
  }

  product.dirty = false;
  product.serverSynced = true;
}

await saveState();
  }
  if (dirtyCustomers.length) {
    await upsertChunks(client, 'customers', dirtyCustomers.map(c => ({ id:c.id, name:c.name, phone:c.phone || null, address:c.address || null, credit_limit:Number(c.creditLimit || 0), is_active:c.active !== false })));
    for (const customer of dirtyCustomers) { customer.dirty = false; customer.serverSynced = true; }
    await saveState();
  }
  const debtSeeds = state.customers.filter(customer => !customer.debtSeeded).map(customer => ({ customer_id:customer.id, debt:Number(customer.openingDebt ?? customer.debt ?? 0) }));
  if (debtSeeds.length) {
    const { error } = await client.rpc('seed_customer_debt', { p_items:debtSeeds });
    if (error) throw error;
    for (const customer of state.customers) if (!customer.debtSeeded) customer.debtSeeded = true;
    await saveState();
  }
  if (dirtySuppliers.length) {
    await upsertChunks(client, 'suppliers', dirtySuppliers.map(s => ({ id:s.id, name:s.name, phone:s.phone || null, address:s.address || null })));
    for (const supplier of dirtySuppliers) { supplier.dirty = false; supplier.serverSynced = true; }
    await saveState();
  }

  const stockSeeds = state.products.flatMap(p => (p.variants || []).filter(v => !v.stockSeeded).map(v => ({ variant_id:v.id, stock:Number(v.openingStock ?? v.stock ?? 0) })));
  if (stockSeeds.length) {
    const { error } = await client.rpc('seed_variant_stock', { p_items:stockSeeds });
    if (error) throw error;
    for (const p of state.products) for (const v of p.variants || []) if (!v.stockSeeded) v.stockSeeded = true;
    await saveState();
  }
}

export async function flushSync() {
  if (running || !navigator.onLine) return { sent:0, pending:(await queueList()).length };
  const client = await getSupabase();
  if (!client) return { sent:0, pending:(await queueList()).length };
  running = true;
  let sent = 0;
  try {
    await syncMasterData(client);
    const queue = await queueList();
    for (const operation of queue) {
      if (operation.status === 'failed') continue;
      operation.tries = Number(operation.tries || 0) + 1;
      await queueUpdate(operation);
      try {
        if (operation.type === 'return') {
          const { data, error } = await client.rpc('process_return', operation.args);
          if (error) throw error;
          const bill = getState().salesHistory.find(row => row.id === operation.args.p_bill_id) || getState().bills.find(row => row.serverId === operation.args.p_bill_id);
          if (bill) { bill.lastReturnId = data?.return_id || null; bill.lastReturnTotal = data?.total || 0; }
          getState().pendingReturns = getState().pendingReturns.filter(row => row.returnRef !== operation.args.p_return_ref);
          await saveState();
        } else if (operation.type === 'open-register') {
          const { data, error } = await client.rpc('ensure_daily_register', operation.args);
          if (error) throw error;
          const register = getState().currentShift;
          if (register && data?.shift_id !== register.shift_id) throw new Error('รหัสทะเบียนเงินสดของเครื่องไม่ตรงกับเซิร์ฟเวอร์');
          if (register) { register.local_only = false; register.status = data.status; register.opening_cash = Number(data.opening_cash || 0); register.business_date = data.business_date; register.opened_at = data.opened_at; register.closed_at = data.closed_at; }
          await saveState();
        } else if (operation.type === 'adjust-stock') {
          const { error } = await client.rpc('adjust_stock', operation.args);
          if (error) throw error;
        } else if (operation.type === 'customer-payment') {
          const { error } = await client.rpc('receive_customer_payment', operation.args);
          if (error) throw error;
          const entry = getState().cashEntries.find(row => row.id === operation.localId);
          if (entry) entry.syncStatus = 'synced';
          await saveState();
        } else if (operation.type === 'pay-payable') {
          const { data, error } = await client.rpc('pay_payable', operation.args);
          if (error) throw error;
          const payable = getState().payables.find(row => row.id === operation.args.p_payable_id);
          if (payable) payable.status = 'PAID';
          const entry = getState().cashEntries.find(row => row.id === operation.localId);
          if (entry) entry.syncStatus = 'synced';
          await saveState();
        } else if (operation.type === 'receive-goods') {
          const { data, error } = await client.rpc('receive_goods', operation.args);
          if (error) throw error;
          const purchase = getState().purchaseHistory.find(row => row.clientRef === operation.args.p_client_ref);
          if (purchase) { purchase.syncStatus = 'synced'; purchase.serverId = data?.po_id || null; }
          await saveState();
        } else if (operation.type === 'cash-entry') {
          const { data, error } = await client.rpc('record_cash_entry', operation.args);
          if (error) throw error;
          const entry = getState().cashEntries.find(row => row.id === operation.localId);
          if (entry) { entry.syncStatus = 'synced'; entry.serverId = data?.entry_id || null; }
          await saveState();
        } else if (operation.type === 'delete-entity') {
          const { error } = await client.rpc('delete_entity', operation.args);
          if (error) throw error;
        } else if (operation.type === 'sale') {
          const { data, error } = await client.rpc('create_sale', operation.args);
          if (error) throw error;
          const bill = getState().bills.find(b => b.billNumber === operation.billNumber);
          if (bill) {
            bill.syncStatus = 'synced'; bill.serverId = data?.bill_id || null;
            for (const mapping of data?.bill_items || []) if (bill.items[mapping.index]) bill.items[mapping.index].serverItemId = mapping.id;
          }
          await saveState();
        } else {
          throw new Error(`ไม่รู้จักงานซิงก์ประเภท ${operation.type}`);
        }
        await queueDelete(operation.id);
        sent++;
      } catch (error) {
        operation.lastError = String(error.message || error);
        operation.status = /Failed to fetch|Network|timeout|Load failed/i.test(operation.lastError) ? 'pending' : 'failed';
        await queueUpdate(operation);
        if (operation.status === 'pending') break;
      }
    }
    if (sent > 0) await pullMasterData();
    lastError = '';
    return { sent, pending:(await queueList()).length };
  } catch (error) {
    lastError = String(error.message || error);
    throw error;
  } finally { running = false; }
}

export async function syncStatus() {
  const queue = await queueList();
  return { pending:queue.filter(x => x.status !== 'failed').length, failed:queue.filter(x => x.status === 'failed').length, lastError };
}

export async function listQueuedOperations() { return queueList(); }
export async function retryQueuedOperation(id) {
  const item = (await queueList()).find(row => row.id === id);
  if (!item) throw new Error('ไม่พบรายการในคิว');
  item.status = 'pending'; item.lastError = null;
  await queueUpdate(item);
  return flushSync();
}
export async function removeQueuedOperation(id) { return queueDelete(id); }
