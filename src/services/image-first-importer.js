// ช่วยนำเข้าข้อมูลสินค้าโดยใช้รูปภาพเป็นตัวตั้งต้น
import { getState, saveState } from '../data/repository.js';
import { imageSet } from '../data/idb.js';

const CATEGORY_RULES = [
  { test: /ท่อ.*(pvc|พีวีซี)/i, main: 'PVC', sub: 'PIP', label: 'ประปา PVC / ท่อ' },
  { test: /(ข้อต่อ|ข้องอ|สามทาง|สี่ทาง|ฝาครอบ|นิปเปิล|ยูเนี่ยน|วาล์ว).*(pvc|พีวีซี)?/i, main: 'PVC', sub: 'FIT', label: 'ประปา PVC / ข้อต่อ' },
  { test: /(เกลียวปล่อย|น็อต|สกรู|พุ๊ก|แหวนอีแปะ|สตัด)/i, main: 'SCR', sub: 'WD', label: 'น็อตสกรู / เกลียวปล่อย' },
  { test: /(สายไฟ|thw|vct|vaf|เบรคเกอร์|ปลั๊ก|สวิตช์|เทปพันสายไฟ)/i, main: 'ELC', sub: 'WIR', label: 'ไฟฟ้า / สายไฟและอุปกรณ์' },
  { test: /(ก๊อก|ก็อก|สายน้ำดี|ฝักบัว|สะดืออ่าง)/i, main: 'TAP', sub: 'PLU', label: 'สุขภัณฑ์ / ก๊อกน้ำ' },
  { test: /(สี|ทินเนอร์|เคมีโป้ว|กาว|ซิลิโคน|แลคเกอร์)/i, main: 'CHM', sub: 'PNT', label: 'สีและเคมีภัณฑ์' },
  { test: /(คีม|ไขควง|ประแจ|ค้อน|เลื่อย|สว่าน|ใบตัด|ตลับเมตร)/i, main: 'TLS', sub: 'HND', label: 'เครื่องมือช่าง' }
];

/** ทำให้ชื่อสินค้า/ชื่อไฟล์เป็นมาตรฐานเดียวกันเพื่อลดการซ้ำและจับคู่รูปได้แม่นขึ้น */
export function normalizeKey(str) {
  return String(str || '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/\.[a-z0-9]{2,5}$/i, '') // ตัดนามสกุลไฟล์
    .replace(/[\s\-_/\\()"'.,]+/g, '');
}

/** วิเคราะห์หมวดหมู่หลัก–รองจากชื่อสินค้า */
export function detectCategory(name) {
  for (const rule of CATEGORY_RULES) {
    if (rule.test.test(name || '')) return rule;
  }
  return { main: 'GEN', sub: 'OTH', label: 'ทั่วไป / อื่นๆ' };
}

/** แปลงข้อความ CSV (รองรับเครื่องหมายคำพูดและลูกน้ำในช่อง) */
export function parseCSV(text) {
  const cleanText = String(text || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < cleanText.length; i++) {
    const ch = cleanText[i];
    const next = cleanText[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(field.trim());
        field = '';
      } else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && next === '\n') i++;
        row.push(field.trim());
        if (row.some((cell) => cell !== '')) rows.push(row);
        row = [];
        field = '';
      } else {
        field += ch;
      }
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field.trim());
    if (row.some((cell) => cell !== '')) rows.push(row);
  }
  if (rows.length < 2) return [];

  const headers = rows[0];
  return rows.slice(1).map((cols) => {
    const obj = {};
    headers.forEach((h, idx) => {
      obj[h] = cols[idx] ?? '';
    });
    return obj;
  });
}

/** ย่อขนาดรูปภาพเป็น Blob ก่อนเก็บใน IndexedDB เพื่อประหยัดพื้นที่บน iPad */
async function compressImageToBlob(blob, maxSide = 600, quality = 0.8) {
  try {
    const bitmap = await createImageBitmap(blob);
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close?.();

    return await new Promise((resolve) => {
      canvas.toBlob((out) => resolve(out || blob), 'image/jpeg', quality);
    });
  } catch {
    return blob;
  }
}

/** อ่านไฟล์รูปภาพ (รองรับทั้งเลือกหลายไฟล์และไฟล์ .zip) */
async function collectImageBlobs(fileList = []) {
  const imageMap = new Map(); // normalizedName -> { fileName, blob }

  for (const file of Array.from(fileList || [])) {
    if (!file) continue;

    if (file.name.toLowerCase().endsWith('.zip') && window.zip) {
      const reader = new window.zip.ZipReader(new window.zip.BlobReader(file));
      const entries = await reader.getEntries();
      for (const entry of entries) {
        if (entry.directory) continue;
        if (!/\.(jpe?g|png|webp)$/i.test(entry.filename)) continue;
        const baseName = entry.filename.split('/').pop();
        if (!baseName || baseName.startsWith('._')) continue;
        const rawBlob = await entry.getData(new window.zip.BlobWriter());
        imageMap.set(normalizeKey(baseName), { fileName: baseName, blob: rawBlob });
      }
      await reader.close();
    } else if (file.type?.startsWith('image/') || /\.(jpe?g|png|webp)$/i.test(file.name)) {
      imageMap.set(normalizeKey(file.name), { fileName: file.name, blob: file });
    }
  }
  return imageMap;
}

