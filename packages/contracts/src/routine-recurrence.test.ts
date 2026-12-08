import { describe, expect, it } from 'vitest';
import {
  RecurringRoutineApproval,
  RecurringRoutineProposal,
  RecurringRoutineResume,
  RecurringRoutineTerms,
  RoutineCronExpression,
} from './index.js';

const id = () => crypto.randomUUID();
const base = (over: Record<string, unknown> = {}) => ({
  projectId: id(),
  agentId: id(),
  title: 'Weekday digest',
  instruction: 'Summarize what changed since yesterday.',
  schedule: { kind: 'cron', expression: '30 7 * * 1-5' },
  timeZone: 'Europe/Berlin',
  endsAt: '2027-03-01T00:00:00Z',
  ...over,
});

describe('Cowork 19b recurring routine contracts', () => {
  it('accepts a cron schedule with $0, skip and fresh defaults', () => {
    const r = RecurringRoutineTerms.safeParse(base());
    expect(r.success).toBe(true);
  });

  it('accepts an interval from an anchor and a pinned continuing context', () => {
    const r = RecurringRoutineTerms.safeParse(
      base({
        schedule: { kind: 'interval', everySeconds: 3600, anchorLocalTime: '2027-01-01T09:00' },
        context: { kind: 'continuing', sessionId: id(), boundary: 'pinned', pinnedRevision: 4 },
        occurrenceCapMicros: 500_000,
        cumulativeCapMicros: 5_000_000,
        missedTrigger: 'catch_up_once',
        fold: 'later',
      }),
    );
    expect(r.success).toBe(true);
  });

  it('refuses unknown keys, short intervals, inverted caps and malformed cron', () => {
    for (const over of [
      { extra: 1 },
      { schedule: { kind: 'interval', everySeconds: 60, anchorLocalTime: '2027-01-01T09:00' } },
      { occurrenceCapMicros: 600_000, cumulativeCapMicros: 100_000 },
      { occurrenceCapMicros: 2_000_000, cumulativeCapMicros: 2_000_000 },
      { schedule: { kind: 'cron', expression: '30 7 * *' } },
      { schedule: { kind: 'cron', expression: '@daily' } },
      { context: { kind: 'continuing', sessionId: id(), boundary: 'pinned' } },
      { missedTrigger: 'catch_up_all' },
    ])
      expect(RecurringRoutineTerms.safeParse(base(over)).success, JSON.stringify(over)).toBe(false);
    expect(RoutineCronExpression.safeParse('MON 7 * * *').success).toBe(false);
  });

  it('an approval needs the basis; a proposal names no project, employee or conversation', () => {
    expect(RecurringRoutineApproval.safeParse(base()).success).toBe(false);
    expect(
      RecurringRoutineApproval.safeParse(base({ previewBasis: `sha256:${'a'.repeat(64)}` }))
        .success,
    ).toBe(true);
    const proposal: Record<string, unknown> = base();
    delete proposal.projectId;
    delete proposal.agentId;
    expect(RecurringRoutineProposal.safeParse(proposal).success).toBe(true);
    expect(RecurringRoutineProposal.safeParse(base()).success).toBe(false);
    expect(
      RecurringRoutineProposal.safeParse({
        ...proposal,
        context: { kind: 'continuing', sessionId: id(), boundary: 'latest' },
      }).success,
    ).toBe(false);
    expect(
      RecurringRoutineResume.safeParse({ previewBasis: `sha256:${'b'.repeat(64)}`, catchUp: true })
        .success,
    ).toBe(true);
    expect(RecurringRoutineResume.safeParse({ catchUp: true }).success).toBe(false);
  });
});
