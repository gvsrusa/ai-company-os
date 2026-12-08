import { describe, expect, it } from 'vitest';
import { envelope, headline, moments, type RequestStatus } from './admission-status';

const at = (m: number) => `2026-12-07T10:${String(m).padStart(2, '0')}:00.000Z`;
const base: RequestStatus = {
  requestId: '00000000-0000-4000-8000-000000000001',
  runId: '00000000-0000-4000-8000-000000000002',
  taskId: '00000000-0000-4000-8000-000000000003',
  taskTitle: 'Export orders',
  companyId: '00000000-0000-4000-8000-000000000004',
  projectId: '00000000-0000-4000-8000-000000000005',
  disposition: 'queued',
  reason: 'capacity',
  bound: null,
  attended: true,
  receivedAt: at(0),
  queuedAt: at(1),
  checkedAt: at(2),
  deadlineAt: at(59),
  admittedAt: null,
  endedAt: null,
  runStartedAt: null,
  reservedMicros: null,
  settledMicros: null,
  outstandingMicros: null,
  slot: null,
  spend: null,
  limits: null,
};

describe('admission request status words (Cowork 15b)', () => {
  it('tells every waiting and ending state apart', () => {
    const titles = [
      base,
      { ...base, disposition: 'held', reason: 'paused' },
      { ...base, disposition: 'held', reason: 'fleetStopped' },
      { ...base, disposition: 'held', reason: 'budgetExhausted', bound: 'company' },
      { ...base, disposition: 'admitted', reason: null, admittedAt: at(3) },
      { ...base, disposition: 'admitted', reason: null, admittedAt: at(3), runStartedAt: at(4) },
      { ...base, disposition: 'expired', reason: 'deadline', endedAt: at(59) },
      { ...base, disposition: 'settled', reason: null, admittedAt: at(3), endedAt: at(9) },
      { ...base, disposition: 'settled', reason: 'runEnded', endedAt: at(9) },
      { ...base, disposition: 'reconciliationRequired', reason: 'unknownOutcome', endedAt: at(9) },
    ].map((r) => headline(r as RequestStatus).title);
    expect(new Set(titles).size).toBe(titles.length);
    expect(titles[3]).toContain('24-hour');
    expect(titles[4]).toBe('Admitted, not started yet');
  });

  it('lists only recorded times and keeps admission apart from the start', () => {
    const waiting = moments(base).map((m) => m.label);
    expect(waiting).toEqual(['Requested', 'Entered the queue', 'Last decided', 'Deadline']);
    const admitted = moments({ ...base, disposition: 'admitted', admittedAt: at(3) });
    expect(admitted.at(-1)).toEqual({ label: 'Run started', at: null, note: 'Not recorded yet.' });
    const settled = moments({
      ...base,
      disposition: 'settled',
      admittedAt: at(3),
      runStartedAt: at(4),
      endedAt: at(9),
      spend: { state: 'settled', settledAt: at(9) },
    });
    expect(settled.map((m) => m.label)).toEqual([
      'Requested',
      'Entered the queue',
      'Last decided',
      'Admitted',
      'Run started',
      'Ended',
      'Spend settled',
    ]);
    expect(settled.every((m) => m.at !== null)).toBe(true);
  });

  it('keeps attended null spend, a real zero envelope and an unresolved charge distinct', () => {
    expect(envelope(base)).toEqual({ kind: 'attended' });
    expect(envelope({ ...base, attended: false })).toEqual({ kind: 'none' });
    const zero = {
      ...base,
      attended: false,
      reservedMicros: 0,
      settledMicros: 0,
      outstandingMicros: 0,
      spend: { state: 'admitted' as const, settledAt: null },
    };
    expect(envelope(zero)).toEqual({ kind: 'envelope', unresolved: false });
    expect(
      envelope({ ...zero, spend: { state: 'reconciliationRequired', settledAt: null } }),
    ).toEqual({ kind: 'envelope', unresolved: true });
  });
});
