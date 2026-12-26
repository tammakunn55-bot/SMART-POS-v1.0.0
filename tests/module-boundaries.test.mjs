import test from 'node:test';
import assert from 'node:assert/strict';
import { createProducts } from '../src/features/products.js';
import { createPurchasing } from '../src/features/purchasing.js';
import { createReturns } from '../src/features/returns.js';
import { createCustomerPayments } from '../src/features/customer-payments.js';
import { createSupplierPayments } from '../src/features/supplier-payments.js';
import { createCashManagement } from '../src/features/cash-management.js';
import { createReportsFeature } from '../src/features/reports.js';

test('business feature modules export their own factories', () => {
  for (const factory of [createProducts, createPurchasing, createReturns, createCustomerPayments, createSupplierPayments, createCashManagement, createReportsFeature]) {
    assert.equal(typeof factory, 'function');
  }
});

test('separated payment and cash modules expose only their responsibility', () => {
  const state = { customers:[], cashEntries:[], payables:[] };
  const common = { state, newId:()=>'id-1', roundMoney:Number, money:n=>String(n), enqueueOperation:async()=>{}, saveState:async()=>{}, safeSync:async()=>{}, refreshReportsIfVisible:()=>{}, renderCustomers:()=>{}, updateCustomerSelect:()=>{}, renderPurchasing:async()=>{} };
  assert.deepEqual(Object.keys(createCustomerPayments(common)), ['receiveCustomerPayment']);
  assert.deepEqual(Object.keys(createSupplierPayments(common)), ['payPayable']);
  assert.deepEqual(Object.keys(createCashManagement({ ...common, modalForm:()=>{} })), ['addCashEntry']);
});