/**
 * ขั้นที่ 1: วิเคราะห์และจำลองผลลัพธ์ก่อนบันทึกจริง (Dry-Run Preview)
 * - จับคู่รูปภาพก่อน
 * - ตัดสินค้าซ้ำ (ชื่อ + ขนาด)
 * - สร้าง Auto-SKU ตามหมวดหมู่หลัก–รอง
 * - คำนวณราคาทุนหากเป็น 0
 */
export async function previewImageFirstImport({
  csvFile,
  imageFiles = [],
  mappingJson = null,
  onlyWithImages = false,
  defaultProfitPct = 25,
  costMode = 'markup' // 'markup' = ขาย/(1+%) | 'margin' = ขาย*(1-%)
}) {
  if (!csvFile) throw new Error('กรุณาเลือกไฟล์ CSV รายการสินค้า');

  const csvText = await csvFile.text();
  const rows = parseCSV(csvText);
  if (rows.length === 0) throw new Error('ไม่พบข้อมูลสินค้าในไฟล์ CSV');

  const localImages = await collectImageBlobs(imageFiles);

  // สร้างแผนที่จับคู่เสริมจาก JSON (ถ้ามี)
  const jsonMap = new Map();
  if (mappingJson && typeof mappingJson === 'object') {
    Object.entries(mappingJson).forEach(([k, v]) => {
      jsonMap.set(normalizeKey(k), String(v || ''));
    });
  }

  // นับเลขรัน Auto-SKU ต่อจากสินค้าเดิมที่มีอยู่ในเครื่อง
  const existingProducts = getState().products || [];
  const seenKeys = new Set();
  const skuCounters = {};

  existingProducts.forEach((p) => {
    const vName = p.variants?.[0]?.name || 'ปกติ';
    seenKeys.add(`${normalizeKey(p.name)}::${normalizeKey(vName)}`);
    const m = String(p.code || '').match(/^([A-Z]+-[A-Z]+)-(\d+)$/);
    if (m) {
      skuCounters[m[1]] = Math.max(skuCounters[m[1]] || 0, Number(m[2]));
    }
  });

  const ready = [];
  const duplicates = [];
  const skippedNoImage = [];

  for (const row of rows) {
    const name = (row['ชื่อสินค้า'] || row['สินค้า'] || '').trim();
    if (!name) continue;

    const size = (row['ขนาด/รุ่น'] || row['ขนาด_รุ่น'] || 'ปกติ').trim() || 'ปกติ';
    const dedupeKey = `${normalizeKey(name)}::${normalizeKey(size)}`;

    if (seenKeys.has(dedupeKey)) {
      duplicates.push({ name, size });
      continue;
    }

    // ค้นหารูปภาพที่ตรงกัน (จากคอลัมน์ไฟล์รูปภาพ -> JSON mapping -> ชื่อสินค้า -> บาร์โค้ด)
    const rawImgHint = (row['ไฟล์รูปภาพ'] || row['ลิงก์รูปภาพ'] || '').trim();
    const barcode = (row['บาร์โค้ด'] || '').trim();
    const mappedFileName = jsonMap.get(normalizeKey(name)) || rawImgHint;

    const matchedImage =
      localImages.get(normalizeKey(mappedFileName)) ||
      localImages.get(normalizeKey(name)) ||
      localImages.get(normalizeKey(barcode)) ||
      null;

    if (onlyWithImages && !matchedImage) {
      skippedNoImage.push({ name, size });
      continue;
    }

    seenKeys.add(dedupeKey);

    // จัดหมวดหมู่และสร้าง Auto-SKU
    const detected = detectCategory(name);
    const mainCode = (row['หมวดหมู่หลัก'] || detected.main).trim().toUpperCase();
    const subCode = (row['หมวดหมู่รอง'] || detected.sub).trim().toUpperCase();
    const prefix = `${mainCode}-${subCode}`;

    let sku = (row['รหัสสินค้า (Auto-SKU)'] || row['รหัสสินค้า'] || '').trim();
    if (!sku || /^SKU\d+$/i.test(sku)) {
      skuCounters[prefix] = (skuCounters[prefix] || 0) + 1;
      sku = `${prefix}-${String(skuCounters[prefix]).padStart(4, '0')}`;
    }

    // คำนวณราคาทุนอัตโนมัติถ้ายังเป็น 0
    const price = Math.max(0, Number(row['ราคาขาย'] || 0) || 0);
    let cost = Math.max(0, Number(row['ราคาทุน'] || 0) || 0);
    const pct = Math.max(0, Number(defaultProfitPct || 25)) / 100;
    if (cost === 0 && price > 0) {
      cost = Number((costMode === 'margin' ? price * (1 
