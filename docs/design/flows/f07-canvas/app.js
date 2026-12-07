// Canvas behaviour. The page is complete without this file: each screen's camera comes from CSS
// custom properties (--cx, --cy, --s on .world). This only enhances: drag to pan, wheel zoom
// around the cursor, keyboard pan/zoom/fit, minimap, the Layers toggle and the phone sheet.
(function () {
  var body = document.body;
  var vp = document.getElementById('viewport');
  var world = document.getElementById('world');
  if (!vp || !world) return;
  var out = document.getElementById('zoomval');
  var mm = document.getElementById('minimap');
  var mmSvg = mm && mm.querySelector('svg');
  var mmView = document.getElementById('mm-view');
  var layersBtn = document.getElementById('layers-btn');
  var sheetBtn = document.getElementById('sheet-btn');
  var phone = window.matchMedia('(max-width: 760px)');
  var still = window.matchMedia('(prefers-reduced-motion: reduce)');
  var W = 2280,
    H = 1060,
    MIN = 0.3,
    MAX = 2.5;
  var cam;

  function readCss() {
    var cs = getComputedStyle(world);
    return {
      cx: parseFloat(cs.getPropertyValue('--cx')),
      cy: parseFloat(cs.getPropertyValue('--cy')),
      s: parseFloat(cs.getPropertyValue('--s')),
    };
  }
  // screen position of world point (cx, cy) inside the viewport
  function anchor() {
    return { x: world.offsetLeft, y: world.offsetTop };
  }
  function clamp(v, a, b) {
    return Math.min(b, Math.max(a, v));
  }

  function apply(glide) {
    cam.s = clamp(cam.s, MIN, MAX);
    cam.cx = clamp(cam.cx, -200, W + 200);
    cam.cy = clamp(cam.cy, -200, H + 200);
    world.classList.toggle('glide', !!glide && !still.matches);
    world.style.setProperty('--cx', cam.cx);
    world.style.setProperty('--cy', cam.cy);
    world.style.setProperty('--s', cam.s);
    sync();
  }
  function sync() {
    var a = anchor();
    if (out) out.textContent = Math.round(cam.s * 100) + '%';
    var g = 22 * cam.s;
    vp.style.backgroundSize = g + 'px ' + g + 'px';
    vp.style.backgroundPosition = a.x - cam.cx * cam.s + 'px ' + (a.y - cam.cy * cam.s) + 'px';
    if (mmView) {
      mmView.setAttribute('x', Math.round(cam.cx - a.x / cam.s));
      mmView.setAttribute('y', Math.round(cam.cy - a.y / cam.s));
      mmView.setAttribute('width', Math.round(vp.clientWidth / cam.s));
      mmView.setAttribute('height', Math.round(vp.clientHeight / cam.s));
    }
  }
  function reset() {
    world.style.removeProperty('--cx');
    world.style.removeProperty('--cy');
    world.style.removeProperty('--s');
    cam = readCss();
    sync();
  }
  // zoom keeping the world point under (px, py) (viewport coordinates) fixed
  function zoomAt(f, px, py, glide) {
    var a = anchor();
    var wx = cam.cx + (px - a.x) / cam.s,
      wy = cam.cy + (py - a.y) / cam.s;
    var s = clamp(cam.s * f, MIN, MAX);
    cam.cx = wx - (px - a.x) / s;
    cam.cy = wy - (py - a.y) / s;
    cam.s = s;
    apply(glide);
  }
  function zoomCentre(f) {
    var a = anchor();
    zoomAt(f, a.x, a.y, true);
  }
  function fit() {
    var x0 = Infinity,
      y0 = Infinity,
      x1 = -Infinity,
      y1 = -Infinity;
    world.querySelectorAll('.node,.frame').forEach(function (n) {
      x0 = Math.min(x0, n.offsetLeft);
      y0 = Math.min(y0, n.offsetTop - 32);
      x1 = Math.max(x1, n.offsetLeft + n.offsetWidth);
      y1 = Math.max(y1, n.offsetTop + n.offsetHeight);
    });
    var a = anchor();
    var top = phone.matches ? 0 : 68;
    var w = vp.clientWidth - 48,
      h = vp.clientHeight - top - 48;
    cam.s = clamp(Math.min(w / (x1 - x0), h / (y1 - y0)), MIN, MAX);
    // centre the box in the free area (below the floating toolbar)
    var freeCy = top + (vp.clientHeight - top) / 2;
    cam.cx = (x0 + x1) / 2;
    cam.cy = (y0 + y1) / 2 + (a.y - freeCy) / cam.s;
    apply(true);
  }
  function pan(dx, dy, glide) {
    cam.cx += dx / cam.s;
    cam.cy += dy / cam.s;
    apply(glide);
  }

  // ---- drag to pan: pointer events on the viewport, never starting on a link or button ----
  var drag = null;
  vp.addEventListener('pointerdown', function (e) {
    if (e.button !== 0 || e.target.closest('a,button')) return;
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY };
    vp.setPointerCapture(e.pointerId);
    vp.classList.add('dragging');
  });
  vp.addEventListener('pointermove', function (e) {
    if (!drag || e.pointerId !== drag.id) return;
    pan(drag.x - e.clientX, drag.y - e.clientY, false);
    drag.x = e.clientX;
    drag.y = e.clientY;
  });
  function endDrag(e) {
    if (drag && e.pointerId === drag.id) {
      drag = null;
      vp.classList.remove('dragging');
    }
  }
  vp.addEventListener('pointerup', endDrag);
  vp.addEventListener('pointercancel', endDrag);

  // ---- wheel / trackpad: zoom around the cursor; shift+wheel pans sideways ----
  vp.addEventListener(
    'wheel',
    function (e) {
      e.preventDefault();
      if (e.shiftKey && !e.ctrlKey) {
        pan(e.deltaY || e.deltaX, 0, false);
        return;
      }
      var r = vp.getBoundingClientRect();
      var k = e.ctrlKey ? 0.01 : 0.0015; // pinch arrives as ctrl+wheel with small deltas
      var d = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      zoomAt(Math.exp(-d * k), e.clientX - r.left, e.clientY - r.top, false);
    },
    { passive: false },
  );

  // ---- zoom controls ----
  document.querySelectorAll('[data-zoom]').forEach(function (b) {
    b.addEventListener('click', function () {
      var z = b.dataset.zoom;
      if (z === 'in') zoomCentre(1.25);
      else if (z === 'out') zoomCentre(1 / 1.25);
      else fit();
    });
  });

  // ---- minimap: click or drag moves the camera there ----
  if (mmSvg) {
    var mmDown = false;
    function mmMove(e) {
      var r = mmSvg.getBoundingClientRect();
      cam.cx = ((e.clientX - r.left) / r.width) * W;
      cam.cy = ((e.clientY - r.top) / r.height) * H;
    }
    mm.addEventListener('pointerdown', function (e) {
      mmDown = true;
      mm.setPointerCapture(e.pointerId);
      mmMove(e);
      apply(true);
    });
    mm.addEventListener('pointermove', function (e) {
      if (mmDown) {
        mmMove(e);
        apply(false);
      }
    });
    mm.addEventListener('pointerup', function () {
      mmDown = false;
    });
  }

  // ---- Layers: docked panel on desktop (the map makes room), menu on a phone ----
  function layersOpen() {
    return phone.matches ? body.dataset.menu === 'open' : body.dataset.layers === 'open';
  }
  function setLayers(open) {
    if (phone.matches) body.dataset.menu = open ? 'open' : 'closed';
    else body.dataset.layers = open ? 'open' : 'closed';
    layersBtn.setAttribute('aria-expanded', String(open));
    sync();
  }
  if (layersBtn) {
    layersBtn.addEventListener('click', function () {
      setLayers(!layersOpen());
    });
    document.addEventListener('click', function (e) {
      if (phone.matches && layersOpen() && !e.target.closest('#layers,#layers-btn'))
        setLayers(false);
    });
  }

  // ---- phone sheet: the handle toggles half and full height (transform only) ----
  if (sheetBtn) {
    sheetBtn.addEventListener('click', function () {
      var full = body.dataset.sheet !== 'full';
      body.dataset.sheet = full ? 'full' : 'half';
      sheetBtn.setAttribute('aria-expanded', String(full));
      sheetBtn.querySelector('.sr').textContent = full
        ? 'Show the map again'
        : 'Show the details full height';
    });
  }

  // ---- keyboard: arrows pan, + / - zoom, 0 fits, L toggles layers, Escape closes the phone menu ----
  document.addEventListener('keydown', function (e) {
    var t = e.target;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (t.closest && t.closest('input,textarea,select,[contenteditable]')) return;
    var inMap = t === body || t === document.documentElement || vp.contains(t);
    var step = e.shiftKey ? 240 : 80;
    switch (e.key) {
      case 'l':
      case 'L':
        setLayers(!layersOpen());
        break;
      case 'Escape':
        if (phone.matches && layersOpen()) {
          setLayers(false);
          layersBtn.focus();
        } else return;
        break;
      case '+':
      case '=':
        zoomCentre(1.25);
        break;
      case '-':
      case '_':
        zoomCentre(1 / 1.25);
        break;
      case '0':
        fit();
        break;
      case 'ArrowLeft':
        if (!inMap) return;
        pan(-step, 0, true);
        break;
      case 'ArrowRight':
        if (!inMap) return;
        pan(step, 0, true);
        break;
      case 'ArrowUp':
        if (!inMap) return;
        pan(0, -step, true);
        break;
      case 'ArrowDown':
        if (!inMap) return;
        pan(0, step, true);
        break;
      default:
        return;
    }
    e.preventDefault();
  });

  // ---- Tab through nodes: bring the focused node into view (world maths, so it is stable mid-glide) ----
  vp.addEventListener('focusin', function (e) {
    var n = e.target.closest('.node,.frame,.frame-label');
    if (!n) return;
    if (!n.classList.contains('node') && !n.classList.contains('frame')) n = n.parentElement;
    vp.scrollLeft = 0;
    vp.scrollTop = 0;
    var a = anchor(),
      top = phone.matches ? 0 : 68,
      pad = 24;
    var x0 = a.x + (n.offsetLeft - cam.cx) * cam.s,
      y0 = a.y + (n.offsetTop - cam.cy) * cam.s;
    var x1 = x0 + n.offsetWidth * cam.s,
      y1 = y0 + n.offsetHeight * cam.s;
    if (x0 < pad || x1 > vp.clientWidth - pad || y0 < top + pad || y1 > vp.clientHeight - pad) {
      var freeCy = top + (vp.clientHeight - top) / 2;
      var big = n.offsetHeight * cam.s > vp.clientHeight - top - 2 * pad; // tall frames: show their top
      cam.cx = n.offsetLeft + n.offsetWidth / 2;
      cam.cy =
        (big ? n.offsetTop - 40 + (freeCy - top - pad) / cam.s : n.offsetTop + n.offsetHeight / 2) +
        (a.y - freeCy) / cam.s;
      apply(true);
    }
  });

  // Cross-document view transitions are declared in CSS. Opened from file:// the browser
  // aborts them (no same-origin opt-in); swallow that rejection (the new page does the same inline).
  ['pageswap'].forEach(function (type) {
    window.addEventListener(type, function (e) {
      var vt = e.viewTransition;
      if (vt)
        [vt.ready, vt.finished, vt.updateCallbackDone].forEach(function (pr) {
          if (pr) pr.catch(function () {});
        });
    });
  });

  // initial state: layers start collapsed on a phone; reset camera when the layout switches
  if (phone.matches) body.dataset.menu = 'closed';
  if (layersBtn) layersBtn.setAttribute('aria-expanded', String(layersOpen()));
  phone.addEventListener('change', function () {
    body.dataset.menu = 'closed';
    if (layersBtn) layersBtn.setAttribute('aria-expanded', String(layersOpen()));
    reset();
  });
  window.addEventListener('resize', sync);
  reset();
})();
