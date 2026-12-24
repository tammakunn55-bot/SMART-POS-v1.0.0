-- SMART-POS: เปิด RLS (เจ้าของคนเดียว), ล็อกบิล, คืนสินค้าภายใน 3 วัน
-- รันหลัง PATCH-sync-safety.sql เท่านั้น และสำรองฐานข้อมูลก่อน
BEGIN;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_users) THEN
    RAISE EXCEPTION 'ยังไม่มีบัญชีเจ้าของร้าน ให้เข้าแอปสร้างเจ้าของก่อน';
  END IF;
END $$;

-- บิลเก็บอัตราส่วนหน่วยย่อยและต้นทุน ณ เวลาขาย
ALTER TABLE bill_items ADD COLUMN IF NOT EXISTS fraction_ratio NUMERIC;
ALTER TABLE bill_items ADD COLUMN IF NOT EXISTS unit_cost NUMERIC;
UPDATE bill_items b SET fraction_ratio = f.quantity_ratio FROM product_fractions f
  WHERE b.fraction_id = f.id AND b.fraction_ratio IS NULL;
CREATE OR REPLACE FUNCTION snapshot_bill_item() RETURNS TRIGGER AS $$
BEGIN
  SELECT quantity_ratio INTO NEW.fraction_ratio FROM product_fractions WHERE id = NEW.fraction_id;
  SELECT cost_price / COALESCE(NEW.fraction_ratio, 1) INTO NEW.unit_cost FROM product_variants WHERE id = NEW.variant_id;
  RETURN NEW;
END; $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trigger_snapshot_bill_item ON bill_items;
CREATE TRIGGER trigger_snapshot_bill_item BEFORE INSERT ON bill_items FOR EACH ROW EXECUTE FUNCTION snapshot_bill_item();

-- ลบสินค้าได้โดยรายการเก่ายังอยู่ครบ
ALTER TABLE bill_items DROP CONSTRAINT IF EXISTS bill_items_product_id_fkey,
  ADD CONSTRAINT bill_items_product_id_fkey FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE SET NULL;
ALTER TABLE bill_items DROP CONSTRAINT IF EXISTS bill_items_variant_id_fkey,
  ADD CONSTRAINT bill_items_variant_id_fkey FOREIGN KEY (variant_id) REFERENCES product_variants(id) ON DELETE SET NULL;
ALTER TABLE bill_items DROP CONSTRAINT IF EXISTS bill_items_fraction_id_fkey,
  ADD CONSTRAINT bill_items_fraction_id_fkey FOREIGN KEY (fraction_id) REFERENCES product_fractions(id) ON DELETE SET NULL;
ALTER TABLE purchase_order_items DROP CONSTRAINT IF EXISTS purchase_order_items_product_id_fkey,
  ADD CONSTRAINT purchase_order_items_product_id_fkey FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE SET NULL;
ALTER TABLE purchase_order_items DROP CONSTRAINT IF EXISTS purchase_order_items_variant_id_fkey,
  ADD CONSTRAINT purchase_order_items_variant_id_fkey FOREIGN KEY (variant_id) REFERENCES product_variants(id) ON DELETE SET NULL;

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
    IF NOT is_pos_owner() THEN RAISE EXCEPTION 'not owner'; END IF;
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
END; $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions;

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
    IF NOT is_pos_owner() THEN RAISE EXCEPTION 'not owner'; END IF;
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
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions;

CREATE OR REPLACE FUNCTION adjust_stock(p_variant_id UUID, p_mode TEXT, p_value NUMERIC, p_reason TEXT, p_op_ref UUID)
RETURNS VOID AS $$
BEGIN
    IF NOT is_pos_owner() THEN RAISE EXCEPTION 'not owner'; END IF;
    INSERT INTO applied_operations (op_ref) VALUES ('adj:' || p_op_ref) ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN RETURN; END IF;
    IF p_mode = 'SET' THEN
        UPDATE product_variants SET stock_quantity = p_value WHERE id = p_variant_id;
    ELSE
        UPDATE product_variants SET stock_quantity = stock_quantity + p_value WHERE id = p_variant_id;
    END IF;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions;

