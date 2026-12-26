import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const sql = readFileSync(new URL('../FULL-INSTALL-v1.0.0-DRAFT.sql', import.meta.url), 'utf8').toLowerCase();

test('fresh-install draft includes required tables and final RPCs', () => {
  for (const token of [
    'create table if not exists applied_operations',
    'alter table bill_items add column if not exists fraction_ratio',
    'create table if not exists bill_returns',
    'create or replace function create_sale(',
    'create or replace function process_return(',
    'create policy owner_read on public.%i'
  ]) assert.ok(sql.includes(token), `missing SQL contract: ${token}`);
});

test('final sale RPC appears after sync and owner-security prerequisites', () => {
  const sync = sql.indexOf('create table if not exists applied_operations');
  const security = sql.indexOf('create policy owner_all on public.%i');
  const refunds = sql.indexOf('create table if not exists bill_returns');
  const sale = sql.lastIndexOf('create or replace function create_sale(');
  assert.ok(sync >= 0 && security > sync && refunds > security && sale > refunds);
  assert.match(sql.slice(sale), /insert into applied_operations\s*\(op_ref\)/);
});

test('consolidated SQL uses one outer transaction and leaves owner bootstrap available', () => {
  assert.equal((sql.match(/^begin;$/gm) || []).length, 1);
  assert.equal((sql.match(/^commit;$/gm) || []).length, 1);
  assert.match(sql, /create or replace function bootstrap_first_owner\(/);
  assert.doesNotMatch(sql, /ยังไม่มีบัญชีเจ้าของร้าน ให้เข้าแอปสร้างเจ้าของก่อน/);
});


test('fresh install provisions public product image storage with owner-only writes', async () => {
  const sql = readFileSync(new URL('../FULL-INSTALL-v1.0.0-DRAFT.sql', import.meta.url), 'utf8');
  assert.match(sql, /INSERT INTO storage\.buckets \(id, name, public\)[\s\S]*'product-images'[\s\S]*TRUE/);
  assert.match(sql, /smart_pos_product_images_insert[\s\S]*public\.is_pos_owner\(\)/);
  assert.match(sql, /smart_pos_product_images_update[\s\S]*public\.is_pos_owner\(\)/);
  assert.match(sql, /smart_pos_product_images_delete[\s\S]*public\.is_pos_owner\(\)/);
});
