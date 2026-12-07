// f03-command: the command bar is the navigation.
// Cmd/Ctrl+K opens or closes it, Esc closes it (or goes up a level), typing filters,
// arrows move, Enter opens. "G then a letter" jumps to a screen; single keys trigger [data-key] actions.
(() => {
  const k = document.getElementById('k');
  if (!k) return;
  const docked = k.classList.contains('is-docked');
  const input = k.querySelector('input');
  const list = k.querySelector('.k-list');
  const empty = k.querySelector('.k-empty');
  const items = () =>
    [...list.querySelectorAll('.k-item')].filter((el) => el.offsetParent !== null);
  let active = -1;

  const setActive = (i) => {
    const vis = items();
    vis.forEach((el) => el.classList.remove('is-active'));
    if (!vis.length) {
      active = -1;
      return;
    }
    active = (i + vis.length) % vis.length;
    vis[active].classList.add('is-active');
    vis[active].scrollIntoView({ block: 'nearest' });
  };
  const isOpen = () => k.classList.contains('is-open') || location.hash === '#k';
  const open = () => {
    k.classList.add('is-open');
    if (!docked && location.hash !== '#k') history.replaceState(null, '', '#k');
    input.focus();
    setActive(0);
  };
  const close = () => {
    if (docked) {
      input.value = '';
      filter();
      input.blur();
      k.classList.add('is-collapsed');
      return;
    }
    k.classList.remove('is-open');
    if (location.hash === '#k') history.replaceState(null, '', location.pathname);
    k.blur();
  };
  const filter = () => {
    const q = input.value.trim().toLowerCase();
    k.classList.toggle('is-filtering', q.length > 0);
    k.classList.remove('is-collapsed');
    list.querySelectorAll('.k-item').forEach((el) => {
      const text = (el.dataset.kText || el.textContent).toLowerCase();
      el.hidden = q.length > 0 && !q.split(/\s+/).every((w) => text.includes(w));
    });
    list.querySelectorAll('.k-group').forEach((g) => {
      let n = g.nextElementSibling,
        any = false;
      while (n && !n.classList.contains('k-group')) {
        if (n.classList.contains('k-item') && !n.hidden) any = true;
        n = n.nextElementSibling;
      }
      g.hidden = q.length > 0 && !any;
    });
    empty.hidden = items().length > 0;
    setActive(0);
  };

  input.addEventListener('input', filter);
  input.addEventListener('focus', () => {
    k.classList.remove('is-collapsed');
    if (active < 0) setActive(0);
  });
  k.querySelectorAll('.k-esc, .k-scrim').forEach((a) =>
    a.addEventListener('click', (e) => {
      e.preventDefault();
      close();
    }),
  );
  document.querySelectorAll('[data-open-k]').forEach((a) =>
    a.addEventListener('click', (e) => {
      e.preventDefault();
      open();
    }),
  );
  window.addEventListener('hashchange', () => {
    if (location.hash === '#k') open();
  });
  if (location.hash === '#k') open();

  let gPending = 0;
  document.addEventListener('keydown', (e) => {
    const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || '');
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (isOpen() && document.activeElement === input) close();
      else open();
      return;
    }
    if (document.activeElement === input) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActive(active + 1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActive(active - 1);
      } else if (e.key === 'Enter') {
        const el = items()[active];
        if (el) {
          e.preventDefault();
          el.click();
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        close();
      }
      return;
    }
    if (e.key === 'Escape') {
      if (!docked && isOpen()) {
        close();
        return;
      }
      if (document.body.dataset.up) location.href = document.body.dataset.up;
      return;
    }
    if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
    const key = e.key.toLowerCase();
    if (gPending && Date.now() - gPending < 1200) {
      gPending = 0;
      const go = list.querySelector(`[data-go="${key}"]`);
      if (go) {
        e.preventDefault();
        location.href = go.getAttribute('href');
      }
      return;
    }
    if (key === 'g') {
      gPending = Date.now();
      return;
    }
    if (e.key === '?') {
      e.preventDefault();
      open();
      return;
    }
    const want = e.shiftKey ? e.key.toUpperCase() : key;
    const act = document.querySelector(`[data-key="${want}"]`);
    if (act) {
      e.preventDefault();
      act.click();
    }
  });
})();
