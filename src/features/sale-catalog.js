// ========================================
// ระบบแสดงสินค้าในหน้าขาย
// ทำหน้าที่กรองหมวดหมู่ ค้นหา แบ่งหน้า และเพิ่มสินค้าลงตะกร้า
// ========================================
export function createSaleCatalog({ $, esc, state, money, getDataVersion, getProductGroups, addToCart, playSoundEffect, saveState, renderCart, animateCart, notify }) {
  // สถานะการเลือกหมวดหมู่และหน้ารายการสินค้า
  let activeCategory = null;
  let activeSaleGroupId = null;
function getVariantRows() {
  return state.products.filter(p => p.active !== false).flatMap(product => (product.variants || []).filter(v => v.active !== false).map(variant => ({ product, variant })));
}

function renderCategories() {
  const roots = state.categories.filter(c => !c.parentId).sort((a,b) => Number(a.displayOrder || 0) - Number(b.displayOrder || 0));
  const selectedChild = state.categories.find(c => c.id === activeCategory && c.parentId);
  const childParentId = selectedChild?.parentId || activeCategory;
  const children = childParentId ? state.categories.filter(c => c.parentId === childParentId) : [];
  const buttons = [
    `<button class="chip ${activeCategory === null ? 'active' : ''}" data-category="">ทั้งหมด</button>`,
    ...roots.map(c => `<button class="chip ${activeCategory === c.id || (selectedChild && selectedChild.parentId === c.id) ? 'active' : ''}" data-category="${esc(c.id)}">${esc(c.icon || '📁')} ${esc(c.name)}</button>`),
    ...children.map(c => `<button class="chip ${activeCategory === c.id ? 'active' : ''}" data-category="${esc(c.id)}">↳ ${esc(c.name)}</button>`)
  ];
  $('sale-categories').innerHTML = buttons.join('');
}

function selectCategory(id) {
  activeCategory = id || null;
  activeSaleGroupId = null;
  salePage = 1;
  renderCategories(); renderSaleProducts();
}

// ---- หน้าขาย: ดัชนีค้นหา + แสดงทีละหน้า (เลือกได้ 50,100,200,500,1000,ทั้งหมด) + การ์ดกลุ่มสินค้า ----
let salePage = 1;
const saleIndex = { version: -1, rows: [], byVariant: new Map() };

function getSalePageSize(total) {
  const el = $('sale-page-size');
  const val = el ? el.value : '50';
  if (val === 'all') return Math.max(1, total);
  return Math.max(1, Number(val) || 50);
}

function buildSaleIndex() {
  const rows = [], byVariant = new Map();
  for (const product of state.products) {
    if (product.active === false) continue;
    for (const variant of product.variants || []) {
      if (variant.active === false) continue;
      const text = [product.name, product.code, variant.name, variant.barcode, variant.sku, ...(variant.fractions || []).flatMap(f => [f.name, f.barcode])]
        .map(v => String(v || '')).join('\u0001').toLocaleLowerCase('th');
      const entry = { product, variant, text };
      rows.push(entry); byVariant.set(variant.id, entry);
    }
  }
  saleIndex.rows = rows; saleIndex.byVariant = byVariant; saleIndex.version = getDataVersion();
}

function ensureSaleIndex() { if (saleIndex.version !== getDataVersion()) buildSaleIndex(); }

function saleGroupCardHtml(group, count, minPrice, maxPrice, coverUrl) {
  const priceLabel = minPrice === maxPrice ? money(minPrice) : `${money(minPrice)} - ${money(maxPrice)}`;
  return `
    <div class="product-card group-card">
      <button class="product-main" data-open-group="${esc(group.id)}" style="display:block;width:100%;padding:0;text-align:left;background:transparent;color:inherit">
        ${coverUrl ? `<img src="${esc(coverUrl)}" alt="${esc(group.name)}" loading="lazy" decoding="async">` : '<div style="height:105px;display:grid;place-items:center;background:#dbeafe;font-size:34px">🗂️</div>'}
        <div class="pbody">
          <div class="pname">${esc(group.name)}</div>
          <div class="group-badge">กลุ่มสินค้า · ${count} รายการ</div>
          <div class="price">${priceLabel}</div>
        </div>
      </button>
    </div>`;
}

function saleCardHtml({ product, variant }) {
  const img = product.imageLocalData || product.imageUrl || product.imageRemoteUrl;
  return `
    <div class="product-card">
      <button class="product-main" data-add="${esc(variant.id)}" style="display:block;width:100%;padding:0;text-align:left;background:transparent;color:inherit">
        ${img ? `<img src="${esc(img)}" alt="${esc(product.name)}" loading="lazy" decoding="async">` : '<div style="height:105px;display:grid;place-items:center;background:#eff6ff;font-size:30px">📦</div>'}
        <div class="pbody"><div class="pname">${esc(product.name)}${variant.name && variant.name !== 'ปกติ' ? ` · ${esc(variant.name)}` : ''}</div><div class="price">${money(variant.price)}</div><div class="stock">คงเหลือ ${Number(variant.stock || 0).toLocaleString('th-TH')}</div></div>
      </button>
      ${(variant.fractions || []).length ? `<div style="padding:0 8px 8px;display:grid;gap:5px">${variant.fractions.map(f => `<button class="chip" data-add-fraction="${esc(f.id)}" data-variant="${esc(variant.id)}">✂ ${esc(f.name)} · ${money(f.price)}</button>`).join('')}</div>` : ''}
    </div>`;
}

function emptyReason() {
  if (!state.products.length) return 'ยังไม่มีสินค้า';
  if (!saleIndex.rows.length) return 'สินค้าทั้งหมดถูกตั้งเป็น "เลิกขาย" หรือปิดรุ่น — เปิดขายได้ที่หน้าจัดการสินค้า';
  return 'ไม่พบสินค้าตามคำค้นหรือหมวดหมู่ที่เลือก';
}

function renderSaleProducts() {
  buildSaleIndex(); // สร้างใหม่ทุกครั้ง กันดัชนีค้างเมื่อข้อมูลเปลี่ยนโดยไม่ได้แจ้งเวอร์ชัน
  if (activeCategory && !state.categories.some(c => c.id === activeCategory)) activeCategory = null;
  const rawQuery = $('sale-search').value.trim();
  const tokens = rawQuery.toLocaleLowerCase('th').split(/\s+/).filter(Boolean);
  let categorySet = null;
  if (activeCategory) {
    categorySet = new Set([activeCategory]);
    for (const c of state.categories) if (c.parentId === activeCategory) categorySet.add(c.id);
  }
  const groups = getProductGroups();
  const groupBanner = $('sale-group-banner');
  const groupNameEl = $('sale-group-name');

  let displayItems = [];
  if (activeSaleGroupId) {
    const grp = groups.find(g => g.id === activeSaleGroupId);
    if (!grp) {
      activeSaleGroupId = null;
      if (groupBanner) groupBanner.classList.add('hidden');
    } else {
      if (groupBanner) groupBanner.classList.remove('hidden');
      if (groupNameEl) groupNameEl.textContent = grp.name;
      const memberIds = new Set(grp.productIds || []);
      displayItems = saleIndex.rows
        .filter(({ product, text }) => memberIds.has(product.id) && tokens.every(token => text.includes(token)))
        .map(entry => ({ kind: 'product', entry }));
    }
  }

  if (!activeSaleGroupId) {
    if (groupBanner) groupBanner.classList.add('hidden');
    const filtered = saleIndex.rows.filter(({ product, text }) =>
      (!categorySet || (product.categoryIds || []).some(id => categorySet.has(id))) && tokens.every(token => text.includes(token)));

    if (!tokens.length && groups.length) {
      const groupedProductIds = new Set();
      for (const grp of groups) {
        const members = filtered.filter(({ product }) => (grp.productIds || []).includes(product.id));
        if (members.length > 0) {
          for (const m of members) groupedProductIds.add(m.product.id);
          const prices = members.map(m => Number(m.variant.price || 0));
          const minPrice = Math.min(...prices);
          const maxPrice = Math.max(...prices);
          const cover = grp.imageUrl || members[0].product.imageLocalData || members[0].product.imageUrl || members[0].product.imageRemoteUrl || '';
          displayItems.push({ kind: 'group', group: grp, count: members.length, minPrice, maxPrice, cover });
        }
      }
      for (const entry of filtered) {
        if (!groupedProductIds.has(entry.product.id)) {
          displayItems.push({ kind: 'product', entry });
        }
      }
    } else {
      displayItems = filtered.map(entry => ({ kind: 'product', entry }));
    }
  }

  const pageSize = getSalePageSize(displayItems.length);
  const pageCount = Math.max(1, Math.ceil(displayItems.length / pageSize));
  salePage = Math.min(Math.max(1, salePage), pageCount);
  const first = (salePage - 1) * pageSize;
  const visible = displayItems.slice(first, first + pageSize);

  $('sale-products').innerHTML = visible.length
    ? visible.map(item => item.kind === 'group'
        ? saleGroupCardHtml(item.group, item.count, item.minPrice, item.maxPrice, item.cover)
        : saleCardHtml(item.entry)).join('')
    : '<div class="empty" style="grid-column:1/-1">' + esc(emptyReason()) + '</div>';

  $('sale-page-label').textContent = `แสดง ${displayItems.length ? first + 1 : 0}-${first + visible.length} จาก ${displayItems.length.toLocaleString('th-TH')} รายการ · หน้า ${salePage}/${pageCount}`;
  $('sale-page-prev').disabled = salePage <= 1;
  $('sale-page-next').disabled = salePage >= pageCount;
  $('sale-pager').classList.toggle('hidden', displayItems.length <= pageSize);
}

function changeSalePage(delta) {
  salePage = Math.max(1, salePage + delta);
  renderSaleProducts();
  $('sale-products').scrollIntoView({ block: 'start', behavior: 'smooth' });
}

async function handleSaleGridClick(event) {
  const groupButton = event.target.closest('[data-open-group]');
  if (groupButton) {
    activeSaleGroupId = groupButton.dataset.openGroup;
    salePage = 1;
    renderSaleProducts();
    return;
  }
  const fractionButton = event.target.closest('[data-add-fraction]');
  const addButton = fractionButton ? null : event.target.closest('[data-add]');
  const variantId = fractionButton?.dataset.variant || addButton?.dataset.add;
  if (!variantId) return;
  ensureSaleIndex();
  const entry = saleIndex.byVariant.get(variantId);
  if (!entry) return;
  const fraction = fractionButton ? entry.variant.fractions?.find(f => f.id === fractionButton.dataset.addFraction) : null;
  if (fractionButton && !fraction) return;
  try {
    addToCart(entry.variant, entry.product, fraction);
    playSoundEffect('price', state.settings.soundEnabled);
    await saveState();
    renderCart(); animateCart();
  } catch (error) {
    notify(error.message || String(error), 'warning');
  }
}


  // ส่งฟังก์ชันให้ app.js เรียกใช้ โดยไม่เปิดเผยตัวแปรภายใน
  return {
    getVariantRows, renderCategories, selectCategory, renderSaleProducts, changeSalePage, handleSaleGridClick,
    resetPage() { salePage = 1; },
    clearSelection() { activeCategory = null; activeSaleGroupId = null; salePage = 1; },
    clearCategory(id) { if (activeCategory === id) activeCategory = null; },
    clearGroup() { activeSaleGroupId = null; salePage = 1; },
    getActiveCategory() { return activeCategory; },
    getActiveGroup() { return activeSaleGroupId; }
  };
}
