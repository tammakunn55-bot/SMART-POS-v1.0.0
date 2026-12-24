// วิเคราะห์สถานะและปัญหาของระบบ
import { getState, saveState } from '../data/repository.js';
import { queueList, queueDelete } from '../data/idb.js';
import { getSupabase } from '../data/supabase.js';

const STD_PVC_SIZES = [
  '4 หุน', '6 หุน', '1 นิ้ว', '1 1/4 นิ้ว',
  '1 1/2 นิ้ว', '2 นิ้ว', '2 1/2 นิ้ว', '3 นิ้ว', '4 นิ้ว'
];

const SIZE_REGEX = /(\d+(?:\s+\d+\/\d+)?\s*(?:นิ้ว|หุน|มม\.|ซม\.|เมตร|ลิตร|เบอร์|กก\.|กิโล|ม้วน|แกลลอน)|\d+\/\d+"|\d+(?:\.\d+)?")/i;

const CATEGORY_RULES = [
  { test: /ท่อ.*(pvc|พีวีซี)/i, main: 'PVC', sub: 'PIP', label: 'ประปา PVC / ท่อ' },
  { test: /(ข้อต่อ|ข้องอ|สามทาง|สี่ทาง|ฝาครอบ|นิปเปิล|ยูเนี่ยน|วาล์ว).*(pvc|พีวีซี)?/i, main: 'PVC', sub: 'FIT', label: 'ประปา PVC / ข้อต่อ' },
  { test: /(เกลียวปล่อย|น็อต|สกรู|พุ๊ก|แหวนอีแปะ|สตัด)/i, main: 'SCR', sub: 'WD', label: 'น็อตสกรู / เกลียวปล่อย' },
  { test: /(สายไฟ|thw|vct|vaf|เบรคเกอร์|ปลั๊ก|สวิตช์|เทปพันสายไฟ)/i, main: 'ELC', sub: 'WIR', label: 'ไฟฟ้า / สายไฟและอุปกรณ์' },
  { test: /(ก๊อก|ก็อก|สายน้ำดี|ฝักบัว|สะดืออ่าง)/i, main: 'TAP', sub: 'PLU', label: 'สุขภัณฑ์ / ก๊อกน้ำ' },
  { test: /(สี|ทินเนอร์|เคมีโป้ว|กาว|ซิลิโคน|แลคเกอร์)/i, main: 'CHM', sub: 'PNT', label: 'สีและเคมีภัณฑ์' },
  { test: /(คีม|ไขควง|ประแจ|ค้อน|เลื่อย|สว่าน|ใบตัด|ตลับเมตร)/i, main: 'TLS', sub: 'HND', label: 'เครื่องมือช่าง' }
];

export function initSystemAnalyzer(containerId = 'analyzer-container') {
  const container = document.getElementById(containerId);
  if (!container) return;

  container.innerHTML = `
    <div class="stack">
      <div class="card stack" style="border-left: 5px solid var(--blue);">
        <div class="row between">
          <h2 style="margin:0;font-size:18px;">📡 ศูนย์ตรวจสอบ วิเคราะห์ และจัดการระบบครบวงจร</h2>
          <button class="btn primary small" id="analyzer-refresh" type="button">🔄 รีเฟรชข้อมูล</button>
        </div>
        <div id="analyzer-status-grid" class="stat-grid" style="grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); margin-top:8px;"></div>
        <div id="sync-queue-panel" class="hidden notice error stack" style="margin-top:8px; padding:12px;"></div>
      </div>

      <div class="row" style="border-bottom: 2px solid var(--line); padding-bottom: 8px; gap: 8px; flex-wrap: wrap;">
        <button class="chip active" data-tab="data-health" type="button">📋 ตรวจราคา & ทุน</button>
        <button class="chip" data-tab="category-sku" type="button">🏷️ หมวดหมู่ & Auto-SKU</button>
        <button class="chip" data-tab="size-pvc" type="button">✂️ แยกขนาด & เมทริกซ์ PVC</button>
        <button class="chip" data-tab="fraction-builder" type="button">📦 แบ่งขาย & แพ็กย่อย</button>
      </div>

      <div id="analyzer-panel-content" class="stack" style="margin-top: 8px;"></div>
    </div>
  `;

  let activeTab = 'data-health';

  async function renderActiveTab() {
    const panel = document.getElementById('analyzer-panel-content');
    if (!panel) return;
    const products = getState().products || [];

    if (activeTab === 'data-health') renderDataHealth(panel, products, refreshAll);
    else if (activeTab === 'category-sku') renderCategoryAndSku(panel, products, refreshAll);
    else if (activeTab === 'size-pvc') renderSizeAndPvc(panel, products, refreshAll);
    else if (activeTab === 'fraction-builder') renderFractionBuilder(panel, products, refreshAll);
  }

  async function refreshAll() {
    await renderStatusHeader();
    await renderActiveTab();
  }

  container.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      container.querySelectorAll('[data-tab]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      activeTab = btn.dataset.tab;
      renderActiveTab();
    });
  });

  document.getElementById('analyzer-refresh')?.addEventListener('click', refreshAll);
  refreshAll();
}

