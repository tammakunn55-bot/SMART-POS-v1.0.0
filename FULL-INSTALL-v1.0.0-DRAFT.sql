-- SMART-POS v1.0.0 — FULL INSTALL DRAFT (NEW SUPABASE PROJECT ONLY)
-- Consolidated from reviewed SQL files in dependency order.
-- WARNING: DRAFT ONLY. Not executed against PostgreSQL/Supabase in this environment.
-- Do not run against an existing shop database. Test on a new staging project first.
-- Register the first owner in the app after this script completes.
BEGIN;


-- ============================================================
-- 01 BASE SCHEMA
-- ============================================================

-- SMART-POS v1.0.0 Supabase PostgreSQL Schema (Single User / Owner Only)
-- This schema removes any legacy daily-register / shift dependencies and handles everything via unified daily transactions.

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- 1. CONFIGURATION & SCHEMA VERSION
CREATE OR REPLACE FUNCTION pos_schema_version()
RETURNS integer AS $$
BEGIN
    RETURN 102; -- Must match SCHEMA_VERSION = 102 in config.js
END;
$$ LANGUAGE plpgsql;

-- 2. CORE TABLES
CREATE TABLE IF NOT EXISTS app_users (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    auth_user_id UUID UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    pin_hash TEXT NOT NULL,
    created_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS categories (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    parent_id UUID REFERENCES categories(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    icon TEXT DEFAULT '📁',
    color TEXT DEFAULT '#4f46e5',
    display_order INTEGER DEFAULT 1,
    updated_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS products (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    sku TEXT,
    name TEXT NOT NULL,
    image_url TEXT,
    min_stock_alert NUMERIC DEFAULT 0,
    is_active BOOLEAN DEFAULT true,
    updated_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS product_categories (
    product_id UUID REFERENCES products(id) ON DELETE CASCADE,
    category_id UUID REFERENCES categories(id) ON DELETE CASCADE,
    PRIMARY KEY (product_id, category_id)
);

CREATE TABLE IF NOT EXISTS product_variants (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    product_id UUID REFERENCES products(id) ON DELETE CASCADE,
    variant_name TEXT NOT NULL DEFAULT 'ปกติ',
    barcode TEXT,
    sku TEXT,
    price NUMERIC NOT NULL DEFAULT 0,
    cost_price NUMERIC NOT NULL DEFAULT 0,
    stock_quantity NUMERIC NOT NULL DEFAULT 0,
    stock_seeded BOOLEAN DEFAULT false,
    is_active BOOLEAN DEFAULT true,
    updated_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS product_fractions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    variant_id UUID REFERENCES product_variants(id) ON DELETE CASCADE,
    fraction_name TEXT NOT NULL,
    quantity_ratio NUMERIC NOT NULL,
    price NUMERIC NOT NULL DEFAULT 0,
    barcode TEXT,
    updated_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS customers (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    name TEXT NOT NULL,
    phone TEXT,
    address TEXT,
    credit_limit NUMERIC DEFAULT 50000,
    debt NUMERIC DEFAULT 0,
    debt_seeded BOOLEAN DEFAULT false,
    is_active BOOLEAN DEFAULT true,
    updated_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS suppliers (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    name TEXT NOT NULL,
    phone TEXT,
    address TEXT,
    updated_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS bills (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    bill_number TEXT UNIQUE NOT NULL,
    customer_id UUID REFERENCES customers(id) ON DELETE SET NULL,
    user_id UUID REFERENCES app_users(id) ON DELETE SET NULL,
    total NUMERIC NOT NULL DEFAULT 0,
    subtotal NUMERIC NOT NULL DEFAULT 0,
    discount_amount NUMERIC NOT NULL DEFAULT 0,
    payment_method TEXT NOT NULL, -- 'CASH', 'TRANSFER', 'CREDIT'
    status TEXT NOT NULL DEFAULT 'COMPLETED', -- 'COMPLETED', 'REFUNDED', 'PARTIALLY_REFUNDED'
    created_at TIMESTAMPTZ DEFAULT now(),
    updated_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS bill_items (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    bill_id UUID REFERENCES bills(id) ON DELETE CASCADE,
    product_id UUID REFERENCES products(id),
    variant_id UUID REFERENCES product_variants(id),
    fraction_id UUID REFERENCES product_fractions(id),
    item_name TEXT NOT NULL,
    quantity NUMERIC NOT NULL DEFAULT 1,
    unit_price NUMERIC NOT NULL DEFAULT 0,
    returned_quantity NUMERIC NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS cash_entries (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    operation_ref UUID UNIQUE,
    type TEXT NOT NULL, -- 'INCOME', 'EXPENSE', 'AR_PAYMENT', 'AP_PAYMENT'
    income NUMERIC DEFAULT 0,
    expense NUMERIC DEFAULT 0,
    description TEXT,
    created_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS accounts_payable (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    supplier_id UUID REFERENCES suppliers(id) ON DELETE CASCADE,
    doc_ref TEXT,
    amount NUMERIC NOT NULL DEFAULT 0,
    credit_terms INTEGER DEFAULT 30,
    status TEXT DEFAULT 'UNPAID', -- 'UNPAID', 'PAID'
    created_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS purchase_orders (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    supplier_id UUID REFERENCES suppliers(id) ON DELETE CASCADE,
    client_ref UUID UNIQUE NOT NULL,
    doc_ref TEXT,
    total NUMERIC NOT NULL DEFAULT 0,
    received_at TIMESTAMPTZ DEFAULT now(),
    status TEXT NOT NULL DEFAULT 'COMPLETED'
);

CREATE TABLE IF NOT EXISTS purchase_order_items (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    po_id UUID REFERENCES purchase_orders(id) ON DELETE CASCADE,
    product_id UUID REFERENCES products(id),
    variant_id UUID REFERENCES product_variants(id),
    quantity NUMERIC NOT NULL DEFAULT 1,
    unit_cost NUMERIC NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS product_deletions (
    product_id UUID PRIMARY KEY,
    updated_at TIMESTAMPTZ DEFAULT now()
);

-- 3. LOGIC & TRIGGER FUNCTIONS FOR AUTO-UPDATE
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = now();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trigger_update_products ON products;
CREATE TRIGGER trigger_update_products BEFORE UPDATE ON products FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DROP TRIGGER IF EXISTS trigger_update_variants ON product_variants;
CREATE TRIGGER trigger_update_variants BEFORE UPDATE ON product_variants FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DROP TRIGGER IF EXISTS trigger_update_categories ON categories;
CREATE TRIGGER trigger_update_categories BEFORE UPDATE ON categories FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DROP TRIGGER IF EXISTS trigger_update_customers ON customers;
CREATE TRIGGER trigger_update_customers BEFORE UPDATE ON customers FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DROP TRIGGER IF EXISTS trigger_update_suppliers ON suppliers;
CREATE TRIGGER trigger_update_suppliers BEFORE UPDATE ON suppliers FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- 4. RPCS FOR TRANSACTION & STOCK SEEDING
CREATE OR REPLACE FUNCTION is_pos_owner()
RETURNS BOOLEAN AS $$
BEGIN
    RETURN EXISTS (SELECT 1 FROM app_users WHERE auth_user_id = auth.uid());
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION bootstrap_first_owner(p_name TEXT, p_pin TEXT)
RETURNS VOID AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM app_users) THEN
        RAISE EXCEPTION 'Owner already exists!';
    END IF;
    INSERT INTO app_users (auth_user_id, name, pin_hash)
    VALUES (auth.uid(), p_name, p_pin);
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION seed_customer_debt(p_items JSONB)
RETURNS VOID AS $$
DECLARE
    item RECORD;
BEGIN
    FOR item IN SELECT * FROM jsonb_to_recordset(p_items) AS x(customer_id UUID, debt NUMERIC)
    LOOP
        UPDATE customers SET debt = item.debt, debt_seeded = true WHERE id = item.customer_id;
    END LOOP;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION seed_variant_stock(p_items JSONB)
RETURNS VOID AS $$
DECLARE
    item RECORD;
BEGIN
    FOR item IN SELECT * FROM jsonb_to_recordset(p_items) AS x(variant_id UUID, stock NUMERIC)
    LOOP
        UPDATE product_variants SET stock_quantity = item.stock, stock_seeded = true WHERE id = item.variant_id;
    END LOOP;
END;
$$ LANGUAGE plpgsql;

-- 5. TRANSACTION: SALES AND GOODS INWARD
CREATE OR REPLACE FUNCTION replace_product_links(p_product_ids UUID[], p_links JSONB)
RETURNS VOID AS $$
BEGIN
    DELETE FROM product_categories WHERE product_id = ANY(p_product_ids);
    IF p_links IS NOT NULL AND jsonb_array_length(p_links) > 0 THEN
        INSERT INTO product_categories (product_id, category_id)
        SELECT (x->>'product_id')::UUID, (x->>'category_id')::UUID
        FROM jsonb_array_elements(p_links) AS x;
    END IF;
END;
$$ LANGUAGE plpgsql;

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
) RETURNS JSONB AS $$
DECLARE
    v_bill_id UUID;
    v_item RECORD;
    v_subtotal NUMERIC := 0;
    v_total NUMERIC := 0;
    v_ratio NUMERIC;
    v_stock NUMERIC;
    v_result JSONB;
BEGIN
    v_bill_id := uuid_generate_v4();
    
    INSERT INTO bills (id, bill_number, customer_id, user_id, payment_method, created_at)
    VALUES (v_bill_id, p_bill_number, p_customer_id, p_user_id, p_payment_method, p_sold_at);

    FOR v_item IN SELECT *, ROW_NUMBER() OVER () - 1 AS idx FROM jsonb_to_recordset(p_items) AS x(
        product_id UUID, variant_id UUID, fraction_id UUID, item_name TEXT, quantity NUMERIC, unit_price NUMERIC
    ) LOOP
        -- Adjust stock
        IF v_item.fraction_id IS NOT NULL THEN
            SELECT quantity_ratio INTO v_ratio FROM product_fractions WHERE id = v_item.fraction_id;
            v_stock := v_item.quantity / v_ratio;
        ELSE
            v_stock := v_item.quantity;
        END IF;

        UPDATE product_variants 
        SET stock_quantity = stock_quantity - v_stock 
        WHERE id = v_item.variant_id;

        INSERT INTO bill_items (bill_id, product_id, variant_id, fraction_id, item_name, quantity, unit_price)
        VALUES (v_bill_id, v_item.product_id, v_item.variant_id, v_item.fraction_id, v_item.item_name, v_item.quantity, v_item.unit_price);

        v_subtotal := v_subtotal + (v_item.quantity * v_item.unit_price);
    END LOOP;

    v_total := v_subtotal - p_discount_amount;
    UPDATE bills SET subtotal = v_subtotal, discount_amount = p_discount_amount, total = v_total WHERE id = v_bill_id;

    IF p_payment_method = 'CREDIT' AND p_customer_id IS NOT NULL THEN
        UPDATE customers SET debt = debt + v_total WHERE id = p_customer_id;
    END IF;

    -- Return layout mapped to the front-end expectations
    SELECT json_build_object('bill_id', v_bill_id, 'total', v_total, 'bill_items', 
        (SELECT json_agg(json_build_object('id', id, 'index', idx)) FROM (
            SELECT id, ROW_NUMBER() OVER (ORDER BY id) - 1 AS idx FROM bill_items WHERE bill_id = v_bill_id
        ) sub)
    ) INTO v_result;

    RETURN v_result;
END;
$$ LANGUAGE plpgsql;

-- 6. RECEIVE GOODS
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

-- 7. DAILY REPORT SUMMARY RPC
CREATE OR REPLACE FUNCTION report_summary(p_from TEXT, p_to TEXT, p_check_refs TEXT[])
RETURNS JSONB AS $$
DECLARE
    v_days JSONB;
    v_known JSONB;
BEGIN
    SELECT json_agg(sub) INTO v_days FROM (
        SELECT 
            TO_CHAR(b.created_at AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD') AS date,
            COUNT(DISTINCT b.id) AS bills,
            SUM(b.total) AS sales,
            SUM(CASE WHEN b.payment_method = 'CASH' THEN b.total ELSE 0 END) AS cash_sales,
            SUM(CASE WHEN b.payment_method = 'TRANSFER' THEN b.total ELSE 0 END) AS transfer_sales,
            SUM(CASE WHEN b.payment_method = 'CREDIT' THEN b.total ELSE 0 END) AS credit_sales,
            0 AS returns,
            SUM(CASE WHEN b.payment_method = 'CASH' THEN b.total ELSE 0 END) AS cash_in,
            0 AS cash_out
        FROM bills b
        WHERE b.created_at >= p_from::TIMESTAMPTZ AND b.created_at <= p_to::TIMESTAMPTZ
        GROUP BY 1
    ) sub;

    SELECT json_agg(bill_number) INTO v_known FROM bills WHERE bill_number = ANY(p_check_refs);

    RETURN json_build_object('days', COALESCE(v_days, '[]'::jsonb), 'known_refs', COALESCE(v_known, '[]'::jsonb));
END;
$$ LANGUAGE plpgsql;

-- 8. OTHER RPCS
CREATE OR REPLACE FUNCTION record_cash_entry(p_type TEXT, p_income NUMERIC, p_expense NUMERIC, p_description TEXT, p_op_ref UUID, p_at TIMESTAMPTZ)
RETURNS JSONB AS $$
DECLARE
    v_id UUID := uuid_generate_v4();
BEGIN
    INSERT INTO cash_entries (id, operation_ref, type, income, expense, description, created_at)
    VALUES (v_id, p_op_ref, p_type, p_income, p_expense, p_description, p_at);
    RETURN json_build_object('entry_id', v_id);
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION receive_customer_payment(p_customer_id UUID, p_amount NUMERIC, p_op_ref UUID, p_payment_method TEXT, p_reference TEXT, p_at TIMESTAMPTZ)
RETURNS VOID AS $$
BEGIN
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

CREATE OR REPLACE FUNCTION adjust_stock(p_variant_id UUID, p_mode TEXT, p_value NUMERIC, p_reason TEXT, p_op_ref UUID)
RETURNS VOID AS $$
BEGIN
    IF p_mode = 'SET' THEN
        UPDATE product_variants SET stock_quantity = p_value WHERE id = p_variant_id;
    ELSE
        UPDATE product_variants SET stock_quantity = stock_quantity + p_value WHERE id = p_variant_id;
    END IF;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION delete_entity(p_kind TEXT, p_id UUID, p_note TEXT)
RETURNS VOID AS $$
BEGIN
    IF p_kind = 'product' OR p_kind = 'product-permanent' THEN
        DELETE FROM products WHERE id = p_id;
        INSERT INTO product_deletions (product_id) VALUES (p_id) ON CONFLICT DO NOTHING;
    ELSIF p_kind = 'category' THEN
        DELETE FROM categories WHERE id = p_id;
    ELSIF p_kind = 'customer' THEN
        DELETE FROM customers WHERE id = p_id;
    END IF;
END;
$$ LANGUAGE plpgsql;


-- ============================================================
-- 02 SYNC SAFETY AND IDEMPOTENCY
-- ============================================================

-- SMART-POS: กันคำสั่งซิงก์ทำงานซ้ำ และกันยอดบนฐานถูกเขียนทับ
-- รันหลัง supabase_setup_sql.txt (สำรองฐานข้อมูลก่อน)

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


-- ============================================================
-- 03 OWNER RLS AND RETURN SNAPSHOTS
-- ============================================================

-- SMART-POS: เปิด RLS (เจ้าของคนเดียว), ล็อกบิล, คืนสินค้าภายใน 3 วัน
-- รันหลัง PATCH-sync-safety.sql เท่านั้น และสำรองฐานข้อมูลก่อน

-- Fresh install: owner is registered after SQL installation through bootstrap_first_owner().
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

-- Storage สำหรับรูปสินค้า: bucket สาธารณะเพื่อให้ทุกอุปกรณ์อ่านรูปได้
-- การเขียน/แก้ไข/ลบ อนุญาตเฉพาะบัญชีเจ้าของที่ผ่าน is_pos_owner()
INSERT INTO storage.buckets (id, name, public)
VALUES ('product-images', 'product-images', TRUE)
ON CONFLICT (id) DO UPDATE SET public = TRUE;

DROP POLICY IF EXISTS smart_pos_product_images_insert ON storage.objects;
CREATE POLICY smart_pos_product_images_insert ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'product-images' AND public.is_pos_owner());

DROP POLICY IF EXISTS smart_pos_product_images_update ON storage.objects;
CREATE POLICY smart_pos_product_images_update ON storage.objects
  FOR UPDATE TO authenticated
  USING (bucket_id = 'product-images' AND public.is_pos_owner())
  WITH CHECK (bucket_id = 'product-images' AND public.is_pos_owner());

DROP POLICY IF EXISTS smart_pos_product_images_delete ON storage.objects;
CREATE POLICY smart_pos_product_images_delete ON storage.objects
  FOR DELETE TO authenticated
  USING (bucket_id = 'product-images' AND public.is_pos_owner());


-- ============================================================
-- 04 REFUND ACCOUNTING AND REPORTS
-- ============================================================

-- SMART-POS 3A: คิดเงินคืน ลดหนี้/ลงเงินสดออกอัตโนมัติ และรายงานรวมรายรับรายจ่าย
-- รันเป็นไฟล์ที่ 3 ต่อจาก PATCH-security-returns.sql

CREATE TABLE IF NOT EXISTS bill_returns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  return_ref TEXT UNIQUE NOT NULL,
  bill_id UUID NOT NULL REFERENCES bills(id),
  payment_method TEXT NOT NULL,
  total NUMERIC NOT NULL,
  cash_refund NUMERIC NOT NULL DEFAULT 0,
  debt_reduced NUMERIC NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL
);
ALTER TABLE bill_returns ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON bill_returns FROM anon;
GRANT SELECT ON bill_returns TO authenticated;
DROP POLICY IF EXISTS owner_read ON bill_returns;
CREATE POLICY owner_read ON bill_returns FOR SELECT TO authenticated USING (is_pos_owner());

CREATE OR REPLACE FUNCTION process_return(p_bill_id UUID, p_items JSONB, p_full_return BOOLEAN, p_return_ref TEXT, p_at TIMESTAMPTZ)
RETURNS JSONB AS $$
DECLARE
  v_item RECORD;
  v_line bill_items%ROWTYPE;
  v_bill bills%ROWTYPE;
  v_result JSONB;
  v_gross NUMERIC := 0;
  v_net NUMERIC;
  v_debt NUMERIC;
  v_debt_cut NUMERIC := 0;
  v_cash NUMERIC := 0;
  v_id UUID := gen_random_uuid();
BEGIN
  IF NOT is_pos_owner() THEN RAISE EXCEPTION 'not owner'; END IF;
  INSERT INTO applied_operations (op_ref) VALUES ('ret:' || p_return_ref) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN
    SELECT result INTO v_result FROM applied_operations WHERE op_ref = 'ret:' || p_return_ref;
    RETURN COALESCE(v_result, jsonb_build_object('return_id', NULL, 'total', 0));
  END IF;
  SELECT * INTO v_bill FROM bills WHERE id = p_bill_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ไม่พบบิล'; END IF;
  IF p_at > now() + interval '10 minutes' OR p_at - v_bill.created_at > interval '3 days' THEN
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
    v_gross := v_gross + v_line.unit_price * v_item.quantity;
  END LOOP;
  -- เฉลี่ยส่วนลดท้ายบิลตามสัดส่วน
  v_net := ROUND(COALESCE(v_gross * v_bill.total / NULLIF(v_bill.subtotal, 0), v_gross), 2);
  IF v_bill.payment_method = 'CASH' THEN
    v_cash := v_net;
  ELSIF v_bill.payment_method = 'CREDIT' THEN
    SELECT debt INTO v_debt FROM customers WHERE id = v_bill.customer_id FOR UPDATE;
    IF FOUND THEN
      v_debt_cut := LEAST(GREATEST(v_debt, 0), v_net);
      v_cash := v_net - v_debt_cut;  -- ลูกค้าจ่ายหนี้ไปแล้วบางส่วน: คืนส่วนเกินเป็นเงินสด
      UPDATE customers SET debt = debt - v_debt_cut WHERE id = v_bill.customer_id;
    END IF;
  END IF;
  INSERT INTO bill_returns (id, return_ref, bill_id, payment_method, total, cash_refund, debt_reduced, created_at)
  VALUES (v_id, p_return_ref, p_bill_id, v_bill.payment_method, v_net, v_cash, v_debt_cut, p_at);
  UPDATE bills SET status = CASE WHEN EXISTS (SELECT 1 FROM bill_items WHERE bill_id = p_bill_id AND returned_quantity < quantity)
    THEN 'PARTIALLY_REFUNDED' ELSE 'REFUNDED' END WHERE id = p_bill_id;
  v_result := jsonb_build_object('return_id', v_id, 'total', v_net, 'cash_refund', v_cash, 'debt_reduced', v_debt_cut);
  UPDATE applied_operations SET result = v_result WHERE op_ref = 'ret:' || p_return_ref;
  RETURN v_result;
END; $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions;

-- นับตามวันที่เวลาไทยทั้งวัน (ของเดิมตัดยอดวันสุดท้ายที่ 07:00 น.)
CREATE OR REPLACE FUNCTION report_summary(p_from TEXT, p_to TEXT, p_check_refs TEXT[])
RETURNS JSONB AS $$
  WITH moves AS (
    SELECT created_at, 1 AS bills, total AS sales,
      CASE WHEN payment_method = 'CASH' THEN total ELSE 0 END AS cash_sales,
      CASE WHEN payment_method = 'TRANSFER' THEN total ELSE 0 END AS transfer_sales,
      CASE WHEN payment_method = 'CREDIT' THEN total ELSE 0 END AS credit_sales,
      0::numeric AS returns, 0::numeric AS cash_returns, 0::numeric AS transfer_returns,
      CASE WHEN payment_method = 'CASH' THEN total ELSE 0 END AS cash_in, 0::numeric AS cash_out
    FROM bills
    UNION ALL
    SELECT created_at, 0, 0, 0, 0, 0, total,
      CASE WHEN payment_method = 'CASH' THEN total ELSE 0 END,
      CASE WHEN payment_method = 'TRANSFER' THEN total ELSE 0 END,
      0, cash_refund
    FROM bill_returns
    UNION ALL
    SELECT created_at, 0, 0, 0, 0, 0, 0, 0, 0, COALESCE(income, 0), COALESCE(expense, 0) FROM cash_entries
  ), days AS (
    SELECT to_char(created_at AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD') AS date,
      SUM(bills) AS bills, SUM(sales) AS sales, SUM(cash_sales) AS cash_sales, SUM(transfer_sales) AS transfer_sales,
      SUM(credit_sales) AS credit_sales, SUM(returns) AS returns, SUM(cash_returns) AS cash_returns,
      SUM(transfer_returns) AS transfer_returns, SUM(cash_in) AS cash_in, SUM(cash_out) AS cash_out
    FROM moves
    WHERE (created_at AT TIME ZONE 'Asia/Bangkok')::date BETWEEN p_from::date AND p_to::date
    GROUP BY 1
  )
  SELECT jsonb_build_object(
    'days', COALESCE((SELECT jsonb_agg(to_jsonb(days)) FROM days), '[]'::jsonb),
    'known_refs', COALESCE((SELECT jsonb_agg(ref) FROM (
      SELECT bill_number AS ref FROM bills WHERE bill_number = ANY(p_check_refs)
      UNION ALL SELECT return_ref FROM bill_returns WHERE return_ref = ANY(p_check_refs)
      UNION ALL SELECT operation_ref::text FROM cash_entries WHERE operation_ref::text = ANY(p_check_refs)
    ) refs), '[]'::jsonb));
$$ LANGUAGE sql STABLE;


-- ============================================================
-- 05 FINAL SALE RPC
-- ============================================================

-- SMART-POS v1.0.0: ปรับ RPC create_sale ให้ตรวจสอบและตัดสต็อกแบบ atomic
-- ใช้หลัง supabase_setup_sql.txt, PATCH-sync-safety.sql และ PATCH-security-returns.sql
-- ไฟล์นี้เป็น patch สำหรับตรวจทานเท่านั้น ยังไม่ควรรันกับฐานข้อมูลจริงก่อนสำรองข้อมูลและทดสอบบนฐานทดสอบ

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


-- ============================================================
-- 06 REQUIRED TABLE PERMISSIONS
-- ============================================================

-- SMART-POS v1.0.0
-- แก้สิทธิ์การเข้าถึงตารางที่ระบบซิงก์และดึงข้อมูลหลักใช้งาน
-- รันใน Supabase Dashboard > SQL Editor ด้วยสิทธิ์เจ้าของโปรเจกต์
-- ไม่ลบข้อมูล ไม่แก้โครงสร้างตาราง และไม่ปิด RLS

GRANT USAGE ON SCHEMA public TO authenticated;

-- แอปต้องอ่านและ upsert รุ่นสินค้า/ราคา/บาร์โค้ด
GRANT SELECT, INSERT, UPDATE
ON TABLE public.product_variants
TO authenticated;

-- แอปอ่านรายการสินค้าที่ถูกลบเพื่อให้ทุกอุปกรณ์ตรงกัน
GRANT SELECT
ON TABLE public.product_deletions
TO authenticated;

-- ตรวจสอบสิทธิ์ระดับตาราง
SELECT table_name, privilege_type
FROM information_schema.role_table_grants
WHERE grantee = 'authenticated'
  AND table_schema = 'public'
  AND table_name IN ('product_variants', 'product_deletions')
ORDER BY table_name, privilege_type;

-- ตรวจสอบนโยบาย RLS ที่เกี่ยวข้อง
SELECT tablename, policyname, cmd, roles
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename IN ('product_variants', 'product_deletions')
ORDER BY tablename, policyname;


COMMIT;
