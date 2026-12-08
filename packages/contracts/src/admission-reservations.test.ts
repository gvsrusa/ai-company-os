import { describe, expect, it } from 'vitest';
import {
  AdmissionReservation,
  CompanyAdmissionLimits,
  CompanyAdmissionLimitsUpdate,
  RunAdmissionDispositions,
} from './index.js';

const id = () => crypto.randomUUID();
const at = '2026-12-07T10:00:00.000Z';
const request = {
  requestId: id(),
  runId: id(),
  taskId: id(),
  taskTitle: 'Export orders',
  disposition: 'held',
  reason: 'budgetExhausted',
  bound: 'company',
  attended: false,
  receivedAt: at,
  queuedAt: at,
  deadlineAt: at,
  admittedAt: null,
  reservedMicros: null,
  settledMicros: null,
  outstandingMicros: null,
};
const limits = {
  companyId: id(),
  version: 2,
  perOccurrenceMicros: 1_000_000,
  rolling24hMicros: 10_000_000,
  expiresAt: at,
  authorizedBy: { id: id(), name: 'Alice', you: true, state: 'active' },
  authorizedAt: at,
  status: 'active',
  ceilings: { perOccurrenceMicros: 1_000_000, rolling24hMicros: 10_000_000, maxExpiryDays: 30 },
  usage: { settledMicros24h: 0, outstandingMicros: 0, openEnvelopeMicros: 0, remainingMicros: 1 },
  counts: { queued: 0, held: 1, admitted: 0, reconciliationRequired: 0, expired24h: 0 },
  requests: [request],
  changePermitted: true,
};

describe('CompanyAdmissionLimitsUpdate (ADR-0221)', () => {
  it('accepts the pilot ceilings', () => {
    expect(
      CompanyAdmissionLimitsUpdate.parse({
        perOccurrenceMicros: 1_000_000,
        rolling24hMicros: 10_000_000,
        expiresAt: at,
      }),
    ).toBeTruthy();
  });
  it.each([
    { perOccurrenceMicros: 1_000_001, rolling24hMicros: 10_000_000, expiresAt: at },
    { perOccurrenceMicros: 1, rolling24hMicros: 10_000_001, expiresAt: at },
    { perOccurrenceMicros: 2, rolling24hMicros: 1, expiresAt: at },
    { perOccurrenceMicros: 0.5, rolling24hMicros: 1, expiresAt: at },
    { perOccurrenceMicros: -1, rolling24hMicros: 1, expiresAt: at },
    { perOccurrenceMicros: 1, rolling24hMicros: 1 },
    { perOccurrenceMicros: 1, rolling24hMicros: 1, expiresAt: at, tenantId: id() },
  ])('refuses %o', (body) => {
    expect(CompanyAdmissionLimitsUpdate.safeParse(body).success).toBe(false);
  });
});

describe('CompanyAdmissionLimits and AdmissionReservation', () => {
  it('parses a response with a held request', () => {
    expect(CompanyAdmissionLimits.parse(limits).requests[0]!.reason).toBe('budgetExhausted');
  });
  it('is strict and rejects unknown dispositions and reasons', () => {
    expect(CompanyAdmissionLimits.safeParse({ ...limits, otherTenants: 3 }).success).toBe(false);
    expect(AdmissionReservation.safeParse({ ...request, disposition: 'running' }).success).toBe(
      false,
    );
    expect(AdmissionReservation.safeParse({ ...request, reason: 'quota' }).success).toBe(false);
    expect(
      AdmissionReservation.parse({ ...request, disposition: 'reconciliationRequired' }).disposition,
    ).toBe('reconciliationRequired');
  });
  it('keys optional dispositions by run id for the board', () => {
    const run = id();
    expect(
      RunAdmissionDispositions.parse({ [run]: { disposition: 'queued', reason: 'capacity' } })[run],
    ).toEqual({ disposition: 'queued', reason: 'capacity' });
    expect(RunAdmissionDispositions.safeParse({ 'not-a-uuid': {} }).success).toBe(false);
  });
});