async function renderStatusHeader() {
  const grid = document.getElementById('analyzer-status-grid');
  const queuePanel = document.getElementById('sync-queue-panel');
  if (!grid) return;

  const state = getState();
  const products = state.products || [];
  const queue = await queueList();
  const failedOps = queue.filter((op) => op.status === 'failed');

  let rlsStatus = navigator.onLine ? 'กำลังตรวจสอบ...' : '⚠️ ออฟไลน์';
  let isOwner = false;

  if (navigator.onLine) {
    try {
      const client = await getSupabase();
      if (client) {
        const { data, error } = await client.rpc('is_pos_owner');
        isOwner = !error && Boolean(data);
        rlsStatus = error ? '❌ เชื่อมต่อผิดพลาด' : (isOwner ? '✅ ผ่านสิทธิ์เจ้าของร้าน' : '❌ ไม่มีสิทธิ์ pos_owners');
      } else {
        rlsStatus = '⚠️ ยังไม่ได้ตั้งค่า Supabase';
      }
    } catch (err) {
      rlsStatus = `❌ ${err.message}`;
    }
  }

  grid.innerHTML = `
    <div class="stat" style="padding:10px;">
      <span class="muted" style="font-size:12px;">สถานะเครือข่าย & สิทธิ์</span>
      <strong style="font-size:15px; color:${isOwner ? 'var(--green)' : 'var(--danger)'};">${rlsStatus}</strong>
    </div>
    <div class="stat" style="padding:10px;">
      <span class="muted" style="font-size:12px;">คิวซิงก์ค้างส่ง</span>
      <strong style="font-size:15px;">${queue.length} รายการ (เสีย ${failedOps.length})</strong>
    </div>
    <div class="stat" style="padding:10px;">
      <span class="muted" style="font-size:12px;">จำนวนสินค้าในเครื่อง</span>
      <strong style="font-size:15px;">${products.length} รายการ</strong>
    </div>
  `;

  if (queuePanel) {
    if (failedOps.length === 0) {
      queuePanel.classList.add('hidden');
      queuePanel.innerHTML = '';
    } else {
      queuePanel.classList.remove('hidden');
      queuePanel.innerHTML = `
        <div class="row between">
          <strong style="color:#991b1b;">⚠️ พบคิวซิงก์ที่ส่งไม่ผ่าน (${failedOps.length} รายการ)</strong>
          <button class="btn danger small" id="clear-failed-queue" type="button">🔥 ล้างคิวที่เสียทั้งหมด</button>
        </div>
        <ul style="margin:4px 0 0; padding-left:18px; font-size:12px;">
          ${failedOps.map((op) => `<li><b>${op.type}</b>: ${escapeHtml(op.lastError || 'ไม่ทราบสาเหตุ')}</li>`).join('')}
        </ul>
      `;
      document.getElementById('clear-failed-queue')?.addEventListener('click', async () => {
        if (!confirm('ยืนยันล้างคิวซิงก์ที่เสียทั้งหมด?')) return;
        for (const op of failedOps) await queueDelete(op.id);
        renderStatusHeader();
      });
    }
  }
}

