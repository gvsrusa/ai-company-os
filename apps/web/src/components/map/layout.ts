/**
 * Canvas map layout (docs/design/canvas-map.md, ADR-0215). A pure function: the facts the map
 * page read from the API go in, positioned nodes, frames, lanes and edges come out, in world
 * pixels. Same input, same output, so the server-rendered camera and the client agree. Ported
 * from the approved mockup's generator (docs/design/flows/f07-canvas/gen.cjs).
 */

/** Red only for failure or "can't run", amber only for waiting on a person. */
export type Tone = 'fail' | 'wait' | 'ok' | 'idle' | 'none';
export interface Status {
  tone: Tone;
  word: string;
}

export type TaskState =
  'proposed' | 'ready' | 'running' | 'blocked' | 'in_review' | 'accepted' | 'failed' | 'cancelled';

export interface MapInput {
  company: { name: string; status: Status };
  objective: { title: string; detail: string } | null;
  project: {
    name: string;
    detail: string;
    meta: string | null;
    /** A warning about the project itself (its monthly spend limit used up or nearly). */
    status?: Status | null;
  } | null;
  applications: { id: string; name: string; status: Status | null; detail: string }[];
  people: { id: string; name: string; detail: string }[];
  agents: {
    id: string;
    name: string;
    role: string;
    model: string;
    status: Status;
    detail: string;
  }[];
  /** Open tasks plus the most recently accepted ones; cancelled tasks are not on the map. */
  tasks: {
    id: string;
    title: string;
    state: TaskState;
    kind: string;
    status: Status | null;
    detail: string | null;
    agentId: string | null;
    reviewerUserId: string | null;
  }[];
  /** How many tasks are in each state (the lanes count all of them, not only those drawn). */
  counts: Partial<Record<TaskState, number>>;
  /** `from` waits on `to` (task ids, from the project's blockers). */
  waits: { from: string; to: string }[];
  approvals: {
    forYou: number;
    forOthers: number;
    forYouDetail: string;
    forOthersDetail: string;
    /** Executed gated actions ("12", or "100+" when the read was capped); null when unread. */
    executed: { title: string; detail: string } | null;
  };
  latestRun: {
    id: string;
    when: string;
    title: string;
    status: Status;
    meta: string;
    agentId: string;
    taskId: string;
  } | null;
  /** Where the "more" and "hire" links go (existing pages). */
  links: { tasks: string | null; hire: string };
}

export type NodeKind =
  | 'company'
  | 'objective'
  | 'project'
  | 'application'
  | 'person'
  | 'agent'
  | 'task'
  | 'run'
  | 'count'
  | 'note'
  | 'link';
export type FrameId = 'apps' | 'team' | 'work' | 'approvals';

export interface MapNode {
  /** Selection key (the `?node=` value), or a stable id for notes and links. */
  key: string;
  kind: NodeKind;
  /** Selectable: a link to `?node=key`. */
  selectable: boolean;
  /** For link nodes: an existing page. */
  href: string | null;
  frame: FrameId | null;
  x: number;
  y: number;
  w: number;
  h: number;
  /** The small line above the title ("AI employee, Analyst"). */
  label: string;
  title: string;
  status: Status | null;
  meta: string | null;
  sub: string | null;
  /** Identical tasks drawn once. */
  copies: number;
  /** Ids this node stands for (task copies). */
  ids: string[];
  /** Accessible name of the link. */
  name: string;
}
export interface MapFrame {
  id: FrameId;
  /** Selection key when the frame is selectable (team, work, approvals). */
  key: string | null;
  x: number;
  y: number;
  w: number;
  h: number;
  label: string;
  sub: string;
}
export interface MapLane {
  x: number;
  y: number;
  text: string;
}
export type EdgeKind = 'holds' | 'works' | 'waits';
export interface MapEdge {
  id: string;
  kind: EdgeKind;
  from: string;
  to: string;
  label: string | null;
  d: string;
  labelAt: { x: number; y: number; anchor: 'start' | 'middle' } | null;
}
export interface MapLayout {
  width: number;
  height: number;
  nodes: MapNode[];
  frames: MapFrame[];
  lanes: MapLane[];
  edges: MapEdge[];
}

