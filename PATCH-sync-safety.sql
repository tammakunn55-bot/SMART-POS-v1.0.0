-- SMART-POS: กันคำสั่งซิงก์ทำงานซ้ำ และกันยอดบนฐานถูกเขียนทับ
-- รันหลัง supabase_setup_sql.txt (สำรองฐานข้อมูลก่อน)
BEGIN;

CREATE TABLE IF NOT EXISTS applied_operations (
    op_ref TEXT PRIMARY KEY,
    result JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE applied_operations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS applied_operations_auth ON applied_operations;
CREATE POLICY applied_operations_auth ON applied_operations FOR ALL TO authenticated USING (true) WITH CHECK (true);

CREATE OR REPLACE FUNCTION is_pos_owner() RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.app_users WHERE auth_user_id = auth.uid());
$$;

-- ตั้งยอดเริ่มต้นได้ครั้งเดียว (กู้ไฟล์สำรองเก่าจะไม่ทับยอดปัจจุบัน)
CREATE OR REPLACE FUNCTION seed_variant_stock(p_items JSONB) RETURNS VOID AS $$
BEGIN
  UPDATE product_variants v SET stock_quantity = x.stock, stock_seeded = true
  FROM jsonb_to_recordset(p_items) AS x(variant_id UUID, stock NUMERIC)
  WHERE v.id = x.variant_id AND v.stock_seeded IS NOT TRUE;
END; $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION seed_customer_debt(p_items JSONB) RETURNS VOID AS $$
BEGIN
  UPDATE customers c SET debt = x.debt, debt_seeded = true
  FROM jsonb_to_recordset(p_items) AS x(customer_id UUID, debt NUMERIC)
  WHERE c.id = x.customer_id AND c.debt_seeded IS NOT TRUE;
END; $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION create_sale(
  p_bill_number TEXT, p_customer_id UUID, p_user_id UUID, p_discount_amount NUMERIC, p_tax_amount NUMERIC,
  p_payment_method TEXT, p_items JSONB, p_allow_negative BOOLEAN, p_tax_mode TEXT, p_expected_total NUMERIC, p_sold_at TIMESTAMPTZ
) RETURNS JSONB AS $$
DECLARE
  v_ref TEXT := 'sale:' || p_bill_number;
  v_bill_id UUID := uuid_generate_v4();
  v_item_id UUID;
  v_row RECORD;
  v_item RECORD;
  v_ratio NUMERIC;
  v_subtotal NUMERIC := 0;
  v_items JSONB := '[]'::jsonb;
  v_result JSONB;
BEGIN
  INSERT INTO applied_operations (op_ref) VALUES (v_ref) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN
    RETURN (SELECT result FROM applied_operations WHERE op_ref = v_ref);
  END IF;
  -- บิลที่ขึ้นฐานไปแล้วก่อนติดตั้งแพตช์นี้
  SELECT json_build_object('bill_id', id, 'total', total, 'bill_items', '[]'::json) INTO v_result
  FROM bills WHERE bill_number = p_bill_number;
  IF v_result IS NULL THEN
    INSERT INTO bills (id, bill_number, customer_id, user_id, payment_method, created_at)
    VALUES (v_bill_id, p_bill_number, p_customer_id, p_user_id, p_payment_method, p_sold_at);
    FOR v_row IN SELECT value, ordinality FROM jsonb_array_elements(p_items) WITH ORDINALITY ORDER BY ordinality LOOP
      SELECT * INTO v_item FROM jsonb_to_record(v_row.value) AS x(
        product_id UUID, variant_id UUID, fraction_id UUID, item_name TEXT, quantity NUMERIC, unit_price NUMERIC);
      v_ratio := 1;
      IF v_item.fraction_id IS NOT NULL THEN
        SELECT quantity_ratio INTO v_ratio FROM product_fractions WHERE id = v_item.fraction_id;
      END IF;
      UPDATE product_variants SET stock_quantity = stock_quantity - v_item.quantity / v_ratio WHERE id = v_item.variant_id;
      INSERT INTO bill_items (bill_id, product_id, variant_id, fraction_id, item_name, quantity, unit_price)
      VALUES (v_bill_id, v_item.product_id, v_item.variant_id, v_item.fraction_id, v_item.item_name, v_item.quantity, v_item.unit_price)
      RETURNING id INTO v_item_id;
      v_items := v_items || jsonb_build_object('id', v_item_id, 'index', v_row.ordinality - 1);
      v_subtotal := v_subtotal + v_item.quantity * v_item.unit_price;
    END LOOP;
    UPDATE bills SET subtotal = v_subtotal, discount_amount = p_discount_amount, total = v_subtotal - p_discount_amount WHERE id = v_bill_id;
    IF p_payment_method = 'CREDIT' AND p_customer_id IS NOT NULL THEN
      UPDATE customers SET debt = debt + v_subtotal - p_discount_amount WHERE id = p_customer_id;
    END IF;
    v_result := jsonb_build_object('bill_id', v_bill_id, 'total', v_subtotal - p_discount_amount, 'bill_items', v_items);
  END IF;
  UPDATE applied_operations SET result = v_result WHERE op_ref = v_ref;
  RETURN v_result;
