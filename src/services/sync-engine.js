// จัดการคิวซิงก์ข้อมูลและอัปโหลดรูปภาพไปยัง Supabase
import { getSupabase } from '../data/supabase.js';
import { getState, saveState } from '../data/repository.js';
import { queueAdd, queueDelete, queueList, queueUpdate } from '../data/idb.js';
import { describeSyncError, isRetryableSyncError } from './sync-policy.js';

let running = false;
let again = false;
let lastError = '';
export async function enqueueOperation(operation) { return queueAdd(operation); }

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
  const dirtyProducts = state.products.filter(p => (p.dirty || !p.serverSynced) && !p.syncConflict);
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
    // ส่ง snapshot คงที่: ถ้าผู้ใช้แก้สินค้าในระหว่างซิงก์ จะไม่ปะปนข้อมูลคนละรุ่นในคำขอเดียว
    const sentSnapshots = new Map(dirtyProducts.map(product => [product, structuredClone(product)]));
    const sentRevisions = new Map(dirtyProducts.map(product => [product, product.editRev || 0]));
    const sentImageData = new Map();
    const uploadedImageUrls = new Map();
    for (const product of dirtyProducts) {
      const snapshot = sentSnapshots.get(product);
      const dataUrl = snapshot.imageLocalData || (String(snapshot.imageUrl || '').startsWith('data:') ? snapshot.imageUrl : '');
      if (!dataUrl) continue;
      sentImageData.set(product, dataUrl);
      const response = await fetch(dataUrl);
      if (!response.ok) throw new Error(`อ่านรูปสินค้า ${snapshot.name || snapshot.id} ไม่สำเร็จ`);
      const blob = await response.blob();
      const path = `p/${snapshot.id}.jpg`;
      const { error: uploadError } = await client.storage.from('product-images').upload(path, blob, { upsert:true, contentType:blob.type || 'image/jpeg' });
      if (uploadError) throw uploadError;
      const publicResult = client.storage.from('product-images').getPublicUrl(path);
      const publicUrl = publicResult?.data?.publicUrl;
      if (!publicUrl) throw new Error(`ไม่สามารถสร้าง URL รูปสินค้า ${snapshot.name || snapshot.id} ได้`);
      uploadedImageUrls.set(product, publicUrl);
    }
    const products = dirtyProducts.map(product => {
      const snapshot = sentSnapshots.get(product);
      return {
        id:snapshot.id, sku:snapshot.code || null, name:snapshot.name,
        min_stock_alert:Number(snapshot.minStockAlert || 0), is_active:snapshot.active !== false,
        ...(uploadedImageUrls.has(product) ? { image_url:uploadedImageUrls.get(product) } : snapshot.imageRemoved ? { image_url:null } : snapshot.imageRemoteUrl ? { image_url:snapshot.imageRemoteUrl } : {})
      };
    });
    // แยกส่ง URL, การลบรูป และแถวที่ไม่เปลี่ยนรูป เพื่อไม่ให้ null ทับ URL เดิม
    await upsertChunks(client, 'products', products.filter(row => typeof row.image_url === 'string' && row.image_url));
    await upsertChunks(client, 'products', products.filter(row => Object.prototype.hasOwnProperty.call(row, 'image_url') && row.image_url === null));
    await upsertChunks(client, 'products', products.filter(row => !Object.prototype.hasOwnProperty.call(row, 'image_url')));

    // เก็บ timestamp ของแถวแม่ทันทีหลัง upsert เพื่อไม่ตีความการเขียนของเครื่องตัวเองเป็น conflict
    const productIds = dirtyProducts.map(product => product.id);
    const productVersions = await client.from('products').select('id,updated_at').in('id', productIds);
    if (productVersions.error) throw productVersions.error;
    const productUpdated = new Map((productVersions.data || []).map(row => [row.id, row.updated_at]));
    for (const product of dirtyProducts) {
      product.serverSynced = true;
      if (productUpdated.has(product.id)) product.serverUpdatedAt = productUpdated.get(product.id);
    }
    await saveState({ products:dirtyProducts, meta:false });

    // ลบ+ใส่ลิงก์หมวดหมู่ใหม่ใน RPC เดียวต่อชุด; ใช้ snapshot ไม่อ่านค่าที่ผู้ใช้อาจเพิ่งแก้ระหว่างส่ง
    for (let i = 0; i < dirtyProducts.length; i += 100) {
      const chunk = dirtyProducts.slice(i, i + 100);
      const { error: linkError } = await client.rpc('replace_product_links', {
        p_product_ids: chunk.map(product => product.id),
        p_links: chunk.flatMap(product => (sentSnapshots.get(product).categoryIds || []).map(categoryId => ({ product_id:product.id, category_id:categoryId })))
      });
      if (linkError) throw linkError;
    }
    const variants = dirtyProducts.flatMap(product => (sentSnapshots.get(product).variants || []).map(variant => ({
      id:variant.id, product_id:product.id, variant_name:variant.name || 'ปกติ', barcode:variant.barcode || null,
      sku:variant.sku || null, price:Number(variant.price || 0),
      ...(!variant.stockSeeded || variant.costEdited ? { cost_price:Number(variant.stockSeeded ? variant.costPrice : (variant.openingCostPrice ?? variant.costPrice ?? 0)) } : {}),
      is_active:variant.active !== false
    })));
    await upsertChunks(client, 'product_variants', variants.filter(row => 'cost_price' in row));
    await upsertChunks(client, 'product_variants', variants.filter(row => !('cost_price' in row)));

    // เก็บ timestamp ของรุ่นสินค้าทันทีหลัง upsert เช่นกัน
    const variantIds = variants.map(variant => variant.id);
    const variantVersions = variantIds.length
      ? await client.from('product_variants').select('id,updated_at').in('id', variantIds)
      : { data:[], error:null };
    if (variantVersions.error) throw variantVersions.error;
    const variantUpdated = new Map((variantVersions.data || []).map(row => [row.id, row.updated_at]));
    for (const product of dirtyProducts) for (const variant of product.variants || []) {
      if (variantUpdated.has(variant.id)) variant.updatedAt = variantUpdated.get(variant.id);
    }
    await saveState({ products:dirtyProducts, meta:false });

    const fractions = dirtyProducts.flatMap(product => (sentSnapshots.get(product).variants || []).flatMap(variant => (variant.fractions || []).map(fraction => ({
      id:fraction.id, variant_id:variant.id, fraction_name:fraction.name, quantity_ratio:Number(fraction.ratio), price:Number(fraction.price || 0), barcode:fraction.barcode || null
    }))));
    if (fractions.length) await upsertChunks(client, 'product_fractions', fractions);

    for (const product of dirtyProducts) {
      product.dirty = (product.editRev || 0) !== sentRevisions.get(product);
      product.serverSynced = true;
      const uploadedUrl = uploadedImageUrls.get(product);
      const currentImageData = product.imageLocalData || (String(product.imageUrl || '').startsWith('data:') ? product.imageUrl : '');
      if (uploadedUrl && currentImageData === sentImageData.get(product)) {
        product.imageRemoteUrl = uploadedUrl;
        product.imageUrl = uploadedUrl;
        product.imageLocalData = '';
        product.imageRemoved = false;
      } else if (sentSnapshots.get(product).imageRemoved && !product.dirty) {
        product.imageRemoteUrl = ''; product.imageUrl = ''; product.imageLocalData = ''; product.imageRemoved = false;
      }
      if (!product.dirty) for (const variant of product.variants || []) delete variant.costEdited;
    }
    await saveState({ products:dirtyProducts, meta:false });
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
    for (let i = 0; i < stockSeeds.length; i += 500) {
      const { error } = await client.rpc('seed_variant_stock', { p_items: stockSeeds.slice(i, i + 500) });
      if (error) throw error;
    }
    for (const p of seedProducts) for (const v of p.variants || []) if (!v.stockSeeded) v.stockSeeded = true;
    await saveState({ products: seedProducts, meta: false });
    sentAny = true;
  }
  return sentAny;
}

