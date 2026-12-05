import { describe, expect, it } from 'vitest';
import {
  NODE_KEY,
  connector,
  hotEdges,
  layoutMap,
  resolveKey,
  selectionRect,
  type MapInput,
} from './layout';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ADA = id(1);
const REX = id(2);
const ALICE = id(3);
const DAVE = id(4);
const REVIEW = id(10);
const RANK = id(11);
const PRICE = id(12);
const CHECKOUT = id(13);
const COPY_A = id(14);
const COPY_B = id(15);
const RUN = id(20);

const task = (
  tid: string,
  title: string,
  state: MapInput['tasks'][number]['state'],
  over: Partial<MapInput['tasks'][number]> = {},
): MapInput['tasks'][number] => ({
  id: tid,
  title,
  state,
  kind: state === 'proposed' ? 'Proposed' : 'Task, version 1',
  status: null,
  detail: null,
  agentId: null,
  reviewerUserId: null,
  ...over,
});

const input = (over: Partial<MapInput> = {}): MapInput => ({
  company: { name: 'Acme', status: { tone: 'ok', word: 'Active' } },
  objective: { title: 'Grow exports', detail: 'Proposed, no target date' },
  project: { name: 'Commerce', detail: 'Active, 5 active tasks', meta: '$0.00 spent' },
  applications: [
    {
      id: id(30),
      name: 'Notifications Service',
      status: { tone: 'fail', word: 'Production check failed' },
      detail: 'Needs you, 6 days',
    },
  ],
  people: [
    { id: ALICE, name: 'Alice Alpha', detail: 'Owner, you' },
    { id: DAVE, name: 'Dave Alpha', detail: 'Member, may review work' },
  ],
  agents: [
    {
      id: ADA,
      name: 'Ada',
      role: 'Analyst',
      model: 'ollama:qwen3:4b',
      status: { tone: 'idle', word: 'Idle' },
      detail: '5 runs',
    },
    {
      id: REX,
      name: 'Rex',
      role: 'Analyst',
      model: 'ollama:llama3:8b',
      status: { tone: 'fail', word: "Can't run" },
      detail: 'Model not allowed',
    },
  ],
  tasks: [
    task(REVIEW, "Summarize this week's orders", 'in_review', {
      agentId: ADA,
      reviewerUserId: DAVE,
    }),
    task(CHECKOUT, 'Support local currency at checkout', 'proposed'),
    task(PRICE, 'Set export price lists', 'proposed'),
    task(RANK, 'Rank three export markets', 'proposed'),
    task(COPY_A, 'Remediate high incident', 'proposed'),
    task(COPY_B, 'Remediate high incident', 'proposed'),
  ],
  counts: { in_review: 1, proposed: 5 },
  waits: [
    { from: PRICE, to: RANK },
    { from: CHECKOUT, to: PRICE },
  ],
  approvals: {
    forYou: 0,
    forOthers: 2,
    forYouDetail: 'Nothing waits for you',
    forOthersDetail: '2 work reviews',
    executed: { title: '3', detail: 'Latest 2 Dec, 09:10' },
  },
  latestRun: {
    id: RUN,
    when: '1 Dec, 12:55',
    title: "Ada's latest run",
    status: { tone: 'wait', word: 'Completed, waiting for review' },
    meta: '42 s',
    agentId: ADA,
    taskId: REVIEW,
  },
  links: { tasks: '/t/x/p/y?tab=tasks', hire: '/t/x/c/z/agents' },
  ...over,
});

