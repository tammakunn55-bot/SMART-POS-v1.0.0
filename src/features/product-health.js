// ตรวจข้อมูลสินค้าเชิงคุณภาพและวิเคราะห์สินค้าซ้ำ (ฟังก์ชันล้วน ไม่แตะ DOM / ฐานข้อมูล)

// ทำชื่อให้เทียบกันได้: ต่างกันแค่ช่องว่าง ตัวพิมพ์ เครื่องหมายนิ้ว หรือ x/× ถือว่าชื่อเดียวกัน
// ตัวเลขและขนาดไม่ถูกแตะ (1/2" กับ 1-1/2" ต้องเป็นคนละสินค้า)
export function normalizeName(value) {
  return String(value ?? '').normalize('NFC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[“”″]|''/g, '"').replace(/[‘’′]/g, "'")
    .toLocaleLowerCase('th')
    .replace(/(?<=[\d"])\s*[x×*]\s*(?=\d)/g, 'x')
    .replace(/\s+/g, ' ').trim();
}

const activeVariants = product => (product.variants || []).filter(v => v && v.active !== false);
const variantKey = v => `${normalizeName(v.name)}|${Number(v.price)}|${Number(v.costPrice)}|` +
  (v.fractions || []).map(f => `${normalizeName(f.name)}:${Number(f.ratio)}:${Number(f.price)}`).sort().join(',');
const totalStock = product => activeVariants(product).reduce((sum, v) => sum + (Number(v.stock) || 0), 0);

// แนะนำตัวที่ควรเก็บ: ครอบคลุมรุ่นมาก > มีสต็อก > มีบาร์โค้ด > มีรูป > มีรหัส
function keeperScore(product) {
  const variants = activeVariants(product);
  const hasImage = product.imageUrl || product.imageLocalData || product.imageRemoteUrl ? 1 : 0;
  const hasBarcode = variants.filter(v => v.barcode || (v.fractions || []).some(f => f.barcode)).length;
  return [
    hasImage, // 1. ต้องการสินค้าที่มีรูปก่อนเสมอ (รูปมาก่อน)
    totalStock(product), // 2. มีจำนวนสต็อกคงเหลือจริง
    hasBarcode, // 3. มีรหัสบาร์โค้ดสำหรับสแกนขาย
    new Set(variants.map(variantKey)).size, // 4. ความหลากหลายของรุ่นสินค้า
    product.code ? 1 : 0 // 5. มีรหัสสินค้า (Auto-SKU)
  ];
}const compareScore = (a, b) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return b[i] - a[i]; return 0; };

/**
 * กลุ่มสินค้าที่เปิดขายอยู่และชื่อซ้ำกัน
 * safe=true: ตัวที่จะปิดไม่มีอะไรที่ตัวที่เก็บไว้ไม่มี (รุ่น/ราคา/ทุนตรงกัน ไม่มีสต็อก บาร์โค้ด รหัส หรือรูปของตัวเอง)
 */
export function findDuplicateGroups(products = []) {
  const byName = new Map();
  for (const product of products) {
    if (!product || typeof product !== 'object' || product.active === false) continue;
    const key = normalizeName(product.name);
    if (!key) continue;
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(product);
  }
  return [...byName.entries()].filter(([, list]) => list.length > 1).map(([key, list]) => {
    const sorted = [...list].sort((a, b) => compareScore(keeperScore(a), keeperScore(b)));
    const keeper = sorted[0];
    return { key, products: sorted, keeperId: keeper.id, safe: sorted.slice(1).every(other => isRedundant(other, keeper)) };
  });
}

export function isRedundant(other, keeper) {
  const kept = new Set(activeVariants(keeper).map(variantKey));
  const barcodes = p => activeVariants(p).flatMap(v => [v.barcode, v.sku, ...(v.fractions || []).map(f => f.barcode)]).filter(Boolean);
  const keptCodes = new Set(barcodes(keeper));
  return activeVariants(other).every(v => kept.has(variantKey(v)) && !(Number(v.stock) > 0))
    && barcodes(other).every(code => keptCodes.has(code))
    && (!other.code || other.code === keeper.code)
    && !(other.imageUrl || other.imageLocalData || other.imageRemoteUrl);
}

/**
 * ปิดขายตัวซ้ำ (ไม่ลบ เปิดคืนได้ ประวัติการขายอยู่ครบ) ไม่ย้ายหรือบวกสต็อก เพราะอาจเป็นการนับซ้ำ
 * คืนรายการสินค้าที่ถูกเปลี่ยน
 */
export function deactivateDuplicates(group, keeperId = group.keeperId) {
  if (!group.products.some(p => p.id === keeperId)) throw new Error('ไม่พบสินค้าที่เลือกเก็บไว้');
  const changed = group.products.filter(p => p.id !== keeperId && p.active !== false);
  for (const product of changed) { product.active = false; product.dirty = true; }
  return changed;
}

// คำเตือนคุณภาพข้อมูล (สินค้าที่เลิกขายแล้วไม่นับ)
export function inspectProductQuality(products = []) {
  const findings = [];
  const add = (type, product, variant, detail) => findings.push({
    type, productId: product.id || '', variantId: variant?.id || '', fractionId: '',
    productName: String(product.name || '').trim() || 'สินค้าไม่มีชื่อ', detail
  });
  for (const group of findDuplicateGroups(products)) {
    for (const product of group.products) add('product-name-duplicate', product, activeVariants(product)[0], `ชื่อสินค้าซ้ำ ${group.products.length} รายการ`);
  }
  for (const product of products) {
    if (!product || typeof product !== 'object' || product.active === false) continue;
    if (/\uFFFD/.test(String(product.name || ''))) add('name-encoding', product, activeVariants(product)[0], 'ชื่อมีตัวอักษรเสีย (ปัญหาการเข้ารหัสไฟล์)');
    const names = new Map();
    for (const variant of activeVariants(product)) {
      const key = normalizeName(variant.name);
      if (key) names.set(key, [...(names.get(key) || []), variant]);
      const price = Number(variant.price), cost = Number(variant.costPrice);
      const label = String(variant.name || '').trim() || 'ไม่มีชื่อรุ่น';
      if (price === 0) add('price-zero', product, variant, `${label}: ราคาขายเป็น 0`);
      else if (cost > 0 && price > 0 && price < cost) add('price-below-cost', product, variant, `${label}: ราคาขาย ${price} ต่ำกว่าทุน ${cost}`);
      if (cost === 0) add('cost-zero', product, variant, `${label}: ไม่มีราคาทุน`);
    }
    for (const list of names.values()) if (list.length > 1) {
      for (const variant of list) add('variant-name-duplicate', product, variant, `ชื่อรุ่น/หน่วยซ้ำ: ${String(variant.name).trim()}`);
    }
  }
  return findings;
}

const WARNINGS = new Set(['product-name-duplicate', 'price-zero', 'price-below-cost', 'cost-zero', 'variant-name-duplicate']);
export const severityOf = type => (WARNINGS.has(type) ? 'warning' : 'error');

export const TYPE_LABELS = {
  'product-name-duplicate': 'ชื่อสินค้าซ้ำ', 'price-zero': 'ราคาขายเป็น 0', 'price-below-cost': 'ขายต่ำกว่าทุน',
  'cost-zero': 'ไม่มีราคาทุน', 'variant-name-duplicate': 'ชื่อรุ่นซ้ำ', 'barcode-duplicate': 'บาร์โค้ดซ้ำ',
  'product-code-duplicate': 'รหัสสินค้าซ้ำ', 'fraction-name-duplicate': 'หน่วยย่อยซ้ำ', 'variant-stock': 'สต็อกผิด'
};

export function findingsToCsv(findings) {
  // กันสูตรใน Excel: ค่าที่ขึ้นต้นด้วย = + - @ ถูกเติม ' นำหน้า
  const cell = value => { const text = String(value ?? ''); return `"${(/^[=+\-@\t\r]/.test(text) ? `'${text}` : text).replaceAll('"', '""')}"`; };
  const rows = [['ระดับ', 'ประเภท', 'สินค้า', 'รายละเอียด', 'รหัสภายใน'],
    ...findings.map(f => [severityOf(f.type) === 'error' ? 'ผิดพลาด' : 'ควรตรวจ', TYPE_LABELS[f.type] || f.type, f.productName, f.detail, f.productId])];
  return '\ufeff' + rows.map(row => row.map(cell).join(',')).join('\r\n');
}

// แยกสินค้าที่จะนำเข้าซึ่งชื่อซ้ำกับของเดิมออก กันการนำเข้าไฟล์เดิมสองรอบ
export function splitExistingNames(imported, existing) {
  const known = new Set(existing.map(p => normalizeName(p.name)).filter(Boolean));
  return {
    fresh: imported.filter(p => !known.has(normalizeName(p.name))),
    repeated: imported.filter(p => known.has(normalizeName(p.name)))
  };
}

// แก้อัตโนมัติเฉพาะเรื่องที่คำนวณได้แน่นอน ตามตัวเลือกของผู้ใช้
// ids = รหัสรุ่นที่ผู้ใช้ติ๊กเลือก (ว่าง = ทุกรุ่น)
export function autoFixProducts(products, { price = false, names = false, profit = 20, ids = new Set() } = {}) {
  const touched = new Set();
  let fixed = 0;
  for (const product of products) {
    if (product.active === false) continue;
    const used = new Set();
    for (const variant of activeVariants(product)) {
      const picked = !ids.size || ids.has(variant.id);
      const cost = Number(variant.costPrice), current = Number(variant.price);
      if (price && picked && cost > 0 && current < cost) {
        variant.price = Math.ceil(cost * (1 + profit / 100) * 100) / 100;
        touched.add(product); fixed++;
      }
      let name = String(variant.name || '').trim();
      if (names && picked && name && used.has(normalizeName(name))) {
        let n = 2;
        while (used.has(normalizeName(`${name} (${n})`))) n++;
        variant.name = name = `${name} (${n})`;
        touched.add(product); fixed++;
      }
      used.add(normalizeName(name));
    }
  }
  for (const product of touched) product.dirty = true;
  return { touched: [...touched], fixed };
}