const MARGIN = 40;
const GAP_X = 60;
const NODE_GAP = 16;
/** Label line above a frame or lane. */
const LABEL = 30;
const LANE_LABEL = 26;
const MAX_PER_LANE = 10;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Lines a text takes at the node's width (Geist; clamped in CSS to the same maxima). */
function lines(text: string, w: number, charPx: number, max: number) {
  const perLine = Math.max(8, Math.floor((w - 26) / charPx));
  return Math.min(max, Math.max(1, Math.ceil(text.length / perLine)));
}

interface Box {
  label: string;
  title: string;
  status?: Status | null;
  meta?: string | null;
  sub?: string | null;
  small?: boolean;
}
/** Height of a node from what it shows (padding 10 + 10, line heights from the stylesheet). */
export function nodeHeight(b: Box, w: number) {
  const titleLines = lines(b.title, w, b.small ? 7.9 : 8.6, 3);
  const subLines = b.sub ? lines(b.sub, w, 7.4, 2) : 0;
  return Math.round(
    22 + // padding
      19 + // label line
      titleLines * (b.small ? 19 : 21) +
      (b.status ? 21 : 0) +
      (b.meta ? lines(b.meta, w, 7.9, 2) * 19 : 0) +
      subLines * 18 +
      4,
  );
}

function node(
  partial: Omit<MapNode, 'h' | 'copies' | 'ids' | 'status' | 'meta' | 'sub' | 'href' | 'name'> &
    Partial<Pick<MapNode, 'copies' | 'ids' | 'status' | 'meta' | 'sub' | 'href' | 'name'>> & {
      small?: boolean;
      minH?: number;
    },
): MapNode {
  const { small, minH, ...n } = partial;
  const status = n.status ?? null;
  const meta = n.meta ?? null;
  const sub = n.sub ?? null;
  const h = Math.max(
    minH ?? 0,
    nodeHeight({ label: n.label, title: n.title, status, meta, sub, small: small ?? false }, n.w),
  );
  const name =
    n.name ??
    [n.label, n.title, status?.word, meta, sub].filter((x): x is string => Boolean(x)).join(', ');
  return {
    ...n,
    h,
    status,
    meta,
    sub,
    href: n.href ?? null,
    copies: n.copies ?? 1,
    ids: n.ids ?? [],
    name,
  };
}

/** Anchor on a rectangle side: l, r, t, b, optionally at a fraction (`l.3`). */
function anchor(r: { x: number; y: number; w: number; h: number }, side: string) {
  const [s, f] = side.split('.');
  const k = f ? Number(`0.${f}`) : 0.5;
  if (s === 'l') return { x: r.x, y: r.y + r.h * k, dx: -1, dy: 0 };
  if (s === 'r') return { x: r.x + r.w, y: r.y + r.h * k, dx: 1, dy: 0 };
  if (s === 't') return { x: r.x + r.w * k, y: r.y, dx: 0, dy: -1 };
  return { x: r.x + r.w * k, y: r.y + r.h, dx: 0, dy: 1 };
}

const n0 = (v: number) => Math.round(v);

/** A cubic connector between two anchors; waits-on edges stop short for the arrowhead. */
export function connector(
  a: { x: number; y: number; w: number; h: number },
  aSide: string,
  b: { x: number; y: number; w: number; h: number },
  bSide: string,
  arrow: boolean,
) {
  const p = anchor(a, aSide);
  const q = anchor(b, bSide);
  const gap = arrow ? 9 : 0;
  const q2 = { x: q.x + q.dx * gap, y: q.y + q.dy * gap };
  const d = Math.max(24, Math.hypot(q2.x - p.x, q2.y - p.y) / 2.4);
  const c1 = { x: p.x + p.dx * d, y: p.y + p.dy * d };
  const c2 = { x: q2.x + q.dx * d, y: q2.y + q.dy * d };
  const path = `M${n0(p.x)} ${n0(p.y)} C${n0(c1.x)} ${n0(c1.y)} ${n0(c2.x)} ${n0(c2.y)} ${n0(q2.x)} ${n0(q2.y)}`;
  // Bezier midpoint, for the label.
  const mx = 0.125 * p.x + 0.375 * c1.x + 0.375 * c2.x + 0.125 * q2.x;
  const my = 0.125 * p.y + 0.375 * c1.y + 0.375 * c2.y + 0.125 * q2.y;
  const vertical = p.dx === 0 && q.dx === 0;
  return {
    d: path,
    end: q2,
    mid: vertical
      ? { x: n0(mx + 10), y: n0(my + 5), anchor: 'start' as const }
      : { x: n0(mx), y: n0(my + 4), anchor: 'middle' as const },
  };
}

