import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const sql = readFileSync(new URL('../SMART-POS-v1.0.0-FULL-INSTALL.sql', import.meta.url), 'utf8');
const lower = sql.toLowerCase();

test('Fresh install is transaction wrapped and non-destructive', () => {
  assert.match(lower, /^-- smart-pos v1\.0\.0/);
  assert.match(lower, /\nbegin;\s/);
  assert.match(lower, /\ncommit;/);
  assert.doesNotMatch(lower, /^\s*(drop|truncate)\s/m);
});

test('Owner-only single-shop schema exists', () => {
  for (const table of [
    'app_users','categories','products','product_categories','product_variants','product_fractions',
    'customers','customer_ledger','suppliers','shifts','bills','bill_items','returns','return_items',
    'inventory_movements','purchase_orders','purchase_order_items','accounts_payable','cash_ledger',
    'audit_logs','device_sessions'
  ]) assert.match(lower, new RegExp(`create table public\\.${table}\\b`), `${table} missing`);
  assert.match(lower, /create unique index app_users_single_active_owner_uq/);
});

test('Category hierarchy is persisted on the server', () => {
  assert.match(lower, /create table public\.categories\([\s\S]*?parent_id uuid references public\.categories\(id\)/);
  assert.match(lower, /create index categories_parent_idx/);
});

test('All devices share one Bangkok business-day register', () => {
  assert.match(lower, /business_date date not null default \(\(now\(\) at time zone 'asia\/bangkok'\)::date\)/);
  assert.match(lower, /constraint shifts_business_date_uq unique\(business_date\)/);
  assert.match(lower, /create or replace function public\.ensure_daily_register\(p_opening_cash numeric,p_device_id text\)/);
  assert.match(lower, /pg_advisory_xact_lock\(hashtext\('smartpos_daily_register:'\|\|v_date::text\)\)/);
  assert.match(lower, /grant execute on function public\.ensure_daily_register\(numeric,text\) to authenticated/);
  assert.match(lower, /digest\('smartpos_daily_register:'\|\|v_date::text,'sha1'\)/);
  assert.match(lower, /auto_closed_at_next_day/);
  assert.match(lower, /auto_close_daily_register/);
  assert.match(lower, /create unique index shifts_single_open_uq/);
  assert.match(lower, /if p_opening_cash is null then raise exception 'opening_cash_required'/);
});

test('Device registration is owner protected by RLS', () => {
  assert.match(lower, /create table public\.device_sessions/);
  assert.match(lower, /operation_ref text unique/);
  assert.match(lower, /'device_sessions'/);
  assert.match(lower, /create policy owner_select on public\.%i/);
  assert.match(lower, /create policy owner_insert on public\.%i/);
  assert.match(lower, /create policy owner_update on public\.%i/);
});

test('Core transactional RPCs remain present and authenticated-only', () => {
  const rpcNames = ['create_sale','process_return','receive_customer_payment','adjust_stock','receive_goods','close_shift','pay_payable','delete_entity','record_cash_entry'];
  for (const name of rpcNames) {
    assert.match(lower, new RegExp(`create or replace function public\\.${name}\\(`), `${name} missing`);
    assert.match(lower, new RegExp(`grant execute on function public\\.${name}\\(`), `${name} grant missing`);
  }
  assert.match(lower, /revoke all on all tables in schema public from anon/);
  assert.match(lower, /grant usage on schema public to authenticated/);
});

test('Schema version identifies SMART-POS v1.0.0 contract', () => {
  assert.match(lower, /create or replace function public\.pos_schema_version\(\) returns integer language sql immutable as \$\$ select 100 \$\$/);
});
