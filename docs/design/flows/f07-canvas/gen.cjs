// Generates the seven f07-canvas pages from one map definition plus per-page inspector content.
const fs = require('fs');
const path = require('path');
const OUT = '/Users/gvsrusa/PWA/ai-company-os/docs/design/flows/f07-canvas';

const P = {
  building: '<path d="M4 21V5l8-3v19M12 9l8 3v9M2 21h20M7 8h2M7 12h2M7 16h2M15 14h2M15 17h2"/>',
  target:
    '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  app: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18"/>',
  person: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/>',
  agent:
    '<rect x="4" y="8" width="16" height="12" rx="3"/><path d="M12 4v4M9 13h.01M15 13h.01M9 17h6"/>',
  task: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8 12l3 3 5-6"/>',
  run: '<circle cx="12" cy="12" r="9"/><path d="M10 8.5v7l6-3.5z"/>',
  stamp: '<path d="M9 3h6l-1 7h4l1 5H5l1-5h4zM5 19h14"/>',
  frame: '<path d="M7 3v18M17 3v18M3 7h18M3 17h18"/>',
  layers: '<path d="M12 3l9 5-9 5-9-5z"/><path d="M3 13l9 5 9-5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  ok: '<circle cx="12" cy="12" r="9"/><path d="M8 12l3 3 5-6"/>',
  fail: '<circle cx="12" cy="12" r="9"/><path d="M9 9l6 6M15 9l-6 6"/>',
  wait: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  idle: '<circle cx="12" cy="12" r="9"/><path d="M10 9v6M14 9v6"/>',
  empty: '<circle cx="12" cy="12" r="9"/><path d="M5.6 18.4L18.4 5.6"/>',
  fit: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  copies:
    '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  chain:
    '<path d="M10 14l4-4M8.5 11.5l-2 2a3 3 0 0 0 4.2 4.2l2-2M15.5 12.5l2-2a3 3 0 0 0-4.2-4.2l-2 2"/>',
};
const ic = (n, cls = 'i') =>
  `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true">${P[n]}</svg>`;
const st = (k, word) =>
  `<span class="st ${k}">${ic({ ok: 'ok', fail: 'fail', wait: 'wait', idle: 'idle', none: 'empty' }[k])}${word}</span>`;
const esc = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

