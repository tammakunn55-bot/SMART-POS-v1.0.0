// ตะกร้าสินค้า
// รับสิ่งที่ต้องใช้ผ่านพารามิเตอร์ (dependency injection) ไม่อ้างตัวแปรของ app.js โดยตรง
export function createCart({ $, cartTotals, esc, money, playSoundEffect, saveState, state }) {
function animateCart() { const button = $('cart-fab'); button.classList.remove('pop'); void button.offsetWidth; button.classList.add('pop'); }

function showCart(open = true) {
  $('cart-panel').classList.toggle('open', open);
  $('cart-backdrop').classList.toggle('show', open);
}

// ระบบแสดงสินค้าในหน้าขายแยกอยู่ที่ features/sale-catalog.js
function renderCart() {
  const totals = cartTotals($('cart-discount').value);
  $('cart-count').textContent = state.cart.reduce((n, line) => n + line.qty, 0);
  $('cart-total').textContent = money(totals.total);
  $('cart-subtotal').textContent = money(totals.subtotal);
  $('cart-grand').textContent = money(totals.total);
  $('cart-lines').innerHTML = state.cart.length ? state.cart.map(line => `
    <div class="cart-line"><div><b>${esc(line.name)}</b><div class="muted" style="font-size:12px">${esc(line.variantName)} · ${money(line.price)} / ${esc(line.unitName)}</div></div>
      <div class="stack" style="justify-items:end"><b>${money(line.qty * line.price)}</b><div class="qty"><button data-qty="-1" data-key="${esc(line.key)}">−</button><b>${line.qty}</b><button data-qty="1" data-key="${esc(line.key)}">+</button><button class="btn small danger" data-remove="${esc(line.key)}">×</button></div></div></div>`).join('') : '<div class="empty">ยังไม่มีสินค้าในตะกร้า</div>';
  $('cart-lines').querySelectorAll('[data-qty]').forEach(button => button.addEventListener('click', () => {
    const line = state.cart.find(x => x.key === button.dataset.key);
    if (line) { line.qty += Number(button.dataset.qty); if (line.qty <= 0) state.cart = state.cart.filter(x => x !== line); saveState(); renderCart(); playSoundEffect('price', state.settings.soundEnabled); }
  }));
  $('cart-lines').querySelectorAll('[data-remove]').forEach(button => button.addEventListener('click', () => {
    state.cart = state.cart.filter(x => x.key !== button.dataset.remove); saveState(); renderCart();
  }));
  updatePaymentFields();
}

function updatePaymentFields() {
  const method = $('pay-method').value;
  $('sale-customer').classList.toggle('hidden', method !== 'CREDIT');
  $('cash-received-wrap').classList.toggle('hidden', method !== 'CASH');
  const total = cartTotals($('cart-discount').value).total;
  const received = Number($('cash-received').value || 0);
  $('cash-change').textContent = `เงินทอน ${money(Math.max(0, received - total))}`;
}

  return { animateCart, showCart, renderCart, updatePaymentFields };
}
