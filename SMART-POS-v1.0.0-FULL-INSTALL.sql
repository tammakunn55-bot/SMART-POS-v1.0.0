-- SMART-POS v1.0.0 | CLEAN REWRITE | SUPABASE FULL INSTALL
-- One shop / one owner account / 2-3 registered devices.
-- Supabase is the shared server; each device keeps its own IndexedDB offline store.
-- This is a FRESH INSTALL script. It intentionally aborts if target objects already exist.
-- Do not run against a database containing shop data. No DROP/TRUNCATE statements are used.
-- Client must use the Supabase anon/publishable key. NEVER expose service_role.
-- Create one Supabase Auth user, disable public sign-ups, then bootstrap the owner in the app.

begin;
create extension if not exists pgcrypto;

-- FRESH INSTALL GUARD
-- This installer only creates a NEW Smart POS schema. It never removes or replaces objects.
-- If any target object already exists, stop and use a separately reviewed migration script.
do $$
declare
  v_name text;
begin
  foreach v_name in array ARRAY[
    'app_users','categories','products','product_categories','product_variants','device_sessions',
    'product_fractions','customers','customer_ledger','suppliers','shifts','bills',
    'bill_items','returns','return_items','inventory_movements','purchase_orders',
    'purchase_order_items','accounts_payable','cash_ledger','audit_logs','product_variants_view'
  ] loop
    if to_regclass('public.' || v_name) is not null then
      raise exception 'ติดตั้งไม่ได้: พบ public.% อยู่แล้ว สคริปต์นี้เป็น Fresh Install และจะไม่ลบหรือเขียนทับข้อมูลเดิม', v_name;
    end if;
  end loop;

  if exists (
    select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='public'
      and p.proname = any (array[
        'is_pos_owner','pos_schema_version','bootstrap_first_owner','ensure_daily_register','record_cash_entry',
        'seed_variant_stock','seed_customer_debt','create_sale','process_return',
        'receive_customer_payment','adjust_stock','receive_goods','close_shift',
        'delete_entity','pay_payable','protect_closed_shift','protect_closed_cash_ledger'
      ])
  ) then
    raise exception 'ติดตั้งไม่ได้: พบชื่อฟังก์ชันที่ SMART-POS ต้องใช้ใน schema public อยู่แล้ว กรุณาตรวจสอบและใช้ฐานข้อมูล Supabase ใหม่';
  end if;

  if to_regclass('storage.objects') is not null then
    if exists (
      select 1 from pg_policies
      where schemaname='storage' and tablename='objects'
        and policyname in (
          'smartpos_product_images_public_read','smartpos_owner_storage_read',
          'smartpos_storage_insert','smartpos_storage_update','smartpos_storage_delete'
        )
    ) then
      raise exception 'ติดตั้งไม่ได้: พบ Storage Policy ของ SMART-POS อยู่แล้ว สคริปต์นี้ไม่แก้ไขหรือลบ Policy เดิม';
    end if;
  end if;

  if to_regclass('storage.buckets') is not null and exists (
    select 1 from storage.buckets where id in ('product-images','delivery-notes')
  ) then
    raise exception 'ติดตั้งไม่ได้: พบ Storage bucket product-images หรือ delivery-notes อยู่แล้ว กรุณาตรวจสอบโปรเจกต์ก่อน';
  end if;
end $$;

-- 1. Owner account (one authenticated owner per installation)
create table public.app_users (
 id uuid primary key default gen_random_uuid(), auth_user_id uuid unique references auth.users(id) on delete cascade,
 name text not null, pin text not null, role text not null default 'OWNER' check(role='OWNER'),
 is_active boolean not null default true, created_at timestamptz not null default now(),
 updated_at timestamptz not null default now()
);

create unique index app_users_single_active_owner_uq on public.app_users((role)) where is_active=true and role='OWNER';

create or replace function public.is_pos_owner() returns boolean
language sql stable security definer set search_path=public,auth,pg_temp as $$
 select exists(select 1 from public.app_users u where u.auth_user_id=auth.uid() and u.is_active and u.role='OWNER');
$$;

create or replace function public.bootstrap_first_owner(p_name text,p_pin text)
returns jsonb language plpgsql security definer set search_path=public,auth,pg_temp as $$
declare v_id uuid;
begin
 if auth.uid() is null then raise exception 'ต้องเข้าสู่ระบบ Supabase Auth ก่อน'; end if;
 perform pg_advisory_xact_lock(hashtext('smartpos_single_owner_bootstrap'));
  if exists(select 1 from public.app_users where is_active and role='OWNER') then raise exception 'มี OWNER อยู่แล้ว'; end if;
 if coalesce(length(trim(p_name)),0)<1 or coalesce(length(trim(p_pin)),0)<20 then raise exception 'ข้อมูลเจ้าของร้านหรือ PIN hash ไม่ถูกต้อง'; end if;
 insert into public.app_users(auth_user_id,name,pin,role) values(auth.uid(),left(trim(p_name),160),p_pin,'OWNER') returning id into v_id;
 return jsonb_build_object('id',v_id,'name',trim(p_name),'role','OWNER');
end $$;

-- 2. Master data
create table public.categories(
 id uuid primary key default gen_random_uuid(),
 parent_id uuid references public.categories(id) on delete set null,
 name text not null, icon text default '📁', color text default '#4F46E5',
 display_order integer not null default 0, created_at timestamptz not null default now(),
 constraint categories_not_own_parent_chk check(parent_id is null or parent_id<>id)
);
create unique index categories_name_parent_uq on public.categories(coalesce(parent_id,'00000000-0000-0000-0000-000000000000'::uuid),lower(name));
create index categories_parent_idx on public.categories(parent_id,display_order);
create table public.products(id uuid primary key default gen_random_uuid(),sku text unique,name text not null,image_url text,min_stock_alert numeric(14,4) not null default 0,is_active boolean not null default true,created_at timestamptz not null default now(),updated_at timestamptz not null default now());
create table public.product_categories(product_id uuid not null references public.products(id) on delete cascade,category_id uuid not null references public.categories(id) on delete cascade,primary key(product_id,category_id));
create table public.product_variants(id uuid primary key default gen_random_uuid(),product_id uuid not null references public.products(id) on delete cascade,variant_name text not null default 'ปกติ',barcode text,sku text unique,price numeric(14,2) not null default 0 check(price>=0),cost_price numeric(14,4) not null default 0 check(cost_price>=0),stock_quantity numeric(18,6) not null default 0,stock_seeded boolean not null default false,is_active boolean not null default true,created_at timestamptz not null default now(),updated_at timestamptz not null default now());
create unique index product_variants_barcode_uq on public.product_variants(barcode) where barcode is not null and barcode<>'';
create index product_variants_product_idx on public.product_variants(product_id);
create table public.product_fractions(id uuid primary key default gen_random_uuid(),variant_id uuid not null references public.product_variants(id) on delete cascade,fraction_name text not null,quantity_ratio numeric(14,6) not null check(quantity_ratio>0),price numeric(14,2) not null default 0 check(price>=0),barcode text,created_at timestamptz not null default now());
create unique index product_fractions_barcode_uq on public.product_fractions(barcode) where barcode is not null and barcode<>'';
create view public.product_variants_view as select v.*,p.name as product_name,p.sku as product_sku,p.image_url,p.min_stock_alert from public.product_variants v join public.products p on p.id=v.product_id;

