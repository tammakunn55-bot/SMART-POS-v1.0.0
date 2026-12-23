import { getSupabase } from '../data/supabase.js';
import { getState, saveState } from '../data/repository.js';
import { queueAdd, queueDelete, queueList, queueUpdate } from '../data/idb.js';

let running = false;
let lastError = '';
export async function enqueueOperation(operation) { return queueAdd(operation); }

const NETWORK_ERROR = /Failed to fetch|NetworkError|Network request failed|fetch failed|Load failed|timeout|ERR_INTERNET/i;
const one = row => (row ? [row] : []);

async function upsertChunks(client, table, rows, conflict = 'id') {
  for (let i = 0; i < rows.length; i += 250) {
    const { error } = await client.from(table).upsert(rows.slice(i, i + 250), { onConflict: conflict });
    if (error) throw error;
  }
}

// ส่งข้อมูลหลักที่แก้ในเครื่องขึ้นเซิร์ฟเวอร์ แล้วบันทึกเฉพาะแถวที่สถานะเปลี่ยน
// คืนค่า true ถ้ามีการส่งอะไรขึ้นไปจริง
async function syncMasterData(client) {
  const state = getState();
  let sentAny = false;
  const dirtyCategories = state.categories.filter(c => c.dirty || !c.serverSynced).sort((a, b) => Number(!!a.parentId) - Number(!!b.parentId));
  const dirtyProducts = state.products.filter(p => p.dirty || !p.serverSynced);
  const dirtyCustomers = state.customers.filter(c => c.dirty || !c.serverSynced);
  const dirtySuppliers = state.suppliers.filter(s => s.dirty || !s.serverSynced);

  if (dirtyCategories.length) {
    const rows = dirtyCategories.map((c, i) => ({ id: c.id, parent_id: c.parentId || null, name: c.name, icon: c.icon || '📁', color: c.color || '#4f46e5', display_order: c.displayOrder ?? i + 1 }));
    await upsertChunks(client, 'categories', rows);
    for (const category of dirtyCategories) { category.dirty = false; category.serverSynced = true; }
    await saveState({ categories: dirtyCategories, meta: false });
    sentAny = true;
  }
  if (dirtyProducts.length) {
    for (const product of dirtyProducts) {
      const localImage = product.imageLocalData || product.imageUrl;
      if (String(localImage || '').startsWith('data:image/') && !product.imageRemoteUrl) {
        const blob = await (await fetch(localImage)).blob();
        const path = `p/${product.id}.jpg`;
        const { error } = await client.storage.from('product-images').upload(path, blob, { upsert: true, contentType: 'image/jpeg', cacheControl: '3600' });
        if (error) throw error;
        product.imageRemoteUrl = client.storage.from('product-images').getPublicUrl(path).data.publicUrl;
      }
    }
    // จำรุ่นการแก้ไขไว้ ถ้าถูกแก้ซ้ำระหว่างส่ง จะยังถือว่าค้างซิงก์
    const sentRevisions = new Map(dirtyProducts.map(p => [p, p.editRev || 0]));
    const products = dirtyProducts.map(p => ({ id: p.id, sku: p.code || null, name: p.name, image_url: p.imageRemoteUrl || (String(p.imageUrl || '').startsWith('data:') ? null : p.imageUrl || null), min_stock_alert: Number(p.minStockAlert || 0), is_active: p.active !== false }));
    await upsertChunks(client, 'products', products);
    // ลบ+ใส่ลิงก์หมวดหมู่ใหม่ในทรานแซกชันเดียวบนเซิร์ฟเวอร์ (ล้มเหลวกลางทางแล้วลิงก์เดิมยังอยู่ครบ)
    for (let i = 0; i < dirtyProducts.length; i += 100) {
      const chunk = dirtyProducts.slice(i, i + 100);
      const { error: linkError } = await client.rpc('replace_product_links', {
        p_product_ids: chunk.map(p => p.id),
        p_links: chunk.flatMap(p => (p.categoryIds || []).map(categoryId => ({ product_id: p.id, category_id: categoryId })))
      });
      if (linkError) throw linkError;
    }
    const variants = dirtyProducts.flatMap(p => (p.variants || []).map(v => ({ id: v.id, product_id: p.id, variant_name: v.name || 'ปกติ', barcode: v.barcode || null, sku: v.sku || null, price: Number(v.price || 0), cost_price: Number(v.stockSeeded ? v.costPrice : (v.openingCostPrice ?? v.costPrice ?? 0)), is_active: v.active !== false })));
    if (variants.length) await upsertChunks(client, 'product_variants', variants);
    const fractions = dirtyProducts.flatMap(p => (p.variants || []).flatMap(v => (v.fractions || []).map(f => ({ id: f.id, variant_id: v.id, fraction_name: f.name, quantity_ratio: Number(f.ratio), price: Number(f.price || 0), barcode: f.barcode || null }))));
    if (fractions.length) await upsertChunks(client, 'product_fractions', fractions);
    for (const product of dirtyProducts) { product.dirty = (product.editRev || 0) !== sentRevisions.get(product); product.serverSynced = true; }
    await saveState({ products: dirtyProducts, meta: false });
    sentAny = true;
  }
  if (dirtyCustomers.length) {
    await upsertChunks(client, 'customers', dirtyCustomers.map(c => ({ id: c.id, name: c.name, phone: c.phone || null, address: c.address || null, credit_limit: Number(c.creditLimit || 0), is_active: c.active !== false })));
    for (const customer of dirtyCustomers) { customer.dirty = false; customer.serverSynced = true; }
    await saveState({ customers: dirtyCustomers, meta: false });
    sentAny = true;
  }
  const unseededCustomers = state.customers.filter(customer => !customer.debtSeeded);
  if (unseededCustomers.length) {
    const { error } = await client.rpc('seed_customer_debt', { p_items: unseededCustomers.map(customer => ({ customer_id: customer.id, debt: Number(customer.openingDebt ?? customer.debt ?? 0) })) });
    if (error) throw error;
    for (const customer of unseededCustomers) customer.debtSeeded = true;
    await saveState({ customers: unseededCustomers, meta: false });
    sentAny = true;
  }
  if (dirtySuppliers.length) {
    await upsertChunks(client, 'suppliers', dirtySuppliers.map(s => ({ id: s.id, name: s.name, phone: s.phone || null, address: s.address || null })));
    for (const supplier of dirtySuppliers) { supplier.dirty = false; supplier.serverSynced = true; }
    await saveState({ suppliers: dirtySuppliers, meta: false });
    sentAny = true;
  }

  const seedProducts = state.products.filter(p => (p.variants || []).some(v => !v.stockSeeded));
  if (seedProducts.length) {
    const stockSeeds = seedProducts.flatMap(p => (p.variants || []).filter(v => !v.stockSeeded).map(v => ({ variant_id: v.id, stock: Number(v.openingStock ?? v.stock ?? 0) })));
    const { error } = await client.rpc('seed_variant_stock', { p_items: stockSeeds });
    if (error) throw error;
    for (const p of seedProducts) for (const v of p.variants || []) if (!v.stockSeeded) v.stockSeeded = true;
    await saveState({ products: seedProducts, meta: false });
    sentAny = true;
  }
  return sentAny;
}

