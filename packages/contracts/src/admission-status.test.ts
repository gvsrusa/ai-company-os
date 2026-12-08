import { describe, expect, it } from 'vitest';
import { AdmissionRequestStatus, RunAdmission } from './index.js';

const id = () => crypto.randomUUID();
const at = '2026-12-07T10:00:00.000Z';
const settled = {
  requestId: id(),
  runId: id(),
  taskId: id(),
  taskTitle: 'Export orders',
  companyId: id(),
  projectId: id(),
  disposition: 'settled',
  reason: null,
  bound: 'unauthorized',
  attended: false,
  receivedAt: at,
  queuedAt: at,
  checkedAt: at,
  deadlineAt: at,
  admittedAt: at,
  endedAt: at,
  runStartedAt: null,
  reservedMicros: 0,
  settledMicros: 0,
  outstandingMicros: 0,
  slot: { state: 'settled', settledAt: at },
  spend: { state: 'settled', settledAt: at },
  limits: null,
};

describe('admission request status (Cowork 15b)', () => {
  it('accepts a settled zero-dollar envelope and an attended request with null spend', () => {
    expect(AdmissionRequestStatus.parse(settled).reservedMicros).toBe(0);
    const attended = {
      ...settled,
      attended: true,
      bound: 'none',
      reservedMicros: null,
      settledMicros: null,
      outstandingMicros: null,
      spend: null,
      runStartedAt: at,
    };
    expect(AdmissionRequestStatus.parse(attended).spend).toBeNull();
  });

  it('labels limits as current and refuses a claimed decision version or queue rank', () => {
    const limits = { version: 2, status: 'active', basis: 'current' };
    expect(AdmissionRequestStatus.parse({ ...settled, limits }).limits).toEqual(limits);
    expect(() =>
      AdmissionRequestStatus.parse({ ...settled, limits: { ...limits, basis: 'decision' } }),
    ).toThrow();
    expect(() => AdmissionRequestStatus.parse({ ...settled, position: 3 })).toThrow();
    expect(() => AdmissionRequestStatus.parse({ ...settled, estimateSeconds: 10 })).toThrow();
    expect(() =>
      AdmissionRequestStatus.parse({ ...settled, spend: { state: 'released', settledAt: at } }),
    ).toThrow();
  });

  it('a run without an admission record is request: null', () => {
    expect(RunAdmission.parse({ runId: id(), request: null }).request).toBeNull();
    expect(() => RunAdmission.parse({ runId: id() })).toThrow();
  });
});
