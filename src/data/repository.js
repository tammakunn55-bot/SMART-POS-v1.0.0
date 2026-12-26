// จัดการข้อมูลหลักของร้านและการอ่าน/บันทึกข้อมูลในเครื่อง
import { newId, roundMoney } from '../core/config.js';
import { TABLES, stateGet, stateDelete, readAllLocal, idbWrite, queueList } from './idb.js';
import { getSupabase } from './supabase.js';

const roundStock = n => Math.round((Number(n) || 0) * 10000) / 10000;
const LEGACY_STATE_KEY = 'app-state-v1';

// ค่าเล็ก ๆ ที่เก็บรวมใน store "meta" (ตะกร้า, ตั้งค่า, เคอร์เซอร์การดึงข้อมูล ฯลฯ)
const META_KEYS = [
  'storeName', 'storeAddress', 'promptPayId', 'ownerId', 'ownerName', 'settings',
  'lastPulledAt', 'pullCursors', 'reportCache', 'cart', 'heldBills', 'pendingReturns'
];

const emptyState = () => ({
  storeName: '', storeAddress: '', promptPayId: '', ownerId: null, ownerName: '',
  categories: [], products: [], customers: [], suppliers: [],
  bills: [], salesHistory: [], pendingReturns: [], cashEntries: [], purchaseHistory: [], payables: [],
  cart: [], heldBills: [],
  settings: { preventNegativeStock: false },
  lastPulledAt: null, pullCursors: {}, reportCache: null
});

const state = emptyState();
export const getState = () => state;

// ตัวนับเวอร์ชันข้อมูลสินค้า ใช้บอกหน้าขายว่าต้องสร้าง search index ใหม่
let dataVersion = 0;
export const getDataVersion = () => dataVersion;
export const bumpDataVersion = () => { dataVersion++; };

/**
 * บันทึกลง IndexedDB เฉพาะส่วนที่เปลี่ยน (ทรานแซกชันเดียว)
 *   saveState()                         -> meta อย่างเดียว (ตะกร้า, ตั้งค่า ฯลฯ)
 *   saveState({ products: [row, ...] }) -> เขียนเฉพาะแถวนั้นของตาราง products
 *   saveState({ products: true })       -> เขียนทั้งตารางใหม่ (ล้างแล้วใส่ทั้งหมด)
 *   saveState({ del: { bills: [id] } }) -> ลบแถว
 *   saveState({ ..., meta: false })     -> ไม่เขียน meta
 */
export function buildStateWriteOps(spec = {}) {
  const ops = [];
  for (const name of Object.keys(TABLES)) {
    const value = spec[name];
    const del = spec.del?.[name];
    if (value === true) ops.push({ store: name, clear: true, put: state[name] });
    else if (value?.length || del?.length) ops.push({ store: name, put: value || [], del: del || [] });
  }
  if (spec.meta !== false) ops.push({ store: 'meta', entries: Object.fromEntries(META_KEYS.map(key => [key, state[key]])) });
  return ops;
}

export async function saveState(spec = {}) {
  await idbWrite(buildStateWriteOps(spec));
}

// บันทึกข้อมูลธุรกิจและคิวซิงก์ใน IndexedDB transaction เดียว
// หาก transaction ล้มเหลว จะไม่มีคิวหรือข้อมูลธุรกิจถูกเขียนเพียงบางส่วน
export async function commitOperationState(operationOrOperations, spec = {}) {
  const operations = operationOrOperations == null ? [] : (Array.isArray(operationOrOperations) ? operationOrOperations : [operationOrOperations]);
  const queueDeletes = spec.queueDelete || [];
  if ((!operations.length && !queueDeletes.length) || operations.some(operation => !operation?.type)) throw new Error('ไม่พบรายการเปลี่ยนแปลงสำหรับบันทึก');
  const now = Date.now();
  const queued = operations.map((operation, index) => ({
    ...operation,
    id: operation.id || newId(),
    status: 'pending',
    tries: 0,
    createdAt: now + index
  }));
  await idbWrite([
    ...buildStateWriteOps(spec),
    { store: 'queue', put: queued, del: queueDeletes }
  ]);
  return Array.isArray(operationOrOperations) ? queued : queued[0];
}

// ย้ายข้อมูลจากรูปแบบเดิม (ก้อนเดียว app-state-v1) ไปเป็นรายตาราง แล้วลบก้อนเดิมทิ้ง
async function migrateLegacyState() {
  const legacy = await stateGet(LEGACY_STATE_KEY, null);
  if (!legacy || typeof legacy !== 'object') return;
  const meta = {};
  for (const key of META_KEYS) if (legacy[key] !== undefined) meta[key] = legacy[key];
  const ops = [{ store: 'meta', entries: meta }];
  for (const [name, keyPath] of Object.entries(TABLES)) {
    const rows = Array.isArray(legacy[name]) ? legacy[name].filter(row => row && row[keyPath] != null) : [];
    ops.push({ store: name, clear: true, put: rows });
  }
  await idbWrite(ops);
  await stateDelete(LEGACY_STATE_KEY);
}

