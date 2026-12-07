import { describe, expect, it } from 'vitest';
import { CoworkWorkPage, CoworkWorkQuery } from '@aicos/contracts';
import { classify } from './read';
import { eventHref, groupWork, outcomeLink, workLine, type WorkItem } from './model';

const T = '11111111-1111-4111-8111-111111111111';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOW = Date.parse('2026-12-07T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();

const item = (over: Partial<WorkItem> & { state: WorkItem['task']['state'] }): WorkItem => {
  const { state, ...rest } = over;
  return {
    task: {
      id: id(1),
      title: 'Summarize orders',
      state,
      version: 3,
      createdAt: ago(86_400_000 * 5),
      updatedAt: ago(60_000),
    },
    project: { id: id(2), name: 'Commerce' },
    assignee: null,
    reviewerUserId: null,
    entered: null,
    latestRun: null,
    ...rest,
  };
};
const run = (over: Partial<NonNullable<WorkItem['latestRun']>> = {}) => ({
  id: id(9),
  agent: { id: id(8), name: 'Ada' },
  state: 'succeeded' as const,
  outcome: 'completed_unverified' as const,
  queuedAt: ago(600_000),
  started: { at: ago(590_000), place: { seq: 1, position: 2, pageAfter: -1 } },
  endedAt: ago(500_000),
  ...over,
});

describe('work inbox labels', () => {
  it('says completed-awaiting-review and links the finished run, never an acceptance', () => {
    const i = item({
      state: 'in_review',
      latestRun: run(),
      entered: { transitionId: id(5), at: ago(4 * 86_400_000), actorType: 'agent', actorId: id(8) },
    });
    expect(workLine(i, NOW)).toBe('Completed, awaiting review · waiting 4 days');
    expect(outcomeLink(T, i)).toEqual({
      href: `/t/${T}/run/${id(9)}`,
      text: 'Open the finished run',
    });
  });

  it('links an acceptance to its recorded transition', () => {
    const i = item({
      state: 'accepted',
      latestRun: run(),
      entered: { transitionId: id(6), at: ago(7_200_000), actorType: 'human', actorId: id(7) },
    });
    expect(workLine(i, NOW)).toBe('Accepted by a person · 2 hours ago');
    expect(outcomeLink(T, i)?.href).toBe(`/t/${T}/task/${id(1)}?tab=history#transition-${id(6)}`);
  });

  it('claims no start for a queued run, and a start only from its recorded event', () => {
    const queued = item({
      state: 'running',
      latestRun: run({ state: 'queued', outcome: null, started: null, endedAt: null }),
    });
    expect(workLine(queued, NOW)).toBe('Queued for Ada, not started');
    const started = item({
      state: 'running',
      latestRun: run({ state: 'running', outcome: null, endedAt: null }),
    });
    expect(workLine(started, NOW)).toBe('Ada started 9 minutes ago');
    expect(outcomeLink(T, started)).toBeNull();
  });

  it('claims no transition for a task created in its state', () => {
    expect(workLine(item({ state: 'proposed' }), NOW)).toBe('');
    expect(outcomeLink(T, item({ state: 'accepted' }))).toBeNull();
  });

  it('links a run event on the timeline page that holds it, past the first page too', () => {
    expect(eventHref(T, id(9), { seq: 1200, position: 640, pageAfter: 510 })).toBe(
      `/t/${T}/run/${id(9)}?after=510#event-1200`,
    );
    expect(eventHref(T, id(9), { seq: 1, position: 2, pageAfter: -1 })).toBe(
      `/t/${T}/run/${id(9)}?after=-1#event-1`,
    );
  });

  it('groups a page under the view headings with whole-query counts', () => {
    const page = CoworkWorkPage.parse({
      items: [item({ state: 'failed' }), item({ state: 'in_review' })],
      counts: [
        { state: 'failed', count: 1 },
        { state: 'blocked', count: 2 },
        { state: 'in_review', count: 1 },
        { state: 'running', count: 0 },
        { state: 'ready', count: 0 },
        { state: 'proposed', count: 13 },
      ],
      nextCursor: 'next',
      observedAt: ago(0),
    });
    expect(groupWork(page).map((g) => [g.name, g.total, g.items.length])).toEqual([
      ['Needs you', 3, 1],
      ['In review', 1, 1],
      ['Running', 0, 0],
      ['Ready', 0, 0],
      ['Proposed', 13, 0],
    ]);
  });
});

describe('work inbox reads', () => {
  it('tells an empty read, a denial, a stale page and a failure apart', () => {
    const problem = (status: number, code: string) => ({
      ok: false as const,
      status,
      problem: { type: 'about:blank', title: 't', status, code, detail: 'd', correlationId: 'c' },
    });
    expect(classify({ ok: true, status: 200, data: [] })).toEqual({ kind: 'ok', data: [] });
    expect(classify(problem(404, 'not_found')).kind).toBe('denied');
    expect(classify(problem(403, 'forbidden')).kind).toBe('denied');
    expect(classify(problem(400, 'invalid_cursor')).kind).toBe('stale');
    expect(classify(problem(503, 'unavailable')).kind).toBe('unavailable');
    expect(classify(problem(400, 'validation_failed')).kind).toBe('unavailable');
  });
});

describe('cowork work query contract', () => {
  it('defaults and refuses what the API refuses', () => {
    expect(CoworkWorkQuery.parse({})).toEqual({ view: 'active', limit: 50 });
    expect(CoworkWorkQuery.parse({ view: 'finished', state: 'accepted', limit: '5' })).toEqual({
      view: 'finished',
      state: 'accepted',
      limit: 5,
    });
    for (const bad of [
      { view: 'created' },
      { state: 'accepted' },
      { view: 'finished', state: 'running' },
      { project: 'nope' },
      { limit: '0' },
      { limit: '101' },
      { cursor: '' },
      { since: '2026-01-01T00:00:00Z' },
    ])
      expect(CoworkWorkQuery.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
});
