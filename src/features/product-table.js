// ตารางสินค้าแบบแก้ในช่องได้: สร้าง HTML ของแต่ละช่อง และตรวจ/บันทึกค่าที่แก้ (ไม่แตะ DOM)
export const TABLE_COLUMNS = [
  { id:'image', label:'รูป' },
  { id:'code', label:'รหัส' },
  { id:'name', label:'ชื่อสินค้า' },
  { id:'variant', label:'รุ่น/ขนาด' },
  { id:'barcode', label:'บาร์โค้ด' },
  { id:'price', label:'ราคาขาย' },
  { id:'cost', label:'ราคาทุน' },
  { id:'stock', label:'คงเหลือ' },
  { id:'minimum', label:'ขั้นต่ำ' },
  { id:'category', label:'หมวดหมู่' },
  { id:'status', label:'สถานะ' },
  { id:'note', label:'ข้อสังเกต' }
];

const norm = value => String(value || '').trim().toLocaleLowerCase('th');

export function rowNotes(product, variant) {
  const price = Number(variant.price), cost = Number(variant.costPrice), notes = [];
  if (!price) notes.push('ราคาขายเป็น 0');
  if (!cost) notes.push('ไม่มีทุน');
  else if (price && price < cost) notes.push('ขายต่ำกว่าทุน');
  if (variant.active === false) notes.push('ปิดรุ่นนี้');
  if ((variant.fractions || []).length) notes.push(`แบ่งขาย: ${variant.fractions.map(f => f.name).join(', ')}`);
  return notes.join(' · ');
}

export function cellHtml(column, { product, variant }, { esc, categories, categoryLabel }) {
  const input = (field, value, extra = '') =>
    `<input class="cell-input" data-field="${field}" data-variant="${esc(variant.id)}" value="${esc(value ?? '')}" aria-label="${esc(TABLE_COLUMNS.find(c => c.id === field).label)} ${esc(product.name)}" ${extra}>`;
  const number = (field, value) => input(field, value, 'type="number" min="0" step="any" inputmode="decimal"');
  if (column === 'image') {
    const src = product.imageLocalData || (String(product.imageUrl || '').startsWith('data:') ? product.imageUrl : '');
    return `<div class="cell-image" data-image="${esc(product.id)}"><button type="button" class="thumb" data-pick-image="${esc(product.id)}" title="คลิกเพื่อเปลี่ยนรูป">${src ? `<img src="${esc(src)}" alt="" loading="lazy">` : '<span>+ รูป</span>'}</button>${src ? `<button type="button" class="thumb-remove" data-remove-image="${esc(product.id)}" title="เอารูปออก">×</button>` : ''}</div>`;
  }
  if (column === 'code') return input('code', product.code);
  if (column === 'name') return input('name', product.name);
  if (column === 'variant') return input('variant', variant.name);
  if (column === 'barcode') return input('barcode', variant.barcode);
  if (column === 'price') return number('price', variant.price);
  if (column === 'cost') return number('cost', variant.costPrice);
  if (column === 'stock') return number('stock', variant.stock ?? 0);
  if (column === 'minimum') return number('minimum', product.minStockAlert || 0);
  if (column === 'category') {
    const ids = product.categoryIds || [];
    const many = ids.length > 1 ? `<option value="__keep" selected>${esc(categories.filter(c => ids.includes(c.id)).map(categoryLabel).join(', '))}</option>` : '';
    return `<select class="cell-input" data-field="category" data-variant="${esc(variant.id)}" aria-label="หมวดหมู่ ${esc(product.name)}">${many}<option value="">-</option>${categories.map(c => `<option value="${esc(c.id)}" ${ids.length === 1 && ids[0] === c.id ? 'selected' : ''}>${esc(categoryLabel(c))}</option>`).join('')}</select>`;
  }
  if (column === 'status') {
    const active = product.active !== false;
    return `<select class="cell-input" data-field="status" data-variant="${esc(variant.id)}" aria-label="สถานะ ${esc(product.name)}"><option value="active" ${active ? 'selected' : ''}>กำลังขาย</option><option value="inactive" ${active ? '' : 'selected'}>เลิกขาย</option></select>`;
  }
  return `<span class="muted cell-note" data-note="${esc(variant.id)}">${esc(rowNotes(product, variant))}</span>`;
}

/**
 * ตรวจและเขียนค่าที่แก้ลงในสินค้า (ยกเว้น stock และ status ที่ต้องผ่านคิวซิงก์เฉพาะ)
 * โยน Error เมื่อค่าไม่ถูกต้อง โดยไม่แก้อะไร คืน false ถ้าค่าเท่าเดิม
 */
export function applyCellEdit(products, product, variant, field, raw) {
  const text = String(raw ?? '').trim();
  const number = label => {
    const value = Number(text);
    if (!text || !Number.isFinite(value) || value < 0) throw new Error(`${label} ต้องเป็นตัวเลขตั้งแต่ 0 ขึ้นไป`);
    return value;
  };
  const set = (target, key, value) => {
    if ((target[key] ?? '') === value) return false;
    target[key] = value;
    product.dirty = true;
    product.editRev = (product.editRev || 0) + 1;
    return true;
  };
  if (field === 'name') {
    if (!text) throw new Error('กรุณาระบุชื่อสินค้า');
    return set(product, 'name', text);
  }
  if (field === 'code') {
    if (text && products.some(p => p.id !== product.id && norm(p.code) === norm(text))) throw new Error(`รหัสสินค้าซ้ำ: ${text}`);
    return set(product, 'code', text);
  }
  if (field === 'variant') {
    if (!text) throw new Error('กรุณาระบุชื่อรุ่นหรือหน่วย');
    return set(variant, 'name', text);
  }
  if (field === 'barcode') {
    if (text) for (const p of products) for (const v of p.variants || []) {
      const values = [v === variant ? '' : v.barcode, v.sku, ...(v.fractions || []).map(f => f.barcode)];
      if (values.some(value => norm(value) === norm(text))) throw new Error(`บาร์โค้ดซ้ำ: ${text}`);
    }
    return set(variant, 'barcode', text);
  }
  if (field === 'price') return set(variant, 'price', Math.round(number('ราคาขาย') * 100) / 100);
  if (field === 'cost') {
    const cost = number('ราคาทุน');
    if (!set(variant, 'costPrice', cost)) return false;
    variant.costEdited = true;
    if (!variant.stockSeeded) variant.openingCostPrice = cost;
    return true;
  }
  if (field === 'minimum') return set(product, 'minStockAlert', number('สต็อกขั้นต่ำ'));
  if (field === 'category') {
    if (text === '__keep') return false;
    const next = text ? [text] : [];
    if (JSON.stringify(product.categoryIds || []) === JSON.stringify(next)) return false;
    product.categoryIds = next; product.dirty = true; product.editRev = (product.editRev || 0) + 1;
    return true;
  }
  throw new Error(`ไม่รองรับการแก้ช่อง ${field}`);
}