CREATE OR REPLACE FUNCTION record_cash_entry(p_type TEXT, p_income NUMERIC, p_expense NUMERIC, p_description TEXT, p_op_ref UUID, p_at TIMESTAMPTZ)
RETURNS JSONB AS $$
DECLARE
    v_id UUID := uuid_generate_v4();
BEGIN
    IF NOT is_pos_owner() THEN RAISE EXCEPTION 'not owner'; END IF;
    IF EXISTS (SELECT 1 FROM cash_entries WHERE operation_ref = p_op_ref) THEN
        RETURN (SELECT json_build_object('entry_id', id) FROM cash_entries WHERE operation_ref = p_op_ref);
    END IF;
    INSERT INTO cash_entries (id, operation_ref, type, income, expense, description, created_at)
    VALUES (v_id, p_op_ref, p_type, p_income, p_expense, p_description, p_at);
    RETURN json_build_object('entry_id', v_id);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions;

CREATE OR REPLACE FUNCTION receive_customer_payment(p_customer_id UUID, p_amount NUMERIC, p_op_ref UUID, p_payment_method TEXT, p_reference TEXT, p_at TIMESTAMPTZ)
RETURNS VOID AS $$
BEGIN
    IF NOT is_pos_owner() THEN RAISE EXCEPTION 'not owner'; END IF;
    INSERT INTO applied_operations (op_ref) VALUES ('arpay:' || p_op_ref) ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN RETURN; END IF;
    IF EXISTS (SELECT 1 FROM cash_entries WHERE operation_ref = p_op_ref) THEN RETURN; END IF;
    UPDATE customers SET debt = debt - p_amount WHERE id = p_customer_id;
    INSERT INTO cash_entries (operation_ref, type, income, expense, description, created_at)
    VALUES (p_op_ref, 'AR_PAYMENT', CASE WHEN p_payment_method = 'CASH' THEN p_amount ELSE 0 END, 0, p_reference, p_at);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions;

CREATE OR REPLACE FUNCTION pay_payable(p_payable_id UUID, p_op_ref UUID, p_payment_method TEXT, p_at TIMESTAMPTZ)
RETURNS VOID AS $$
DECLARE
    v_amount NUMERIC;
    v_doc TEXT;
BEGIN
    IF NOT is_pos_owner() THEN RAISE EXCEPTION 'not owner'; END IF;
    INSERT INTO applied_operations (op_ref) VALUES ('appay:' || p_op_ref) ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN RETURN; END IF;
    IF EXISTS (SELECT 1 FROM cash_entries WHERE operation_ref = p_op_ref) THEN RETURN; END IF;
    SELECT amount, doc_ref INTO v_amount, v_doc FROM accounts_payable WHERE id = p_payable_id;
    UPDATE accounts_payable SET status = 'PAID' WHERE id = p_payable_id;
    INSERT INTO cash_entries (operation_ref, type, income, expense, description, created_at)
    VALUES (p_op_ref, 'AP_PAYMENT', 0, CASE WHEN p_payment_method = 'CASH' THEN v_amount ELSE 0 END, 'จ่ายเจ้าหนี้ ' || COALESCE(v_doc, p_payable_id::text), p_at);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions;

CREATE OR REPLACE FUNCTION delete_entity(p_kind TEXT, p_id UUID, p_note TEXT)
RETURNS VOID AS $$
BEGIN
    IF NOT is_pos_owner() THEN RAISE EXCEPTION 'not owner'; END IF;
    IF p_kind = 'product' OR p_kind = 'product-permanent' THEN
        DELETE FROM products WHERE id = p_id;
        INSERT INTO product_deletions (product_id) VALUES (p_id) ON CONFLICT DO NOTHING;
    ELSIF p_kind = 'category' THEN
        DELETE FROM categories WHERE id = p_id;
    ELSIF p_kind = 'customer' THEN
        DELETE FROM customers WHERE id = p_id;
    END IF;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions;