export async function loadLocalState() {
  await migrateLegacyState();
  const data = await readAllLocal();
  Object.assign(state, emptyState());
  for (const key of META_KEYS) if (data.meta[key] !== undefined) state[key] = data.meta[key];
  for (const name of Object.keys(TABLES)) state[name] = data[name] || [];
  state.settings = { preventNegativeStock: false, notificationsEnabled: true, soundEnabled: false, ...(state.settings || {}) };
  state.pullCursors ||= {};
  state.cart ||= []; state.heldBills ||= []; state.pendingReturns ||= [];
  bumpDataVersion();
  return state;
}

// ---------------------------------------------------------------------------
// ดึงข้อมูลหลักจากเซิร์ฟเวอร์: ดึงเฉพาะแถวที่ updated_at เปลี่ยนตั้งแต่ครั้งก่อน
// และแบ่งหน้าด้วย range() เพื่อไม่ให้ติดเพดาน 1,000 แถวของ PostgREST
// ---------------------------------------------------------------------------
const PAGE = 1000;
const ID_CHUNK = 100;          // จำนวน id ต่อ 1 คำขอแบบ in(...) (กัน URL ยาวเกิน)
const BULK_THRESHOLD = 300;    // ถ้าสินค้าเปลี่ยนเกินนี้ ดึงตารางลูกทั้งตารางแทนการดึงรายตัว
const OVERLAP_MS = 120000;     // ถอยเคอร์เซอร์ 2 นาที กันแถวที่คอมมิตช้ากว่าเวลา updated_at

async function fetchAll(client, table, { select = '*', orders = ['id'], since = null, apply = null } = {}) {
  const rows = [];
  let from = 0, total = null;
  for (;;) {
    let query = client.from(table).select(select, from === 0 ? { count: 'exact' } : undefined);
    if (since) query = query.gte('updated_at', since);
    if (apply) query = apply(query);
    for (const column of orders) query = query.order(column);
    const { data, error, count } = await query.range(from, from + PAGE - 1);
    if (error) throw error;
    if (from === 0) total = count ?? null;
    rows.push(...(data || []));
    if (!data?.length) break;
    from += data.length;
    // รู้จำนวนรวมจาก count -> หยุดเมื่อครบ (ไม่ต้องยิงหน้าว่างเพิ่ม) / ไม่รู้ -> หยุดเมื่อหน้าไม่เต็ม
    if (total !== null ? from >= total : data.length < PAGE) break;
  }
  return rows;
}

async function fetchByIds(client, table, column, ids, orders = ['id']) {
  const chunks = [];
  for (let i = 0; i < ids.length; i += ID_CHUNK) chunks.push(ids.slice(i, i + ID_CHUNK));
  const out = [];
  for (let i = 0; i < chunks.length; i += 4) {
    const parts = await Promise.all(chunks.slice(i, i + 4).map(chunk => fetchAll(client, table, { orders, apply: query => query.in(column, chunk) })));
    for (const part of parts) out.push(...part);
  }
  return out;
}

const maxUpdated = rows => rows.reduce((best, row) => (row.updated_at && row.updated_at > best ? row.updated_at : best), '');
const groupBy = (rows, key) => {
  const map = new Map();
  for (const row of rows) { if (!map.has(row[key])) map.set(row[key], []); map.get(row[key]).push(row); }
  return map;
};

function pendingFromQueue(queue) {
  const pend = { stock: new Set(), cost: new Set(), deleted: new Map() };
  for (const operation of queue) {
    if (operation.type === 'delete-entity') {
      const kind = operation.args?.p_kind === 'product-permanent' ? 'product' : operation.args?.p_kind;
      if (!pend.deleted.has(kind)) pend.deleted.set(kind, new Set());
      pend.deleted.get(kind).add(operation.args.p_id);
    } else if (operation.type === 'sale' || operation.type === 'return') {
      for (const item of operation.args?.p_items || []) if (item.variant_id) pend.stock.add(item.variant_id);
    } else if (operation.type === 'adjust-stock') {
      if (operation.args?.p_variant_id) pend.stock.add(operation.args.p_variant_id);
    } else if (operation.type === 'receive-goods') {
      for (const item of operation.args?.p_items || []) if (item.variant_id) { pend.stock.add(item.variant_id); pend.cost.add(item.variant_id); }
    }
  }
  pend.isDeleted = (kind, id) => pend.deleted.get(kind)?.has(id) || false;
  return pend;
}

const mapFractions = rows => rows.map(f => ({ id: f.id, name: f.fraction_name, ratio: Number(f.quantity_ratio), price: Number(f.price), barcode: f.barcode || '' }));

function mapVariant(v, localVariant, fractions, pend) {
  return {
    id: v.id, name: v.variant_name, barcode: v.barcode || '', sku: v.sku || '',
    price: Number(v.price),
    costPrice: pend.cost.has(v.id) && localVariant ? Number(localVariant.costPrice) : Number(v.cost_price),
    stock: pend.stock.has(v.id) && localVariant ? Number(localVariant.stock) : Number(v.stock_quantity),
    openingStock: Number(v.stock_quantity), stockSeeded: !!v.stock_seeded, active: v.is_active !== false,
    fractions, updatedAt: v.updated_at
  };
}

const mapCustomer = c => ({
  id: c.id, name: c.name, phone: c.phone || '', address: c.address || '', creditLimit: Number(c.credit_limit || 0),
  debt: Number(c.debt || 0), openingDebt: Number(c.debt || 0), debtSeeded: !!c.debt_seeded, active: c.is_active !== false,
  serverSynced: true, dirty: false, serverUpdatedAt: c.updated_at
});