// ---------------- map definition (world coordinates, px) ----------------
const WORLD = { w: 2280, h: 1060 };
const frames = {
  apps: { x: 570, y: 40, w: 270, h: 340, label: 'Applications', sub: '2, one failing', href: null },
  appr: {
    x: 570,
    y: 690,
    w: 270,
    h: 350,
    label: 'Approvals',
    sub: '0 for you',
    href: 'approvals.html',
  },
  team: {
    x: 880,
    y: 40,
    w: 280,
    h: 780,
    label: 'Team',
    sub: '2 people, 3 AI employees',
    href: 'team.html',
  },
  work: {
    x: 1220,
    y: 40,
    w: 700,
    h: 960,
    label: 'Work',
    sub: 'Commerce, 16 tasks',
    href: 'work.html',
  },
};
// n: kind, icon, title, status [cls, word], meta, s (sub), href, cls
const nodes = {
  acme: {
    x: 40,
    y: 470,
    w: 210,
    h: 104,
    kind: 'Company',
    icon: 'building',
    title: 'Acme',
    status: ['ok', 'Active'],
    href: 'overview.html',
  },
  obj: {
    x: 310,
    y: 470,
    w: 220,
    h: 104,
    kind: 'Objective',
    icon: 'target',
    title: 'Grow exports',
    s: 'Proposed, no target date',
    href: '#',
  },
  proj: {
    x: 590,
    y: 462,
    w: 230,
    h: 120,
    kind: 'Project',
    icon: 'folder',
    title: 'Commerce',
    s: 'Active, 15 active tasks',
    meta: '$0.00 of $25.00',
    href: 'work.html',
  },
  notif: {
    frame: 'apps',
    x: 590,
    y: 76,
    w: 230,
    h: 140,
    kind: 'Application',
    icon: 'app',
    title: 'Notifications Service',
    status: ['fail', 'Production check failed'],
    meta: '60f91d9bbaf7',
    s: 'Needs you, 6 days',
    href: 'overview.html',
    cls: 'fail',
  },
  api: {
    frame: 'apps',
    x: 590,
    y: 236,
    w: 230,
    h: 124,
    kind: 'Application',
    icon: 'app',
    title: 'Commerce API',
    status: ['wait', 'Waiting for approval'],
    s: 'Orders API: 2 contract changes',
    href: 'approvals.html',
    cls: 'wait',
  },
  ayou: {
    frame: 'appr',
    x: 590,
    y: 714,
    w: 230,
    h: 84,
    kind: 'Waiting for you',
    icon: 'stamp',
    title: '0',
    s: 'Nothing waits for you',
    cls: 'empty',
    inner: true,
  },
  aoth: {
    frame: 'appr',
    x: 590,
    y: 812,
    w: 230,
    h: 116,
    kind: 'Waiting for others',
    icon: 'stamp',
    title: '4',
    status: ['wait', 'Waiting on a person'],
    s: '2 work reviews, 2 contract changes',
    cls: 'wait',
    inner: true,
  },
  aexe: {
    frame: 'appr',
    x: 590,
    y: 942,
    w: 230,
    h: 84,
    kind: 'Executed',
    icon: 'stamp',
    title: '1',
    s: 'Promote to production 60f91d9bbaf7',
    inner: true,
  },
  alice: {
    frame: 'team',
    x: 905,
    y: 76,
    w: 230,
    h: 76,
    kind: 'Person',
    icon: 'person',
    title: 'Alice Alpha',
    s: 'Owner, you',
    href: '#',
  },
  dave: {
    frame: 'team',
    x: 905,
    y: 168,
    w: 230,
    h: 76,
    kind: 'Person',
    icon: 'person',
    title: 'Dave Alpha',
    s: 'Member, may review work',
    href: '#',
  },
  ada: {
    frame: 'team',
    x: 905,
    y: 264,
    w: 230,
    h: 140,
    kind: 'AI employee, Analyst',
    icon: 'agent',
    title: 'Ada',
    status: ['idle', 'Idle'],
    meta: 'ollama:qwen3:4b',
    s: '5 runs, 3 succeeded',
    href: 'agent.html',
    cls: 'agent',
  },
  rex: {
    frame: 'team',
    x: 905,
    y: 420,
    w: 230,
    h: 140,
    kind: 'AI employee, Analyst',
    icon: 'agent',
    title: 'Rex',
    status: ['fail', "Can't run"],
    meta: 'ollama:llama3:8b',
    s: 'Model not allowed, 0 runs',
    href: 'team.html',
    cls: 'agent fail',
  },
  evid: {
    frame: 'team',
    x: 905,
    y: 576,
    w: 230,
    h: 140,
    kind: 'AI employee, Engineer',
    icon: 'agent',
    title: 'Evidence demo',
    status: ['fail', "Can't run"],
    meta: 'test:scripted',
    s: 'Model not allowed, 1 run',
    href: 'team.html',
    cls: 'agent fail',
  },
  hire: { frame: 'team', x: 905, y: 736, w: 230, h: 56, ghost: 'Hire an AI employee', href: '#' },
  summ: {
    frame: 'work',
    x: 1250,
    y: 84,
    w: 280,
    h: 120,
    kind: 'Task, version 4',
    icon: 'task',
    title: "Summarize this week's orders",
    status: ['wait', 'Waiting for review, 4 days'],
    s: 'Held by Ada',
    href: 'task.html',
    cls: 'wait',
  },
  reco: {
    frame: 'work',
    x: 1250,
    y: 230,
    w: 280,
    h: 116,
    kind: 'Task, version 6',
    icon: 'task',
    title: 'Reconcile refund totals',
    status: ['wait', 'Waiting for review, 6 days'],
    href: '#',
    cls: 'wait',
  },
  none: {
    frame: 'work',
    x: 1250,
    y: 400,
    w: 280,
    h: 84,
    kind: 'Ready 0, running 0',
    icon: 'empty',
    title: 'Nothing ready',
    s: 'Nobody is running a task',
    cls: 'empty',
    div: true,
  },
  exp: {
    frame: 'work',
    x: 1250,
    y: 540,
    w: 280,
    h: 120,
    kind: 'Task',
    icon: 'task',
    title: 'Export orders as CSV for finance',
    status: ['ok', 'Accepted'],
    s: 'by Alice Alpha, 29 Nov 03:37',
    href: '#',
  },
  pub: {
    frame: 'work',
    x: 1610,
    y: 246,
    w: 280,
    h: 84,
    kind: 'Proposed',
    icon: 'task',
    title: 'Publish refund report',
    href: '#',
    cls: 'prop',
  },
  rank: {
    frame: 'work',
    x: 1610,
    y: 400,
    w: 280,
    h: 96,
    kind: 'Proposed',
    icon: 'task',
    title: 'Rank three export markets by demand and tariff cost',
    href: '#',
    cls: 'prop',
  },
  price: {
    frame: 'work',
    x: 1610,
    y: 540,
    w: 280,
    h: 96,
    kind: 'Proposed',
    icon: 'task',
    title: 'Set export price lists in local currencies (EUR, GBP)',
    href: '#',
    cls: 'prop',
  },
  chk: {
    frame: 'work',
    x: 1610,
    y: 680,
    w: 280,
    h: 96,
    kind: 'Proposed',
    icon: 'task',
    title: 'Support local currency at checkout for the chosen market',
    href: '#',
    cls: 'prop',
  },
  mig: {
    frame: 'work',
    x: 1610,
    y: 812,
    w: 280,
    h: 72,
    kind: 'Proposed, 2 copies',
    icon: 'copies',
    title: 'Migrate Notifications Service for Orders API 2.1.0',
    href: '#',
    cls: 'prop stack',
    small: true,
  },
  rem: {
    frame: 'work',
    x: 1610,
    y: 904,
    w: 280,
    h: 72,
    kind: 'Proposed, 7 copies',
    icon: 'copies',
    title: 'Remediate high incident in Notifications Service',
    href: '#',
    cls: 'prop stack',
    small: true,
  },
  run: {
    x: 1970,
    y: 84,
    w: 270,
    h: 140,
    kind: 'Run, 1 Dec 12:55',
    icon: 'run',
    title: "Ada's latest run",
    status: ['wait', 'Completed, waiting for review'],
    meta: '42 s, 7,006 tokens, $0.00',
    href: 'run.html',
    cls: 'wait',
  },
};
const lanes = [
  { x: 1250, y: 58, t: 'In review 2' },
  { x: 1250, y: 374, t: 'Ready 0, running 0' },
  { x: 1250, y: 514, t: 'Accepted 1' },
  { x: 1610, y: 220, t: 'Proposed 13' },
  { x: 1970, y: 58, t: 'Latest run' },
];
// edges: [from, fromSide, to, toSide, type, label?, id]; for waits-on the arrow points at the prerequisite (to)
const edges = [
  ['acme', 'r', 'obj', 'l', 'holds', null, 'e1'],
  ['obj', 'r', 'proj', 'l', 'holds', null, 'e2'],
  ['proj', 't', 'F:apps', 'b', 'holds', null, 'e3'],
  ['proj', 'b.85', 'F:appr', 't.85', 'holds', null, 'e4'],
  ['proj', 'r', 'F:team', 'l', 'holds', null, 'e5'],
  ['ada', 'r', 'summ', 'l.7', 'works', 'works on', 'e6'],
  ['summ', 'l.3', 'dave', 'r', 'waits', 'waits on', 'e7'],
  ['summ', 'r', 'run', 'l', 'works', 'produced', 'e8'],
  ['pub', 'l', 'reco', 'r', 'waits', 'waits on', 'e9'],
  ['price', 't', 'rank', 'b', 'waits', 'waits on', 'e10'],
  ['chk', 't', 'price', 'b', 'waits', 'waits on', 'e11'],
];
const rectOf = (id) => (id.startsWith('F:') ? frames[id.slice(2)] : nodes[id]);
function anchor(r, side) {
  const [s, f] = side.split('.');
  const k = f ? +('.' + f) : 0.5;
  if (s === 'l') return { x: r.x, y: r.y + r.h * k, dx: -1, dy: 0 };
  if (s === 'r') return { x: r.x + r.w, y: r.y + r.h * k, dx: 1, dy: 0 };
  if (s === 't') return { x: r.x + r.w * k, y: r.y, dx: 0, dy: -1 };
  return { x: r.x + r.w * k, y: r.y + r.h, dx: 0, dy: 1 };
}
function edgeSvg(e, hot) {
  const [a, as, b, bs, type, label, id] = e;
  const p = anchor(rectOf(a), as),
    q = anchor(rectOf(b), bs);
  const waits = type === 'waits';
  const gap = waits ? 9 : 0; // room for the arrowhead
  const q2 = { x: q.x + q.dx * gap, y: q.y + q.dy * gap };
  const d = Math.max(24, Math.hypot(q2.x - p.x, q2.y - p.y) / 2.4);
  const path = `M${p.x} ${p.y} C${p.x + p.dx * d} ${p.y + p.dy * d} ${q2.x + q.dx * d} ${q2.y + q.dy * d} ${q2.x} ${q2.y}`;
  const cls = [waits ? 'waits' : 'solid', hot ? 'hot' : ''].join(' ').trim();
  let out = `<path class="${cls}" data-edge="${id}" d="${path}"${waits ? ` marker-end="url(#${hot ? 'arrow-hot' : 'arrow'})"` : ''}/>`;
  if (label) {
    // bezier midpoint
    const c1 = { x: p.x + p.dx * d, y: p.y + p.dy * d },
      c2 = { x: q2.x + q.dx * d, y: q2.y + q.dy * d };
    const mx = 0.125 * p.x + 0.375 * c1.x + 0.375 * c2.x + 0.125 * q2.x;
    const my = 0.125 * p.y + 0.375 * c1.y + 0.375 * c2.y + 0.125 * q2.y;
    const vertical = p.dx === 0 && q.dx === 0;
    out += vertical
      ? `<text class="${hot ? 'hot' : ''}" x="${(mx + 10).toFixed(0)}" y="${(my + 5).toFixed(0)}">${label}</text>`
      : `<text class="${hot ? 'hot' : ''}" x="${mx.toFixed(0)}" y="${(my + 4).toFixed(0)}" text-anchor="middle">${label}</text>`;
  }
  return out;
}