const TASK_W = 280;
const COL_GAP = 80;

/** Turns the map's facts into positioned nodes, frames, lanes and edges. */
export function layoutMap(input: MapInput): MapLayout {
  const nodes: MapNode[] = [];
  const frames: MapFrame[] = [];
  const lanes: MapLane[] = [];
  const edges: MapEdge[] = [];

  // ---------------------------------------------------------------- columns, left to right
  let x = MARGIN;
  const companyX = x;
  x += 210 + GAP_X;
  const objectiveX = input.objective ? x : null;
  if (input.objective) x += 220 + GAP_X;
  const midFrameX = x; // applications and approvals frames, project between them
  const midW = 270;
  x += midW + 40;
  const teamX = x;
  const teamW = 280;
  x += teamW + GAP_X;
  const workX = x;
  const workW = 30 + TASK_W + COL_GAP + TASK_W + 30;
  x += workW + 50;
  const runX = x;

  // ---------------------------------------------------------------- applications frame
  const innerW = midW - 40;
  const appsTop = MARGIN;
  let y = appsTop + 24;
  const appNodes: MapNode[] = [];
  for (const a of input.applications) {
    const n = node({
      key: `app:${a.id}`,
      kind: 'application',
      selectable: true,
      frame: 'apps',
      x: midFrameX + 20,
      y,
      w: innerW,
      label: 'Application',
      title: a.name,
      status: a.status,
      sub: a.detail,
    });
    appNodes.push(n);
    y += n.h + NODE_GAP;
  }
  if (appNodes.length === 0) {
    const n = node({
      key: 'note:apps',
      kind: 'note',
      selectable: false,
      frame: 'apps',
      x: midFrameX + 20,
      y,
      w: innerW,
      label: 'Applications',
      title: 'No applications',
      sub: 'This project owns no application yet',
    });
    appNodes.push(n);
    y += n.h + NODE_GAP;
  }
  const appsFrame: MapFrame = {
    id: 'apps',
    key: null,
    x: midFrameX,
    y: appsTop,
    w: midW,
    h: y - NODE_GAP + 20 - appsTop,
    label: 'Applications',
    sub: input.applications.length
      ? `${input.applications.length}${
          input.applications.some((a) => a.status?.tone === 'fail')
            ? `, ${input.applications.filter((a) => a.status?.tone === 'fail').length} failing`
            : ''
        }`
      : 'none',
  };

  // ---------------------------------------------------------------- company, objective, project
  const projectY = appsFrame.y + appsFrame.h + 80;
  const project = node({
    key: input.project ? 'project' : 'note:project',
    kind: input.project ? 'project' : 'note',
    selectable: Boolean(input.project),
    frame: null,
    x: midFrameX + 20,
    y: projectY,
    w: innerW,
    label: 'Project',
    title: input.project?.name ?? 'No project yet',
    meta: input.project?.meta ?? null,
    status: input.project?.status ?? null,
    sub: input.project?.detail ?? 'Create one on the company page',
  });
  const mid = project.y + project.h / 2;
  const company = node({
    key: 'company',
    kind: 'company',
    selectable: true,
    frame: null,
    x: companyX,
    y: 0,
    w: 210,
    label: 'Company',
    title: input.company.name,
    status: input.company.status,
  });
  company.y = n0(mid - company.h / 2);
  const objective =
    input.objective && objectiveX !== null
      ? node({
          key: 'objective',
          kind: 'objective',
          selectable: true,
          frame: null,
          x: objectiveX,
          y: 0,
          w: 220,
          label: 'Objective',
          title: input.objective.title,
          sub: input.objective.detail,
        })
      : null;
  if (objective) objective.y = n0(mid - objective.h / 2);

  // ---------------------------------------------------------------- approvals frame
  const apprTop = project.y + project.h + 100;
  const forYou = node({
    key: 'count:for-you',
    kind: 'count',
    selectable: false,
    frame: 'approvals',
    x: midFrameX + 20,
    y: apprTop + 24,
    w: innerW,
    label: 'Waiting for you',
    title: String(input.approvals.forYou),
    status: input.approvals.forYou ? { tone: 'wait', word: 'Waiting on you' } : null,
    sub: input.approvals.forYouDetail,
  });
  const forOthers = node({
    key: 'count:for-others',
    kind: 'count',
    selectable: false,
    frame: 'approvals',
    x: midFrameX + 20,
    y: forYou.y + forYou.h + NODE_GAP,
    w: innerW,
    label: 'Waiting for others',
    title: String(input.approvals.forOthers),
    status: input.approvals.forOthers ? { tone: 'wait', word: 'Waiting on a person' } : null,
    sub: input.approvals.forOthersDetail,
  });
  const executed = input.approvals.executed
    ? node({
        key: 'count:executed',
        kind: 'count',
        selectable: false,
        frame: 'approvals',
        x: midFrameX + 20,
        y: forOthers.y + forOthers.h + NODE_GAP,
        w: innerW,
        label: 'Executed',
        title: input.approvals.executed.title,
        sub: input.approvals.executed.detail,
      })
    : null;
  const apprLast = executed ?? forOthers;
  const apprFrame: MapFrame = {
    id: 'approvals',
    key: 'approvals',
    x: midFrameX,
    y: apprTop,
    w: midW,
    h: apprLast.y + apprLast.h + 20 - apprTop,
    label: 'Approvals',
    sub: `${input.approvals.forYou} for you`,
  };

  // ---------------------------------------------------------------- team frame
  const teamNodes: MapNode[] = [];
  y = MARGIN + 36;
  for (const p of input.people) {
    const n = node({
      key: `person:${p.id}`,
      kind: 'person',
      selectable: true,
      frame: 'team',
      x: teamX + 25,
      y,
      w: teamW - 50,
      label: 'Person',
      title: p.name,
      sub: p.detail,
    });
    teamNodes.push(n);
    y += n.h + NODE_GAP;
  }
  for (const a of input.agents) {
    const n = node({
      key: `agent:${a.id}`,
      kind: 'agent',
      selectable: true,
      frame: 'team',
      x: teamX + 25,
      y,
      w: teamW - 50,
      label: `AI employee, ${a.role}`,
      title: a.name,
      status: a.status,
      meta: a.model,
      sub: a.detail,
    });
    teamNodes.push(n);
    y += n.h + NODE_GAP;
  }
  const hire = node({
    key: 'link:hire',
    kind: 'link',
    selectable: false,
    href: input.links.hire,
    frame: 'team',
    x: teamX + 25,
    y: y + 4,
    w: teamW - 50,
    label: '',
    title: 'Hire an AI employee',
    name: 'Hire an AI employee (opens the AI employees page)',
  });
  hire.h = 52;
  teamNodes.push(hire);
  y = hire.y + hire.h;
  const teamFrame: MapFrame = {
    id: 'team',
    key: 'team',
    x: teamX,
    y: MARGIN,
    w: teamW,
    h: y + 24 - MARGIN,
    label: 'Team',
    sub: `${plural(input.people.length, 'person', 'people')}, ${plural(input.agents.length, 'AI employee')}`,
  };

  // ---------------------------------------------------------------- work frame
  const workNodes: MapNode[] = [];
  /** task id → node key (copies share one node). */
  const taskNode = new Map<string, string>();
  const count = (s: TaskState) => input.counts[s] ?? 0;
  const leftX = workX + 30;
  const rightX = leftX + TASK_W + COL_GAP;

  /** Lays one lane out; identical titles in the same state collapse into one node. */
  const lane = (
    colX: number,
    top: number,
    text: string,
    tasks: MapInput['tasks'],
    empty: { title: string; sub: string } | null,
    total: number,
  ) => {
    lanes.push({ x: colX, y: top, text });
    let ly = top + LANE_LABEL;
    const groups: { first: MapInput['tasks'][number]; ids: string[] }[] = [];
    for (const t of tasks) {
      const g = groups.find((x) => x.first.title === t.title && x.first.state === t.state);
      if (g) g.ids.push(t.id);
      else groups.push({ first: t, ids: [t.id] });
    }
    // Dependency chains first and together, each prerequisite above what waits on it; then the
    // other single tasks; collapsed copies last.
    const groupOf = (id: string) => groups.find((g) => g.ids.includes(id));
    const prereqs = (g: (typeof groups)[number]) =>
      input.waits
        .filter((w) => g.ids.includes(w.from))
        .map((w) => groupOf(w.to))
        .filter((x): x is (typeof groups)[number] => Boolean(x) && x !== g);
    const dependants = (g: (typeof groups)[number]) =>
      groups.filter((x) => x !== g && prereqs(x).includes(g));
    const ordered: typeof groups = [];
    const place = (g: (typeof groups)[number]) => {
      if (ordered.includes(g)) return;
      ordered.push(g);
      for (const d of dependants(g)) if (prereqs(d).every((p) => ordered.includes(p))) place(d);
    };
    const chained = groups.filter((g) => prereqs(g).length > 0 || dependants(g).length > 0);
    for (const g of chained) if (prereqs(g).length === 0) place(g);
    for (const g of chained) place(g); // cycles or prerequisites in another lane
    for (const g of groups) if (g.ids.length === 1) place(g);
    for (const g of groups) place(g);
    const shown = ordered.slice(0, MAX_PER_LANE);
    let previous: (typeof groups)[number] | null = null;
    for (const g of shown) {
      const t = g.first;
      const copies = g.ids.length;
      // Room for a waits-on arrow and its label between a task and the one it waits on.
      if (previous && prereqs(g).includes(previous)) ly += 40;
      previous = g;
      const n = node({
        key: `task:${t.id}`,
        kind: 'task',
        selectable: true,
        frame: 'work',
        x: colX,
        y: ly,
        w: TASK_W,
        label: copies > 1 ? `${t.kind}, ${copies} copies` : t.kind,
        title: t.title,
        status: t.status,
        sub: t.detail,
        copies,
        ids: g.ids,
        small: t.state === 'proposed',
      });
      for (const id of g.ids) taskNode.set(id, n.key);
      workNodes.push(n);
      ly += n.h + NODE_GAP + (copies > 1 ? 4 : 0);
    }
    const drawn = shown.reduce((s, g) => s + g.ids.length, 0);
    const more = Math.max(0, total - drawn);
    if (more > 0 && input.links.tasks) {
      const n = node({
        key: `link:more-${text}`,
        kind: 'link',
        selectable: false,
        href: input.links.tasks,
        frame: 'work',
        x: colX,
        y: ly,
        w: TASK_W,
        label: '',
        title: `${more} more on the project's task list`,
      });
      n.h = 52;
      workNodes.push(n);
      ly += n.h + NODE_GAP;
    } else if (shown.length === 0 && empty) {
      const n = node({
        key: `note:${text}`,
        kind: 'note',
        selectable: false,
        frame: 'work',
        x: colX,
        y: ly,
        w: TASK_W,
        label: text,
        title: empty.title,
        sub: empty.sub,
      });
      workNodes.push(n);
      ly += n.h + NODE_GAP;
    }
    return ly + 18;
  };

  const workTop = MARGIN;
  let bottom: number;
  if (input.project) {
    const of = (...states: TaskState[]) => input.tasks.filter((t) => states.includes(t.state));
    let ly = workTop + 18;
    const stuck = of('failed', 'blocked');
    if (stuck.length)
      ly = lane(
        leftX,
        ly,
        `Failed ${count('failed')}, blocked ${count('blocked')}`,
        stuck,
        null,
        count('failed') + count('blocked'),
      );
    ly = lane(
      leftX,
      ly,
      `In review ${count('in_review')}`,
      of('in_review'),
      { title: 'Nothing to review', sub: 'No task waits for a person' },
      count('in_review'),
    );
    ly = lane(
      leftX,
      ly,
      `Ready ${count('ready')}, running ${count('running')}`,
      of('running', 'ready'),
      { title: 'Nothing ready', sub: 'Nobody is running a task' },
      count('ready') + count('running'),
    );
    ly = lane(
      leftX,
      ly,
      `Accepted ${count('accepted')}`,
      of('accepted'),
      { title: 'Nothing accepted yet', sub: 'Accepted work appears here' },
      // Only the latest accepted tasks are drawn; the rest stay on the task list.
      Math.min(count('accepted'), of('accepted').length),
    );
    const ry = lane(
      rightX,
      workTop + 18,
      `Proposed ${count('proposed')}`,
      of('proposed'),
      { title: 'Nothing proposed', sub: 'No task waits to be made ready' },
      count('proposed'),
    );
    bottom = Math.max(ly, ry);
  } else {
    const n = node({
      key: 'note:work',
      kind: 'note',
      selectable: false,
      frame: 'work',
      x: leftX,
      y: workTop + 30,
      w: TASK_W,
      label: 'Work',
      title: 'No project yet',
      sub: 'Tasks live in a project',
    });
    workNodes.push(n);
    bottom = n.y + n.h + 30;
  }
  const taskTotal = input.tasks.length;
  const workFrame: MapFrame = {
    id: 'work',
    key: input.project ? 'work' : null,
    x: workX,
    y: workTop,
    w: workW,
    h: bottom - workTop,
    label: 'Work',
    sub: input.project ? `${input.project.name}, ${plural(taskTotal, 'task')} shown` : 'no project',
  };

  // ---------------------------------------------------------------- latest run
  let run: MapNode | null = null;
  if (input.latestRun) {
    lanes.push({ x: runX, y: workTop + 18, text: 'Latest run' });
    run = node({
      key: `run:${input.latestRun.id}`,
      kind: 'run',
      selectable: true,
      frame: null,
      x: runX,
      y: workTop + 18 + LANE_LABEL,
      w: 270,
      label: `Run, ${input.latestRun.when}`,
      title: input.latestRun.title,
      status: input.latestRun.status,
      meta: input.latestRun.meta,
    });
  }

  // ---------------------------------------------------------------- reading order
  nodes.push(company);
  if (objective) nodes.push(objective);
  nodes.push(project, ...appNodes, ...teamNodes, ...workNodes);
  if (run) nodes.push(run);
  nodes.push(forYou, forOthers);
  if (executed) nodes.push(executed);
  frames.push(appsFrame, teamFrame, workFrame, apprFrame);

  // ---------------------------------------------------------------- edges
  const byKey = new Map(nodes.map((n) => [n.key, n]));
  const frameRect = new Map(frames.map((f) => [`frame:${f.id}`, f]));
  const rect = (k: string) => byKey.get(k) ?? frameRect.get(k);
  const add = (
    from: string,
    fromSide: string,
    to: string,
    toSide: string,
    kind: EdgeKind,
    label: string | null,
  ) => {
    const a = rect(from);
    const b = rect(to);
    if (!a || !b || from === to) return;
    const id = `${from}>${to}`;
    if (edges.some((e) => e.id === id)) return;
    const c = connector(a, fromSide, b, toSide, kind === 'waits');
    edges.push({ id, kind, from, to, label, d: c.d, labelAt: label ? c.mid : null });
  };
  if (objective) {
    add('company', 'r', 'objective', 'l', 'holds', null);
    add('objective', 'r', project.key, 'l', 'holds', null);
  } else add('company', 'r', project.key, 'l', 'holds', null);
  add(project.key, 't', 'frame:apps', 'b', 'holds', null);
  add(project.key, 'b', 'frame:approvals', 't', 'holds', null);
  add(project.key, 'r', 'frame:team', 'l', 'holds', null);

  // An AI employee works on the open tasks it holds.
  for (const t of input.tasks) {
    if (!t.agentId || t.state === 'accepted' || t.state === 'proposed') continue;
    const k = taskNode.get(t.id);
    if (k) add(`agent:${t.agentId}`, 'r', k, 'l.3', 'works', 'works on');
  }
  // A task in review with a named reviewer waits on that person.
  for (const t of input.tasks) {
    if (t.state !== 'in_review' || !t.reviewerUserId) continue;
    const k = taskNode.get(t.id);
    if (k) add(k, 'l.7', `person:${t.reviewerUserId}`, 'r', 'waits', 'waits on');
  }
  // Task dependencies: the arrow points at the prerequisite.
  for (const w of input.waits) {
    const from = taskNode.get(w.from);
    const to = taskNode.get(w.to);
    if (!from || !to || from === to) continue;
    const a = byKey.get(from);
    const b = byKey.get(to);
    if (!a || !b) continue;
    if (a.x === b.x) {
      if (a.y > b.y) add(from, 't', to, 'b', 'waits', 'waits on');
      else add(from, 'b', to, 't', 'waits', 'waits on');
    } else if (a.x > b.x) add(from, 'l', to, 'r', 'waits', 'waits on');
    else add(from, 'r', to, 'l', 'waits', 'waits on');
  }
  // The latest run sits right of the work frame; a straight line to it would pass behind other
  // tasks and read as theirs. Route it through the gutter beside its source, over the lanes
  // (between the frame's top edge and the lane labels), then down to the run.
  if (run && input.latestRun) {
    const k = taskNode.get(input.latestRun.taskId);
    const fromKey = k ?? `agent:${input.latestRun.agentId}`;
    const from = byKey.get(fromKey);
    if (from && !edges.some((e) => e.id === `${fromKey}>${run.key}`)) {
      const x1 = from.x + from.w;
      const y1 = n0(from.y + from.h / 2);
      const gx = k ? leftX + TASK_W + COL_GAP / 2 : n0((x1 + workX) / 2);
      const top = workTop + 9;
      const rx = runX - 25;
      const ry = n0(run.y + run.h / 2);
      const label = k ? 'produced' : 'ran';
      edges.push({
        id: `${fromKey}>${run.key}`,
        kind: 'works',
        from: fromKey,
        to: run.key,
        label,
        d: `M${x1} ${y1} L${gx} ${y1} L${gx} ${top} L${rx} ${top} L${rx} ${ry} L${runX} ${ry}`,
        labelAt:
          y1 - top > 60
            ? { x: gx, y: n0((y1 + top) / 2 + 4), anchor: 'middle' }
            : { x: n0((gx + rx) / 2), y: top - 5, anchor: 'middle' },
      });
    }
  }

  // ---------------------------------------------------------------- world size
  const right = Math.max(...nodes.map((n) => n.x + n.w), ...frames.map((f) => f.x + f.w));
  const down = Math.max(...nodes.map((n) => n.y + n.h), ...frames.map((f) => f.y + f.h));
  return {
    width: right + MARGIN,
    height: down + MARGIN,
    nodes,
    frames,
    lanes,
    edges,
  };
}