create table public.customers(
 id uuid primary key default gen_random_uuid(),name text not null,phone text,address text,
 credit_limit numeric(14,2) not null default 50000 check(credit_limit>=0),
 debt numeric(14,2) not null default 0 check(debt>=0), debt_seeded boolean not null default false,
 is_active boolean not null default true,created_at timestamptz not null default now(),updated_at timestamptz not null default now()
);
create table public.customer_ledger(
 id uuid primary key default gen_random_uuid(), customer_id uuid not null references public.customers(id),
 entry_type text not null check(entry_type in('OPENING','SALE_CREDIT','PAYMENT','RETURN_CREDIT','ADJUSTMENT')),
 amount numeric(14,2) not null, reference_key text unique, bill_id uuid, description text,
 created_at timestamptz not null default now(), created_by uuid references public.app_users(id)
);
create index customer_ledger_customer_time_idx on public.customer_ledger(customer_id,created_at);
create table public.suppliers(id uuid primary key default gen_random_uuid(),name text not null,phone text,address text,created_at timestamptz not null default now());

-- 3. Shifts, sales, inventory, purchasing, cash and audit
create table public.shifts(
 id uuid primary key default gen_random_uuid(), user_id uuid references public.app_users(id),
 business_date date not null default ((now() at time zone 'Asia/Bangkok')::date),
 opened_at timestamptz not null default now(), closed_at timestamptz,
 opening_cash numeric(14,2) not null default 0 check(opening_cash>=0),
 closing_cash numeric(14,2), status text not null default 'OPEN' check(status in('OPEN','CLOSED')),
 open_note text, close_note text, created_by uuid references public.app_users(id),
 constraint shifts_business_date_uq unique(business_date)
);
create table public.bills(id uuid primary key default gen_random_uuid(),bill_number text not null unique,customer_id uuid references public.customers(id) on delete set null,user_id uuid references public.app_users(id) on delete set null,shift_id uuid references public.shifts(id) on delete set null,subtotal numeric(14,2) not null default 0,discount_amount numeric(14,2) not null default 0,tax_amount numeric(14,2) not null default 0,total numeric(14,2) not null default 0,payment_method text not null default 'CASH',tax_mode text default 'NONE',status text not null default 'COMPLETED',created_at timestamptz not null default now());
create table public.bill_items(id uuid primary key default gen_random_uuid(),bill_id uuid not null references public.bills(id) on delete cascade,product_id uuid references public.products(id) on delete set null,variant_id uuid references public.product_variants(id) on delete set null,fraction_id uuid references public.product_fractions(id) on delete set null,line_no integer not null,item_name text not null,quantity numeric(14,4) not null check(quantity>0),unit_price numeric(14,2) not null check(unit_price>=0),unit_cost numeric(14,4) not null default 0,line_total numeric(14,2) not null default 0,returned_quantity numeric(14,4) not null default 0 check(returned_quantity>=0));
create index bill_items_bill_idx on public.bill_items(bill_id);
create table public.returns(id uuid primary key default gen_random_uuid(),bill_id uuid not null references public.bills(id),return_ref text unique not null,shift_id uuid references public.shifts(id),total numeric(14,2) not null default 0,created_at timestamptz not null default now());
create table public.return_items(id uuid primary key default gen_random_uuid(),return_id uuid not null references public.returns(id) on delete cascade,bill_item_id uuid not null references public.bill_items(id),variant_id uuid references public.product_variants(id),fraction_id uuid references public.product_fractions(id),quantity numeric(14,4) not null check(quantity>0),unit_price numeric(14,2) not null check(unit_price>=0));
create table public.inventory_movements(id uuid primary key default gen_random_uuid(),variant_id uuid not null references public.product_variants(id),movement_type text not null,quantity numeric(18,6) not null,stock_before numeric(18,6) not null,stock_after numeric(18,6) not null,unit_cost numeric(14,4) not null default 0,reference_id uuid,reason text,created_at timestamptz not null default now(),created_by uuid references public.app_users(id));
create table public.purchase_orders(id uuid primary key default gen_random_uuid(),client_ref text unique not null,supplier_id uuid references public.suppliers(id),doc_ref text,credit_terms integer not null default 30,status text not null default 'RECEIVED',received_at timestamptz not null default now(),total numeric(14,2) not null default 0,delivery_note_paths jsonb not null default '[]'::jsonb,created_at timestamptz not null default now());
create table public.purchase_order_items(id uuid primary key default gen_random_uuid(),purchase_order_id uuid not null references public.purchase_orders(id) on delete cascade,product_id uuid references public.products(id),variant_id uuid references public.product_variants(id),quantity numeric(14,4) not null,unit_cost numeric(14,4) not null);
create table public.accounts_payable(id uuid primary key default gen_random_uuid(),supplier_id uuid references public.suppliers(id),purchase_order_id uuid references public.purchase_orders(id),doc_ref text,amount numeric(14,2) not null,credit_terms integer,status text not null default 'UNPAID',created_at timestamptz not null default now(),paid_at timestamptz);
create table public.cash_ledger(id uuid primary key default gen_random_uuid(),shift_id uuid references public.shifts(id),type text not null,income numeric(14,2) not null default 0,expense numeric(14,2) not null default 0,description text,ref_id uuid,operation_ref text unique,created_at timestamptz not null default now(),constraint cash_ledger_nonnegative_chk check(income>=0 and expense>=0),constraint cash_ledger_single_side_chk check(income=0 or expense=0));
create table public.audit_logs(id uuid primary key default gen_random_uuid(),occurred_at timestamptz not null default now(),actor_app_user_id uuid references public.app_users(id) on delete set null,actor_name text,actor_role text,action text not null,entity text,entity_id uuid,detail text,meta jsonb not null default '{}'::jsonb,device_id text);
create table public.device_sessions(
 device_id text primary key check(length(trim(device_id)) between 8 and 128),
 device_name text not null default 'อุปกรณ์', app_version text not null default 'SMART-POS v1.0.0',
 first_seen_at timestamptz not null default now(), last_seen_at timestamptz not null default now(),
 last_sync_at timestamptz, is_active boolean not null default true,
 created_by uuid references public.app_users(id) on delete set null
);
create index device_sessions_last_seen_idx on public.device_sessions(last_seen_at desc);

create index bills_created_at_idx on public.bills(created_at);
create index bills_shift_idx on public.bills(shift_id);
create index bills_customer_idx on public.bills(customer_id);
create index cash_ledger_shift_idx on public.cash_ledger(shift_id);
create index inventory_movements_variant_time_idx on public.inventory_movements(variant_id,created_at);
create index customer_ledger_bill_idx on public.customer_ledger(bill_id);
create index accounts_payable_status_idx on public.accounts_payable(status,supplier_id);
create index shifts_status_idx on public.shifts(status);
create index bill_items_variant_idx on public.bill_items(variant_id);
create index returns_bill_idx on public.returns(bill_id);
create index return_items_return_idx on public.return_items(return_id);
create index return_items_bill_item_idx on public.return_items(bill_item_id);
create index inventory_movements_reference_idx on public.inventory_movements(reference_id) where reference_id is not null;
create index product_fractions_variant_idx on public.product_fractions(variant_id);
create index product_categories_category_idx on public.product_categories(category_id);
create index purchase_order_items_po_idx on public.purchase_order_items(purchase_order_id);
create index accounts_payable_po_idx on public.accounts_payable(purchase_order_id);
create index audit_logs_time_idx on public.audit_logs(occurred_at desc);

alter table public.bills add constraint bills_payment_method_chk check(payment_method in('CASH','TRANSFER','CREDIT'));
alter table public.bills add constraint bills_status_chk check(status in('COMPLETED','REFUNDED'));
alter table public.accounts_payable add constraint accounts_payable_status_chk check(status in('UNPAID','PAID'));
alter table public.accounts_payable add constraint accounts_payable_amount_chk check(amount>=0);

