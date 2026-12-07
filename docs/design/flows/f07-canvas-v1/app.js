// Canvas behaviour: zoom buttons, and on a phone scroll the pannable map to the focused node.
(function () {
  var world = document.getElementById('world');
  var vp = document.getElementById('viewport');
  var out = document.getElementById('zoomval');
  if (!world || !vp) return;
  var base = parseFloat(getComputedStyle(world).getPropertyValue('--s')) || 1;
  var z = 1;
  var phone = window.matchMedia('(max-width: 760px)');
  function label() {
    out.textContent = Math.round((phone.matches ? 0.62 : base) * z * 100) + '%';
  }
  function focusNode() {
    if (!phone.matches) return;
    var n = document.getElementById('n-' + document.body.dataset.focus);
    if (!n) return;
    var k = 0.62 * z;
    vp.scrollLeft = (n.offsetLeft + n.offsetWidth / 2) * k - vp.clientWidth / 2;
    vp.scrollTop = (n.offsetTop + n.offsetHeight / 2) * k - vp.clientHeight / 2;
  }
  document.querySelectorAll('[data-zoom]').forEach(function (b) {
    b.addEventListener('click', function () {
      var a = b.dataset.zoom;
      z = a === 'in' ? Math.min(z * 1.25, 2.5) : a === 'out' ? Math.max(z / 1.25, 0.4) : 1;
      world.style.setProperty('--z', z);
      label();
      focusNode();
    });
  });
  label();
  focusNode();
  phone.addEventListener('change', function () {
    label();
    focusNode();
  });
})();
