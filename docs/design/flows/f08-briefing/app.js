// Turn pages with the arrow keys (ignored while typing or with modifier keys).
document.addEventListener('keydown', function (e) {
  if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
  var t = e.target;
  if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
  var to =
    e.key === 'ArrowRight'
      ? document.body.dataset.next
      : e.key === 'ArrowLeft'
        ? document.body.dataset.prev
        : '';
  if (to) {
    e.preventDefault();
    window.location.href = to;
  }
});