// แถวฝั่งเครื่องที่ยังไม่ซิงก์ชนะแถวจากเซิร์ฟเวอร์
const mergeRow = (remote, local) => (local?.dirty ? { ...remote, ...local } : { ...remote, serverSynced: true, dirty: false });

// ตารางเล็กที่ดึงทั้งตาราง (หมวดหมู่, ผู้จำหน่าย): เซิร์ฟเวอร์เป็นหลัก ยกเว้นแถวที่ยังไม่ซิงก์
function mergeFull(localRows, remoteRows) {
  const localById = new Map((localRows || []).map(row => [row.id, row]));
  const merged = remoteRows.map(row => mergeRow(row, localById.get(row.id)));
  const remoteIds = new Set(remoteRows.map(row => row.id));
  for (const local of localRows || []) if (!remoteIds.has(local.id) && (local.dirty || !local.serverSynced)) merged.push(local);
  return merged;
}

let pulling = null;

/**
 * ดึงข้อมูลหลักแบบเพิ่มส่วนต่าง เรียกซ้อนกันได้ (ใช้คำขอเดียวกัน)
 * force=true ล้างเคอร์เซอร์แล้วดึงใหม่ทั้งหมด (ใช้ตอนกดซิงก์เองหรือตอนข้อมูลเพี้ยน)
 * คืนค่า { changed } บอกว่ามีสินค้า/ลูกค้า/หมวดหมู่เปลี่ยนจริงหรือไม่
 */
export function pullMasterData({ force = false } = {}) {
  if (pulling) {
    // เรียกซ้อน: ใช้คำขอที่กำลังวิ่งอยู่ ยกเว้นขอแบบ force ต้องรอให้จบแล้วดึงเต็มใหม่อีกรอบ
    return force ? pulling.catch(() => {}).then(() => pullMasterData({ force })) : pulling;
  }
  pulling = doPull(force).finally(() => { pulling = null; });
  return pulling;
}