// ---------------- pages ----------------
const pages = {
  overview: {
    title: 'Acme: map',
    sel: 'acme',
    crumb: [],
    last: 'Acme',
    layers: 'open',
    hot: ['e1'],
    cam: { cx: 440, cy: 505, s: 0.94 },
    pcam: { cx: 235, cy: 505, s: 0.8 },
    focusName: 'Acme',
  },
  team: {
    title: 'Team: Acme map',
    sel: 'F:team',
    crumb: [
      ['Acme', 'overview.html'],
      ['Commerce', 'work.html'],
    ],
    last: 'Team',
    hot: ['e5', 'e6', 'e7'],
    cam: { cx: 1030, cy: 415, s: 0.94 },
    pcam: { cx: 1020, cy: 300, s: 0.8 },
    focusName: 'the team frame',
  },
  agent: {
    title: 'Ada: Acme map',
    sel: 'ada',
    crumb: [
      ['Acme', 'overview.html'],
      ['Commerce', 'work.html'],
      ['Team', 'team.html'],
    ],
    last: 'Ada',
    hot: ['e6'],
    cam: { cx: 1060, cy: 360, s: 1 },
    pcam: { cx: 1020, cy: 334, s: 0.8 },
    focusName: 'Ada',
  },
  work: {
    title: 'Work: Acme map',
    sel: 'F:work',
    crumb: [
      ['Acme', 'overview.html'],
      ['Commerce', 'work.html'],
    ],
    last: 'Work',
    hot: ['e6', 'e8', 'e9', 'e10', 'e11'],
    cam: { cx: 1600, cy: 445, s: 0.94 },
    pcam: { cx: 1570, cy: 360, s: 0.8 },
    focusName: 'the work frame',
  },
  task: {
    title: "Summarize this week's orders: Acme map",
    sel: 'summ',
    crumb: [
      ['Acme', 'overview.html'],
      ['Commerce', 'work.html'],
      ['Work', 'work.html'],
    ],
    last: "Summarize this week's orders",
    hot: ['e6', 'e7', 'e8'],
    cam: { cx: 1330, cy: 300, s: 1 },
    pcam: { cx: 1390, cy: 180, s: 0.8 },
    focusName: "Summarize this week's orders",
  },
  run: {
    title: "Ada's latest run: Acme map",
    sel: 'run',
    crumb: [
      ['Acme', 'overview.html'],
      ['Commerce', 'work.html'],
      ['Work', 'work.html'],
    ],
    last: 'Run 1 Dec 12:55',
    hot: ['e8'],
    cam: { cx: 1800, cy: 330, s: 1 },
    pcam: { cx: 2040, cy: 180, s: 0.8 },
    focusName: "Ada's latest run",
  },
  approvals: {
    title: 'Approvals: Acme map',
    sel: 'F:appr',
    crumb: [
      ['Acme', 'overview.html'],
      ['Commerce', 'work.html'],
    ],
    last: 'Approvals',
    hot: ['e4'],
    cam: { cx: 760, cy: 700, s: 1 },
    pcam: { cx: 705, cy: 830, s: 0.8 },
    focusName: 'approvals',
  },
};

