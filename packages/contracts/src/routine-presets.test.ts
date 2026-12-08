import { describe, expect, it } from 'vitest';
import {
  RoutineDraftApproval,
  RoutineDraftTerms,
  RoutineLedgerOccurrence,
  RoutinePresetChoice,
  RoutineRunNow,
} from './index.js';

const id = () => crypto.randomUUID();
const base = (over: Record<string, unknown> = {}) => ({
  agentId: id(),
  title: 'Weekday digest',
  instruction: 'Summarize what changed since yesterday.',
  preset: { presetId: 'weekdays', presetRevision: 1, time: '07:30' },
  timeZone: 'Europe/Berlin',
  endsAt: '2027-03-01T00:00:00Z',
  ...over,
});

describe('Cowork 19c routine preset contracts', () => {
  it('accepts each preset with its own parameters only', () => {
    for (const p of [
      { presetId: 'hourly', presetRevision: 1, minute: 15 },
      { presetId: 'daily', presetRevision: 1, time: '00:00' },
      { presetId: 'weekdays', presetRevision: 1, time: '23:59' },
      { presetId: 'weekly', presetRevision: 1, weekday: 0, time: '09:00' },
      { presetId: 'custom', presetRevision: 1, expression: '0 */2 * * *' },
    ])
      expect(RoutinePresetChoice.safeParse(p).success).toBe(true);
    for (const p of [
      { presetId: 'hourly', presetRevision: 1, minute: 60 },
      { presetId: 'daily', presetRevision: 1, time: '7:30' },
      { presetId: 'daily', presetRevision: 2, time: '07:30' },
      { presetId: 'weekly', presetRevision: 1, weekday: 7, time: '09:00' },
      { presetId: 'daily', presetRevision: 1, time: '07:30', minute: 3 },
      { presetId: 'manual', presetRevision: 1 },
    ])
      expect(RoutinePresetChoice.safeParse(p).success).toBe(false);
  });

  it('needs an instruction or a history selection, and strict keys', () => {
    expect(RoutineDraftTerms.safeParse(base()).success).toBe(true);
    const rest: Record<string, unknown> = base();
    delete rest.instruction;
    expect(RoutineDraftTerms.safeParse(rest).success).toBe(false);
    expect(
      RoutineDraftTerms.safeParse({
        ...rest,
        history: { messages: [{ messageId: id(), redactions: [{ start: 0, end: 4 }] }] },
      }).success,
    ).toBe(true);
    expect(RoutineDraftTerms.safeParse(base({ projectId: id() })).success).toBe(false);
    // The conversation is the path's: continuing context names no session.
    expect(
      RoutineDraftTerms.safeParse(
        base({ context: { kind: 'continuing', sessionId: id(), boundary: 'latest' } }),
      ).success,
    ).toBe(false);
    expect(
      RoutineDraftTerms.safeParse(base({ context: { kind: 'continuing', boundary: 'latest' } }))
        .success,
    ).toBe(true);
  });

  it('refuses unordered caps, duplicate selections and a malformed basis', () => {
    expect(
      RoutineDraftTerms.safeParse(base({ occurrenceCapMicros: 500, cumulativeCapMicros: 100 }))
        .success,
    ).toBe(false);
    const m = id();
    expect(
      RoutineDraftTerms.safeParse(
        base({
          history: {
            messages: [
              { messageId: m, redactions: [] },
              { messageId: m, redactions: [] },
            ],
          },
        }),
      ).success,
    ).toBe(false);
    expect(RoutineDraftApproval.safeParse(base({ previewBasis: 'x' })).success).toBe(false);
    expect(
      RoutineDraftApproval.safeParse(base({ previewBasis: `sha256:${'a'.repeat(64)}` })).success,
    ).toBe(true);
  });

  it('a run-now names only the revision shown; origins are closed', () => {
    expect(RoutineRunNow.safeParse({ revision: 2 }).success).toBe(true);
    expect(RoutineRunNow.safeParse({ revision: 0 }).success).toBe(false);
    expect(RoutineRunNow.safeParse({ revision: 2, force: true }).success).toBe(false);
    const o = {
      id: id(),
      revision: 1,
      origin: 'manual',
      dueAt: '2027-01-01T09:00:00.000Z',
      localTime: '2027-01-01T10:00',
      state: 'fired',
      disposition: 'queued',
      late: false,
      attempts: 0,
      reasonCode: 'manual',
      reason: 'Started now.',
      requestedBy: id(),
      decidedAt: '2027-01-01T09:00:00.000Z',
      taskId: id(),
      runId: id(),
      context: null,
      run: null,
      admission: null,
    };
    expect(RoutineLedgerOccurrence.safeParse(o).success).toBe(true);
    expect(RoutineLedgerOccurrence.safeParse({ ...o, origin: 'replay' }).success).toBe(false);
  });
});