async function doPull(force) {
  const client = await getSupabase();
  if (!client) return { changed: false };
  const cursors = force ? {} : { ...(state.pullCursors || {}) };
  const since = name => (cursors[name] ? new Date(new Date(cursors[name]).getTime() - OVERLAP_MS).toISOString() : null);
  // หากเคอร์เซอร์ยังอยู่แต่ตารางสินค้าในเครื่องว่าง/ไม่มีรุ่นสินค้า (เช่น PWA มีฐานข้อมูลในเครื่องคนละชุดกับ Safari) ต้องดึงแค็ตตาล็อกเต็มใหม่ ห้ามเชื่อเคอร์เซอร์อย่างเดียว
  const hasLocalCatalog = state.products.length > 0 && state.products.some(product => (product.variants || []).length > 0);
  const catalogFull = force || !cursors.products || !cursors.variants || !hasLocalCatalog;
  const customersFull = !cursors.customers;

  const [cats, supps, allProductRows, variantRows, allCustomerRows, deletedProductRows] = await Promise.all([
    fetchAll(client, 'categories'),
    fetchAll(client, 'suppliers'),
    fetchAll(client, 'products', { since: catalogFull ? null : since('products') }),
    fetchAll(client, 'product_variants', { since: catalogFull ? null : since('variants') }),
    fetchAll(client, 'customers', { since: customersFull ? null : since('customers') }),
    fetchAll(client, 'product_deletions', { orders: ['product_id'], since: catalogFull || !cursors.productDeletions ? null : since('productDeletions') })
  ]);

  // Refuse an incomplete catalog snapshot. A successful products query with
  // no variants is not a valid snapshot; leave local data and pull cursors intact.
  if (allProductRows.length > 0 && variantRows.length === 0) {
    throw new Error('ดึงข้อมูลสินค้าได้ แต่ไม่พบรุ่น/หน่วยสินค้า จึงยกเลิกการอัปเดตเพื่อรักษาข้อมูลเดิม');
  }
  const productIdsInSnapshot = new Set(allProductRows.map(row => row.id));
  if (variantRows.some(row => !productIdsInSnapshot.has(row.product_id))) {
    throw new Error('ข้อมูลรุ่นสินค้าที่ได้รับไม่ตรงกับรายการสินค้า จึงยกเลิกการอัปเดตเพื่อรักษาข้อมูลเดิม');
  }

  const deletedProductIds = new Set(deletedProductRows.map(row => row.product_id));
  // หน้าต่างเหลื่อม 2 นาทีทำให้ได้แถวที่เรามีอยู่แล้วกลับมาซ้ำ: ข้ามแถวที่ updated_at ตรงกับที่ถืออยู่ ไม่ต้องดึงลูก/เขียนซ้ำ
  const heldProducts = new Map(state.products.map(p => [p.id, p]));
  const productRows = (catalogFull ? allProductRows : allProductRows.filter(p => heldProducts.get(p.id)?.serverUpdatedAt !== p.updated_at))
    .filter(p => !deletedProductIds.has(p.id));
  const heldCustomers = new Map(state.customers.map(c => [c.id, c]));
  const customerRows = customersFull ? allCustomerRows : allCustomerRows.filter(c => heldCustomers.get(c.id)?.serverUpdatedAt !== c.updated_at);

  // ตารางลูกของสินค้าที่เปลี่ยน (รุ่น, หมวดหมู่ที่ผูก, หน่วยย่อย) ดึงใหม่ทั้งชุดแล้วแทนที่ของเดิม
  // ทำให้ไม่ต้องมีตารางบันทึกการลบ เพราะ products.updated_at จะขยับทุกครั้งที่ลูกของมันเปลี่ยน
  const changedIds = new Set(productRows.map(p => p.id));
  let childVariants = [], links = [], fractions = [];
  if (catalogFull) {
    childVariants = variantRows;
    [links, fractions] = await Promise.all([
      fetchAll(client, 'product_categories', { orders: ['product_id', 'category_id'] }),
      fetchAll(client, 'product_fractions')
    ]);
  } else if (changedIds.size > BULK_THRESHOLD) {
    const [allVariants, allLinks, allFractions] = await Promise.all([
      fetchAll(client, 'product_variants'),
      fetchAll(client, 'product_categories', { orders: ['product_id', 'category_id'] }),
      fetchAll(client, 'product_fractions')
    ]);
    childVariants = allVariants.filter(v => changedIds.has(v.product_id));
    links = allLinks.filter(l => changedIds.has(l.product_id));
    const variantIds = new Set(childVariants.map(v => v.id));
    fractions = allFractions.filter(f => variantIds.has(f.variant_id));
  } else if (changedIds.size) {
    const ids = [...changedIds];
    [childVariants, links] = await Promise.all([
      fetchByIds(client, 'product_variants', 'product_id', ids),
      fetchByIds(client, 'product_categories', 'product_id', ids, ['product_id', 'category_id'])
    ]);
    fractions = childVariants.length ? await fetchByIds(client, 'product_fractions', 'variant_id', childVariants.map(v => v.id)) : [];
  }

  // รุ่นสินค้าที่เปลี่ยนเดี่ยว ๆ (เช่น สต็อกถูกตัดจากเครื่องอื่น) โดยตัวสินค้าไม่เปลี่ยน
  const heldVariants = new Map();
  for (const product of state.products) for (const variant of product.variants || []) heldVariants.set(variant.id, variant);
  const variantOnly = catalogFull ? [] : variantRows.filter(v => !changedIds.has(v.product_id) && heldVariants.get(v.id)?.updatedAt !== v.updated_at);
  let extraFractions = [];
  if (variantOnly.length) {
    // ต้องดึงหน่วยย่อยของรุ่นที่เปลี่ยนด้วย เพื่อให้ snapshot ฝั่งเซิร์ฟเวอร์ครบถ้วน
    extraFractions = await fetchByIds(client, 'product_fractions', 'variant_id', variantOnly.map(v => v.id));
  }

  const pend = pendingFromQueue(await queueList());

  // ---- จากบรรทัดนี้ไม่มี await: อัปเดต state ทีเดียวเพื่อไม่ให้ชนกับการกดของผู้ใช้ ----
  const linksBy = new Map();
  for (const [productId, rows] of groupBy(links, 'product_id')) linksBy.set(productId, rows.map(l => l.category_id));
  const fractionsBy = new Map();
  for (const [variantId, rows] of groupBy([...fractions, ...extraFractions], 'variant_id')) fractionsBy.set(variantId, mapFractions(rows));
  const variantsBy = groupBy(childVariants, 'product_id');

  const indexById = new Map(state.products.map((p, i) => [p.id, i]));
  const touchedProducts = new Map();
  const removedProducts = [];
  const remoteSeen = new Set();

  for (const p of productRows) {
    if (pend.isDeleted('product', p.id)) continue;
    remoteSeen.add(p.id);
    const local = state.products[indexById.get(p.id)];
    const localVariants = new Map((local?.variants || []).map(v => [v.id, v]));
    // รูปสินค้าเป็นข้อมูลเฉพาะเครื่อง: คงรูป local เดิมไว้แม้ดึงข้อมูลสินค้าจากเซิร์ฟเวอร์ใหม่
    // ไม่ใช้ p.image_url เพราะระบบนี้ไม่เก็บหรืออ่านรูปสินค้าจาก Supabase
    const localImage = local?.imageRemoved ? '' : (local?.imageLocalData || (String(local?.imageUrl || '').startsWith('data:') ? local.imageUrl : ''));
    const remote = {
      id: p.id, code: p.sku || '', name: p.name,
      imageUrl: localImage, imageLocalData: localImage, imageRemoteUrl: '', imageRemoved: false,
      minStockAlert: Number(p.min_stock_alert || 0), active: p.is_active !== false, categoryIds: linksBy.get(p.id) || [],
      variants: (variantsBy.get(p.id) || []).map(v => {
        const mapped = mapVariant(v, localVariants.get(v.id), fractionsBy.get(v.id) || [], pend);
        return pend.isDeleted('variant', v.id) ? { ...mapped, active: false } : mapped;
      }),
      serverSynced: true, dirty: false, serverUpdatedAt: p.updated_at
    };
    let merged = remote;
    if (local?.dirty) {
      // หากมีผู้ใช้อุปกรณ์อื่นแก้แถวสินค้า หลังจากเครื่องนี้ดึงข้อมูลครั้งล่าสุด
      // ห้ามเลือกเขียนทับให้อัตโนมัติ: เก็บ snapshot ฝั่งเซิร์ฟเวอร์ไว้ให้เจ้าของตัดสินใจ
      const serverChanged = !!(local.serverSynced && local.serverUpdatedAt && local.serverUpdatedAt !== p.updated_at);
      if (serverChanged) {
        merged = { ...local, syncConflict: {
          kind: 'product', detectedAt: Date.now(), localServerUpdatedAt: local.serverUpdatedAt,
          remoteServerUpdatedAt: p.updated_at, remote
        } };
      } else {
        const variants = remote.variants.map(rv => {
          const lv = localVariants.get(rv.id);
          return lv ? { ...rv, ...lv, stock: pend.stock.has(rv.id) ? lv.stock : rv.stock, openingStock: rv.openingStock, stockSeeded: rv.stockSeeded, updatedAt:rv.updatedAt } : rv;
        });
        for (const lv of local.variants || []) if (!remote.variants.some(rv => rv.id === lv.id)) variants.push(lv);
        merged = { ...remote, ...local, variants };
      }
    }
    if (indexById.has(p.id)) state.products[indexById.get(p.id)] = merged;
    else { indexById.set(p.id, state.products.push(merged) - 1); }
    touchedProducts.set(p.id, merged);
  }

  // ปรับเฉพาะรุ่นที่เปลี่ยน (สต็อก ราคา ทุน) ในสินค้าที่มีอยู่แล้ว
  const extraFractionsBy = groupBy(extraFractions, 'variant_id');
  for (const v of variantOnly) {
    const local = state.products[indexById.get(v.product_id)];
    if (!local) continue;
    const at = (local.variants || []).findIndex(x => x.id === v.id);
    if (at < 0) {
      local.variants = [...(local.variants || []), mapVariant(v, null, mapFractions(extraFractionsBy.get(v.id) || []), pend)];
    } else {
      const lv = local.variants[at];
      const rv = mapVariant(v, lv, mapFractions(extraFractionsBy.get(v.id) || []), pend);
      const definitionFields = ['name','barcode','sku','price','costPrice','active'];
      const definitionChanged = definitionFields.some(field => String(lv[field] ?? '') !== String(rv[field] ?? '')) ||
        JSON.stringify((lv.fractions || []).map(f => [f.id,f.name,f.ratio,f.price,f.barcode])) !== JSON.stringify((rv.fractions || []).map(f => [f.id,f.name,f.ratio,f.price,f.barcode]));
      if (local.dirty && definitionChanged) {
        const remoteSnapshot = { ...local, variants: local.variants.map(item => item.id === v.id ? rv : item), dirty:false, serverSynced:true };
        local.syncConflict = {
          kind:'variant', detectedAt:Date.now(), localServerUpdatedAt:lv.updatedAt || null,
          remoteServerUpdatedAt:v.updated_at, remote:remoteSnapshot
        };
      } else {
        local.variants[at] = local.dirty
          ? { ...rv, ...lv, stock: pend.stock.has(v.id) ? lv.stock : rv.stock, openingStock: rv.openingStock, stockSeeded: rv.stockSeeded, updatedAt:rv.updatedAt }
          : rv;
      }
    }
    touchedProducts.set(local.id, local);
  }

  // ดึงเต็มครั้งแรก: เอาแถวที่เคยซิงก์แล้วแต่ไม่มีบนเซิร์ฟเวอร์ออก (เหมือนพฤติกรรมเดิม)
  if (catalogFull || deletedProductIds.size) {
    state.products = state.products.filter(p => {
      const keep = !deletedProductIds.has(p.id) && (!catalogFull || remoteSeen.has(p.id) || p.dirty || !p.serverSynced);
      if (!keep) removedProducts.push(p.id);
      return keep;
    });
  }

  // ลูกค้า
  const touchedCustomers = new Map();
  const removedCustomers = [];
  const custIndex = new Map(state.customers.map((c, i) => [c.id, i]));
  const customerSeen = new Set();
  for (const row of customerRows) {
    if (pend.isDeleted('customer', row.id)) continue;
    customerSeen.add(row.id);
    const merged = mergeRow(mapCustomer(row), state.customers[custIndex.get(row.id)]);
    if (custIndex.has(row.id)) state.customers[custIndex.get(row.id)] = merged;
    else custIndex.set(row.id, state.customers.push(merged) - 1);
    touchedCustomers.set(row.id, merged);
  }
  if (customersFull) {
    state.customers = state.customers.filter(c => {
      const keep = customerSeen.has(c.id) || c.dirty || !c.serverSynced;
      if (!keep) removedCustomers.push(c.id);
      return keep;
    });
  }

  // หมวดหมู่ / ผู้จำหน่าย (ตารางเล็ก ดึงทั้งตารางทุกครั้ง)
  const beforeCategories = JSON.stringify(state.categories);
  const beforeSuppliers = JSON.stringify(state.suppliers);
  state.categories = mergeFull(state.categories, cats.filter(c => !pend.isDeleted('category', c.id)).map(c => ({
    id: c.id, parentId: c.parent_id || null, name: c.name, icon: c.icon, color: c.color, displayOrder: c.display_order, serverSynced: true, dirty: false
  })));
  state.suppliers = mergeFull(state.suppliers, supps.filter(s => !pend.isDeleted('supplier', s.id)).map(s => ({
    id: s.id, name: s.name, phone: s.phone || '', address: s.address || '', serverSynced: true, dirty: false
  })));
  const categoriesChanged = JSON.stringify(state.categories) !== beforeCategories;
  const suppliersChanged = JSON.stringify(state.suppliers) !== beforeSuppliers;

  const next = { ...cursors };
  for (const [key, rows] of [['products', allProductRows], ['variants', variantRows], ['customers', allCustomerRows], ['productDeletions', deletedProductRows]]) {
    const latest = maxUpdated(rows);
    if (latest && (!next[key] || latest > next[key])) next[key] = latest;
  }
  state.pullCursors = next;
  state.lastPulledAt = Date.now();

  const changed = !!(touchedProducts.size || touchedCustomers.size || removedProducts.length || removedCustomers.length || categoriesChanged || suppliersChanged);
  if (touchedProducts.size || removedProducts.length) bumpDataVersion();
  await saveState({
    products: [...touchedProducts.values()],
    customers: [...touchedCustomers.values()],
    categories: categoriesChanged ? true : undefined,
    suppliers: suppliersChanged ? true : undefined,
    del: { products: removedProducts, customers: removedCustomers }
  });
  return { changed };
}