function nodeHtml(id, n, page) {
  const sel = page.sel === id;
  const cls = [
    'node',
    n.cls || '',
    n.inner ? 'inner' : '',
    n.ghost ? 'ghost' : '',
    n.small ? 'small' : '',
    sel ? 'is-sel' : '',
  ]
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  const style = `left:${n.x}px;top:${n.y}px;width:${n.w}px;height:${n.h}px`;
  if (n.ghost)
    return `<a class="${cls}" id="n-${id}" href="${n.href}" style="${style}">${ic('plus')}${n.ghost}</a>`;
  const parts = [
    `<span class="kind">${ic(n.icon)}${n.kind}</span>`,
    `<span class="t">${n.title}</span>`,
  ];
  if (n.status) parts.push(st(n.status[0], n.status[1]));
  if (n.meta) parts.push(`<span class="meta">${n.meta}</span>`);
  if (n.s) parts.push(`<span class="s">${n.s}</span>`);
  const body = parts.join('');
  if (n.div || n.inner) return `<div class="${cls}" id="n-${id}" style="${style}">${body}</div>`;
  const label = [n.title, n.kind, n.status && n.status[1], n.s].filter(Boolean).join(', ');
  return `<a class="${cls}" id="n-${id}" href="${n.href}" style="${style}" aria-label="${esc(label)}"${sel ? ' aria-current="page"' : ''}>${body}</a>`;
}
function frameHtml(id, f, page) {
  const sel = page.sel === 'F:' + id;
  const style = `left:${f.x}px;top:${f.y}px;width:${f.w}px;height:${f.h}px`;
  const lab = `${f.label} <span>${f.sub}</span>`;
  const head = f.href
    ? `<a class="frame-label" href="${f.href}" aria-label="${esc(f.label + ' frame, ' + f.sub)}"${sel ? ' aria-current="page"' : ''}>${ic('frame')}${lab}</a>`
    : `<span class="frame-label">${ic('frame')}${lab}</span>`;
  return `<div class="frame${sel ? ' is-sel' : ''}" id="f-${id}" style="${style}">${head}</div>`;
}
function selRing(page) {
  const r = rectOf(page.sel);
  const pad = page.sel.startsWith('F:') ? 6 : 6;
  const top = page.sel.startsWith('F:') ? r.y - 34 : r.y - pad; // include the frame label
  return `<div class="selring" aria-hidden="true" style="left:${r.x - pad}px;top:${top}px;width:${r.w + pad * 2}px;height:${r.y + r.h + pad - top}px"></div>`;
}
function world(page) {
  const out = [];
  const hot = new Set(page.hot);
  out.push(
    `<svg class="edges" width="${WORLD.w}" height="${WORLD.h}" viewBox="0 0 ${WORLD.w} ${WORLD.h}" aria-hidden="true"><defs><marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerUnits="userSpaceOnUse" markerWidth="11" markerHeight="11" orient="auto-start-reverse"><path class="ah" d="M1 1L9 5L1 9z"/></marker><marker id="arrow-hot" viewBox="0 0 10 10" refX="8" refY="5" markerUnits="userSpaceOnUse" markerWidth="11" markerHeight="11" orient="auto-start-reverse"><path class="ah hot" d="M1 1L9 5L1 9z"/></marker></defs>${edges.map((e) => edgeSvg(e, hot.has(e[6]))).join('')}</svg>`,
  );
  // DOM order = reading order: spine, then each frame with its nodes
  const order = [
    'acme',
    'obj',
    'proj',
    ['apps', ['notif', 'api']],
    ['appr', ['ayou', 'aoth', 'aexe']],
    ['team', ['alice', 'dave', 'ada', 'rex', 'evid', 'hire']],
    ['work', ['summ', 'reco', 'pub', 'rank', 'price', 'chk', 'mig', 'rem', 'none', 'exp']],
    'run',
  ];
  for (const item of order) {
    if (typeof item === 'string') {
      out.push(nodeHtml(item, nodes[item], page));
      continue;
    }
    const [fid, kids] = item;
    if (fid === 'appr') {
      // the whole approvals frame is one link
      const f = frames.appr,
        sel = page.sel === 'F:appr';
      out.push(
        `<a class="frame frame-link${sel ? ' is-sel' : ''}" id="f-appr" href="approvals.html" style="left:${f.x}px;top:${f.y}px;width:${f.w}px;height:${f.h}px" aria-label="Approvals frame: 0 waiting for you, 4 waiting for others, 1 executed"${sel ? ' aria-current="page"' : ''}><span class="frame-label">${ic('frame')}Approvals <span>0 for you</span></span></a>`,
      );
      for (const k of kids) out.push(nodeHtml(k, nodes[k], page));
      continue;
    }
    out.push(frameHtml(fid, frames[fid], page));
    if (fid === 'work')
      for (const l of lanes.slice(0, 4))
        out.push(`<p class="lane" style="left:${l.x}px;top:${l.y}px">${l.t}</p>`);
    for (const k of kids) out.push(nodeHtml(k, nodes[k], page));
  }
  out.push(`<p class="lane" style="left:${lanes[4].x}px;top:${lanes[4].y}px">${lanes[4].t}</p>`);
  out.push(selRing(page));
  return out.join('\n');
}
function minimap(page) {
  const rs = [];
  for (const [id, f] of Object.entries(frames))
    rs.push(`<rect class="mm-frame" x="${f.x}" y="${f.y}" width="${f.w}" height="${f.h}"/>`);
  for (const [id, n] of Object.entries(nodes)) {
    const c = page.sel === id ? 'mm-sel' : (n.cls || '').includes('fail') ? 'mm-fail' : 'mm-node';
    rs.push(`<rect class="${c}" x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="10"/>`);
  }
  if (page.sel.startsWith('F:')) {
    const f = frames[page.sel.slice(2)];
    rs.push(`<rect class="mm-selframe" x="${f.x}" y="${f.y}" width="${f.w}" height="${f.h}"/>`);
  }
  // view rectangle for the default 1440x900 layout (JS keeps it in sync)
  const W = 1440 - 412 - (page.layers === 'open' ? 256 : 0),
    H = 900,
    ax = W / 2,
    ay = H / 2 + 34;
  const c = page.cam;
  const v = { x: c.cx - ax / c.s, y: c.cy - ay / c.s, w: W / c.s, h: H / c.s };
  return `<div class="float minimap" id="minimap"><svg viewBox="0 0 ${WORLD.w} ${WORLD.h}" role="img" aria-label="Minimap of the whole company map. The outlined box shows the part in view; click to move there.">${rs.join('')}<rect class="mm-view" id="mm-view" x="${v.x.toFixed(0)}" y="${v.y.toFixed(0)}" width="${v.w.toFixed(0)}" height="${v.h.toFixed(0)}" rx="12"/></svg><p>Viewing ${page.focusName}</p></div>`;
}
function layersTree(cur) {
  const li = (href, icon, t, key) =>
    `<a href="${href}"${cur === key ? ' aria-current="page"' : ''}>${ic(icon)}<span class="lt">${t}</span></a>`;
  const stat = (icon, t) => `<span class="static">${ic(icon)}<span class="lt">${t}</span></span>`;
  return `<ul>
<li>${li('overview.html', 'building', 'Acme', 'overview')}
<ul><li>${stat('target', 'Grow exports')}
<ul><li>${li('work.html', 'folder', 'Commerce', '')}
<ul>
<li>${stat('frame', 'Applications')}<ul><li>${li('overview.html', 'app', 'Notifications Service', '')}</li><li>${li('approvals.html', 'app', 'Commerce API', '')}</li></ul></li>
<li>${li('team.html', 'frame', 'Team', 'team')}<ul><li>${li('agent.html', 'agent', 'Ada', 'agent')}</li></ul></li>
<li>${li('work.html', 'frame', 'Work', 'work')}<ul><li>${li('task.html', 'task', "Summarize this week's orders", 'task')}</li><li>${li('run.html', 'run', "Ada's latest run", 'run')}</li></ul></li>
<li>${li('approvals.html', 'frame', 'Approvals', 'approvals')}</li>
</ul></li></ul></li></ul></li></ul>`;
}