export async function flushSync() {
  if (running) again = true; // มีงานใหม่ระหว่างกำลังส่ง: ให้รอบที่วิ่งอยู่ส่งต่ออีกรอบ
  if (running || !navigator.onLine) return { sent: 0, pending: (await queueList()).length };
  const client = await getSupabase();
  if (!client) return { sent: 0, pending: (await queueList()).length };
  running = true;
  let sent = 0;
  let masterSent = false;
  try {
    // ข้อมูลหลักส่งไม่ผ่านต้องไม่ขวางบิลขายและรายการในคิว
    let masterError = null;
    try { masterSent = await syncMasterData(client); } catch (error) { masterError = error; }
    const state = getState();
    const queue = await queueList();
    for (const operation of queue) {
      if (operation.status === 'failed') continue;
      const args = operation.args || {};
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
        operation.lastError = describeSyncError(error);
        // เก็บคำขอที่ผลลัพธ์อาจยังไม่แน่ชัดไว้ลองใหม่; ข้อผิดพลาดข้อมูล/สิทธิ์ให้เจ้าของตรวจสอบ
        const retryable = masterError || isRetryableSyncError(error, operation.tries);
        operation.status = retryable ? 'pending' : 'failed';
        await queueUpdate(operation);
        if (retryable) break;
      }
    }
    if (masterError) throw masterError;
    lastError = '';
    return { sent, masterSent, pending: (await queueList()).length };
  } catch (error) {
    lastError = String(error.message || error);
    throw error;
  } finally {
    running = false;
    if (again) { again = false; setTimeout(() => flushSync().catch(() => {}), 1000); }
  }
}

export async function syncStatus() {
  const queue = await queueList();
  const state = getState();
  const conflicts = state.products.filter(product => !!product.syncConflict);
  return { pending: queue.filter(x => x.status !== 'failed').length, failed: queue.filter(x => x.status === 'failed').length, conflicts: conflicts.length, lastError };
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