-- those writes simply become no-ops once the shift is CLOSED (no error, so the sync does not fail).
create or replace function public.protect_closed_shift() returns trigger language plpgsql as $$
begin
 if old.status='CLOSED' then return old; end if;
 return new;
end $$;
create trigger shifts_protect_closed before update on public.shifts for each row execute function public.protect_closed_shift();
create or replace function public.protect_closed_cash_ledger() returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
declare v_status text;
begin
 select status into v_status from public.shifts where id=old.shift_id;
 if v_status='CLOSED' then
  if tg_op='DELETE' then return null; end if;
  return old;
 end if;
 if tg_op='DELETE' then return old; end if;
 return new;
end $$;
create trigger cash_ledger_protect_closed before update or delete on public.cash_ledger for each row execute function public.protect_closed_cash_ledger();
create unique index shifts_single_open_uq on public.shifts((status)) where status='OPEN';

-- 4. RPCs. Transactional writes validate the signed-in owner and execute atomically.
create or replace function public.pos_schema_version() returns integer language sql immutable as $$ select 100 $$;

-- A single Bangkok business-day register is shared by all devices. The advisory lock
-- makes the first-open flow idempotent even when 2-3 devices start simultaneously.
create or replace function public.ensure_daily_register(p_opening_cash numeric,p_device_id text)
returns jsonb language plpgsql security definer set search_path=public,auth,pg_temp as $$
declare v_date date := (now() at time zone 'Asia/Bangkok')::date; v_shift public.shifts%rowtype; v_prev public.shifts%rowtype; v_actor uuid; v_created boolean := false; v_hash text; v_shift_id uuid; v_expected numeric(14,2);
begin
 if not public.is_pos_owner() then raise exception 'ไม่มีสิทธิ์'; end if;
 if p_opening_cash is not null and p_opening_cash<0 then raise exception 'เงินทอนเริ่มต้นต้องเป็นศูนย์หรือมากกว่า'; end if;
 if coalesce(length(trim(p_device_id)),0)<8 or length(trim(p_device_id))>128 then raise exception 'รหัสอุปกรณ์ไม่ถูกต้อง'; end if;
 select id into v_actor from public.app_users where auth_user_id=auth.uid() and is_active and role='OWNER';
 if v_actor is null then raise exception 'ไม่พบบัญชีเจ้าของร้านที่ใช้งานได้'; end if;
 perform pg_advisory_xact_lock(hashtext('smartpos_daily_register:'||v_date::text));
 v_hash := encode(digest('SMARTPOS_DAILY_REGISTER:'||v_date::text,'sha1'),'hex');
 v_shift_id := (substr(v_hash,1,8)||'-'||substr(v_hash,9,4)||'-5'||substr(v_hash,14,3)||'-8'||substr(v_hash,18,3)||'-'||substr(v_hash,21,12))::uuid;
 -- If the shop did not close yesterday, close its register automatically and preserve the final cash summary.
 for v_prev in select * from public.shifts where status='OPEN' and business_date<v_date order by business_date for update loop
  select v_prev.opening_cash + coalesce(sum(income-expense),0) into v_expected from public.cash_ledger where shift_id=v_prev.id;
  update public.shifts set status='CLOSED',closing_cash=v_expected,closed_at=now(),close_note='AUTO_CLOSED_AT_NEXT_DAY' where id=v_prev.id;
  insert into public.audit_logs(actor_app_user_id,actor_name,actor_role,action,entity,entity_id,detail,device_id)
  values(v_actor,'OWNER','OWNER','AUTO_CLOSE_DAILY_REGISTER','shifts',v_prev.id,'business_date='||v_prev.business_date||' closing_cash='||v_expected,trim(p_device_id));
 end loop;
 insert into public.device_sessions(device_id,device_name,app_version,last_seen_at,created_by)
 values(trim(p_device_id),'อุปกรณ์','SMART-POS v1.0.0',now(),v_actor)
 on conflict(device_id) do update set last_seen_at=excluded.last_seen_at,is_active=true;
 select * into v_shift from public.shifts where business_date=v_date for update;
 if not found then
  if p_opening_cash is null then raise exception 'OPENING_CASH_REQUIRED'; end if;
  insert into public.shifts(id,user_id,business_date,opening_cash,status,open_note,created_by)
  values(v_shift_id,v_actor,v_date,p_opening_cash,'OPEN','Daily Register',v_actor) returning * into v_shift;
  v_created := true;
  insert into public.audit_logs(actor_app_user_id,actor_name,actor_role,action,entity,entity_id,detail,device_id)
  values(v_actor,'OWNER','OWNER','OPEN_DAILY_REGISTER','shifts',v_shift.id,'business_date='||v_date||' opening_cash='||p_opening_cash,trim(p_device_id));
 end if;
 return jsonb_build_object('shift_id',v_shift.id,'business_date',v_shift.business_date,'status',v_shift.status,
  'opening_cash',v_shift.opening_cash,'opened_at',v_shift.opened_at,'closed_at',v_shift.closed_at,
  'created_now',v_created);
end $$;

create or replace function public.seed_variant_stock(p_items jsonb) returns integer language plpgsql security definer set search_path=public,pg_temp as $$
declare x jsonb; n integer:=0; v_id uuid; v_stock numeric;
begin if not public.is_pos_owner() then raise exception 'ไม่มีสิทธิ์'; end if;
 for x in select * from jsonb_array_elements(coalesce(p_items,'[]'::jsonb)) loop v_id:=(x->>'variant_id')::uuid; v_stock:=greatest(0,coalesce((x->>'stock')::numeric,0)); update public.product_variants set stock_quantity=v_stock,stock_seeded=true where id=v_id and stock_seeded=false; if found then n:=n+1; insert into public.inventory_movements(variant_id,movement_type,quantity,stock_before,stock_after,reason) values(v_id,'OPENING',v_stock,0,v_stock,'Initial stock seed'); end if; end loop; return n; end $$;

create or replace function public.seed_customer_debt(p_items jsonb) returns integer
language plpgsql security definer set search_path=public,pg_temp as $$
declare x jsonb; n integer:=0; cid uuid; amount numeric; 
begin
 if not public.is_pos_owner() then raise exception 'ไม่มีสิทธิ์'; end if;
 for x in select * from jsonb_array_elements(coalesce(p_items,'[]'::jsonb)) loop
  cid:=(x->>'customer_id')::uuid; amount:=greatest(0,coalesce((x->>'debt')::numeric,0));
  update public.customers set debt=amount,debt_seeded=true,updated_at=now()
   where id=cid and debt_seeded=false;
  if found then
   insert into public.customer_ledger(customer_id,entry_type,amount,reference_key,description)
   values(cid,'OPENING',amount,'OPENING:'||cid::text,'ยอดหนี้ตั้งต้น');
   n:=n+1;
  end if;
 end loop;
 return n;
end $$;