// บิลที่ซิงก์แล้วและเก่ากว่า N วันไม่ต้องเก็บในเครื่อง (ข้อมูลจริงอยู่บนเซิร์ฟเวอร์) กันตาราง bills โตไม่จำกัด
export async function pruneSyncedBills(days = 30) {
  const cutoff = Date.now() - days * 86400000;
  const old = state.bills.filter(b => b.syncStatus === 'synced' && b.serverId && new Date(b.createdAt).getTime() < cutoff);
  if (!old.length) return 0;
  const ids = new Set(old.map(b => b.id));
  state.bills = state.bills.filter(b => !ids.has(b.id));
  await saveState({ del: { bills: [...ids] }, meta: false });
  return ids.size;
}

// ---------------------------------------------------------------------------
// สร้าง/แก้ข้อมูลในเครื่อง (คืนแถวที่เปลี่ยนเพื่อให้ผู้เรียกบันทึกเฉพาะแถวนั้น)
// ---------------------------------------------------------------------------
export function calculateSellingPrice(cost, profitPercent) {
  const costValue = Number(cost);
  const profitValue = Number(profitPercent);
  if (!Number.isFinite(costValue) || costValue < 0) throw new Error('ราคาทุนต้องเป็นตัวเลขตั้งแต่ 0 ขึ้นไป');
  if (!Number.isFinite(profitValue) || profitValue < 0) throw new Error('กำไรต้องเป็นตัวเลขตั้งแต่ 0 ขึ้นไป');
  return roundMoney(costValue * (1 + (profitValue / 100)));
}

