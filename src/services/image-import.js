// นำเข้ารูปสินค้าจำนวนมาก จับคู่ "ชื่อไฟล์" กับ "ชื่อสินค้า" (รับไฟล์ ZIP หรือรูปหลายไฟล์)
export const nameKey = text => String(text || '').normalize('NFC').replace(/\u0e4d\u0e32/g, '\u0e33').toLowerCase()
  .replace(/[^0-9a-z\u0e00-\u0e7f]+/g, '-').replace(/^-|-$/g, '');

const IMAGE = /\.(jpe?g|png|webp)$/i;

async function listImages(files) {
  const list = [], readers = [];
  for (const file of files) {
    if (!/\.zip$/i.test(file.name)) {
      if (IMAGE.test(file.name)) list.push({ name: file.name, read: async () => file });
      continue;
    }
    if (!window.zip) throw new Error('โหลดตัวอ่าน ZIP ไม่สำเร็จ กรุณาตรวจอินเทอร์เน็ตแล้วเปิดแอปใหม่');
    const reader = new window.zip.ZipReader(new window.zip.BlobReader(file), { useWebWorkers: false });
    readers.push(reader);
    for (const entry of await reader.getEntries()) {
      const path = new TextDecoder().decode(entry.rawFilename); // ZIP ชุดนี้เก็บชื่อไทยเป็น UTF-8
      const name = path.split('/').pop();
      if (entry.directory || path.startsWith('__MACOSX') || name.startsWith('.') || !IMAGE.test(name)) continue;
      list.push({ name, read: () => entry.getData(new window.zip.BlobWriter(/png$/i.test(name) ? 'image/png' : /webp$/i.test(name) ? 'image/webp' : 'image/jpeg')) });
    }
  }
  return { list, close: () => Promise.all(readers.map(r => r.close())) };
}

async function shrink(blob) {
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, 600 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext('2d', { alpha: false });
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  return new Promise((resolve, reject) => canvas.toBlob(b => b ? resolve(b) : reject(new Error('ย่อรูปไม่สำเร็จ')), 'image/jpeg', 0.78));
}

export async function importImages({ files, products, client, save, progress }) {
  const byKey = new Map();
  for (const p of products) {
    if (p.active === false || !p.serverSynced) continue;
    const key = nameKey(p.name);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(p);
  }
  const result = { done: 0, skipped: 0, unmatched: [], failed: [] };
  const { list, close } = await listImages(files);
  const used = new Set();
  try {
    for (let i = 0; i < list.length; i++) {
      progress(`กำลังทำ ${i + 1}/${list.length} · สำเร็จ ${result.done}`);
      const { name, read } = list[i];
      const key = nameKey(name.replace(IMAGE, ''));
      const found = byKey.get(key) || [];
      // ชื่อต่างกันแต่ยุบแล้วเหมือนกัน (เช่น 1/2 กับ 1-2) หรือไฟล์ซ้ำ: ไม่เดา
      if (!found.length || used.has(key) || new Set(found.map(p => p.name.trim())).size > 1) { result.unmatched.push(name); continue; }
      used.add(key);
      const targets = found.filter(p => !p.imageUrl);
      if (!targets.length) { result.skipped++; continue; }
      try {
        const path = `p/${targets[0].id}.jpg`;
        const bucket = client.storage.from('product-images');
        const upload = await bucket.upload(path, await shrink(await read()), { upsert: true, contentType: 'image/jpeg', cacheControl: '3600' });
        if (upload.error) throw upload.error;
        const url = bucket.getPublicUrl(path).data.publicUrl;
        const update = await client.from('products').update({ image_url: url }).in('id', targets.map(p => p.id));
        if (update.error) throw update.error;
        for (const p of targets) { p.imageUrl = url; p.imageRemoteUrl = url; }
        await save(targets);
        result.done++;
      } catch (error) {
        result.failed.push(`${name}: ${error.message || error}`);
        if (result.failed.length >= 10 && !result.done) break; // ล้มเหลวตั้งแต่ต้น หยุดก่อน
      }
    }
  } finally { await close(); }
  return result;
}