END; $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION receive_goods(
    p_client_ref UUID,
    p_supplier_id UUID,
    p_doc_ref TEXT,
    p_terms INTEGER,
    p_received_at TIMESTAMPTZ,
    p_items JSONB,
    p_delivery_note_paths TEXT[]
) RETURNS JSONB AS $$
DECLARE
    v_po_id UUID;
    v_item RECORD;
    v_total NUMERIC := 0;
BEGIN
    IF EXISTS (SELECT 1 FROM purchase_orders WHERE client_ref = p_client_ref) THEN
        RETURN (SELECT json_build_object('po_id', id, 'total', total) FROM purchase_orders WHERE client_ref = p_client_ref);
    END IF;
    v_po_id := uuid_generate_v4();
    
    INSERT INTO purchase_orders (id, supplier_id, client_ref, doc_ref, received_at)
    VALUES (v_po_id, p_supplier_id, p_client_ref, p_doc_ref, p_received_at);

    FOR v_item IN SELECT * FROM jsonb_to_recordset(p_items) AS x(
        product_id UUID, variant_id UUID, quantity NUMERIC, unit_cost NUMERIC
    ) LOOP
        UPDATE product_variants 
        SET stock_quantity = stock_quantity + v_item.quantity,
            cost_price = CASE WHEN (stock_quantity + v_item.quantity) > 0 
                              THEN ROUND(((stock_quantity * cost_price) + (v_item.quantity * v_item.unit_cost)) / (stock_quantity + v_item.quantity), 4)
                              ELSE v_item.unit_cost END
        WHERE id = v_item.variant_id;

        INSERT INTO purchase_order_items (po_id, product_id, variant_id, quantity, unit_cost)
        VALUES (v_po_id, v_item.product_id, v_item.variant_id, v_item.quantity, v_item.unit_cost);

        v_total := v_total + (v_item.quantity * v_item.unit_cost);
    END LOOP;

    UPDATE purchase_orders SET total = v_total WHERE id = v_po_id;

    IF p_terms > 0 THEN
        INSERT INTO accounts_payable (supplier_id, doc_ref, amount, credit_terms, status, created_at)
        VALUES (p_supplier_id, p_doc_ref, v_total, p_terms, 'UNPAID', p_received_at);
    END IF;

    RETURN json_build_object('po_id', v_po_id, 'total', v_total);
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION adjust_stock(p_variant_id UUID, p_mode TEXT, p_value NUMERIC, p_reason TEXT, p_op_ref UUID)
RETURNS VOID AS $$
BEGIN
    INSERT INTO applied_operations (op_ref) VALUES ('adj:' || p_op_ref) ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN RETURN; END IF;
    IF p_mode = 'SET' THEN
        UPDATE product_variants SET stock_quantity = p_value WHERE id = p_variant_id;
    ELSE
        UPDATE product_variants SET stock_quantity = stock_quantity + p_value WHERE id = p_variant_id;
    END IF;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION record_cash_entry(p_type TEXT, p_income NUMERIC, p_expense NUMERIC, p_description TEXT, p_op_ref UUID, p_at TIMESTAMPTZ)