export function addProduct({ name, code, barcode = '', price, costPrice, stock, categoryIds = [], variantName = 'ปกติ', fractions = [] }) {
  const parseAmount = (value, label, fallback = 0) => {
    if (value == null || String(value).trim() === '') return fallback;
    const amount = Number(value);
    if (!Number.isFinite(amount) || amount < 0) throw new Error(`${label} ต้องเป็นตัวเลขตั้งแต่ 0 ขึ้นไป`);
    return amount;
  };
  const cost = parseAmount(costPrice, 'ราคาทุน');
  const salePrice = parseAmount(price, 'ราคาขาย', cost);
  const openingStock = parseAmount(stock, 'สต็อกเริ่มต้น');
  const normalizedCode = String(code || '').trim().toLocaleLowerCase('th');
  if (normalizedCode && state.products.some(product => String(product.code || '').trim().toLocaleLowerCase('th') === normalizedCode)) {
    throw new Error(`รหัสสินค้าซ้ำ: ${String(code).trim()}`);
  }
  const normalizedBarcode = String(barcode || '').trim().toLocaleLowerCase('th');
  if (normalizedBarcode) {
    const duplicate = state.products.some(product => (product.variants || []).some(variant =>
      [variant.barcode, variant.sku, ...(variant.fractions || []).map(fraction => fraction.barcode)]
        .some(value => String(value || '').trim().toLocaleLowerCase('th') === normalizedBarcode)
    ));
    if (duplicate) throw new Error(`บาร์โค้ดซ้ำ: ${String(barcode).trim()}`);
  }
  const fractionNames = new Set();
  const fractionBarcodes = new Set();
  const validatedFractions = fractions.map(fraction => {
    const fractionName = String(fraction.name || '').trim();
    const ratio = Number(fraction.ratio);
    const fractionPrice = Number(fraction.price);
    const fractionBarcode = String(fraction.barcode || '').trim();
    if (!fractionName) throw new Error('กรุณาระบุชื่อหน่วยย่อย');
    const normalizedFractionName = fractionName.toLocaleLowerCase('th');
    if (fractionNames.has(normalizedFractionName)) throw new Error(`ชื่อหน่วยย่อยซ้ำ: ${fractionName}`);
    fractionNames.add(normalizedFractionName);
    if (!Number.isFinite(ratio) || ratio <= 0) throw new Error('อัตราส่วนหน่วยย่อยต้องมากกว่า 0');
    if (!Number.isFinite(fractionPrice) || fractionPrice < 0) throw new Error('ราคาขายหน่วยย่อยต้องเป็นตัวเลขตั้งแต่ 0 ขึ้นไป');
    if (fractionBarcode) {
      const normalizedFractionBarcode = fractionBarcode.toLocaleLowerCase('th');
      if (fractionBarcodes.has(normalizedFractionBarcode)) throw new Error(`บาร์โค้ดหน่วยย่อยซ้ำ: ${fractionBarcode}`);
      fractionBarcodes.add(normalizedFractionBarcode);
      if (normalizedFractionBarcode === normalizedBarcode) throw new Error(`บาร์โค้ดหน่วยย่อยซ้ำ: ${fractionBarcode}`);
      if (state.products.some(product => (product.variants || []).some(variant =>
        [variant.barcode, variant.sku, ...(variant.fractions || []).map(item => item.barcode)]
          .some(value => String(value || '').trim().toLocaleLowerCase('th') === normalizedFractionBarcode)
      ))) throw new Error(`บาร์โค้ดซ้ำ: ${fractionBarcode}`);
    }
    return { id:newId(), name:fractionName, ratio, price:roundMoney(fractionPrice), barcode:fractionBarcode };
  });
  const product = {
    id: newId(), code: String(code || '').trim(), name: String(name || '').trim(), imageUrl: '', imageLocalData: '', imageRemoteUrl: '', minStockAlert: 0,
    active: true, dirty: true, serverSynced: false, categoryIds: [...new Set(categoryIds)], variants: [{
      id: newId(), name: String(variantName || '').trim(), barcode: String(barcode || '').trim(), sku: '', price: roundMoney(salePrice), costPrice: cost, openingCostPrice: cost,
      stock: openingStock, openingStock, stockSeeded: false, active: true, fractions: validatedFractions
    }]
  };
  if (!product.name) throw new Error('กรุณาระบุชื่อสินค้า');
  if (!product.variants[0].name) throw new Error('กรุณาระบุหน่วย / รุ่นสินค้า');
  state.products.unshift(product);
  bumpDataVersion();
  return product;
}

