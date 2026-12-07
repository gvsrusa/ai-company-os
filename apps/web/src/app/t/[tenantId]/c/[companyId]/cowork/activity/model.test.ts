import { describe, expect, it } from 'vitest';
import { ChangesPage } from '@aicos/contracts';
import { activityHref, activityText, newestFirst, type Activity } from './model';

const T = '11111111-1111-4111-8111-111111111111';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const entry = (n: number, at: string, detail: Record<string, unknown>, over: object = {}) =>
  ({
    source: {
      type: detail.kind === 'task_transition' ? 'task_transition' : 'run_event',
      id: id(n),
    },
    kind: detail.kind,
    at,
    actorType: 'agent',
    actorId: id(80),
    project: { id: id(2), name: 'Commerce' },
    counterpartProject: null,
    task: { id: id(1), title: 'Summarize orders', state: 'in_review' },
    subject: { type: 'agent_run', id: id(9), title: 'Ada' },
    detail,
    reviewedAt: null,
    ...over,
  }) as Activity;

const place = { seq: 1200, position: 640, pageAfter: 510 };

describe('activity lines', () => {
  it('says a run started only from its started entry, and opens that exact event', () => {
    const started = entry(3, '2026-12-01T12:55:00.000Z', {
      kind: 'run_started',
      runId: id(9),
      agentName: 'Ada',
      place,
    });
    expect(activityText(started)).toBe('started Summarize orders');
    expect(activityHref(T, started)).toBe(`/t/${T}/run/${id(9)}?after=510#event-1200`);
    const queued = entry(2, '2026-12-01T12:54:00.000Z', {
      kind: 'run_queued',
      runId: id(9),
      agentName: 'Ada',
    });
    // An entry recorded before places were added still opens the run.
    expect(activityHref(T, queued)).toBe(`/t/${T}/run/${id(9)}`);
    expect(activityText(queued)).toBe('queued Ada on Summarize orders');
  });

  it('keeps a finished run apart from a person’s acceptance', () => {
    const done = entry(4, '2026-12-01T12:56:00.000Z', {
      kind: 'run_outcome',
      runId: id(9),
      agentName: 'Ada',
      outcome: 'completed_unverified',
      failureReason: null,
      closedBy: null,
      place: { seq: 9, position: 10, pageAfter: -1 },
    });
    expect(activityText(done)).toBe('finished; it waits for review on Summarize orders');
    expect(activityHref(T, done)).toBe(`/t/${T}/run/${id(9)}?after=-1#event-9`);
    const accepted = entry(
      5,
      '2026-12-01T13:00:00.000Z',
      { kind: 'task_transition', from: 'in_review', to: 'accepted', reason: 'ok' },
      { actorType: 'human', subject: { type: 'task', id: id(1), title: 'Summarize orders' } },
    );
    expect(activityText(accepted)).toBe('accepted Summarize orders');
    expect(activityHref(T, accepted)).toBe(`/t/${T}/task/${id(1)}?tab=history#transition-${id(5)}`);
  });

  it('decodes earlier Changes responses without places, and new started entries', () => {
    const page = {
      window: { since: '2026-12-01T00:00:00.000Z', until: '2026-12-02T00:00:00.000Z' },
      items: [
        entry(2, '2026-12-01T12:54:00.000Z', { kind: 'run_queued', runId: id(9), agentName: 'A' }),
        entry(3, '2026-12-01T12:55:00.000Z', {
          kind: 'run_started',
          runId: id(9),
          agentName: 'A',
          place,
        }),
      ],
      nextCursor: null,
      reviewToken: null,
    };
    expect(ChangesPage.parse(page).items).toHaveLength(2);
    const bad = structuredClone(page);
    (bad.items[1]!.detail as { place: unknown }).place = { seq: -1, position: 0, pageAfter: -2 };
    expect(ChangesPage.safeParse(bad).success).toBe(false);
  });

  it('orders newest first and drops overlap between refreshed windows', () => {
    const a = entry(2, '2026-12-01T12:54:00.000Z', {
      kind: 'run_queued',
      runId: id(9),
      agentName: 'A',
    });
    const b = entry(3, '2026-12-01T12:55:00.000Z', {
      kind: 'run_started',
      runId: id(9),
      agentName: 'A',
    });
    const c = entry(4, '2026-12-01T12:55:00.000Z', {
      kind: 'run_started',
      runId: id(9),
      agentName: 'A',
    });
    expect(newestFirst([a, b, c, b, a]).map((i) => i.source.id)).toEqual([id(4), id(3), id(2)]);
  });
});
