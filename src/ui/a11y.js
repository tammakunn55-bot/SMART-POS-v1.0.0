// การเข้าถึง: โฟกัสและคีย์บอร์ดของหน้าต่างป๊อปอัปกับตะกร้า
export function initA11y() {
  const modal = document.getElementById('modal-root');
  const cart = document.getElementById('cart-panel');
  let opener = null;

  new MutationObserver(() => {
    const box = modal.firstElementChild;
    if (box && !box.hasAttribute('role')) {
      opener ??= document.activeElement;
      box.setAttribute('role', 'dialog');
      box.setAttribute('aria-modal', 'true');
      box.setAttribute('aria-label', box.querySelector('h2,h3')?.textContent || 'หน้าต่าง');
      if (!box.contains(document.activeElement)) box.querySelector('input,select,textarea,button')?.focus();
    } else if (!box && opener) { opener.focus(); opener = null; }
  }).observe(modal, { childList: true });

  new MutationObserver(() => {
    if (cart.classList.contains('open')) document.getElementById('cart-close').focus({ preventScroll: true });
  }).observe(cart, { attributes: true, attributeFilter: ['class'] });

  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (modal.firstElementChild) modal.querySelector('#modal-close,#scanner-close,#sync-fail-close')?.click();
    else if (cart.classList.contains('open')) {
      document.getElementById('cart-close').click();
      document.getElementById('cart-fab').focus();
    }
  });
}