/* ==================== 1. ตรวจราคาขาย & คำนวณราคาทุน ==================== */
function renderDataHealth(panel, products, onSaved) {
  const missingCost = products.filter((p) => (p.variants || []).some((v) => !Number(v.costPrice)));
  const missingPrice = products.filter((p) => (p.variants || []).some((v) => !Number(v.price)));

  panel.innerHTML = `
    <div class="stack">
      <div class="notice row between" style="flex-wrap:wrap; gap:10px;">
        <span><b>📋 สรุปปัญหา:</b> ขาดราคาทุน <b>${missingCost.length}</b> รายการ · ขาดราคาขาย <b>${missingPrice.length}</b> รายการ</span>
        <div class="row" style="gap:8px; flex-wrap:wrap;">
          <select id="auto-cost-mode" class="field" style="width:auto; padding:4px 8px;">
            <option value="markup">บวกกำไรเพิ่ม (ราคาขาย ÷ (1 + %))</option>
            <option value="margin">หักส่วนลดจากราคาขาย (ราคาขาย × (1 - %))</option>
          </select>
          <select id="auto-cost-percent" class="field" style="width:auto; padding:4px 8px;">
            <option value="15">15%</option>
            <option value="20">20%</option>
            <option value="25" selected>25%</option>
            <option value="30">30%</option>
            <option value="35">35%</option>
          </select>
          <button class="btn primary small" id="auto-fill-costs" type="button">⚡ คำนวณตัวอย่างทั้งหมด</button>
        </div>
      </div>

      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>สินค้า</th>
              <th>ขนาด/รุ่น</th>
              <th>ราคาขาย</th>
              <th>ทุนเดิม</th>
              <th>ทุนใหม่ (แก้ไขได้)</th>
            </tr>
          </thead>
          <tbody>
            ${missingCost.length === 0
              ? '<tr><td colspan="5" class="empty">🎉 สินค้าทุกรายการมีราคาทุนครบถ้วนแล้ว</td></tr>'
              : missingCost.slice(0, 50).map((p) => {
                  const v = p.variants?.[0] || {};
                  const price = Number(v.price || 0);
                  const suggested = price > 0 ? (price / 1.25).toFixed(2) : '0.00';
                  return `
                    <tr>
                      <td><b>${escapeHtml(p.name)}</b></td>
                      <td>${escapeHtml(v.name || 'ปกติ')}</td>
                      <td>฿${price.toFixed(2)}</td>
                      <td style="color:var(--danger);">0.00</td>
                      <td><input type="number" step="0.01" min="0" class="field" style="width:110px; padding:4px;" id="cost-input-${p.id}" value="${suggested}"></td>
                    </tr>
                  `;
                }).join('')}
          </tbody>
        </table>
      </div>
      ${missingCost.length > 0 ? `<button class="btn green" id="save-health-costs" type="button" style="align-self:flex-end;">💾 บันทึกราคาทุนที่คำนวณ (สูงสุด 50 รายการ/รอบ)</button>` : ''}
    </div>
  `;

  document.getElementById('auto-fill-costs')?.addEventListener('click', () => {
    const mode = document.getElementById('auto-cost-mode')?.value || 'markup';
    const pct = Number(document.getElementById('auto-cost-percent')?.value || 25) / 100;
    missingCost.slice(0, 50).forEach((p) => {
      const price = Number(p.variants?.[0]?.price || 0);
      const val = mode === 'markup' ? price / (1 + pct) : price * (1 - pct);
      const input = document.getElementById(`cost-input-${p.id}`);
      if (input) input.value = Math.max(0, val).toFixed(2);
    });
  });

  document.getElementById('save-health-costs')?.addEventListener('click', async () => {
    const state = getState();
    let updated = 0;
    missingCost.slice(0, 50).forEach((p) => {
      const input = document.getElementById(`cost-input-${p.id}`);
      const val = Number(input?.value || 0);
      if (val > 0) {
        const target = state.products.find((x) => x.id === p.id);
        if (target?.variants?.[0]) {
          target.variants[0].costPrice = val;
          target.dirty = true;
          updated++;
        }
      }
    });
    if (updated > 0) {
      await saveState({ products: state.products, meta: false });
      alert(`บันทึกราคาทุนสำเร็จ ${updated} รายการ`);
      onSaved();
    }
  });
}