export async function flushSync() {
  if (running || !navigator.onLine) return { sent: 0, pending: (await queueList()).length };
  const client = await getSupabase();
  if (!client) return { sent: 0, pending: (await queueList()).length };
  running = true;
  let sent = 0;
  let masterSent = false;
  try {
    masterSent = await syncMasterData(client);
    const state = getState();
    const queue = await queueList();
    for (const operation of queue) {
      if (operation.status === 'failed') continue;
      // คิวเก่าจากเวอร์ชัน 1.0.0: ระบบเปิดกะถูกถอดแล้ว ทิ้งงานเปิดทะเบียนและตัด p_shift_id ออกจากอาร์กิวเมนต์
      if (operation.type === 'open-register') { await queueDelete(operation.id); continue; }
      const { p_shift_id: _legacyShift, ...args } = operation.args || {};
      operation.tries = Number(operation.tries || 0) + 1;
      await queueUpdate(operation);
      try {
        if (operation.type === 'return') {
          const { data, error } = await client.rpc('process_return', args);
          if (error) throw error;
          const history = state.salesHistory.find(row => row.id === args.p_bill_id);
          const local = state.bills.find(row => row.serverId === args.p_bill_id);
          for (const bill of [history, local]) if (bill) { bill.lastReturnId = data?.return_id || null; bill.lastReturnTotal = data?.total || 0; }
          state.pendingReturns = state.pendingReturns.filter(row => row.returnRef !== args.p_return_ref);
          await saveState({ salesHistory: one(history), bills: one(local) });
        } else if (operation.type === 'adjust-stock') {
          const { error } = await client.rpc('adjust_stock', args);
          if (error) throw error;
        } else if (operation.type === 'customer-payment') {
          const { error } = await client.rpc('receive_customer_payment', args);
          if (error) throw error;
          const entry = state.cashEntries.find(row => row.id === operation.localId);
          if (entry) entry.syncStatus = 'synced';
          await saveState({ cashEntries: one(entry), meta: false });
        } else if (operation.type === 'pay-payable') {
          const { error } = await client.rpc('pay_payable', args);
          if (error) throw error;
          const payable = state.payables.find(row => row.id === args.p_payable_id);
          if (payable) payable.status = 'PAID';
          const entry = state.cashEntries.find(row => row.id === operation.localId);
          if (entry) entry.syncStatus = 'synced';
          await saveState({ payables: one(payable), cashEntries: one(entry), meta: false });
        } else if (operation.type === 'receive-goods') {
          const { data, error } = await client.rpc('receive_goods', args);
          if (error) throw error;
          const purchase = state.purchaseHistory.find(row => row.clientRef === args.p_client_ref);
          if (purchase) { purchase.syncStatus = 'synced'; purchase.serverId = data?.po_id || null; }
          await saveState({ purchaseHistory: one(purchase), meta: false });
        } else if (operation.type === 'cash-entry') {
          const { data, error } = await client.rpc('record_cash_entry', args);
          if (error) throw error;
          const entry = state.cashEntries.find(row => row.id === operation.localId);
          if (entry) { entry.syncStatus = 'synced'; entry.serverId = data?.entry_id || null; }
          await saveState({ cashEntries: one(entry), meta: false });
        } else if (operation.type === 'delete-entity') {
          const { error } = await client.rpc('delete_entity', args);
          if (error) throw error;
        } else if (operation.type === 'sale') {
          const { data, error } = await client.rpc('create_sale', args);
          if (error) throw error;
          const bill = state.bills.find(b => b.billNumber === operation.billNumber);
          if (bill) {
            bill.syncStatus = 'synced'; bill.serverId = data?.bill_id || null;
            for (const mapping of data?.bill_items || []) if (bill.items[mapping.index]) bill.items[mapping.index].serverItemId = mapping.id;
          }
          await saveState({ bills: one(bill), meta: false });
        } else {
          throw new Error(`ไม่รู้จักงานซิงก์ประเภท ${operation.type}`);
        }
        await queueDelete(operation.id);
        sent++;
      } catch (error) {
        operation.lastError = String(error.message || error);
        operation.status = NETWORK_ERROR.test(operation.lastError) ? 'pending' : 'failed';
        await queueUpdate(operation);
        if (operation.status === 'pending') break;
      }
    }
    // ไม่ดึงข้อมูลหลักซ้ำตรงนี้แล้ว: สต็อก/หนี้/ต้นทุนในเครื่องถูกคำนวณแล้วตอนบันทึกรายการ
    // ข้อมูลจากเครื่องอื่นจะเข้ามาตอนเปิดแอป กดซิงก์ หรือกลับมาเปิดหน้าจอ (ดู refreshFromServer ใน app.js)
    lastError = '';
    return { sent, masterSent, pending: (await queueList()).length };
  } catch (error) {
    lastError = String(error.message || error);
    throw error;
  } finally { running = false; }
}

export async function syncStatus() {
  const queue = await queueList();
  return { pending: queue.filter(x => x.status !== 'failed').length, failed: queue.filter(x => x.status === 'failed').length, lastError };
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