// ---------------- inspectors ----------------
const btn = (t, href = '#', primary = false, icon) =>
  `<a class="btn${primary ? ' primary' : ''}" href="${href}">${icon ? ic(icon) : ''}${t}</a>`;
const timelineAda = `<ol class="timeline">
<li><time>12:55:58</time><div class="ev"><b>Run queued and started</b><span>ollama:qwen3:4b, policy version 4</span></div></li>
<li><time>12:56:34</time><div class="ev"><b>Model call 1 done</b><span>36.4 s, asked to use the tool task_details</span></div></li>
<li><time>12:56:34</time><div class="ev"><b>Tool task_details</b><span>Allowed by policy, succeeded</span></div></li>
<li><time>12:56:40</time><div class="ev"><b>Model call 2 done</b><span>5.9 s, stop</span></div></li>
<li class="end"><time>12:56:40</time><div class="ev"><b>Completed, unverified</b><span>Waiting for a person to review</span></div></li></ol>`;
const ins = {
  overview: {
    kind: ['building', 'Company'],
    h1: 'Acme',
    sub: 'Active. Objective Grow exports: proposed, no target date. Project Commerce: active.',
    body: `<section class="sec"><h2>Needs you <span class="count">1</span></h2>
<div class="alert"><h3>Production check failed: Notifications Service</h3>
<p>Revision <span class="mono">60f91d9bbaf7</span> is in production and its post-release check failed. Link a remediation task or request a rollback to an earlier release. No on-call person is set for this application, so it falls to admins and owners.</p>
<p class="where">Acme › Commerce, waiting 6 days</p>
<div class="actions">${btn('Link a remediation task', '#', true)}${btn('Request a rollback')}</div></div></section>
<section class="sec"><h2>AI team <a href="team.html">Open team frame</a></h2><ul class="rows">
<li><a class="l" href="agent.html"><b>Ada</b><span>Analyst, ollama:qwen3:4b</span></a><span class="r">${st('idle', 'Idle')}</span></li>
<li><a class="l" href="team.html"><b>Rex</b><span>Analyst, model not allowed</span></a><span class="r">${st('fail', "Can't run")}</span></li>
<li><a class="l" href="team.html"><b>Evidence demo</b><span>Engineer, model not allowed</span></a><span class="r">${st('fail', "Can't run")}</span></li>
</ul></section>
<section class="sec"><h2>Work in flight <a href="work.html">Open work frame</a></h2>
<div class="empty-note">${ic('empty')}<div><b>Nobody is running a task, and nothing is ready.</b><span class="muted">2 tasks are in review and 13 are proposed in Commerce.</span></div></div>
<ul class="rows" style="margin-top:10px">
<li><a class="l" href="task.html"><b>Summarize this week's orders</b><span>Done by Ada</span></a><span class="r">${st('wait', 'In review, 4 days')}</span></li>
<li><span class="l"><b>Reconcile refund totals</b><span>Version 6</span></span><span class="r">${st('wait', 'In review, 6 days')}</span></li>
</ul></section>
<section class="sec"><h2>Recent activity <a href="run.html">Latest run</a></h2><ul class="rows">
<li><span class="l"><b>Ada</b><span>finished Summarize this week's orders; it waits for review</span></span><span class="r mono">1 Dec 12:56</span></li>
<li><span class="l"><b>Alice Alpha</b><span>started Ada on Summarize this week's orders</span></span><span class="r mono">1 Dec 12:55</span></li>
<li><span class="l"><b>Ada</b><span>finished Export orders as CSV for finance in 26 s</span></span><span class="r mono">1 Dec 12:10</span></li>
<li><span class="l"><b>Ada</b><span>run failed: model endpoint unreachable</span></span><span class="r mono">1 Dec 12:08</span></li>
<li><span class="l"><b>Alice Alpha</b><span>accepted Export orders as CSV for finance</span></span><span class="r mono">29 Nov 03:37</span></li>
</ul></section>
<section class="sec"><h2>Spend</h2>
<dl class="kv"><dt>December</dt><dd class="mono">$0.00 of $25.00</dd></dl>
<div class="meter" role="img" aria-label="$0.00 spent of the $25.00 hard limit for Commerce"><i style="width:0"></i></div>
<p class="hint">$25.00 hard limit for Commerce, $25.00 left. 3 runs in December, 0 tasks accepted.</p>
<dl class="kv" style="margin-top:10px"><dt>Last 7 days</dt><dd class="mono">6 runs, $0.00</dd></dl>
<p class="hint">Local models have no monetary cost.</p></section>`,
  },
  team: {
    kind: ['frame', 'Frame'],
    h1: 'Team',
    sub: '3 AI employees, all hired 28 Nov. 1 can run; 2 can’t because their models are not allowed by the execution policy.',
    actions: btn('Hire an AI employee', '#', true, 'plus'),
    body: `<section class="sec"><h2>AI employees <span class="count">3</span></h2>
<div class="agent-block"><h3><a href="agent.html">Ada</a>${st('idle', 'Idle')}</h3>
<dl class="kv"><dt>Role</dt><dd>Analyst</dd><dt>Model</dt><dd class="mono">ollama:qwen3:4b</dd><dt>Model allowed</dt><dd>${st('ok', 'Allowed')}</dd><dt>Runs</dt><dd class="mono">5 (3 succeeded, 2 failed)</dd></dl>
<p class="hint">Tools: Read its task (read-only); Edit repository files (sandboxed copy, published as a pull request)</p></div>
<div class="agent-block"><h3>Rex${st('fail', "Can't run")}</h3>
<dl class="kv"><dt>Role</dt><dd>Analyst</dd><dt>Model</dt><dd class="mono">ollama:llama3:8b</dd><dt>Model allowed</dt><dd>${st('fail', 'Not allowed')}</dd><dt>Runs</dt><dd class="mono">0</dd></dl>
<p class="hint">Tools: Read its task (read-only)</p>
<p class="why"><b>Why:</b> Its model is not allowed by the execution policy. Allow the model or change it.</p>
<div class="actions">${btn('Allow the model')}${btn('Change model')}</div></div>
<div class="agent-block"><h3>Evidence demo${st('fail', "Can't run")}</h3>
<dl class="kv"><dt>Role</dt><dd>Engineer</dd><dt>Model</dt><dd class="mono">test:scripted</dd><dt>Model allowed</dt><dd>${st('fail', 'Not allowed')}</dd><dt>Runs</dt><dd class="mono">1 (1 succeeded)</dd></dl>
<p class="hint">Tools: none</p>
<p class="why"><b>Why:</b> Its model is not allowed by the execution policy.</p></div>
</section>
<section class="sec"><h2>People <span class="count">2</span></h2><ul class="rows">
<li><span class="l"><b>Alice Alpha</b><span>You</span></span><span class="r">Owner</span></li>
<li><span class="l"><b>Dave Alpha</b><span>May review work</span></span><span class="r">Member</span></li></ul>
<p class="hint">A new AI employee appears in this frame, linked to Commerce.</p></section>`,
  },
  agent: {
    kind: ['agent', 'AI employee'],
    h1: 'Ada',
    sub: 'Analyst on ollama:qwen3:4b, model allowed. Hired 28 Nov.',
    actions: btn('Give Ada a task', '#', true, 'plus') + btn('Open latest run', 'run.html'),
    body: `<section class="sec"><h2>Status now ${st('idle', 'Idle')}</h2>
<p>Not working. Her last result, <a href="task.html">Summarize this week's orders</a>, has waited 4 days for review.</p></section>
<section class="sec"><h2>Stats</h2><div class="stats">
<div><b>5</b><span>runs</span></div><div><b>3</b><span>succeeded</span></div><div><b>2</b><span>failed</span></div>
<div><b>23 s</b><span>average run</span></div><div><b>13,215</b><span>tokens</span></div><div><b>$0.00</b><span>spend</span></div></div></section>
<section class="sec"><h2>Latest run's steps <a href="run.html">Open run</a></h2>${timelineAda}</section>
<section class="sec"><h2>Run history <span class="count">5</span></h2><ul class="rows">
<li><a class="l" href="run.html"><b>Summarize this week's orders</b><span>1 Dec 12:55, 42 s</span></a><span class="r">${st('wait', 'Unverified')}</span></li>
<li><span class="l"><b>Export orders as CSV for finance</b><span>1 Dec 12:09, 26 s</span></span><span class="r">${st('ok', 'Succeeded')}</span></li>
<li><span class="l"><b>Export orders as CSV for finance</b><span>1 Dec 12:08, 6 s, model endpoint unreachable</span></span><span class="r">${st('fail', 'Failed')}</span></li>
<li><span class="l"><b>Export orders as CSV for finance</b><span>29 Nov 03:36, 34 s</span></span><span class="r">${st('ok', 'Succeeded')}</span></li>
<li><span class="l"><b>Export orders as CSV for finance</b><span>29 Nov 03:35, 6 s, model endpoint unreachable</span></span><span class="r">${st('fail', 'Failed')}</span></li>
</ul></section>
<section class="sec"><h2>Tools <span class="count">2</span></h2><ul class="plain"><li>Read its task (read-only)</li><li>Edit repository files (sandboxed copy, published as a pull request)</li></ul></section>
<section class="sec"><h2>Limits per run</h2><dl class="kv"><dt>Model steps</dt><dd class="mono">8</dd><dt>Tool calls</dt><dd class="mono">10</dd><dt>Tokens</dt><dd class="mono">60,000</dd><dt>Cost</dt><dd class="mono">$1.00</dd><dt>Time</dt><dd class="mono">600 s</dd></dl></section>`,
  },
  work: {
    kind: ['frame', 'Frame'],
    h1: 'Work in Commerce',
    sub: '16 tasks: 15 active and 1 accepted. 10 cancelled tasks are not on the map.',
    actions: btn('Give Ada a task', '#', true, 'plus'),
    body: `<section class="sec"><div class="empty-note">${ic('empty')}<div><b>Nothing ready, nothing running.</b><span class="muted">No task is ready to start and no AI employee is working. Ada is the only teammate who can run.</span></div></div></section>
<section class="sec"><h2>By state</h2><div class="bars" role="img" aria-label="Tasks by state: 13 proposed, 0 ready, 0 running, 2 in review, 1 accepted">
<div class="bar"><span>Proposed</span><span class="track"><i style="width:100%"></i></span><b>13</b></div><div class="bar"><span>Ready</span><span class="track"><i style="width:0%"></i></span><b>0</b></div><div class="bar"><span>Running</span><span class="track"><i style="width:0%"></i></span><b>0</b></div><div class="bar"><span>In review</span><span class="track"><i class="rev" style="width:15.4%"></i></span><b>2</b></div><div class="bar"><span>Accepted</span><span class="track"><i class="acc" style="width:7.7%"></i></span><b>1</b></div></div></section>
<section class="sec"><h2>In review <span class="count">2</span></h2><ul class="rows">
<li><a class="l" href="task.html"><b>Summarize this week's orders</b><span>Held by Ada, version 4</span></a><span class="r">${st('wait', '4 days')}</span></li>
<li><span class="l"><b>Reconcile refund totals</b><span>Version 6</span></span><span class="r">${st('wait', '6 days')}</span></li></ul></section>
<section class="sec"><h2>Proposed <span class="count">13</span></h2>
<h3 class="sub">Export chain</h3>
<ol class="chain"><li>Rank three export markets by demand and tariff cost</li><li><span class="muted">waits on the above:</span> Set export price lists in local currencies (EUR, GBP)</li><li><span class="muted">waits on the above:</span> Support local currency at checkout for the chosen market</li></ol>
<h3 class="sub">Refund chain</h3>
<ol class="chain"><li>Reconcile refund totals <span class="muted">(in review)</span></li><li><span class="muted">waits on the above:</span> Publish refund report</li></ol>
<h3 class="sub">Repeated</h3>
<ul class="rows">
<li><span class="l"><b>Migrate Notifications Service for Orders API 2.1.0</b></span><span class="r"><span class="count">×2</span></span></li>
<li><span class="l"><b>Remediate high incident in Notifications Service</b></span><span class="r"><span class="count">×7</span></span></li></ul></section>
<section class="sec"><h2>Accepted <span class="count">1</span></h2><ul class="rows">
<li><span class="l"><b>Export orders as CSV for finance</b><span>Accepted by Alice Alpha, 29 Nov 03:37</span></span><span class="r">${st('ok', 'Accepted')}</span></li></ul></section>
<section class="sec"><h2>By who holds them</h2><ul class="rows">
<li><a class="l" href="agent.html"><b>Ada</b><span>Summarize this week's orders</span></a><span class="r">1 in review</span></li>
<li><span class="l"><b>Rex, Evidence demo</b><span>Can't run, hold nothing</span></span><span class="r">0</span></li></ul></section>`,
  },
  task: {
    kind: ['task', 'Task, version 4'],
    h1: "Summarize this week's orders",
    sub: 'Created by Alice Alpha. Done by Ada. In review for 4 days.',
    actions: `<button class="btn" type="button" disabled aria-describedby="why-locked">Accept work</button><button class="btn" type="button" disabled aria-describedby="why-locked">Request rework</button>`,
    after: `<p class="locked" id="why-locked">You created this task, so you can't review it. Dave Alpha reviews; these buttons are what he sees.</p>`,
    body: `<section class="sec"><h2>Status ${st('wait', 'Waiting for review')}</h2><p>Ada says this is done. It stays unverified until a person accepts it.</p></section>
<section class="sec"><h2>Acceptance criteria <span class="count">1</span></h2><ul class="rows"><li><span class="l"><b>Lists order count and total</b></span><span class="r muted">To check</span></li></ul>
<p class="hint">Description: none.</p></section>
<section class="sec"><h2>What Ada produced <a href="run.html">Open run</a></h2>
<dl class="kv"><dt>Run</dt><dd class="mono">1 Dec 12:55, 42 s</dd><dt>Usage</dt><dd class="mono">2 steps, 1 tool call</dd><dt>Tokens</dt><dd class="mono">7,006</dd><dt>Outcome</dt><dd>${st('wait', 'Completed, unverified')}</dd></dl></section>
<section class="sec"><h2>Evidence</h2><div class="empty-note">${ic('empty')}<div><b>None recorded.</b><span class="muted">The run left no evidence to check against the criterion.</span></div></div></section>
<section class="sec"><h2>Who may review</h2><p><b>Dave Alpha</b> (Member, may review work). Alice Alpha created the task, so she can't review it.</p></section>
<section class="sec"><h2>Rework reason</h2>
<label class="f" for="reason">Reason for rework</label><textarea id="reason" name="reason" placeholder="What should Ada change?" disabled></textarea>
<p class="hint">Required when requesting rework. Ada sees it with the task.</p></section>`,
  },
  run: {
    kind: ['run', 'Run'],
    h1: "Ada's latest run",
    sub: "Summarize this week's orders. Started 1 Dec 12:55:58, ended 12:56:40, 42 s.",
    actions: btn('Review the task', 'task.html', true) + btn('Open Ada', 'agent.html'),
    body: `<section class="sec"><h2>Outcome ${st('wait', 'Waiting for review')}</h2><p>Completed, unverified. A person must accept the work or request rework.</p></section>
<section class="sec"><h2>Events <span class="count">7</span></h2><ol class="timeline">
<li><time>12:55:58</time><div class="ev"><b>Run queued and started</b><span>Model route ollama:qwen3:4b, policy version 4</span></div></li>
<li><time>12:55:58</time><div class="ev"><b>Model call 1 sent</b><span>1,510 bytes</span></div></li>
<li><time>12:56:34</time><div class="ev"><b>Model call 1 done</b><span>36.4 s, asked to use the tool task_details</span></div></li>
<li><time>12:56:34</time><div class="ev"><b>Tool task_details</b><span>Allowed by policy, succeeded</span></div></li>
<li><time>12:56:34</time><div class="ev"><b>Model call 2 sent</b><span>14,979 bytes</span></div></li>
<li><time>12:56:40</time><div class="ev"><b>Model call 2 done</b><span>5.9 s, stop</span></div></li>
<li class="end"><time>12:56:40</time><div class="ev"><b>Completed, unverified</b><span>Usage: 2 steps, 1 tool call, 3,418 prompt + 3,588 completion tokens. Waiting for a person to review.</span></div></li></ol></section>
<section class="sec"><h2>Model</h2><dl class="kv"><dt>Route</dt><dd class="mono">ollama:qwen3:4b</dd><dt>Policy version</dt><dd class="mono">4</dd></dl></section>
<section class="sec"><h2>Usage against limits</h2><dl class="kv"><dt>Model steps</dt><dd class="mono">2 of 8</dd><dt>Tool calls</dt><dd class="mono">1 of 10</dd><dt>Tokens</dt><dd class="mono">7,006 of 60,000</dd><dt>Time</dt><dd class="mono">42 s of 600 s</dd></dl>
<p class="hint">3,418 prompt + 3,588 completion tokens.</p></section>
<section class="sec"><h2>Spend</h2><dl class="kv"><dt>This run</dt><dd class="mono">$0.00 of $1.00</dd></dl><div class="meter" role="img" aria-label="$0.00 of the $1.00 per-run limit"><i style="width:0"></i></div><p class="hint">Local models have no monetary cost.</p></section>`,
  },
  approvals: {
    kind: ['stamp', 'Approvals'],
    h1: 'Approvals',
    sub: '0 waiting for you, 4 waiting for others, 1 executed.',
    body: `<section class="sec"><h2>Waiting for you <span class="count">0</span></h2><div class="empty-note">${ic('empty')}<div><b>Nothing waits for you.</b><span class="muted">The open requests all need someone else to decide.</span></div></div></section>
<section class="sec"><h2>Waiting for others <span class="count">4</span></h2><ul class="rows">
<li><a class="l" href="task.html"><b>Summarize this week's orders</b><span>Work review</span></a><span class="r">${st('wait', '4 days')}</span></li>
<li><span class="l"><b>Reconcile refund totals</b><span>Work review</span></span><span class="r">${st('wait', '6 days')}</span></li>
<li><span class="l"><b>Orders API 2.0.0 → 2.1.0</b><span>Contract change, assessed compatible</span></span><span class="r">${st('wait', '6 days')}</span></li>
<li><span class="l"><b>Orders API 1.0.0 → 1.1.0</b><span>Contract change, assessed compatible</span></span><span class="r">${st('wait', '8 days')}</span></li></ul></section>
<section class="sec"><h2>Executed <span class="count">1</span></h2><ul class="rows">
<li><span class="l"><b>Promote to production 60f91d9bbaf7</b><span>Release with the retry fix. Requested by Dave Alpha, approved by Alice Alpha.</span></span><span class="r">${st('ok', 'Executed')}<br><span class="mono muted">28 Nov 20:00</span></span></li></ul></section>`,
  },
};