export function addCustomer({ name, phone = '', address = '', creditLimit = 50000 }) {
  const customer = { id: newId(), name: String(name || '').trim(), phone, address, creditLimit: Number(creditLimit || 0), debt: 0, openingDebt: 0, debtSeeded: false, active: true, dirty: true, serverSynced: false };
  if (!customer.name) throw new Error('กรุณาระบุชื่อลูกค้า');
  if (!(customer.creditLimit >= 0)) throw new Error('วงเงินเครดิตไม่ถูกต้อง');
  state.customers.unshift(customer);
  return customer;
}

export function addSupplier({ name, phone = '', address = '' }) {
  const supplier = { id: newId(), name: String(name || '').trim(), phone, address, dirty: true, serverSynced: false };
  if (!supplier.name) throw new Error('กรุณาระบุชื่อซัพพลายเออร์');
  state.suppliers.unshift(supplier);
  return supplier;
}

export function addCategory({ name, parentId = null }) {
  const category = { id: newId(), name: String(name || '').trim(), parentId: parentId || null, icon: '📁', color: '#4f46e5', displayOrder: state.categories.length + 1, dirty: true, serverSynced: false };
  if (!category.name) throw new Error('กรุณาระบุชื่อหมวดหมู่');
  state.categories.push(category);
  return category;
}

export function addToCart(variant, product, fraction = null) {
  const price = Number(fraction?.price ?? variant?.price);
  const ratio = Number(fraction?.ratio ?? 1);
  if (!product?.id || !variant?.id || !Number.isFinite(price) || price < 0 || !Number.isFinite(ratio) || ratio <= 0) {
    throw new Error('ข้อมูลสินค้า ราคา หรือหน่วยย่อยไม่ถูกต้อง');
  }
  const key = `${variant.id}:${fraction?.id || ''}`;
  const line = state.cart.find(x => x.key === key);
  if (line) line.qty += 1;
  else state.cart.push({ key, productId: product.id, variantId: variant.id, fractionId: fraction?.id || null, name: product.name, variantName: variant.name, unitName: fraction?.name || variant.name || 'ชิ้น', qty: 1, price, costPrice: Number(variant.costPrice || 0), ratio });
}

export function cartTotals(discount = 0) {
  const parsedDiscount = Number(discount || 0);
  if (!Number.isFinite(parsedDiscount) || parsedDiscount < 0) throw new Error('ส่วนลดต้องเป็นตัวเลขตั้งแต่ 0 ขึ้นไป');
  for (const line of state.cart) {
    if (!Number.isFinite(Number(line.qty)) || Number(line.qty) <= 0 || !Number.isFinite(Number(line.price)) || Number(line.price) < 0) {
      throw new Error(`ข้อมูลจำนวนหรือราคาสินค้าไม่ถูกต้อง: ${line.name || ''}`);
    }
  }
  const rawSubtotal = state.cart.reduce((sum, line) => sum + line.qty * line.price, 0);
  if (!Number.isFinite(rawSubtotal)) throw new Error('ยอดรวมสินค้าไม่ถูกต้อง');
  const subtotal = roundMoney(rawSubtotal);
  const discountAmount = Math.min(subtotal, roundMoney(parsedDiscount));
  return { subtotal, discountAmount, total: roundMoney(subtotal - discountAmount) };
}


