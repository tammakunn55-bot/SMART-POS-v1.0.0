-- SMART-POS v1.0.0: ปรับ RPC create_sale ให้ตรวจสอบและตัดสต็อกแบบ atomic
-- ใช้หลัง supabase_setup_sql.txt, PATCH-sync-safety.sql และ PATCH-security-returns.sql
-- ไฟล์นี้เป็น patch สำหรับตรวจทานเท่านั้น ยังไม่ควรรันกับฐานข้อมูลจริงก่อนสำรองข้อมูลและทดสอบบนฐานทดสอบ

BEGIN;

CREATE OR REPLACE FUNCTION create_sale(
  p_bill_number TEXT,
  p_customer_id UUID,
  p_user_id UUID,
  p_discount_amount NUMERIC,
  p_tax_amount NUMERIC,
  p_payment_method TEXT,
  p_items JSONB,
  p_allow_negative BOOLEAN,
  p_tax_mode TEXT,
  p_expected_total NUMERIC,
  p_sold_at TIMESTAMPTZ
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_ref TEXT := 'sale:' || p_bill_number;
  v_bill_id UUID;
  v_item_id UUID;
  v_row RECORD;
  v_item RECORD;
  v_ratio NUMERIC;
  v_subtotal NUMERIC := 0;
  v_total NUMERIC := 0;
  v_item_results JSONB := '[]'::jsonb;
  v_result JSONB;
  v_inserted BOOLEAN;
  v_count INTEGER;
BEGIN
  IF NOT is_pos_owner() THEN
    RAISE EXCEPTION 'not owner' USING ERRCODE = '42501';
  END IF;

  IF p_bill_number IS NULL OR btrim(p_bill_number) = '' THEN
    RAISE EXCEPTION 'bill number is required';
  END IF;
  IF p_payment_method NOT IN ('CASH', 'TRANSFER', 'CREDIT') THEN
    RAISE EXCEPTION 'invalid payment method';
  END IF;
  IF p_user_id IS NULL OR NOT EXISTS (SELECT 1 FROM app_users WHERE id = p_user_id AND auth_user_id = auth.uid()) THEN
    RAISE EXCEPTION 'invalid sale owner';
  END IF;
  -- หน้าขาย v1.0.0 ชุดนี้ยังส่งภาษีเป็น NONE; เปิด tax mode หลังรวมโมดูลภาษีและทดสอบครบเท่านั้น
  IF COALESCE(p_tax_mode, 'NONE') <> 'NONE' OR COALESCE(p_tax_amount, 0) <> 0 THEN
    RAISE EXCEPTION 'tax mode is not enabled in this build';
  END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'sale items are required';
  END IF;
  IF COALESCE(p_discount_amount, -1) < 0 OR COALESCE(p_tax_amount, -1) < 0 THEN
    RAISE EXCEPTION 'discount or tax amount is invalid';
  END IF;

  -- กันการส่งคำสั่งเดิมซ้ำเมื่อ client ไม่ได้รับคำตอบหลัง server commit
  INSERT INTO applied_operations(op_ref) VALUES (v_ref)
  ON CONFLICT (op_ref) DO NOTHING;
  v_inserted := FOUND;
  IF NOT v_inserted THEN
    SELECT result INTO v_result FROM applied_operations WHERE op_ref = v_ref;
    IF v_result IS NOT NULL THEN
      RETURN v_result;
    END IF;
    RAISE EXCEPTION 'sale operation exists without stored result: %', v_ref;
  END IF;

  -- ล็อกสินค้าทุก variant ตาม UUID เพื่อป้องกันการขายพร้อมกันแล้วสต็อกติดลบ
  PERFORM v.id
  FROM product_variants v
  WHERE v.id IN (
    SELECT DISTINCT x.variant_id
    FROM jsonb_to_recordset(p_items) AS x(product_id UUID, variant_id UUID, fraction_id UUID, item_name TEXT, quantity NUMERIC, unit_price NUMERIC)
  )
  ORDER BY v.id
  FOR UPDATE;

  SELECT COUNT(DISTINCT x.variant_id) INTO v_count
  FROM jsonb_to_recordset(p_items) AS x(product_id UUID, variant_id UUID, fraction_id UUID, item_name TEXT, quantity NUMERIC, unit_price NUMERIC);
  IF v_count <> (
    SELECT COUNT(*) FROM product_variants v
    WHERE v.id IN (
      SELECT DISTINCT x.variant_id
      FROM jsonb_to_recordset(p_items) AS x(product_id UUID, variant_id UUID, fraction_id UUID, item_name TEXT, quantity NUMERIC, unit_price NUMERIC)
    )
  ) THEN
    RAISE EXCEPTION 'one or more product variants do not exist';
  END IF;

  -- ตรวจรูปแบบรายการและคำนวณยอดจากข้อมูลจริง ไม่เชื่อยอดรวมจาก client
  FOR v_row IN
    SELECT x.*, p.is_active AS product_active, v.is_active AS variant_active,
           v.product_id AS actual_product_id,
           f.quantity_ratio AS fraction_ratio
    FROM jsonb_to_recordset(p_items) AS x(
      product_id UUID, variant_id UUID, fraction_id UUID, item_name TEXT, quantity NUMERIC, unit_price NUMERIC
    )
    LEFT JOIN product_variants v ON v.id = x.variant_id
    LEFT JOIN products p ON p.id = v.product_id
    LEFT JOIN product_fractions f ON f.id = x.fraction_id AND f.variant_id = x.variant_id
  LOOP
    IF v_row.product_id IS NULL OR v_row.variant_id IS NULL OR v_row.actual_product_id IS DISTINCT FROM v_row.product_id
       OR v_row.product_active IS NOT TRUE OR v_row.variant_active IS NOT TRUE THEN
      RAISE EXCEPTION 'product or variant is inactive or mismatched';
    END IF;
    IF v_row.quantity IS NULL OR v_row.quantity <= 0 OR v_row.unit_price IS NULL OR v_row.unit_price < 0
       OR v_row.item_name IS NULL OR btrim(v_row.item_name) = '' THEN
      RAISE EXCEPTION 'invalid sale item quantity, price or name';
    END IF;
    v_ratio := COALESCE(v_row.fraction_ratio, 1);
    IF v_row.fraction_id IS NOT NULL AND (v_row.fraction_ratio IS NULL OR v_ratio <= 0) THEN
      RAISE EXCEPTION 'fraction does not belong to the selected variant or has invalid ratio';
    END IF;
    v_subtotal := v_subtotal + (v_row.quantity * v_row.unit_price);
  END LOOP;

  v_subtotal := round(v_subtotal, 2);
  IF p_discount_amount > v_subtotal THEN
    RAISE EXCEPTION 'discount exceeds subtotal';
  END IF;
  v_total := round(v_subtotal - p_discount_amount + p_tax_amount, 2);
  IF p_expected_total IS NULL OR abs(v_total - p_expected_total) > 0.01 THEN
    RAISE EXCEPTION 'sale total mismatch: server %, client %', v_total, p_expected_total;
  END IF;

  -- ตรวจและล็อกลูกค้าก่อนเพิ่มหนี้ เพื่อไม่ให้ขายเชื่อพร้อมกันเกินวงเงิน
  IF p_payment_method = 'CREDIT' THEN
    IF p_customer_id IS NULL THEN RAISE EXCEPTION 'credit sale requires customer'; END IF;
    PERFORM 1 FROM customers WHERE id = p_customer_id AND is_active IS TRUE FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'customer not found or inactive'; END IF;
    IF (SELECT debt + v_total > credit_limit FROM customers WHERE id = p_customer_id) THEN
      RAISE EXCEPTION 'customer credit limit exceeded';
    END IF;
  END IF;

  -- ตัดสต็อกแบบรวมต่อ variant หลังล็อกครบแล้ว
  FOR v_row IN
    SELECT x.variant_id, SUM(x.quantity / COALESCE(f.quantity_ratio, 1)) AS required_stock
    FROM jsonb_to_recordset(p_items) AS x(product_id UUID, variant_id UUID, fraction_id UUID, item_name TEXT, quantity NUMERIC, unit_price NUMERIC)
    LEFT JOIN product_fractions f ON f.id = x.fraction_id AND f.variant_id = x.variant_id
    GROUP BY x.variant_id
    ORDER BY x.variant_id
  LOOP
    UPDATE product_variants
    SET stock_quantity = stock_quantity - v_row.required_stock,
        updated_at = now()
    WHERE id = v_row.variant_id
      AND (COALESCE(p_allow_negative, false) OR stock_quantity >= v_row.required_stock);
    IF NOT FOUND THEN
      RAISE EXCEPTION 'insufficient stock for variant %', v_row.variant_id;
    END IF;
  END LOOP;

  v_bill_id := uuid_generate_v4();
  INSERT INTO bills (id, bill_number, customer_id, user_id, payment_method, created_at, subtotal, discount_amount, total)
  VALUES (v_bill_id, p_bill_number, p_customer_id, p_user_id, p_payment_method, COALESCE(p_sold_at, now()), v_subtotal, p_discount_amount, v_total);

  FOR v_item IN
    SELECT x.*, ordinality
    FROM jsonb_array_elements(p_items) WITH ORDINALITY AS e(value, ordinality)
    CROSS JOIN LATERAL jsonb_to_record(e.value) AS x(
      product_id UUID, variant_id UUID, fraction_id UUID, item_name TEXT, quantity NUMERIC, unit_price NUMERIC
    )
    ORDER BY ordinality
  LOOP
    INSERT INTO bill_items (bill_id, product_id, variant_id, fraction_id, item_name, quantity, unit_price)
    VALUES (v_bill_id, v_item.product_id, v_item.variant_id, v_item.fraction_id, v_item.item_name, v_item.quantity, v_item.unit_price)
    RETURNING id INTO v_item_id;
    v_item_results := v_item_results || jsonb_build_object('id', v_item_id, 'index', v_item.ordinality - 1);
  END LOOP;

  IF p_payment_method = 'CREDIT' THEN
    UPDATE customers SET debt = debt + v_total, updated_at = now() WHERE id = p_customer_id;
  END IF;

  v_result := jsonb_build_object('bill_id', v_bill_id, 'total', v_total, 'bill_items', v_item_results);
  UPDATE applied_operations SET result = v_result WHERE op_ref = v_ref;
  RETURN v_result;
END;
$$;

COMMIT;