function inspector(key) {
  const d = ins[key];
  const close =
    key === 'overview'
      ? ''
      : `<a class="close" href="overview.html" aria-label="Close inspector and return to the Acme overview">${ic('x')}</a>`;
  return `<aside class="inspector" id="inspector" aria-labelledby="ins-title">
  <div class="ins-head">
    <button class="handle" type="button" id="sheet-btn" aria-controls="inspector" aria-expanded="false"><span class="grip" aria-hidden="true"></span><span class="sr">Show the details full height</span></button>
    <div class="ins-top"><p class="kind">${ic(d.kind[0])}${d.kind[1]}</p>${close}</div>
    <h1 id="ins-title">${d.h1}</h1>
    <p class="ins-sub">${d.sub}</p>
    ${d.actions ? `<div class="actions">${d.actions}</div>` : ''}${d.after || ''}
  </div>
  <div class="ins-body">
${d.body}
  </div>
</aside>`;
}

function page(key) {
  const p = pages[key];
  const crumb = `<nav class="crumb" aria-label="Breadcrumb"><ol>${p.crumb.map(([t, h]) => `<li><a href="${h}">${t}</a></li>`).join('')}<li aria-current="page"><b>${p.last}</b></li></ol></nav>`;
  const cam = p.cam,
    pc = p.pcam;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${p.title}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600&family=IBM+Plex+Sans:wght@400;500;600&display=swap" rel="stylesheet">
<link rel="stylesheet" href="style.css">
<style>/* camera for this screen: world point (cx, cy) sits at the centre of the free canvas */
.world{--cx:${cam.cx};--cy:${cam.cy};--s:${cam.s}}
@media (max-width:760px){.world{--cx:${pc.cx};--cy:${pc.cy};--s:${pc.s}}}</style>
<script>/* from file:// the browser aborts the cross-page transition; keep that out of the error console */
addEventListener('pagereveal',function(e){var v=e.viewTransition;if(v){v.ready.catch(function(){});v.finished.catch(function(){});}});</script>
<script src="app.js" defer></script>
</head>
<body data-screen="${key}" data-layers="${p.layers || 'closed'}" data-sheet="half">
<a class="sr skip" href="#inspector">Skip to the inspector</a>
<div class="app">
<div class="stage">
  <header class="float toolbar">
    <a class="brand" href="overview.html" aria-label="Acme map, home"><span class="logo" aria-hidden="true">A</span><span class="brand-t">Acme<small>A11y mwyfq5tw</small></span></a>
    <button class="tool layers-btn" type="button" id="layers-btn" aria-controls="layers" aria-expanded="${p.layers === 'open'}">${ic('layers')}<span class="lb">Layers</span><kbd aria-hidden="true">L</kbd></button>
    ${crumb}
    <span class="spacer"></span>
    <a class="tool desk" href="approvals.html"${key === 'approvals' ? ' aria-current="page"' : ''}>${ic('stamp')}<span>0 for you</span></a>
    <span class="avatar desk" role="img" aria-label="Alice Alpha, Owner">AA</span>
  </header>
  <nav class="float layers" id="layers" aria-label="Layers">
    <h2>Layers</h2>
${layersTree(key)}
    <p class="hint">Press L to show or hide.</p>
  </nav>
  <main class="viewport" id="viewport" tabindex="0" aria-label="Company map, focused on ${esc(p.focusName)}. Drag or use arrow keys to pan, plus and minus to zoom, 0 to fit." aria-describedby="map-help">
    <h2 class="sr">Company map</h2>
    <p class="sr" id="map-help">Every card is a link to its screen.</p>
    <div class="world" id="world">
${world(p)}
    </div>
  </main>
  ${minimap(p)}
  <div class="float zoom" role="group" aria-label="Zoom">
    <button type="button" data-zoom="out" aria-label="Zoom out" aria-keyshortcuts="-">${ic('minus')}</button>
    <output id="zoomval" aria-live="polite" aria-label="Zoom level">${Math.round(cam.s * 100)}%</output>
    <button type="button" data-zoom="in" aria-label="Zoom in" aria-keyshortcuts="+">${ic('plus')}</button>
    <button type="button" class="fit" data-zoom="fit" aria-keyshortcuts="0">${ic('fit')}<span>Fit</span></button>
  </div>
</div>
${inspector(key)}
</div>
</body>
</html>
`;
}

for (const k of Object.keys(pages)) fs.writeFileSync(path.join(OUT, k + '.html'), page(k));
console.log('wrote', Object.keys(pages).length, 'pages');