// เตรียมข้อมูลขายโดยไม่เปลี่ยน state: ใช้ตรวจสอบและสร้าง snapshot ก่อน commit
export function prepareLocalSale({ billNumber, method, customerId, discount, userId }) {
  if (!['CASH','TRANSFER','CREDIT'].includes(method)) throw new Error('วิธีชำระเงินไม่ถูกต้อง');
  if (!state.cart.length) throw new Error('กรุณาเลือกสินค้าก่อน');
  const totals = cartTotals(discount);
  const items = state.cart.map(line => ({
    product_id: line.productId, variant_id: line.variantId, fraction_id: line.fractionId,
    item_name: [line.name, line.variantName, line.fractionId ? `(${line.unitName})` : ''].filter(Boolean).join(' '),
    quantity: line.qty, unit_price: line.price, returnedQuantity: 0, serverItemId: null
  }));
  const products = structuredClone(state.products);
  const customers = structuredClone(state.customers);
  const requiredByVariant = new Map();
  for (const line of state.cart) {
    const product = products.find(row => row.id === line.productId);
    const variant = product?.variants.find(row => row.id === line.variantId);
    if (!product || !variant || product.active === false || variant.active === false) throw new Error(`ไม่พบสินค้าที่พร้อมขาย: ${line.name || ''}`);
    if (!Number.isFinite(Number(line.qty)) || Number(line.qty) <= 0 || !Number.isFinite(Number(line.ratio)) || Number(line.ratio) <= 0) throw new Error(`จำนวนหรือหน่วยสินค้าไม่ถูกต้อง: ${line.name || ''}`);
    if (line.fractionId && !variant.fractions?.some(fraction => fraction.id === line.fractionId)) throw new Error(`ไม่พบหน่วยย่อยของสินค้า: ${line.name || ''}`);
    requiredByVariant.set(variant.id, (requiredByVariant.get(variant.id) || 0) + (line.fractionId ? line.qty / line.ratio : line.qty));
  }
  if (state.settings.preventNegativeStock) {
    for (const [variantId, required] of requiredByVariant) {
      const variant = products.flatMap(product => product.variants || []).find(row => row.id === variantId);
      if (Number(variant?.stock || 0) < required) throw new Error(`สต็อกไม่เพียงพอ: ${variant?.name || variantId}`);
    }
  }
  let customer = null;
  if (method === 'CREDIT') {
    customer = customers.find(row => row.id === customerId && row.active !== false);
    if (!customer) throw new Error('ไม่พบข้อมูลลูกค้าที่พร้อมขายเชื่อ');
    if (Number(customer.debt || 0) + totals.total > Number(customer.creditLimit || 0)) throw new Error('วงเงินเครดิตไม่เพียงพอ');
  }
  const bill = { id: newId(), billNumber, customerId: customerId || null, method, ...totals, items, createdAt: new Date().toISOString(), syncStatus: 'pending' };
  const touchedProducts = new Map();
  for (const line of state.cart) {
    const product = products.find(row => row.id === line.productId);
    const variant = product?.variants.find(row => row.id === line.variantId);
    if (variant) {
      variant.stock = roundStock(Number(variant.stock || 0) - (line.fractionId ? line.qty / line.ratio : line.qty));
      touchedProducts.set(product.id, product);
    }
  }
  const touchedCustomers = [];
  if (customer) {
    customer.debt = roundMoney(Number(customer.debt || 0) + totals.total);
    customer.dirty = true;
    touchedCustomers.push(customer);
  }
  const changedProducts = [...touchedProducts.values()];
  return {
    bill, products: changedProducts, customers: touchedCustomers,
    rpcArgs: {
      p_bill_number: billNumber, p_customer_id: customerId || null, p_user_id: userId,
      p_discount_amount: totals.discountAmount, p_tax_amount: 0, p_payment_method: method, p_items: items,
      p_allow_negative: !state.settings.preventNegativeStock, p_tax_mode: 'NONE', p_expected_total: totals.total,
      p_sold_at: bill.createdAt
    }
  };
}

// Commit คิว + บิล + สต็อก + ลูกหนี้ใน IndexedDB transaction เดียว
// ถ้าเขียนส่วนใดส่วนหนึ่งไม่ได้ จะไม่มีการเปลี่ยน state ในหน่วยความจำ
export async function commitSaleTransaction(draft, operation) {
  const queueItem = {
    ...operation, id: operation.id || newId(), status: 'pending', tries: 0,
    createdAt: Date.now()
  };
  const ops = [
    { store: 'queue', put: [queueItem] },
    { store: 'bills', put: [draft.bill] },
    ...(draft.products.length ? [{ store: 'products', put: draft.products }] : []),
    ...(draft.customers.length ? [{ store: 'customers', put: draft.customers }] : []),
    { store: 'meta', entries: { cart: [] } }
  ];
  await idbWrite(ops);
  state.bills.unshift(draft.bill);
  for (const changed of draft.products) {
    const index = state.products.findIndex(row => row.id === changed.id);
    if (index >= 0) state.products[index] = changed;
  }
  for (const changed of draft.customers) {
    const index = state.customers.findIndex(row => row.id === changed.id);
    if (index >= 0) state.customers[index] = changed;
  }
  state.cart = [];
  return { bill: draft.bill, operation: queueItem, products: draft.products, customers: draft.customers };
}

