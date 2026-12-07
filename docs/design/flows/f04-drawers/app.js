// f04-drawers: Esc closes the top drawer (goes back to the record underneath, or home).
// Focus moves into the open drawer so keyboard users land on it.
(() => {
  const close = document.querySelector('.drawer [data-close]');
  if (!close) return;
  const drawer = close.closest('.drawer');
  const h = drawer.querySelector('h1');
  if (h) {
    h.tabIndex = -1;
    h.focus({ preventScroll: true });
  }
  document.addEventListener('keydown', (e) => {
    if (
      e.key === 'Escape' &&
      !/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || '')
    ) {
      e.preventDefault();
      location.href = close.getAttribute('href');
    }
  });
})();
