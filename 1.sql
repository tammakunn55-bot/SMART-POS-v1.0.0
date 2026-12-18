-- SMART-POS v1.0.0 HOTFIX: pgcrypto digest() resolution
-- Run this ONCE in Supabase SQL Editor on the already-installed SMART-POS database.
-- Safe: does not alter shop data, tables, rows, sales, stock, or business logic.
-- It only ensures pgcrypto exists and adds its actual schema to the daily-register RPC search_path.

begin;

do $hotfix$
declare
  v_crypto_schema text;
begin
  if to_regprocedure('public.ensure_daily_register(numeric,text)') is null then
    raise exception 'ไม่พบ public.ensure_daily_register(numeric,text) กรุณาตรวจสอบว่าใช้ SQL SMART-POS v1.0.0';
  end if;

  select n.nspname
    into v_crypto_schema
  from pg_extension e
  join pg_namespace n on n.oid = e.extnamespace
  where e.extname = 'pgcrypto';

  if v_crypto_schema is null then
    create schema if not exists extensions;
    create extension if not exists pgcrypto with schema extensions;
    select n.nspname
      into v_crypto_schema
    from pg_extension e
    join pg_namespace n on n.oid = e.extnamespace
    where e.extname = 'pgcrypto';
  end if;

  if v_crypto_schema is null then
    raise exception 'ไม่สามารถติดตั้งหรือค้นหา Extension pgcrypto ได้';
  end if;

  execute format(
    'alter function public.ensure_daily_register(numeric,text) set search_path to public, auth, %I, pg_temp',
    v_crypto_schema
  );
end
$hotfix$;

commit;

-- Verification: should return the pgcrypto schema and digest function signature.
select n.nspname as pgcrypto_schema,
       p.oid::regprocedure as digest_signature
from pg_extension e
join pg_namespace n on n.oid = e.extnamespace
join pg_proc p on p.pronamespace = n.oid
where e.extname = 'pgcrypto'
  and p.proname = 'digest'
  and pg_get_function_identity_arguments(p.oid) = 'text, text';

-- Verification: ensure_daily_register should now include the pgcrypto schema in proconfig.
select p.oid::regprocedure as function_name, p.proconfig
from pg_proc p
where p.oid = 'public.ensure_daily_register(numeric,text)'::regprocedure;
