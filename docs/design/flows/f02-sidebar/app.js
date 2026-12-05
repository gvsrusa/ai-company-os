// J / K move through the rows of the list pane; Enter opens the focused row (native link behaviour).
document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.target.closest('input, textarea, select, [contenteditable]')) return;
  const k = e.key.toLowerCase();
  if (k !== 'j' && k !== 'k') return;
  const rows = [...document.querySelectorAll('.list a.row')];
  if (!rows.length) return;
  let i = rows.indexOf(document.activeElement);
  if (i === -1) i = rows.findIndex((r) => r.hasAttribute('aria-current'));
  i = k === 'j' ? Math.min(rows.length - 1, i + 1) : Math.max(0, i - 1);
  rows[i].focus();
  rows[i].scrollIntoView({ block: 'nearest' });
  e.preventDefault();
});