/* ==================== 2. จัดหมวดหมู่หลัก-รอง & Auto-SKU ==================== */
function detectCategory(name) {
  for (const rule of CATEGORY_RULES) {
    if (rule.test.test(name)) return rule;
  }
  return { main: 'GEN', sub: 'OTH', label: 'ทั่วไป / อื่นๆ' };
}

function renderCategoryAndSku(panel, products, onSaved) {
  const counters = {};
  const previews = products.slice(0, 40).map((p) => {
    const rule = detectCategory(p.name || '');
    const key = `${rule.main}-${rule.sub}`;
    counters[key] = (counters[key] || 0) + 1;
    const suggestedSku = `${key}-${String(counters[key]).padStart(4, '0')}`;
    return { product: p, rule, suggestedSku };
  });

  panel.innerHTML = `
    <div class="stack">
      <div class="notice row between">
        <span><b>🏷️ ตัวอย่างการจัดหมวดหมู่หลัก–รอง และสร้างรหัส Auto-SKU</b> (แสดง 40 รายการแรก)</span>
        <button class="btn green small" id="apply-auto-sku" type="button">⚡ ใช้ Auto-SKU กับสินค้าที่เลือก</button>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>รหัสเดิม</th>
              <th>ชื่อสินค้า</th>
              <th>หมวดหมู่หลัก / รอง (แนะนำ)</th>
              <th>Auto-SKU ใหม่</th>
            </tr>
          </thead>
          <tbody>
            ${previews.map(({ product, rule, suggestedSku }) => `
              <tr>
                <td>${escapeHtml(product.code || '-')}</td>
                <td><b>${escapeHtml(product.name)}</b></td>
                <td><span class="chip active">${rule.main}-${rule.sub}</span> ${escapeHtml(rule.label)}</td>
                <td style="color:var(--blue); font-weight:700;">${suggestedSku}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;

  document.getElementById('apply-auto-sku')?.addEventListener('click', async () => {
    if (!confirm('ต้องการอัปเดตรหัส Auto-SKU ให้สินค้าทั้งหมดตามหมวดหมู่ที่วิเคราะห์ใช่หรือไม่?')) return;
    const state = getState();
    const fullCounters = {};
    state.products.forEach((p) => {
      const rule = detectCategory(p.name || '');
      const key = `${rule.main}-${rule.sub}`;
      fullCounters[key] = (fullCounters[key] || 0) + 1;
      p.code = `${key}-${String(fullCounters[key]).padStart(4, '0')}`;
      p.categoryMain = rule.main;
      p.categorySub = rule.sub;
      p.dirty = true;
    });
    await saveState({ products: state.products, meta: false });
    alert(`อัปเดต Auto-SKU และหมวดหมู่ครบ ${state.products.length} รายการแล้ว`);
    onSaved();
  });
}

