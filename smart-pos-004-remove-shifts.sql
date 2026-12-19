-- SMART-POS v1.0.0 -> 004 "remove the shift / daily-register system"  (UNTESTED: review, then run on a staging project first)
--
-- WHAT: the app no longer opens a register (กะ) with opening cash and no longer has a "close shop" step.
-- Sales, returns, cash entries, customer payments and payable payments are recorded without any shift.
--   * create_sale, process_return, record_cash_entry, receive_customer_payment, pay_payable are re-created WITHOUT the
--     p_shift_id parameter and without any shift check. The bodies are the 002 bodies (late sync, no stock/credit
--     rejection) with only the shift logic removed. cash_ledger rows are still written exactly as before.
--   * every one of them takes a new optional last parameter p_created_at: the time the thing really happened on the
--     device (a sale made offline yesterday and synced today keeps yesterday's date, so daily reports stay right).
--     It is capped at now() on the server. Without it the server time is used, as before.
--   * ensure_daily_register(), close_shift() and the triggers that only existed for shifts are dropped.
--   * the shifts table and the shift_id columns are NOT dropped here, so old history is kept. Section C at the end
--     removes them for good; read it before running it.
--
-- ORDER OF ROLLOUT: (1) on every device let the queue finish syncing, (2) run this file, (3) deploy the new app files.
-- The old app calls the old signatures (with p_shift_id), which no longer exist after this file; the new app strips
-- p_shift_id from any operation that was still queued and sends the time each sale/return/cash entry really happened (p_created_at), and discards queued "open-register" operations.
-- ROLLBACK: re-run SMART-POS-v1_0_0-FULL-INSTALL.sql sections 4 and the 002 file (old signatures come back).

-- A. old signatures and shift-only objects
drop function if exists public.create_sale(text,uuid,uuid,uuid,numeric,numeric,text,jsonb,boolean,text,numeric);
drop function if exists public.process_return(uuid,jsonb,boolean,text,uuid);
drop function if exists public.record_cash_entry(uuid,text,numeric,numeric,text,text);
drop function if exists public.receive_customer_payment(uuid,numeric,uuid,text,text,text);
drop function if exists public.pay_payable(uuid,uuid,text,text);
drop trigger if exists bills_audit_late on public.bills;
drop trigger if exists returns_audit_late on public.returns;
drop trigger if exists cash_ledger_audit_late on public.cash_ledger;
drop trigger if exists cash_ledger_protect_closed on public.cash_ledger;
drop function if exists public.audit_late_shift_write();
drop function if exists public.protect_closed_cash_ledger();
drop function if exists public.ensure_daily_register(numeric,text);
drop function if exists public.close_shift(uuid,numeric,text);

-- B. the same functions, without shifts
create or replace function public.create_sale(
 p_bill_number text,p_customer_id uuid,p_user_id uuid,
 p_discount_amount numeric,p_tax_amount numeric,p_payment_method text,p_items jsonb,
 p_allow_negative boolean,p_tax_mode text,p_expected_total numeric,p_created_at timestamptz default null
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
 select u.id into v_actor from public.app_users u where u.auth_user_id=auth.uid() and u.is_active;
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
  if before_stock<need_qty then insert into public.audit_logs(action,entity,detail) values('SALE_STOCK_SHORTFALL','bills','bill='||p_bill_number||' variant='||need_key||' stock='||before_stock||' need='||need_qty); end if;
 end loop;
 if coalesce(p_discount_amount,0)<0 or coalesce(p_tax_amount,0)<0 then raise exception 'ส่วนลดหรือภาษีไม่ถูกต้อง'; end if;
 total:=greatest(0,round(sub-coalesce(p_discount_amount,0)+coalesce(p_tax_amount,0),2));
 if abs(total-coalesce(p_expected_total,total))>0.02 then raise exception 'ยอดรวมไม่ตรงกับเครื่องขาย กรุณาซิงค์ใหม่'; end if;
 if method='CREDIT' and round(v_customer_debt+total,2)>v_credit_limit then insert into public.audit_logs(action,entity,detail) values('SALE_OVER_CREDIT_LIMIT','bills','bill='||p_bill_number||' customer='||p_customer_id||' debt_after='||round(v_customer_debt+total,2)||' limit='||v_credit_limit); end if;
 insert into public.bills(bill_number,customer_id,user_id,subtotal,discount_amount,tax_amount,total,payment_method,tax_mode,created_at)
 values(p_bill_number,p_customer_id,v_actor,sub,coalesce(p_discount_amount,0),coalesce(p_tax_amount,0),total,method,coalesce(p_tax_mode,'NONE'),least(coalesce(p_created_at,now()),now()))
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
 if method<>'CREDIT' then
  insert into public.cash_ledger(type,income,description,ref_id,created_at)
  values('SALE',case when method='CASH' then total else 0 end,'รับชำระบิล '||p_bill_number,b_id,least(coalesce(p_created_at,now()),now()));
 end if;
 return jsonb_build_object('bill_id',b_id,'bill_items',bill_item_ids,'total',total);
end $$;

create or replace function public.process_return(
 p_bill_id uuid,p_items jsonb,p_full_return boolean,p_return_ref text,p_created_at timestamptz default null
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
 perform 1 from public.product_variants where id in (select nullif(e->>'variant_id','')::uuid from jsonb_array_elements(p_items) e) order by id for update;
 -- push the cumulative refund over the bill total (and a modified client cannot choose its own refund price).
 v_ratio:=case when bill_row.subtotal>0 and bill_row.total<bill_row.subtotal then bill_row.total/bill_row.subtotal else 1 end;
 insert into public.returns(bill_id,return_ref,created_at) values(p_bill_id,p_return_ref,least(coalesce(p_created_at,now()),now())) returning id into r_id;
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
  if v_debt_part>0 then
   update public.customers set debt=greatest(0,debt-v_debt_part),updated_at=now() where id=bill_row.customer_id;
   insert into public.customer_ledger(customer_id,entry_type,amount,reference_key,bill_id,description)
   values(bill_row.customer_id,'RETURN_CREDIT',-v_debt_part,'RETURN:'||r_id::text,p_bill_id,'ลดหนี้จากการคืนสินค้า');
  end if;
  if v_cash_part>0.005 then
   insert into public.cash_ledger(type,expense,description,ref_id,created_at)
   values('REFUND',v_cash_part,'คืนเงินสดส่วนที่ชำระหนี้แล้ว',r_id,least(coalesce(p_created_at,now()),now()));
  end if;
 elsif bill_row.payment_method='CASH' then
  insert into public.cash_ledger(type,expense,description,ref_id,created_at)
  values('REFUND',v_return_total,'คืนเงินสดอ้างอิงบิล',r_id,least(coalesce(p_created_at,now()),now()));
 end if;
 if p_full_return or v_all_returned then update public.bills set status='REFUNDED' where id=p_bill_id; end if;
 insert into public.audit_logs(actor_app_user_id,actor_name,actor_role,action,entity,entity_id,detail)
 values((select u.id from public.app_users u where u.auth_user_id=auth.uid()),'OWNER','OWNER','RETURN','bills',p_bill_id,'ref='||p_return_ref||' total='||v_return_total);
 return jsonb_build_object('return_id',r_id,'total',v_return_total,'fully_returned',v_all_returned);
end $$;

create or replace function public.record_cash_entry(
 p_type text,p_income numeric,p_expense numeric,p_description text,p_op_ref text,p_created_at timestamptz default null
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_entry public.cash_ledger%rowtype; v_actor uuid;
begin
 if not public.is_pos_owner() then raise exception 'ไม่มีสิทธิ์'; end if;
 if coalesce(trim(p_op_ref),'')='' then raise exception 'รหัสอ้างอิงรายการเงินสดไม่ถูกต้อง'; end if;
 if coalesce(p_income,0)<0 or coalesce(p_expense,0)<0 or (coalesce(p_income,0)=0 and coalesce(p_expense,0)=0) or (coalesce(p_income,0)>0 and coalesce(p_expense,0)>0) then raise exception 'จำนวนรายรับ/รายจ่ายไม่ถูกต้อง'; end if;
 select * into v_entry from public.cash_ledger where operation_ref=p_op_ref;
 if found then return jsonb_build_object('entry_id',v_entry.id,'duplicate',true); end if;
 select id into v_actor from public.app_users where auth_user_id=auth.uid() and is_active;
 insert into public.cash_ledger(type,income,expense,description,operation_ref,created_at)
 values(upper(coalesce(p_type,'OTHER')),coalesce(p_income,0),coalesce(p_expense,0),left(coalesce(p_description,''),500),p_op_ref,least(coalesce(p_created_at,now()),now())) on conflict(operation_ref) do nothing returning * into v_entry;
 if not found then select * into v_entry from public.cash_ledger where operation_ref=p_op_ref; return jsonb_build_object('entry_id',v_entry.id,'duplicate',true); end if;
 insert into public.audit_logs(actor_app_user_id,actor_name,actor_role,action,entity,entity_id,detail)
 values(v_actor,'OWNER','OWNER','CASH_ENTRY','cash_ledger',v_entry.id,'type='||v_entry.type||' income='||v_entry.income||' expense='||v_entry.expense);
 return jsonb_build_object('entry_id',v_entry.id,'income',v_entry.income,'expense',v_entry.expense);
end $$;

create or replace function public.receive_customer_payment(
 p_customer_id uuid,p_amount numeric,p_op_ref text,p_payment_method text,p_reference text,p_created_at timestamptz default null
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_id uuid; current_debt numeric; method text:=upper(coalesce(p_payment_method,'CASH'));
begin
 if not public.is_pos_owner() then raise exception 'ไม่มีสิทธิ์'; end if;
 if p_amount is null or p_amount<=0 then raise exception 'ยอดรับชำระต้องมากกว่า 0'; end if;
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
  insert into public.cash_ledger(type,income,description,ref_id,operation_ref,created_at)
  values('AR_PAYMENT',case when method='CASH' then p_amount else 0 end,'รับชำระหนี้: '||coalesce(p_reference,p_op_ref),p_customer_id,p_op_ref,least(coalesce(p_created_at,now()),now()))
  returning id into v_id;
 return jsonb_build_object('ledger_id',v_id,'remaining_debt',(select debt from public.customers where id=p_customer_id));
end $$;

create or replace function public.pay_payable(p_payable_id uuid,p_op_ref text,p_payment_method text,p_created_at timestamptz default null) returns jsonb
language plpgsql security definer set search_path=public,pg_temp as $$
declare ap public.accounts_payable%rowtype; method text:=upper(coalesce(p_payment_method,'CASH')); v_id uuid;
begin
 if not public.is_pos_owner() then raise exception 'ไม่มีสิทธิ์'; end if;
 if coalesce(trim(p_op_ref),'')='' then raise exception 'รหัสอ้างอิงการจ่ายเจ้าหนี้ไม่ถูกต้อง'; end if;
 select * into ap from public.accounts_payable where id=p_payable_id for update;
 if not found then raise exception 'ไม่พบรายการเจ้าหนี้'; end if;
 if ap.status='PAID' then return jsonb_build_object('duplicate',true,'payable_id',ap.id); end if;
 if method='CASH' then
  insert into public.cash_ledger(type,expense,description,ref_id,operation_ref,created_at)
  values('AP_PAYMENT',ap.amount,'จ่ายเจ้าหนี้ '||coalesce(ap.doc_ref,p_op_ref),ap.id,p_op_ref,least(coalesce(p_created_at,now()),now())) returning id into v_id;
 end if;
 update public.accounts_payable set status='PAID',paid_at=now() where id=ap.id;
 insert into public.audit_logs(actor_app_user_id,actor_name,actor_role,action,entity,entity_id,detail)
 values((select u.id from public.app_users u where u.auth_user_id=auth.uid()),'OWNER','OWNER','PAY_PAYABLE','accounts_payable',ap.id,'method='||method||' ref='||p_op_ref);
 return jsonb_build_object('payable_id',ap.id,'amount',ap.amount,'cash_ledger_id',v_id);
end $$;

revoke execute on function public.create_sale(text,uuid,uuid,numeric,numeric,text,jsonb,boolean,text,numeric,timestamptz) from public,anon;
revoke execute on function public.process_return(uuid,jsonb,boolean,text,timestamptz) from public,anon;
revoke execute on function public.record_cash_entry(text,numeric,numeric,text,text,timestamptz) from public,anon;
revoke execute on function public.receive_customer_payment(uuid,numeric,text,text,text,timestamptz) from public,anon;
revoke execute on function public.pay_payable(uuid,text,text,timestamptz) from public,anon;
grant execute on function public.create_sale(text,uuid,uuid,numeric,numeric,text,jsonb,boolean,text,numeric,timestamptz) to authenticated;
grant execute on function public.process_return(uuid,jsonb,boolean,text,timestamptz) to authenticated;
grant execute on function public.record_cash_entry(text,numeric,numeric,text,text,timestamptz) to authenticated;
grant execute on function public.receive_customer_payment(uuid,numeric,text,text,text,timestamptz) to authenticated;
grant execute on function public.pay_payable(uuid,text,text,timestamptz) to authenticated;

-- C. OPTIONAL, IRREVERSIBLE: delete the shift history for good.
-- Export first (Table editor -> shifts -> export CSV). Then remove the leading "-- " from the lines below and run them.
-- alter table public.bills drop column if exists shift_id;
-- alter table public.returns drop column if exists shift_id;
-- alter table public.cash_ledger drop column if exists shift_id;
-- drop table if exists public.shifts cascade;
-- drop function if exists public.protect_closed_shift();