RETURNS JSONB AS $$
DECLARE
    v_id UUID := uuid_generate_v4();
BEGIN
    IF EXISTS (SELECT 1 FROM cash_entries WHERE operation_ref = p_op_ref) THEN
        RETURN (SELECT json_build_object('entry_id', id) FROM cash_entries WHERE operation_ref = p_op_ref);
    END IF;
    INSERT INTO cash_entries (id, operation_ref, type, income, expense, description, created_at)
    VALUES (v_id, p_op_ref, p_type, p_income, p_expense, p_description, p_at);
    RETURN json_build_object('entry_id', v_id);
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION receive_customer_payment(p_customer_id UUID, p_amount NUMERIC, p_op_ref UUID, p_payment_method TEXT, p_reference TEXT, p_at TIMESTAMPTZ)
RETURNS VOID AS $$
BEGIN
    INSERT INTO applied_operations (op_ref) VALUES ('arpay:' || p_op_ref) ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN RETURN; END IF;
    IF EXISTS (SELECT 1 FROM cash_entries WHERE operation_ref = p_op_ref) THEN RETURN; END IF;
    UPDATE customers SET debt = debt - p_amount WHERE id = p_customer_id;
    INSERT INTO cash_entries (operation_ref, type, income, expense, description, created_at)
    VALUES (p_op_ref, 'AR_PAYMENT', CASE WHEN p_payment_method = 'CASH' THEN p_amount ELSE 0 END, 0, p_reference, p_at);
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION pay_payable(p_payable_id UUID, p_op_ref UUID, p_payment_method TEXT, p_at TIMESTAMPTZ)
RETURNS VOID AS $$
DECLARE
    v_amount NUMERIC;
    v_doc TEXT;
BEGIN
    INSERT INTO applied_operations (op_ref) VALUES ('appay:' || p_op_ref) ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN RETURN; END IF;
    IF EXISTS (SELECT 1 FROM cash_entries WHERE operation_ref = p_op_ref) THEN RETURN; END IF;
    SELECT amount, doc_ref INTO v_amount, v_doc FROM accounts_payable WHERE id = p_payable_id;
    UPDATE accounts_payable SET status = 'PAID' WHERE id = p_payable_id;
    INSERT INTO cash_entries (operation_ref, type, income, expense, description, created_at)
    VALUES (p_op_ref, 'AP_PAYMENT', 0, CASE WHEN p_payment_method = 'CASH' THEN v_amount ELSE 0 END, 'จ่ายเจ้าหนี้ ' || COALESCE(v_doc, p_payable_id::text), p_at);
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION process_return(p_bill_id UUID, p_items JSONB, p_full_return BOOLEAN, p_return_ref TEXT, p_at TIMESTAMPTZ)
RETURNS JSONB AS $$
DECLARE
    v_item RECORD;
    v_ratio NUMERIC;
    v_total_refund NUMERIC := 0;
BEGIN
    INSERT INTO applied_operations (op_ref) VALUES ('ret:' || p_return_ref) ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN RETURN json_build_object('return_id', NULL, 'total', 0); END IF;
    FOR v_item IN SELECT * FROM jsonb_to_recordset(p_items) AS x(bill_item_id UUID, variant_id UUID, fraction_id UUID, quantity NUMERIC)
    LOOP
        UPDATE bill_items SET returned_quantity = returned_quantity + v_item.quantity WHERE id = v_item.bill_item_id;
        
        IF v_item.fraction_id IS NOT NULL THEN
            SELECT quantity_ratio INTO v_ratio FROM product_fractions WHERE id = v_item.fraction_id;
            UPDATE product_variants SET stock_quantity = stock_quantity + (v_item.quantity / v_ratio) WHERE id = v_item.variant_id;
        ELSE
            UPDATE product_variants SET stock_quantity = stock_quantity + v_item.quantity WHERE id = v_item.variant_id;
        END IF;
    END LOOP;
    
    RETURN json_build_object('return_id', uuid_generate_v4(), 'total', v_total_refund);
END;
$$ LANGUAGE plpgsql;

COMMIT;