/* ==================== 3. แยกขนาดจากชื่อ & เมทริกซ์ท่อ PVC ==================== */
function renderSizeAndPvc(panel, products, onSaved) {
  const parsable = [];
  products.forEach((p) => {
    const match = (p.name || '').match(SIZE_REGEX);
    const vName = p.variants?.[0]?.name || '';
    if (match && (!vName || vName === 'ปกติ')) {
      parsable.push({ product: p, size: match[0].trim() });
    }
  });

  const pvcGroups = {};
  products.forEach((p) => {
    if (/pvc|พีวีซี/i.test(p.name || '')) {
      let base = p.name;
      STD_PVC_SIZES.forEach((sz) => { base = base.replace(sz, ''); });
      base = base.replace(/\s*-?\s*$/, '').trim();
      if (!pvcGroups[base]) pvcGroups[base] = [];
      pvcGroups[base].push(p);
    }
  });

  const multiSizeGroups = Object.entries(pvcGroups).filter(([, list]) => list.length >= 2);

  panel.innerHTML = `
    <div class="stack">
      <div class="notice">
        <b>✂️ สินค้าที่พบขนาดอยู่ท้ายชื่อ:</b> <b>${parsable.length}</b> รายการ (เลือกแนวทางคัดลอกหรือย้ายเข้าช่องขนาด)
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>ชื่อเดิม</th>
              <th>ขนาดที่พบ</th>
              <th>ชื่อหลังตัดขนาด</th>
              <th>แนวทางแก้ไข</th>
            </tr>
          </thead>
          <tbody>
            ${parsable.length === 0
              ? '<tr><td colspan="4" class="empty">🎉 ไม่พบสินค้าที่ต้องแยกขนาดเพิ่มเติม</td></tr>'
              : parsable.slice(0, 30).map(({ product, size }) => {
                  const cleanName = product.name.replace(size, '').replace(/\s*-?\s*$/, '').trim();
                  return `
                    <tr>
                      <td><b>${escapeHtml(product.name)}</b></td>
                      <td><span class="chip active">${escapeHtml(size)}</span></td>
                      <td style="color:var(--green);">${escapeHtml(cleanName)}</td>
                      <td>
                        <select class="field" style="padding:4px;" id="action-size-${product.id}">
                          <option value="copy">แนวทาง A: คัดลอกไปช่องขนาด (คงชื่อเดิม)</option>
                          <option value="move" selected>แนวทาง B: ย้ายไปช่องขนาด + ตัดท้ายชื่อ</option>
                        </select>
                      </td>
                    </tr>
                  `;
                }).join('')}
          </tbody>
        </table>
      </div>
      ${parsable.length > 0 ? `<button class="btn green" id="save-sizes-action" type="button" style="align-self:flex-end;">💾 บันทึกการแยกขนาด (30 รายการแรก)</button>` : ''}

      <h3 style="margin:12px 0 4px;">🔧 ตรวจสอบชุดขนาดมาตรฐานท่อ/ข้อต่อ PVC</h3>
      ${multiSizeGroups.length === 0
        ? '<div class="empty">ยังไม่พบกลุ่มสินค้า PVC ที่มีหลายขนาดให้เปรียบเทียบ</div>'
        : multiSizeGroups.slice(0, 6).map(([groupName, list]) => {
            const existing = list.map((p) => p.variants?.[0]?.name || p.name);
            return `
              <div class="card stack" style="padding:12px;">
                <strong>📂 ${escapeHtml(groupName)} (${list.length} ขนาด)</strong>
                <div class="row" style="flex-wrap:wrap; gap:6px; margin-top:6px;">
                  ${STD_PVC_SIZES.map((sz) => {
                    const has = existing.some((e) => e.includes(sz));
                    return `<span class="chip ${has ? 'active' : ''}" style="${has ? 'background:#dcfce7;border-color:#86efac;color:#166534;' : 'border-style:dashed;color:#94a3b8;'}">${has ? '✅' : '❌ ขาด'} ${sz}</span>`;
                  }).join('')}
                </div>
              </div>
            `;
          }).join('')}
    </div>
  `;

  document.getElementById('save-sizes-action')?.addEventListener('click', async () => {
    const state = getState();
    let updated = 0;
    parsable.slice(0, 30).forEach(({ product, size }) => {
      const action = document.getElementById(`action-size-${product.id}`)?.value;
      const target = state.products.find((x) => x.id === product.id);
      if (target?.variants?.[0]) {
        if (action === 'move') {
          target.name = target.name.replace(size, '').replace(/\s*-?\s*$/, '').trim();
        }
        target.variants[0].name = size;
        target.dirty = true;
        updated++;
      }
    });
    if (updated > 0) {
      await saveState({ products: state.products, meta: false });
      alert(`แยกขนาดสินค้าสำเร็จ ${updated} รายการ`);
      onSaved();
    }
  });
}

