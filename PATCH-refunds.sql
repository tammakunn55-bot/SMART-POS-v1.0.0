-- SMART-POS 3A: คิดเงินคืน ลดหนี้/ลงเงินสดออกอัตโนมัติ และรายงานรวมรายรับรายจ่าย
-- รันเป็นไฟล์ที่ 3 ต่อจาก PATCH-security-returns.sql
BEGIN;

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

COMMIT;
