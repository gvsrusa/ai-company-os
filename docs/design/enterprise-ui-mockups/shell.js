/* global document, location, lucide */
/* eslint-disable @typescript-eslint/no-unused-vars -- shell() and finish() are called by the pages */
// MOCKUP ONLY — shared shell for the detailed Ledger mockups. Not production code.
// Query: ?theme=dark  &show=toast|sheet|dialog  &state=empty  &role=auditor
const q = new URLSearchParams(location.search);
const root = document.documentElement;
root.dataset.dir = q.get('dir') || 'ledger';
if (q.get('theme')) root.dataset.theme = q.get('theme');
root.dataset.state = q.get('state') || 'full';
root.dataset.role = q.get('role') || 'owner';

const SECTIONS = ['Overview', 'AI employees', 'Knowledge', 'Cross-team requests', 'Incidents'];

// Writes the sidebar and top bar. `current` is a company section name or null (deep record).
function shell(crumbs, current) {
  const role = root.dataset.role === 'auditor' ? 'Auditor' : 'Owner';
  const subs = SECTIONS.map(
    (s) => `<li><a href="#"${s === current ? ' aria-current="page"' : ''}>${s}</a></li>`,
  ).join('');
  const trail = crumbs
    .map((c, i) =>
      i === crumbs.length - 1
        ? `<span aria-current="page">${c}</span>`
        : `<a href="#">${c}</a><i data-lucide="chevron-right"></i>`,
    )
    .join('');
  document.write(`
  <aside class="sidebar">
    <div class="org"><span class="logo">AL</span><span class="txt">Alpha Labs <small>${role}</small></span></div>
    <nav aria-label="Workspace"><ul class="nav">
      <li><a href="#"><i data-lucide="house"></i><span class="txt">Home</span></a></li>
      <li><a href="#"><i data-lucide="circle-check"></i><span class="txt">Approvals</span><span class="count" aria-label="3 waiting for you">3</span></a></li>
      <li><a href="#"><i data-lucide="activity"></i><span class="txt">Operations</span></a></li>
    </ul></nav>
    <nav aria-label="Companies"><p class="nav-label">Companies</p><ul class="nav">
      <li><a href="#" aria-current="location"><i data-lucide="building-2"></i><span class="txt">Northwind</span></a>
        <ul class="nav sub">${subs}<li><a href="#" class="muted">More sections<i data-lucide="chevron-right"></i></a></li></ul>
      </li>
    </ul></nav>
    <div class="account"><span class="avatar">AA</span><span class="txt">Alice Alpha</span></div>
  </aside>
  <div class="main">
    <header class="topbar">
      <button class="icon-btn" aria-label="Toggle sidebar"><i data-lucide="panel-left"></i></button>
      <nav class="crumbs" aria-label="Breadcrumb">${trail}</nav>
      <button class="search"><i data-lucide="search"></i><span class="txt">Search or jump to…</span><kbd>⌘K</kbd></button>
    </header>`);
}

// Call at the end of the page: opens the requested overlay and draws icons.
function finish() {
  const show = q.get('show');
  if (show) document.querySelector('.' + show).hidden = false;
  if (show === 'sheet' || show === 'dialog') document.querySelector('.scrim').hidden = false;
  lucide.createIcons();
}
