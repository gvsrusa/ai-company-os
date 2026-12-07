// Database view switchers (table / board) and Escape to close the phone outline.
document.querySelectorAll('.views[role="tablist"]').forEach(function (list) {
  var tabs = Array.prototype.slice.call(list.querySelectorAll('[role="tab"]'));
  function select(tab) {
    tabs.forEach(function (t) {
      var on = t === tab;
      t.setAttribute('aria-selected', on ? 'true' : 'false');
      t.tabIndex = on ? 0 : -1;
      document.getElementById(t.getAttribute('aria-controls')).hidden = !on;
    });
  }
  tabs.forEach(function (tab, i) {
    tab.addEventListener('click', function () {
      select(tab);
    });
    tab.addEventListener('keydown', function (e) {
      var j = null;
      if (e.key === 'ArrowRight') j = (i + 1) % tabs.length;
      if (e.key === 'ArrowLeft') j = (i - 1 + tabs.length) % tabs.length;
      if (j !== null) {
        e.preventDefault();
        select(tabs[j]);
        tabs[j].focus();
      }
    });
  });
});
document.addEventListener('keydown', function (e) {
  if (e.key === 'Escape' && location.hash === '#outline') {
    location.hash = 'top';
    var b = document.querySelector('.pages-btn');
    if (b) b.focus();
  }
});