/** The drawn node a key stands for: a copy of a collapsed task resolves to its group's node. */
export function resolveKey(layout: MapLayout, key: string): string {
  if (layout.frames.some((f) => f.key === key) || layout.nodes.some((n) => n.key === key))
    return key;
  if (key.startsWith('task:')) {
    const id = key.slice(5);
    const n = layout.nodes.find((x) => x.ids.includes(id));
    if (n) return n.key;
  }
  return key;
}

/** The rectangle a selection key points at (a node, or a frame for team / work / approvals). */
export function selectionRect(layout: MapLayout, key: string) {
  const f = layout.frames.find((x) => x.key === key);
  if (f) return { x: f.x, y: f.y - LABEL, w: f.w, h: f.h + LABEL, frame: true };
  const n = layout.nodes.find((x) => x.key === key);
  return n ? { x: n.x, y: n.y, w: n.w, h: n.h, frame: false } : null;
}

/** Edges that touch the selection (or anything inside a selected frame) are drawn highlighted. */
export function hotEdges(layout: MapLayout, key: string): Set<string> {
  const f = layout.frames.find((x) => x.key === key);
  const inside = new Set(
    f ? layout.nodes.filter((n) => n.frame === f.id).map((n) => n.key) : [key],
  );
  if (f) inside.add(`frame:${f.id}`);
  return new Set(
    layout.edges.filter((e) => inside.has(e.from) || inside.has(e.to)).map((e) => e.id),
  );
}

/** A selection key the page accepts (anything else falls back to the company). */
export const NODE_KEY =
  /^(company|objective|project|team|work|approvals|(agent|task|run|app|person):[0-9a-f-]{36})$/;