describe('layoutMap', () => {
  it('is deterministic', () => {
    expect(layoutMap(input())).toEqual(layoutMap(input()));
  });

  it('lays the company out left to right and keeps every node inside the world', () => {
    const m = layoutMap(input());
    const at = (k: string) => m.nodes.find((n) => n.key === k)!;
    expect(at('company').x).toBeLessThan(at('objective').x);
    expect(at('objective').x).toBeLessThan(at('project').x);
    for (const n of m.nodes) {
      expect(n.x).toBeGreaterThanOrEqual(0);
      expect(n.y).toBeGreaterThanOrEqual(0);
      expect(n.x + n.w).toBeLessThanOrEqual(m.width);
      expect(n.y + n.h).toBeLessThanOrEqual(m.height);
    }
  });

  it('puts nodes in reading order with each frame’s nodes together', () => {
    const order = layoutMap(input()).nodes.map((n) => n.frame ?? n.key);
    expect(order.slice(0, 3)).toEqual(['company', 'objective', 'project']);
    const firstWork = order.indexOf('work');
    const lastWork = order.lastIndexOf('work');
    expect(order.slice(firstWork, lastWork + 1).every((f) => f === 'work')).toBe(true);
  });

  it('collapses identical tasks into one node with their copies', () => {
    const m = layoutMap(input());
    const copies = m.nodes.filter((n) => n.title === 'Remediate high incident');
    expect(copies).toHaveLength(1);
    expect(copies[0]!.copies).toBe(2);
    expect(copies[0]!.label).toBe('Proposed, 2 copies');
    expect(resolveKey(m, `task:${COPY_B}`)).toBe(`task:${COPY_A}`);
  });

  it('orders a dependency chain prerequisite first and draws waits-on arrows to the prerequisite', () => {
    const m = layoutMap(input());
    const y = (tid: string) => m.nodes.find((n) => n.key === `task:${tid}`)!.y;
    expect(y(RANK)).toBeLessThan(y(PRICE));
    expect(y(PRICE)).toBeLessThan(y(CHECKOUT));
    const waits = m.edges.filter(
      (e) => e.kind === 'waits' && e.from.startsWith('task:') && e.to.startsWith('task:'),
    );
    expect(waits.map((e) => [e.from, e.to])).toEqual([
      [`task:${PRICE}`, `task:${RANK}`],
      [`task:${CHECKOUT}`, `task:${PRICE}`],
    ]);
    expect(waits.every((e) => e.label === 'waits on')).toBe(true);
  });

  it('links an agent to the task it holds, a review to its named reviewer and the run to its task', () => {
    const m = layoutMap(input());
    const has = (from: string, to: string, label: string) =>
      m.edges.some((e) => e.from === from && e.to === to && e.label === label);
    expect(has(`agent:${ADA}`, `task:${REVIEW}`, 'works on')).toBe(true);
    expect(has(`task:${REVIEW}`, `person:${DAVE}`, 'waits on')).toBe(true);
    expect(has(`task:${REVIEW}`, `run:${RUN}`, 'produced')).toBe(true);
  });

  it('draws no edge through a node other than its two ends', () => {
    // Points along an edge path (M, L and C commands only).
    const sample = (d: string) => {
      const pts: { x: number; y: number }[] = [];
      const tok = d.match(/[MLC]|-?\d+(\.\d+)?/g) ?? [];
      let i = 0;
      let cur = { x: 0, y: 0 };
      const num = () => Number(tok[i++]);
      while (i < tok.length) {
        const cmd = tok[i++];
        if (cmd === 'M') cur = { x: num(), y: num() };
        else if (cmd === 'L') {
          const q = { x: num(), y: num() };
          for (let t = 0; t <= 1; t += 0.02)
            pts.push({ x: cur.x + (q.x - cur.x) * t, y: cur.y + (q.y - cur.y) * t });
          cur = q;
        } else if (cmd === 'C') {
          const [a, b, q] = [0, 1, 2].map(() => ({ x: num(), y: num() })) as [
            { x: number; y: number },
            { x: number; y: number },
            { x: number; y: number },
          ];
          for (let t = 0; t <= 1; t += 0.02) {
            const u = 1 - t;
            pts.push({
              x: u * u * u * cur.x + 3 * u * u * t * a.x + 3 * u * t * t * b.x + t * t * t * q.x,
              y: u * u * u * cur.y + 3 * u * u * t * a.y + 3 * u * t * t * b.y + t * t * t * q.y,
            });
          }
          cur = q;
        }
      }
      return pts;
    };
    const m = layoutMap(input());
    const crossings = m.edges.flatMap((e) =>
      m.nodes
        .filter((n) => n.key !== e.from && n.key !== e.to)
        .filter((n) =>
          sample(e.d).some(
            (p) => p.x > n.x + 1 && p.x < n.x + n.w - 1 && p.y > n.y + 1 && p.y < n.y + n.h - 1,
          ),
        )
        .map((n) => `${e.id} crosses ${n.key}`),
    );
    expect(crossings).toEqual([]);
  });

  it('highlights the selection’s edges, and a frame’s edges when the frame is selected', () => {
    const m = layoutMap(input());
    expect([...hotEdges(m, `agent:${ADA}`)]).toEqual([`agent:${ADA}>task:${REVIEW}`]);
    const team = hotEdges(m, 'team');
    expect(team.has(`agent:${ADA}>task:${REVIEW}`)).toBe(true);
    expect(team.has('project>frame:team')).toBe(true);
    expect(selectionRect(m, 'team')?.frame).toBe(true);
  });

  it('shows real empty states instead of invented items', () => {
    const m = layoutMap(
      input({
        tasks: [],
        counts: {},
        waits: [],
        applications: [],
        latestRun: null,
        objective: null,
      }),
    );
    const titles = m.nodes.filter((n) => n.kind === 'note').map((n) => n.title);
    expect(titles).toEqual(
      expect.arrayContaining([
        'No applications',
        'Nothing to review',
        'Nothing ready',
        'Nothing proposed',
      ]),
    );
    expect(m.nodes.some((n) => n.kind === 'run')).toBe(false);
    expect(m.edges.some((e) => e.from === 'company' && e.to === 'project')).toBe(true);
  });

  it('without a project, says so instead of drawing work', () => {
    const m = layoutMap(input({ project: null, tasks: [], counts: {}, latestRun: null }));
    expect(m.nodes.find((n) => n.key === 'note:work')?.title).toBe('No project yet');
    expect(m.frames.find((f) => f.id === 'work')?.key).toBeNull();
  });

  it('counts executed approvals inside the approvals frame, and leaves the count out when unread', () => {
    const m = layoutMap(input());
    const executed = m.nodes.find((n) => n.key === 'count:executed')!;
    const frame = m.frames.find((f) => f.id === 'approvals')!;
    expect(executed.title).toBe('3');
    expect(executed.frame).toBe('approvals');
    expect(executed.y + executed.h).toBeLessThanOrEqual(frame.y + frame.h);
    const unread = layoutMap(input({ approvals: { ...input().approvals, executed: null } }));
    expect(unread.nodes.some((n) => n.key === 'count:executed')).toBe(false);
  });

  it('shows a warning on the project node when its monthly limit is used up', () => {
    const base = input();
    const m = layoutMap(
      input({
        project: { ...base.project!, status: { tone: 'fail', word: 'Monthly limit used up' } },
      }),
    );
    const p = m.nodes.find((n) => n.key === 'project')!;
    expect(p.status).toEqual({ tone: 'fail', word: 'Monthly limit used up' });
    expect(p.name).toContain('Monthly limit used up');
  });

  it('links to the task list when a lane has more tasks than it draws', () => {
    const many = Array.from({ length: 14 }, (_, i) => task(id(100 + i), `Task ${i}`, 'proposed'));
    const m = layoutMap(input({ tasks: many, counts: { proposed: 14 }, waits: [] }));
    const more = m.nodes.find((n) => n.kind === 'link' && n.title.includes('more'));
    expect(more?.title).toBe("4 more on the project's task list");
    expect(more?.href).toBe('/t/x/p/y?tab=tasks');
  });
});

describe('connector', () => {
  it('stops a waits-on edge short of its target for the arrowhead', () => {
    const a = { x: 0, y: 0, w: 100, h: 50 };
    const b = { x: 300, y: 0, w: 100, h: 50 };
    expect(connector(a, 'r', b, 'l', false).d.endsWith('300 25')).toBe(true);
    expect(connector(a, 'r', b, 'l', true).d.endsWith('291 25')).toBe(true);
  });
});

describe('NODE_KEY', () => {
  it('accepts the node kinds and refuses anything else', () => {
    for (const k of [
      'company',
      'team',
      'work',
      'approvals',
      `agent:${ADA}`,
      `task:${REVIEW}`,
      `run:${RUN}`,
    ])
      expect(NODE_KEY.test(k)).toBe(true);
    for (const k of ['agent:1', 'task:<script>', 'frame:team', `x:${ADA}`, ''])
      expect(NODE_KEY.test(k)).toBe(false);
  });
});