test('business mutations use a single local transaction for data and sync queue', async () => {
  const { readFile } = await import('node:fs/promises');
  const files = ['purchasing.js','returns.js','customer-payments.js','supplier-payments.js','cash-management.js'];
  for (const file of files) {
    const source = await readFile(new URL(`../src/features/${file}`, import.meta.url), 'utf8');
    assert.match(source, /commitOperationState\(/, `${file} must atomically persist business data and queue`);
    assert.doesNotMatch(source, /await enqueueOperation\([\s\S]{0,500}?await saveState\(/, `${file} still has a split queue/data write`);
  }
  const products = await readFile(new URL('../src/features/products.js', import.meta.url), 'utf8');
  assert.match(products, /commitOperationState\(/);
});

test('app injects the shared atomic commit function into business modules', async () => {
  const { readFile } = await import('node:fs/promises');
  const app = await readFile(new URL('../src/app.js', import.meta.url), 'utf8');
  for (const name of ['createPurchasing','createReturns','createCustomerPayments','createSupplierPayments','createCashManagement','createProducts']) {
    const match = app.match(new RegExp(`${name}\\(\\{([\\s\\S]*?)\\}\\)`));
    assert.ok(match?.[1].includes('commitOperationState'), `${name} missing commitOperationState dependency`);
  }
});

test('purchasing receives the atomic commit dependency it invokes', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/features/purchasing.js', import.meta.url), 'utf8');
  const signature = source.match(/export function createPurchasing\(\{([^}]*)\}/)?.[1] || '';
  assert.match(signature, /\bcommitOperationState\b/);
});

test('state rollback helper is included in the offline app shell', async () => {
  const { readFile } = await import('node:fs/promises');
  const sw = await readFile(new URL('../service-worker.js', import.meta.url), 'utf8');
  assert.match(sw, /\.\/src\/data\/state-rollback\.js/);
  assert.match(sw, /\.\/src\/services\/sync-policy\.js/);
  assert.match(sw, /local-product-images-r2/);
});


test('atomic repository commit can remove obsolete queue entries in the same transaction', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/data/repository.js', import.meta.url), 'utf8');
  assert.match(source, /const queueDeletes = spec\.queueDelete \|\| \[\]/);
  assert.match(source, /store: 'queue', put: queued, del: queueDeletes/);
});


test('master product sync detects server edits and prevents blind overwrite', async () => {
  const { readFile } = await import('node:fs/promises');
  const repository = await readFile(new URL('../src/data/repository.js', import.meta.url), 'utf8');
  const sync = await readFile(new URL('../src/services/sync-engine.js', import.meta.url), 'utf8');
  assert.match(repository, /local\.serverUpdatedAt !== p\.updated_at/);
  assert.match(repository, /syncConflict: \{/);
  assert.match(sync, /!p\.syncConflict/);
  assert.match(sync, /conflicts: conflicts\.length/);
});

test('app exposes explicit local-vs-server conflict choices', async () => {
  const { readFile } = await import('node:fs/promises');
  const app = await readFile(new URL('../src/app.js', import.meta.url), 'utf8');
  assert.match(app, /ใช้ข้อมูลเซิร์ฟเวอร์/);
  assert.match(app, /เก็บข้อมูลเครื่องนี้/);
  assert.match(app, /openProductConflictManager/);
});


test('master sync stores confirmed server timestamps for product and variant baselines', async () => {
  const { readFile } = await import('node:fs/promises');
  const sync = await readFile(new URL('../src/services/sync-engine.js', import.meta.url), 'utf8');
  assert.match(sync, /select\('id,updated_at'\)\.in\('id', productIds\)/);
  assert.match(sync, /select\('id,updated_at'\)\.in\('id', variantIds\)/);
  assert.match(sync, /product\.serverUpdatedAt = productUpdated\.get\(product\.id\)/);
  assert.match(sync, /variant\.updatedAt = variantUpdated\.get\(variant\.id\)/);
});


test('product images remain local and are never uploaded to Supabase', async () => {
  const { readFile } = await import('node:fs/promises');
  const sync = await readFile(new URL('../src/services/sync-engine.js', import.meta.url), 'utf8');
  const importer = await readFile(new URL('../src/services/image-import.js', import.meta.url), 'utf8');
  const repository = await readFile(new URL('../src/data/repository.js', import.meta.url), 'utf8');
  assert.doesNotMatch(sync, /storage\.from\(['"]product-images['"]\)/);
  assert.doesNotMatch(sync, /image_url/);
  assert.doesNotMatch(importer, /serverSynced/);
  assert.match(importer, /imageLocalData = dataUrl/);
  assert.match(repository, /const localImage = local\?\.imageRemoved \? ''/);
  assert.match(repository, /imageUrl: localImage, imageLocalData: localImage, imageRemoteUrl: ''/);
  const app = await readFile(new URL('../src/app.js', import.meta.url), 'utf8');
  assert.match(app, /\$\('image-import'\)\.onclick = \(\) => \$\('image-import-file'\)\.click\(\)/);
  assert.doesNotMatch(app, /ต้องออนไลน์ก่อนนำเข้ารูป/);
});

test('master sync uses immutable product snapshots and persists server baselines before child sync', async () => {
  const { readFile } = await import('node:fs/promises');
  const sync = await readFile(new URL('../src/services/sync-engine.js', import.meta.url), 'utf8');
  assert.match(sync, /const sentSnapshots = new Map\(dirtyProducts\.map\(product => \[product, structuredClone\(product\)\]\)\)/);
  const parentWrite = sync.indexOf("await upsertChunks(client, 'products'");
  const parentBaseline = sync.indexOf("select('id,updated_at').in('id', productIds)");
  const childWrite = sync.indexOf("await upsertChunks(client, 'product_variants'");
  const childBaseline = sync.indexOf("select('id,updated_at').in('id', variantIds)");
  assert.ok(parentWrite >= 0 && parentBaseline > parentWrite && childWrite > parentBaseline && childBaseline > childWrite);
  assert.match(sync, /sentRevisions\.get\(product\)/);
});


test('master pull forces a full catalog when local products are missing even if pull cursors exist', async () => {
  const { readFile } = await import('node:fs/promises');
  const repository = await readFile(new URL('../src/data/repository.js', import.meta.url), 'utf8');
  assert.match(repository, /const hasLocalCatalog = state\.products\.length > 0 && state\.products\.some\(product => \(product\.variants \|\| \[\]\)\.length > 0\)/);
  assert.match(repository, /const catalogFull = force \|\| !cursors\.products \|\| !cursors\.variants \|\| !hasLocalCatalog/);
});

test('sync status distinguishes outbound queue completion from master-data pull failure', async () => {
  const { readFile } = await import('node:fs/promises');
  const app = await readFile(new URL('../src/app.js', import.meta.url), 'utf8');
  assert.match(app, /lastPullError \? 'ดึงไม่สำเร็จ' : 'ส่งแล้ว'/);
  assert.ok(app.includes("$('sync-now').textContent = 'ดึงไม่สำเร็จ'"));
  assert.ok(app.includes("$('sync-now').textContent = 'ส่งไม่สำเร็จ'"));
});
