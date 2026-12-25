-- ปุ่ม "คืนค่าเริ่มต้น": ล้างข้อมูลร้านทั้งหมด คงบัญชีผู้ใช้ (app_users) ไว้
-- รันใน Supabase SQL Editor หนึ่งครั้ง
CREATE OR REPLACE FUNCTION public.pos_factory_reset(p_confirm text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (SELECT 1 FROM app_users WHERE auth_user_id = auth.uid()) THEN
    RAISE EXCEPTION 'ไม่มีสิทธิ์ล้างข้อมูล';
  END IF;
  IF p_confirm IS DISTINCT FROM 'RESET' THEN
    RAISE EXCEPTION 'คำยืนยันไม่ถูกต้อง';
  END IF;

  -- บันทึกสินค้าที่ลบ เพื่อให้เครื่องอื่นลบตาม
  INSERT INTO product_deletions (product_id, updated_at)
  SELECT id, now() FROM products
  ON CONFLICT (product_id) DO UPDATE SET updated_at = now();

  TRUNCATE bill_returns, bill_items, bills, cash_entries, accounts_payable,
    purchase_order_items, purchase_orders, product_categories, product_fractions,
    product_variants, products, categories, customers, suppliers;
END $$;

REVOKE ALL ON FUNCTION public.pos_factory_reset(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pos_factory_reset(text) TO authenticated;