CREATE OR REPLACE FUNCTION process_return(p_bill_id UUID, p_items JSONB, p_full_return BOOLEAN, p_return_ref TEXT, p_at TIMESTAMPTZ)
RETURNS JSONB AS $$
DECLARE
  v_item RECORD;
  v_line bill_items%ROWTYPE;
  v_sold TIMESTAMPTZ;
BEGIN
    IF NOT is_pos_owner() THEN RAISE EXCEPTION 'not owner'; END IF;
  INSERT INTO applied_operations (op_ref) VALUES ('ret:' || p_return_ref) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN json_build_object('return_id', NULL, 'total', 0); END IF;
  SELECT created_at INTO v_sold FROM bills WHERE id = p_bill_id;
  IF v_sold IS NULL THEN RAISE EXCEPTION 'ไม่พบบิล'; END IF;
  IF p_at > now() + interval '10 minutes' OR p_at - v_sold > interval '3 days' THEN
    RAISE EXCEPTION 'เกิน 3 วันแล้ว คืนสินค้าไม่ได้';
  END IF;
  FOR v_item IN SELECT * FROM jsonb_to_recordset(p_items) AS x(bill_item_id UUID, quantity NUMERIC) LOOP
    SELECT * INTO v_line FROM bill_items WHERE id = v_item.bill_item_id AND bill_id = p_bill_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'สินค้าไม่อยู่ในบิลนี้'; END IF;
    IF v_item.quantity IS NULL OR v_item.quantity <= 0 OR v_item.quantity > v_line.quantity - v_line.returned_quantity THEN
      RAISE EXCEPTION 'จำนวนคืนเกินที่ขาย: %', v_line.item_name;
    END IF;
    UPDATE bill_items SET returned_quantity = returned_quantity + v_item.quantity WHERE id = v_line.id;
    UPDATE product_variants SET stock_quantity = stock_quantity + v_item.quantity / COALESCE(v_line.fraction_ratio, 1)
      WHERE id = v_line.variant_id;
  END LOOP;
  RETURN json_build_object('return_id', uuid_generate_v4(), 'total', 0);
END; $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions;

CREATE OR REPLACE FUNCTION bootstrap_first_owner(p_name TEXT, p_pin TEXT) RETURNS VOID AS $$
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'not signed in'; END IF;
  IF EXISTS (SELECT 1 FROM app_users) THEN RAISE EXCEPTION 'Owner already exists!'; END IF;
  INSERT INTO app_users (auth_user_id, name, pin_hash) VALUES (auth.uid(), p_name, p_pin);
END; $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions;

-- RLS: ล้างนโยบายเดิม แล้วให้เฉพาะเจ้าของ
DO $$
DECLARE t TEXT; p RECORD;
  editable TEXT[] := ARRAY['categories','products','product_categories','product_variants','product_fractions','customers','suppliers'];
  readonly TEXT[] := ARRAY['app_users','bills','bill_items','cash_entries','accounts_payable','purchase_orders','purchase_order_items','product_deletions','applied_operations'];
BEGIN
  FOREACH t IN ARRAY editable || readonly LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM anon', t);
    FOR p IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = t LOOP
      EXECUTE format('DROP POLICY %I ON public.%I', p.policyname, t);
    END LOOP;
    IF t = ANY(editable) THEN
      EXECUTE format('CREATE POLICY owner_all ON public.%I FOR ALL TO authenticated USING (is_pos_owner()) WITH CHECK (is_pos_owner())', t);
    ELSE
      EXECUTE format('CREATE POLICY owner_read ON public.%I FOR SELECT TO authenticated USING (is_pos_owner())', t);
    END IF;
  END LOOP;
END $$;

DO $$
DECLARE f RECORD;
BEGIN
  FOR f IN SELECT oid::regprocedure AS sig FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace AND proname = ANY(ARRAY['create_sale','receive_goods','adjust_stock','record_cash_entry','receive_customer_payment','pay_payable','delete_entity','process_return','bootstrap_first_owner','is_pos_owner']) LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon', f.sig);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', f.sig);
  END LOOP;
END $$;
COMMIT;