/* ==================== 4. ตั้งค่าแบ่งขาย & แพ็กย่อย (Simulator) ==================== */
function renderFractionBuilder(panel, products, onSaved) {
  panel.innerHTML = `
    <div class="grid-products" style="grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap:16px;">
      <div class="card stack" style="padding:14px;">
        <h3 style="margin:0;">📦 ตั้งค่าหน่วยแบ่งขาย / แพ็กย่อย</h3>
        <label class="stack">
          <span class="muted">1. เลือกสินค้าหลัก</span>
          <select id="fraction-product-select" class="field">
            <option value="">-- เลือกสินค้า --</option>
            ${products.slice(0, 150).map((p) => `<option value="${p.id}">${escapeHtml(p.name)} (฿${Number(p.variants?.[0]?.price || 0).toFixed(2)})</option>`).join('')}
          </select>
        </label>

        <label class="stack">
          <span class="muted">2. เลือกรูปแบบมาตรฐาน (Preset)</span>
          <select id="fraction-preset-select" class="field">
            <option value="custom">-- กำหนดอัตราส่วนเอง --</option>
            <option value="1:4">ท่อ 1 เส้น (4 เมตร) → แบ่งขายเป็นเมตร (1:4 = 0.25)</option>
            <option value="1000:100">น็อต 1 กล่อง (1,000 ตัว) → ถุงใหญ่ 100 ตัว (0.1)</option>
            <option value="1000:20">น็อต 1 กล่อง (1,000 ตัว) → ถุงเล็ก 20 ตัว (0.02)</option>
            <option value="1000:1">น็อต 1 กล่อง (1,000 ตัว) → แบ่งเป็นตัวเดี่ยว (0.001)</option>
          </select>
        </label>

        <div class="form-grid">
          <label class="stack">
            <span class="muted">ชื่อหน่วยย่อย</span>
            <input type="text" class="field" id="fraction-input-name" placeholder="เช่น เมตร / ถุงเล็ก 20 ตัว">
          </label>
          <label class="stack">
            <span class="muted">สัดส่วนหักสต็อกหลัก (Ratio)</span>
            <input type="number" class="field" id="fraction-input-ratio" step="0.0001" min="0.0001" placeholder="0.25">
          </label>
          <label class="stack">
            <span class="muted">ราคาขายหน่วยย่อย (บาท)</span>
            <input type="number" class="field" id="fraction-input-price" step="0.01" min="0" placeholder="35">
          </label>
        </div>

        <div id="fraction-margin-alert" class="hidden notice error" style="font-size:12px;"></div>
        <button class="btn primary" id="add-fraction-submit" type="button">💾 เพิ่มหน่วยย่อยลงสินค้านี้</button>
      </div>

      <div class="card stack" style="padding:14px;">
        <h3 style="margin:0;">💡 ตารางจำลองราคาและยอดหักสต็อก</h3>
        <div id="fraction-simulator-preview" class="empty">กรุณาเลือกสินค้าหลักทางซ้ายเพื่อดูตารางจำลอง</div>
      </div>
    </div>
  `;

  const prodSelect = document.getElementById('fraction-product-select');
  const presetSelect = document.getElementById('fraction-preset-select');
  const fName = document.getElementById('fraction-input-name');
  const fRatio = document.getElementById('fraction-input-ratio');
  const fPrice = document.getElementById('fraction-input-price');
  const marginAlert = document.getElementById('fraction-margin-alert');
  const preview = document.getElementById('fraction-simulator-preview');

  const PRESETS = {
    '1:4': { name: 'แบ่งขาย (เมตร)', ratio: '0.25' },
    '1000:100': { name: 'ถุงใหญ่ (100 ตัว)', ratio: '0.1' },
    '1000:20': { name: 'ถุงเล็ก (20 ตัว)', ratio: '0.02' },
    '1000:1': { name: 'ตัวเดี่ยว (1 ตัว)', ratio: '0.001' }
  };

  presetSelect?.addEventListener('change', () => {
    const p = PRESETS[presetSelect.value];
    if (p) {
      fName.value = p.name;
      fRatio.value = p.ratio;
      checkLossWarning();
    }
  });

  function checkLossWarning() {
    const p = products.find((x) => x.id === prodSelect?.value);
    const ratio = Number(fRatio.value || 0);
    const price = Number(fPrice.value || 0);
    if (!p || ratio <= 0 || price <= 0) {
      marginAlert?.classList.add('hidden');
      return;
    }
    const baseCost = Number(p.variants?.[0]?.costPrice || 0);
    const unitCost = baseCost * ratio;
    if (baseCost > 0 && price < unitCost) {
      marginAlert.classList.remove('hidden');
      marginAlert.innerHTML = `🔴 <b>เตือนขายขาดทุน:</b> ต้นทุนต่อหน่วยย่อยอยู่ที่ ฿${unitCost.toFixed(2)} แต่ตั้งราคาขาย ฿${price.toFixed(2)}`;
    } else {
      marginAlert?.classList.add('hidden');
    }
  }

  fRatio?.addEventListener('input', checkLossWarning);
  fPrice?.addEventListener('input', checkLossWarning);

  function updateSimulator() {
    const p = getState().products.find((x) => x.id === prodSelect?.value);
    if (!p) {
      preview.innerHTML = 'กรุณาเลือกสินค้าหลักทางซ้ายเพื่อดูตารางจำลอง';
      return;
    }
    const v = p.variants?.[0] || {};
    const fractions = v.fractions || [];
    preview.innerHTML = `
      <div class="stack" style="gap:8px;">
        <div><b>สินค้าหลัก:</b> ${escapeHtml(p.name)} · <b>ทุนหลัก:</b> ฿${Number(v.costPrice || 0).toFixed(2)} · <b>ขายหลัก:</b> ฿${Number(v.price || 0).toFixed(2)}</div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th>หน่วยขาย</th><th>สัดส่วน</th><th>ราคาขาย</th><th>ตัดสต็อก/ชิ้น</th></tr>
            </thead>
            <tbody>
              <tr>
                <td><b>หน่วยหลักเต็ม</b></td>
                <td>1.0</td>
                <td>฿${Number(v.price || 0).toFixed(2)}</td>
                <td style="color:var(--blue);font-weight:700;">1.0</td>
              </tr>
              ${fractions.map((f) => `
                <tr>
                  <td><b>${escapeHtml(f.name)}</b></td>
                  <td>${f.ratio}</td>
                  <td>฿${Number(f.price || 0).toFixed(2)}</td>
                  <td style="color:var(--green);font-weight:700;">${f.ratio}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  prodSelect?.addEventListener('change', () => {
    updateSimulator();
    checkLossWarning();
  });

  document.getElementById('add-fraction-submit')?.addEventListener('click', async () => {
    const pId = prodSelect?.value;
    const name = fName.value.trim();
    const ratio = Number(fRatio.value);
    const price = Number(fPrice.value);

    if (!pId || !name || ratio <= 0 || price < 0) {
      alert('กรุณาเลือกสินค้า และกรอกชื่อหน่วย, สัดส่วน (> 0), ราคาให้ครบถ้วน');
      return;
    }

    const state = getState();
    const target = state.products.find((x) => x.id === pId);
    if (target?.variants?.[0]) {
      if (!Array.isArray(target.variants[0].fractions)) target.variants[0].fractions = [];
      target.variants[0].fractions.push({
        id: crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2, 11),
        name,
        ratio,
        price
      });
      target.dirty = true;
      await saveState({ products: state.products, meta: false });
      updateSimulator();
      onSaved();
    }
  });
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