create or replace function public.record_cash_entry(
 p_shift_id uuid,p_type text,p_income numeric,p_expense numeric,p_description text,p_op_ref text
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_entry public.cash_ledger%rowtype; v_actor uuid;
begin
 if not public.is_pos_owner() then raise exception 'ไม่มีสิทธิ์'; end if;
 if coalesce(trim(p_op_ref),'')='' then raise exception 'รหัสอ้างอิงรายการเงินสดไม่ถูกต้อง'; end if;
 if coalesce(p_income,0)<0 or coalesce(p_expense,0)<0 or (coalesce(p_income,0)=0 and coalesce(p_expense,0)=0) or (coalesce(p_income,0)>0 and coalesce(p_expense,0)>0) then raise exception 'จำนวนรายรับ/รายจ่ายไม่ถูกต้อง'; end if;
 select * into v_entry from public.cash_ledger where operation_ref=p_op_ref;
 if found then return jsonb_build_object('entry_id',v_entry.id,'duplicate',true); end if;
 perform 1 from public.shifts where id=p_shift_id and status='OPEN' for share;
 if not found then raise exception 'ทะเบียนเงินสดวันนี้ไม่ได้เปิดอยู่'; end if;
 select id into v_actor from public.app_users where auth_user_id=auth.uid() and is_active;
 insert into public.cash_ledger(shift_id,type,income,expense,description,operation_ref)
 values(p_shift_id,upper(coalesce(p_type,'OTHER')),coalesce(p_income,0),coalesce(p_expense,0),left(coalesce(p_description,''),500),p_op_ref) on conflict(operation_ref) do nothing returning * into v_entry;
 if not found then select * into v_entry from public.cash_ledger where operation_ref=p_op_ref; return jsonb_build_object('entry_id',v_entry.id,'duplicate',true); end if;
 insert into public.audit_logs(actor_app_user_id,actor_name,actor_role,action,entity,entity_id,detail)
 values(v_actor,'OWNER','OWNER','CASH_ENTRY','cash_ledger',v_entry.id,'type='||v_entry.type||' income='||v_entry.income||' expense='||v_entry.expense);
 return jsonb_build_object('entry_id',v_entry.id,'income',v_entry.income,'expense',v_entry.expense);
end $$;

create or replace function public.create_sale(
 p_bill_number text,p_customer_id uuid,p_user_id uuid,p_shift_id uuid,
 p_discount_amount numeric,p_tax_amount numeric,p_payment_method text,p_items jsonb,
 p_allow_negative boolean,p_tax_mode text,p_expected_total numeric
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare
 x jsonb; b_id uuid; v_id uuid; f_id uuid; q numeric; ratio numeric; deduct numeric;
 price numeric; cost numeric; before_stock numeric; sub numeric:=0; total numeric:=0; line numeric;
 method text:=upper(coalesce(p_payment_method,'CASH')); v_customer_debt numeric; v_credit_limit numeric;
 bi_id uuid; bill_item_ids jsonb:='[]'::jsonb; idx integer; stock_need jsonb:='{}'::jsonb; need_key text; need_qty numeric;
 v_actor uuid; base_cost numeric; v_old_total numeric;
begin
 if not public.is_pos_owner() then raise exception 'ไม่มีสิทธิ์'; end if;
 if coalesce(trim(p_bill_number),'')='' then raise exception 'เลขที่บิลไม่ถูกต้อง'; end if;
 select bb.id,bb.total into b_id,v_old_total from public.bills bb where bb.bill_number=p_bill_number;   -- qualified: 'total' is also a local variable
 if b_id is not null then
  if p_expected_total is not null and abs(v_old_total-p_expected_total)>0.02 then raise exception 'เลขที่บิล % ซ้ำกับบิลอื่นที่มียอดไม่ตรงกัน กรุณาตรวจสอบก่อนซิงค์ใหม่',p_bill_number; end if;
  select coalesce(jsonb_agg(jsonb_build_object('id',bi.id,'index',bi.line_no-1) order by bi.line_no),'[]'::jsonb) into bill_item_ids from public.bill_items bi where bi.bill_id=b_id;
  return jsonb_build_object('bill_id',b_id,'bill_items',bill_item_ids,'duplicate',true);
 end if;
 if jsonb_typeof(coalesce(p_items,'[]'::jsonb))<>'array' or jsonb_array_length(coalesce(p_items,'[]'::jsonb))=0 then raise exception 'ไม่มีรายการสินค้า'; end if;
 if p_shift_id is null then raise exception 'ไม่พบทะเบียนเงินสดประจำวัน กรุณาเปิดโปรแกรมและบันทึกเงินทอนเริ่มต้นก่อน'; end if;
 select u.id into v_actor from public.app_users u where u.auth_user_id=auth.uid() and u.is_active;
 perform 1 from public.shifts where id=p_shift_id and status='OPEN' for share; if not found then raise exception 'กะขายไม่เปิดอยู่'; end if;
 if method='CREDIT' then
  if p_customer_id is null then raise exception 'ขายเชื่อต้องเลือกลูกค้า'; end if;
  select c.debt,c.credit_limit into v_customer_debt,v_credit_limit from public.customers c where c.id=p_customer_id and c.is_active for update;
  if not found then raise exception 'ไม่พบลูกค้าหรือบัญชีลูกค้าถูกปิด'; end if;
 end if;
 perform 1 from public.product_variants where id in (select nullif(e->>'variant_id','')::uuid from jsonb_array_elements(p_items) e) order by id for update;
 for x in select value from jsonb_array_elements(p_items) loop
  q:=coalesce((x->>'quantity')::numeric,0); price:=coalesce((x->>'unit_price')::numeric,0);
  f_id:=nullif(x->>'fraction_id','')::uuid; v_id:=nullif(x->>'variant_id','')::uuid;
  if q<=0 or price<0 then raise exception 'จำนวนหรือราคาไม่ถูกต้อง'; end if;
  if v_id is not null then
   select stock_quantity,cost_price into before_stock,cost from public.product_variants
    where id=v_id and is_active and exists(select 1 from public.products pp where pp.id=product_variants.product_id and pp.is_active) for update;
   if not found then raise exception 'ไม่พบรุ่นสินค้า หรือรุ่น/สินค้าถูกปิดใช้งาน'; end if;
  end if;
  ratio:=1;
  if f_id is not null then
   select quantity_ratio into ratio from public.product_fractions where id=f_id and variant_id=v_id;
   if not found then raise exception 'ไม่พบหน่วยย่อย'; end if;
  end if;
  deduct:=case when f_id is null then q else q/ratio end;
  if v_id is not null then
   need_key:=v_id::text;
   stock_need:=jsonb_set(stock_need,array[need_key],to_jsonb(coalesce((stock_need->>need_key)::numeric,0)+deduct),true);
  end if;
  sub:=sub+round(q*price,2);
 end loop;
 for need_key,need_qty in select key,value::text::numeric from jsonb_each(stock_need) loop
  select stock_quantity into before_stock from public.product_variants where id=need_key::uuid for update;
  if not found then raise exception 'ไม่พบรุ่นสินค้า'; end if;
  if not p_allow_negative and before_stock<need_qty then raise exception 'สต็อกไม่เพียงพอ (รุ่น %)',need_key; end if;
 end loop;
 if coalesce(p_discount_amount,0)<0 or coalesce(p_tax_amount,0)<0 then raise exception 'ส่วนลดหรือภาษีไม่ถูกต้อง'; end if;
 total:=greatest(0,round(sub-coalesce(p_discount_amount,0)+coalesce(p_tax_amount,0),2));
 if abs(total-coalesce(p_expected_total,total))>0.02 then raise exception 'ยอดรวมไม่ตรงกับเครื่องขาย กรุณาซิงค์ใหม่'; end if;
 if method='CREDIT' and round(v_customer_debt+total,2)>v_credit_limit then raise exception 'วงเงินเครดิตไม่เพียงพอ: ยอดหนี้หลังขายจะเกินวงเงิน'; end if;
 insert into public.bills(bill_number,customer_id,user_id,shift_id,subtotal,discount_amount,tax_amount,total,payment_method,tax_mode)
 values(p_bill_number,p_customer_id,v_actor,p_shift_id,sub,coalesce(p_discount_amount,0),coalesce(p_tax_amount,0),total,method,coalesce(p_tax_mode,'NONE'))
 returning id into b_id;
 idx:=0;
 for x in select value from jsonb_array_elements(p_items) loop
  idx:=idx+1; q:=(x->>'quantity')::numeric; price:=(x->>'unit_price')::numeric;
  v_id:=nullif(x->>'variant_id','')::uuid; f_id:=nullif(x->>'fraction_id','')::uuid;
  cost:=0; ratio:=1;
  if v_id is not null then select cost_price into cost from public.product_variants where id=v_id; end if;
  if f_id is not null then select quantity_ratio into ratio from public.product_fractions where id=f_id; end if;
  base_cost:=cost;   -- cost per whole stock unit (used for the stock movement)
  if f_id is not null and coalesce(ratio,0)>0 then cost:=round(cost/ratio,4); end if;
  line:=round(q*price,2);
  insert into public.bill_items(bill_id,product_id,variant_id,fraction_id,line_no,item_name,quantity,unit_price,unit_cost,line_total)
  values(b_id,nullif(x->>'product_id','')::uuid,v_id,f_id,idx,coalesce(x->>'item_name','สินค้า'),q,price,cost,line)
  returning id into bi_id;
  bill_item_ids:=bill_item_ids||jsonb_build_array(jsonb_build_object('id',bi_id,'index',idx-1));
  if v_id is not null then
   select stock_quantity into before_stock from public.product_variants where id=v_id for update;
   deduct:=case when f_id is null then q else q/ratio end;
   update public.product_variants set stock_quantity=stock_quantity-deduct,updated_at=now() where id=v_id;
   insert into public.inventory_movements(variant_id,movement_type,quantity,stock_before,stock_after,unit_cost,reference_id,reason)
   values(v_id,'SALE',-deduct,before_stock,before_stock-deduct,base_cost,b_id,'ขายสินค้า');
  end if;
 end loop;
 if method='CREDIT' then
  update public.customers set debt=debt+total,debt_seeded=true,updated_at=now() where id=p_customer_id;
  insert into public.customer_ledger(customer_id,entry_type,amount,reference_key,bill_id,description)
  values(p_customer_id,'SALE_CREDIT',total,'SALE:'||b_id::text,b_id,'ขายเชื่อเลขที่ '||p_bill_number);
 end if;
 if p_shift_id is not null and method<>'CREDIT' then
  insert into public.cash_ledger(shift_id,type,income,description,ref_id)
  values(p_shift_id,'SALE',case when method='CASH' then total else 0 end,'รับชำระบิล '||p_bill_number,b_id);
 end if;
 return jsonb_build_object('bill_id',b_id,'bill_items',bill_item_ids,'total',total);
end $$;

create or replace function public.process_return(
 p_bill_id uuid,p_items jsonb,p_full_return boolean,p_return_ref text,p_shift_id uuid
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare
 x jsonb; r_id uuid; v_id uuid; f_id uuid; bi_id uuid; q numeric; ratio numeric;
 before_stock numeric; v_return_total numeric:=0; v_remaining numeric; v_ratio numeric; v_eff numeric; v_all_returned boolean;
 b_item public.bill_items%rowtype;
 bill_row public.bills%rowtype; customer_balance numeric; v_debt_part numeric; v_cash_part numeric;
begin
 if not public.is_pos_owner() then raise exception 'ไม่มีสิทธิ์'; end if;
 select * into bill_row from public.bills where id=p_bill_id for update;
 if not found then raise exception 'ไม่พบบิลต้นทาง'; end if;
 if coalesce(trim(p_return_ref),'')='' then raise exception 'เลขที่ใบคืนไม่ถูกต้อง'; end if;
 if exists(select 1 from public.returns where return_ref=p_return_ref) then
  select id into r_id from public.returns where return_ref=p_return_ref;
  return jsonb_build_object('return_id',r_id,'duplicate',true);
 end if;
 if jsonb_typeof(coalesce(p_items,'[]'::jsonb))<>'array' or jsonb_array_length(coalesce(p_items,'[]'::jsonb))=0 then raise exception 'ไม่มีรายการคืน'; end if;
 if bill_row.payment_method='CASH' and p_shift_id is null then raise exception 'ไม่พบทะเบียนเงินสดประจำวัน'; end if;
 if p_shift_id is not null then perform 1 from public.shifts where id=p_shift_id and status='OPEN' for share; if not found then raise exception 'กะขายไม่เปิดอยู่'; end if; end if;
 perform 1 from public.product_variants where id in (select nullif(e->>'variant_id','')::uuid from jsonb_array_elements(p_items) e) order by id for update;
 -- push the cumulative refund over the bill total (and a modified client cannot choose its own refund price).
 v_ratio:=case when bill_row.subtotal>0 and bill_row.total<bill_row.subtotal then bill_row.total/bill_row.subtotal else 1 end;
 insert into public.returns(bill_id,return_ref,shift_id) values(p_bill_id,p_return_ref,p_shift_id) returning id into r_id;
 for x in select value from jsonb_array_elements(p_items) loop
  bi_id:=nullif(x->>'bill_item_id','')::uuid;
  v_id:=nullif(x->>'variant_id','')::uuid; f_id:=nullif(x->>'fraction_id','')::uuid;
  q:=coalesce((x->>'quantity')::numeric,0);
  if q<=0 then raise exception 'จำนวนคืนไม่ถูกต้อง'; end if;
  if bi_id is not null then
   select * into b_item from public.bill_items where id=bi_id and bill_id=p_bill_id for update;
  else
   select * into b_item from public.bill_items where bill_id=p_bill_id and variant_id is not distinct from v_id and fraction_id is not distinct from f_id
    and returned_quantity<quantity order by id limit 1 for update;
   if (select count(*) from public.bill_items where bill_id=p_bill_id and variant_id is not distinct from v_id and fraction_id is not distinct from f_id and returned_quantity<quantity)>1
    then raise exception 'รายการคืนกำกวม กรุณาอัปเดตโปรแกรมเพื่อส่ง bill_item_id'; end if;
  end if;
  if not found or b_item.id is null then raise exception 'ไม่พบรายการสินค้าต้นทางในบิล'; end if;
  if b_item.returned_quantity+q>b_item.quantity then raise exception 'จำนวนคืนเกินจำนวนที่ขาย'; end if;
  if b_item.variant_id is distinct from v_id or b_item.fraction_id is distinct from f_id then raise exception 'รุ่นสินค้าหรือหน่วยย่อยไม่ตรงกับบิลต้นทาง'; end if;
  v_eff:=b_item.unit_price*v_ratio;
  ratio:=1;
  if f_id is not null then select quantity_ratio into ratio from public.product_fractions where id=f_id and variant_id=v_id; if not found then raise exception 'ไม่พบอัตราหน่วยย่อย'; end if; end if;
  if v_id is not null then
   select stock_quantity into before_stock from public.product_variants where id=v_id for update;
   update public.product_variants set stock_quantity=stock_quantity+(case when f_id is null then q else q/ratio end),updated_at=now() where id=v_id;
   insert into public.inventory_movements(variant_id,movement_type,quantity,stock_before,stock_after,unit_cost,reference_id,reason)
   values(v_id,'RETURN',case when f_id is null then q else q/ratio end,before_stock,before_stock+(case when f_id is null then q else q/ratio end),round(b_item.unit_cost*ratio,4),r_id,'คืนสินค้า');
  end if;
  update public.bill_items set returned_quantity=returned_quantity+q where id=b_item.id;
  insert into public.return_items(return_id,bill_item_id,variant_id,fraction_id,quantity,unit_price)
  values(r_id,b_item.id,v_id,f_id,q,round(v_eff,2));
  v_return_total:=v_return_total+q*v_eff;
 end loop;
 v_all_returned:=not exists(select 1 from public.bill_items where bill_id=p_bill_id and returned_quantity<quantity);
 if p_full_return and not v_all_returned then
  raise exception 'เลือกคืนไม่ครบทุกจำนวน แต่ระบุว่าเป็นการคืนเต็มบิล';
 end if;
 v_return_total:=round(v_return_total,2);
 v_remaining:=round(bill_row.total-coalesce((select sum(rr.total) from public.returns rr where rr.bill_id=p_bill_id and rr.id<>r_id),0),2);
 if v_return_total>v_remaining+0.02 then raise exception 'ยอดคืนสะสมเกินยอดสุทธิของบิล'; end if;
 if v_return_total>v_remaining then v_return_total:=v_remaining; end if;
 -- the return that completes the bill refunds exactly what is left (absorbs up to 5 satang of rounding)
 if v_all_returned and abs(v_return_total-v_remaining)<=0.05 then v_return_total:=v_remaining; end if;
 update public.returns set total=v_return_total where id=r_id;
 if bill_row.payment_method='CREDIT' and bill_row.customer_id is not null then
  select debt into customer_balance from public.customers where id=bill_row.customer_id for update;
  if not found then raise exception 'ไม่พบบัญชีลูกหนี้ของบิล'; end if;
  v_debt_part:=round(least(customer_balance,v_return_total),2);
  v_cash_part:=round(v_return_total-v_debt_part,2);
  if v_cash_part>0.005 and p_shift_id is null then raise exception 'ลูกค้าชำระหนี้บิลนี้แล้ว ต้องคืนเงินสดส่วนที่เหลือ กรุณาเปิดกะขายก่อน'; end if;
  if v_debt_part>0 then
   update public.customers set debt=greatest(0,debt-v_debt_part),updated_at=now() where id=bill_row.customer_id;
   insert into public.customer_ledger(customer_id,entry_type,amount,reference_key,bill_id,description)
   values(bill_row.customer_id,'RETURN_CREDIT',-v_debt_part,'RETURN:'||r_id::text,p_bill_id,'ลดหนี้จากการคืนสินค้า');
  end if;
  if v_cash_part>0.005 then
   insert into public.cash_ledger(shift_id,type,expense,description,ref_id)
   values(p_shift_id,'REFUND',v_cash_part,'คืนเงินสดส่วนที่ชำระหนี้แล้ว',r_id);
  end if;
 elsif p_shift_id is not null and bill_row.payment_method='CASH' then
  insert into public.cash_ledger(shift_id,type,expense,description,ref_id)
  values(p_shift_id,'REFUND',v_return_total,'คืนเงินสดอ้างอิงบิล',r_id);
 end if;
 if p_full_return or v_all_returned then update public.bills set status='REFUNDED' where id=p_bill_id; end if;
 insert into public.audit_logs(actor_app_user_id,actor_name,actor_role,action,entity,entity_id,detail)
 values((select u.id from public.app_users u where u.auth_user_id=auth.uid()),'OWNER','OWNER','RETURN','bills',p_bill_id,'ref='||p_return_ref||' total='||v_return_total);
 return jsonb_build_object('return_id',r_id,'total',v_return_total,'fully_returned',v_all_returned);
end $$;

create or replace function public.receive_customer_payment(
 p_customer_id uuid,p_amount numeric,p_shift_id uuid,p_op_ref text,p_payment_method text,p_reference text
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_id uuid; current_debt numeric; method text:=upper(coalesce(p_payment_method,'CASH'));
begin
 if not public.is_pos_owner() then raise exception 'ไม่มีสิทธิ์'; end if;
 if p_amount is null or p_amount<=0 then raise exception 'ยอดรับชำระต้องมากกว่า 0'; end if;
 if method='CASH' and p_shift_id is null then raise exception 'ไม่พบทะเบียนเงินสดประจำวัน'; end if;
 if p_shift_id is not null then perform 1 from public.shifts where id=p_shift_id and status='OPEN' for share; if not found then raise exception 'กะขายไม่เปิดอยู่'; end if; end if;
 if coalesce(trim(p_op_ref),'')='' then raise exception 'รหัสอ้างอิงรับชำระไม่ถูกต้อง'; end if;
 if exists(select 1 from public.customer_ledger where reference_key='PAYMENT:'||p_op_ref) then
  return jsonb_build_object('duplicate',true);
 end if;
 select debt into current_debt from public.customers where id=p_customer_id for update;
 if not found then raise exception 'ไม่พบลูกค้า'; end if;
 if p_amount>current_debt+0.01 then raise exception 'ยอดรับชำระเกินยอดหนี้คงเหลือ'; end if;
 update public.customers set debt=greatest(0,debt-p_amount),debt_seeded=true,updated_at=now() where id=p_customer_id;
 insert into public.customer_ledger(customer_id,entry_type,amount,reference_key,description)
 values(p_customer_id,'PAYMENT',-round(p_amount,2),'PAYMENT:'||p_op_ref,coalesce(p_reference,'รับชำระหนี้'));
 if p_shift_id is not null then
  perform 1 from public.shifts where id=p_shift_id and status='OPEN' for share; if not found then raise exception 'กะขายไม่เปิดอยู่'; end if;
  insert into public.cash_ledger(shift_id,type,income,description,ref_id,operation_ref)
  values(p_shift_id,'AR_PAYMENT',case when method='CASH' then p_amount else 0 end,'รับชำระหนี้: '||coalesce(p_reference,p_op_ref),p_customer_id,p_op_ref)
  returning id into v_id;
 end if;
 return jsonb_build_object('ledger_id',v_id,'remaining_debt',(select debt from public.customers where id=p_customer_id));
end $$;

create or replace function public.adjust_stock(p_variant_id uuid,p_mode text,p_value numeric,p_reason text,p_op_ref text) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare old_qty numeric; new_qty numeric;
begin if not public.is_pos_owner() then raise exception 'ไม่มีสิทธิ์'; end if;
 if upper(coalesce(p_mode,'')) not in ('SET','ADD') then raise exception 'โหมดปรับสต็อกไม่ถูกต้อง (ต้องเป็น SET หรือ ADD)'; end if;
 if p_value is null then raise exception 'ไม่ได้ระบุจำนวนสต็อก'; end if;
 if upper(p_mode)='SET' and p_value<0 then raise exception 'ยอดสต็อกที่ตั้งต้องไม่ติดลบ'; end if;
 if coalesce(trim(p_op_ref),'')='' then raise exception 'รหัสอ้างอิงการปรับสต็อกไม่ถูกต้อง'; end if;
 if exists(select 1 from public.inventory_movements where reference_id=md5(p_op_ref)::uuid and movement_type='ADJUST') then return jsonb_build_object('duplicate',true); end if;
 select stock_quantity into old_qty from public.product_variants where id=p_variant_id for update; if not found then raise exception 'ไม่พบสินค้า'; end if;
 new_qty:=case when upper(p_mode)='SET' then p_value else old_qty+p_value end; if new_qty<0 then raise exception 'การปรับครั้งนี้ทำให้สต็อกติดลบ (คงเหลือเดิม %)',old_qty; end if;
 update public.product_variants set stock_quantity=new_qty,stock_seeded=true,updated_at=now() where id=p_variant_id;
 insert into public.inventory_movements(variant_id,movement_type,quantity,stock_before,stock_after,reference_id,reason) values(p_variant_id,'ADJUST',new_qty-old_qty,old_qty,new_qty,md5(p_op_ref)::uuid,p_reason);
 return jsonb_build_object('stock_quantity',new_qty);
end $$;

create or replace function public.receive_goods(p_client_ref text,p_supplier_id uuid,p_doc_ref text,p_terms integer,p_received_at timestamptz,p_items jsonb,p_delivery_note_paths jsonb default '[]'::jsonb) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare po uuid; x jsonb; v_id uuid; q numeric; c numeric; old_qty numeric; new_total numeric:=0; pid uuid;
begin if not public.is_pos_owner() then raise exception 'ไม่มีสิทธิ์'; end if;
 if coalesce(trim(p_client_ref),'')='' then raise exception 'รหัสอ้างอิงรับสินค้าไม่ถูกต้อง'; end if;
 if jsonb_typeof(coalesce(p_items,'[]'::jsonb))<>'array' or jsonb_array_length(coalesce(p_items,'[]'::jsonb))=0 then raise exception 'ไม่มีรายการรับสินค้า'; end if;
 perform 1 from public.product_variants where id in (select nullif(e->>'variant_id','')::uuid from jsonb_array_elements(p_items) e) order by id for update;
 if exists(select 1 from public.purchase_orders where client_ref=p_client_ref) then select id into po from public.purchase_orders where client_ref=p_client_ref; return jsonb_build_object('po_id',po,'duplicate',true); end if;
 insert into public.purchase_orders(client_ref,supplier_id,doc_ref,credit_terms,received_at,delivery_note_paths) values(p_client_ref,p_supplier_id,p_doc_ref,coalesce(p_terms,30),coalesce(p_received_at,now()),coalesce(p_delivery_note_paths,'[]'::jsonb)) returning id into po;
 for x in select * from jsonb_array_elements(coalesce(p_items,'[]'::jsonb)) loop
  v_id:=nullif(x->>'variant_id','')::uuid; pid:=nullif(x->>'product_id','')::uuid; q:=coalesce((x->>'quantity')::numeric,0); c:=coalesce((x->>'unit_cost')::numeric,0);
  if q<=0 or c<0 then raise exception 'จำนวนหรือทุนรับเข้าไม่ถูกต้อง'; end if;
  if v_id is null then raise exception 'รายการรับเข้าต้องระบุรุ่นสินค้า'; end if;
  select stock_quantity into old_qty from public.product_variants where id=v_id and product_id=pid for update;
  if not found then raise exception 'ไม่พบรุ่นสินค้าหรือรุ่นไม่ตรงกับสินค้า'; end if;
  update public.product_variants set stock_quantity=stock_quantity+q,
   cost_price=round(((greatest(stock_quantity,0)*cost_price)+(q*c))/(greatest(stock_quantity,0)+q),4),
   stock_seeded=true,updated_at=now() where id=v_id; insert into public.inventory_movements(variant_id,movement_type,quantity,stock_before,stock_after,unit_cost,reference_id,reason) values(v_id,'PURCHASE',q,old_qty,old_qty+q,c,po,'รับสินค้าเข้า');
  insert into public.purchase_order_items(purchase_order_id,product_id,variant_id,quantity,unit_cost) values(po,pid,v_id,q,c); new_total:=new_total+q*c;
 end loop;
 update public.purchase_orders set total=round(new_total,2) where id=po;
 if coalesce(p_terms,0)>0 and new_total>0 then insert into public.accounts_payable(supplier_id,purchase_order_id,doc_ref,amount,credit_terms) values(p_supplier_id,po,p_doc_ref,new_total,p_terms); end if;
 return jsonb_build_object('po_id',po,'total',round(new_total,2));
end $$;

create or replace function public.close_shift(p_shift_id uuid,p_actual_cash numeric,p_close_note text) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare expected numeric; sid uuid; v_closed_cash numeric; v_open numeric;
begin if not public.is_pos_owner() then raise exception 'ไม่มีสิทธิ์'; end if;
 if p_actual_cash is null or p_actual_cash<0 then raise exception 'กรุณาระบุยอดเงินสดที่นับได้จริง (ต้องไม่ติดลบ)'; end if;
 -- Before, the sum and the lock were one statement, so a sale committed while waiting for the lock was missing from expected cash.
 select s.opening_cash into v_open from public.shifts s where s.id=p_shift_id and s.status='OPEN' for update;
 if not found then
  select s.id,s.closing_cash into sid,v_closed_cash from public.shifts s where s.id=p_shift_id and s.status='CLOSED';
  if sid is not null then
   select s.opening_cash+coalesce((select sum(l.income-l.expense) from public.cash_ledger l where l.shift_id=s.id),0)
    into expected from public.shifts s where s.id=p_shift_id;
   return jsonb_build_object('shift_id',sid,'expected_cash',expected,'actual_cash',v_closed_cash,'already_closed',true);
  end if;
  raise exception 'ไม่พบกะที่เปิดอยู่';
 end if;
 expected:=v_open+coalesce((select sum(l.income-l.expense) from public.cash_ledger l where l.shift_id=p_shift_id),0);
 update public.shifts set status='CLOSED',closed_at=now(),closing_cash=p_actual_cash,close_note=p_close_note where id=p_shift_id returning id into sid;
 insert into public.audit_logs(actor_app_user_id,actor_name,actor_role,action,entity,entity_id,detail)
 values((select u.id from public.app_users u where u.auth_user_id=auth.uid()),'OWNER','OWNER','CLOSE_SHIFT','shifts',sid,'expected='||expected||' actual='||p_actual_cash||' diff='||(p_actual_cash-expected));
 return jsonb_build_object('shift_id',sid,'expected_cash',expected,'actual_cash',p_actual_cash,'difference',p_actual_cash-expected);
end $$;

create or replace function public.pay_payable(p_payable_id uuid,p_shift_id uuid,p_op_ref text,p_payment_method text) returns jsonb
language plpgsql security definer set search_path=public,pg_temp as $$
declare ap public.accounts_payable%rowtype; method text:=upper(coalesce(p_payment_method,'CASH')); v_id uuid;
begin
 if not public.is_pos_owner() then raise exception 'ไม่มีสิทธิ์'; end if;
 if coalesce(trim(p_op_ref),'')='' then raise exception 'รหัสอ้างอิงการจ่ายเจ้าหนี้ไม่ถูกต้อง'; end if;
 select * into ap from public.accounts_payable where id=p_payable_id for update;
 if not found then raise exception 'ไม่พบรายการเจ้าหนี้'; end if;
 if ap.status='PAID' then return jsonb_build_object('duplicate',true,'payable_id',ap.id); end if;
 if method='CASH' then
  if p_shift_id is null then raise exception 'ไม่พบทะเบียนเงินสดประจำวัน'; end if;
  perform 1 from public.shifts where id=p_shift_id and status='OPEN' for share; if not found then raise exception 'กะขายไม่เปิดอยู่'; end if;
  insert into public.cash_ledger(shift_id,type,expense,description,ref_id,operation_ref)
  values(p_shift_id,'AP_PAYMENT',ap.amount,'จ่ายเจ้าหนี้ '||coalesce(ap.doc_ref,p_op_ref),ap.id,p_op_ref) returning id into v_id;
 end if;
 update public.accounts_payable set status='PAID',paid_at=now() where id=ap.id;
 insert into public.audit_logs(actor_app_user_id,actor_name,actor_role,action,entity,entity_id,detail)
 values((select u.id from public.app_users u where u.auth_user_id=auth.uid()),'OWNER','OWNER','PAY_PAYABLE','accounts_payable',ap.id,'method='||method||' ref='||p_op_ref);
 return jsonb_build_object('payable_id',ap.id,'amount',ap.amount,'cash_ledger_id',v_id);
end $$;

create or replace function public.delete_entity(p_kind text,p_id uuid,p_note text) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
begin if not public.is_pos_owner() then raise exception 'ไม่มีสิทธิ์'; end if;
 case lower(p_kind)
 when 'product' then update public.products set is_active=false,updated_at=now() where id=p_id;
 when 'customer' then
  if exists(select 1 from public.customers where id=p_id and debt>0) then raise exception 'ลูกค้ารายนี้ยังมียอดหนี้ค้างชำระ ต้องรับชำระให้ครบก่อนจึงจะปิดใช้งานได้'; end if;
  update public.customers set is_active=false,updated_at=now() where id=p_id;
 when 'supplier' then
  begin delete from public.suppliers where id=p_id;
  exception when foreign_key_violation then raise exception 'ซัพพลายเออร์นี้มีประวัติรับสินค้า/เจ้าหนี้ ลบไม่ได้';
  end;
 when 'category' then delete from public.categories where id=p_id;
 when 'variant' then update public.product_variants set is_active=false where id=p_id;
 else raise exception 'ประเภทข้อมูลนี้ไม่อนุญาตให้ลบ: %',p_kind;
 end case;
 insert into public.audit_logs(actor_app_user_id,actor_name,actor_role,action,entity,entity_id,detail) values((select u.id from public.app_users u where u.auth_user_id=auth.uid()),'OWNER','OWNER','DELETE',lower(p_kind),p_id,p_note);
 return jsonb_build_object('deleted',true);
end $$;

-- 5. RLS: all reads are owner-only. Direct writes are limited to master data
-- and operational records the HTML intentionally upserts. Sales/returns/stock/AP/AR
-- transaction tables are write-protected from the browser and changed only by RPCs.
do $$ declare t text; begin
 foreach t in array array['app_users','categories','products','product_categories','product_variants','device_sessions','product_fractions','customers','customer_ledger','suppliers','shifts','bills','bill_items','returns','return_items','inventory_movements','purchase_orders','purchase_order_items','accounts_payable','cash_ledger','audit_logs'] loop
  execute format('alter table public.%I enable row level security',t);
  execute format('create policy owner_select on public.%I for select to authenticated using ((select public.is_pos_owner()))',t);
 end loop;
 foreach t in array array['categories','products','product_categories','product_variants','product_fractions','customers','suppliers'] loop
  execute format('create policy owner_insert on public.%I for insert to authenticated with check ((select public.is_pos_owner()))',t);
  execute format('create policy owner_update on public.%I for update to authenticated using ((select public.is_pos_owner())) with check ((select public.is_pos_owner()))',t);
  execute format('create policy owner_delete on public.%I for delete to authenticated using ((select public.is_pos_owner()))',t);
 end loop;
end $$;
create policy owner_insert on public.audit_logs for insert to authenticated with check ((select public.is_pos_owner()));
alter view public.product_variants_view set (security_invoker=true);

-- Restrict SECURITY DEFINER RPC execution to authenticated sessions before explicit grants.
revoke execute on function public.is_pos_owner() from public,anon;
revoke execute on function public.bootstrap_first_owner(text,text) from public,anon;
revoke execute on function public.ensure_daily_register(numeric,text) from public,anon;
revoke execute on function public.record_cash_entry(uuid,text,numeric,numeric,text,text) from public,anon;
revoke execute on function public.pos_schema_version() from public,anon;
revoke execute on function public.seed_variant_stock(jsonb) from public,anon;
revoke execute on function public.seed_customer_debt(jsonb) from public,anon;
revoke execute on function public.create_sale(text,uuid,uuid,uuid,numeric,numeric,text,jsonb,boolean,text,numeric) from public,anon;
revoke execute on function public.process_return(uuid,jsonb,boolean,text,uuid) from public,anon;
revoke execute on function public.receive_customer_payment(uuid,numeric,uuid,text,text,text) from public,anon;
revoke execute on function public.adjust_stock(uuid,text,numeric,text,text) from public,anon;
revoke execute on function public.receive_goods(text,uuid,text,integer,timestamptz,jsonb,jsonb) from public,anon;
revoke execute on function public.close_shift(uuid,numeric,text) from public,anon;
revoke execute on function public.delete_entity(text,uuid,text) from public,anon;
revoke execute on function public.pay_payable(uuid,uuid,text,text) from public,anon;

revoke all on all tables in schema public from anon;
revoke all on all sequences in schema public from anon;
grant usage on schema public to authenticated;
grant select on all tables in schema public to authenticated;
grant insert,update,delete on public.categories,public.products,public.product_categories,
 public.product_fractions,public.suppliers to authenticated;
revoke insert,update,delete on public.shifts,public.cash_ledger,public.device_sessions from authenticated;
grant insert on public.audit_logs to authenticated;
-- so stock_quantity / debt cannot be edited from the browser or DevTools without a ledger/movement row.
grant insert(id,product_id,variant_name,barcode,sku,price,cost_price,is_active,created_at,updated_at),
      update(id,product_id,variant_name,barcode,sku,price,cost_price,is_active,updated_at) on public.product_variants to authenticated;
grant insert(id,name,phone,address,credit_limit,is_active,created_at,updated_at),
      update(id,name,phone,address,credit_limit,is_active,updated_at) on public.customers to authenticated;
grant execute on function public.is_pos_owner() to authenticated;
grant execute on function public.bootstrap_first_owner(text,text) to authenticated;
grant execute on function public.ensure_daily_register(numeric,text) to authenticated;
grant execute on function public.record_cash_entry(uuid,text,numeric,numeric,text,text) to authenticated;
grant execute on function public.pos_schema_version() to authenticated;
grant execute on function public.seed_variant_stock(jsonb) to authenticated;
grant execute on function public.seed_customer_debt(jsonb) to authenticated;
grant execute on function public.create_sale(text,uuid,uuid,uuid,numeric,numeric,text,jsonb,boolean,text,numeric) to authenticated;
grant execute on function public.process_return(uuid,jsonb,boolean,text,uuid) to authenticated;
grant execute on function public.receive_customer_payment(uuid,numeric,uuid,text,text,text) to authenticated;
grant execute on function public.adjust_stock(uuid,text,numeric,text,text) to authenticated;
grant execute on function public.receive_goods(text,uuid,text,integer,timestamptz,jsonb,jsonb) to authenticated;
grant execute on function public.close_shift(uuid,numeric,text) to authenticated;
grant execute on function public.delete_entity(text,uuid,text) to authenticated;
grant execute on function public.pay_payable(uuid,uuid,text,text) to authenticated;

-- 6. Storage buckets used by the HTML application
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values ('product-images','product-images',true,10485760,array['image/jpeg','image/png','image/webp','image/gif'])
;
insert into storage.buckets(id,name,public,file_size_limit)
values ('delivery-notes','delivery-notes',false,20971520)
;
create policy smartpos_product_images_public_read on storage.objects for select to public using (bucket_id='product-images');
create policy smartpos_owner_storage_read on storage.objects for select to authenticated using (bucket_id='delivery-notes' and (select public.is_pos_owner()));
create policy smartpos_storage_insert on storage.objects for insert to authenticated with check (bucket_id in ('product-images','delivery-notes') and (select public.is_pos_owner()));
create policy smartpos_storage_update on storage.objects for update to authenticated using (bucket_id in ('product-images','delivery-notes') and (select public.is_pos_owner())) with check (bucket_id in ('product-images','delivery-notes') and (select public.is_pos_owner()));
create policy smartpos_storage_delete on storage.objects for delete to authenticated using (bucket_id in ('product-images','delivery-notes') and (select public.is_pos_owner()));


commit;

-- After running: create/sign in ONE Supabase Auth user, disable public sign-ups,
-- then bootstrap the owner once. The owner account is shared across the shop's 2-3 devices.
-- Daily opening cash is created once per Bangkok business date by ensure_daily_register().
