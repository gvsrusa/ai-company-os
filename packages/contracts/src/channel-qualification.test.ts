import { describe, expect, it } from 'vitest';
import {
  ChannelAdapterTest,
  ChannelAdapterTestRun,
  ChannelQualification,
  ChannelQualificationEvidence,
} from './channel-adapters.js';

/** Cowork 21b: evidence-backed, per-operation qualification and delivery evidence classes. */
const live = {
  result: 'blocked',
  missingPrerequisite: 'authorized_wecom_corporate_application',
  recordedOn: null,
  adapterBuild: null,
  transport: null,
  owner: null,
  scope: null,
  receipts: [],
  current: false,
  invalidation: null,
} as const;
const evidence = {
  manifestVersion: 1,
  standIn: {
    suite: 'cowork-wecom-qualification',
    result: 'passed',
    recordedOn: '2026-12-08',
    adapterBuild: 'aicos-api/0.1.0/channel-adapters-21b',
    transport: 'loopback_stand_in',
    owner: 'cowork-21b',
    receipts: ['tests/integration/cowork-wecom-qualification.api.test.ts › text delivery'],
    current: true,
    qualifies: false,
  },
  live,
  limits: ['Plain text only.'],
  invalidatedBy: ['identity', 'credential', 'scope', 'build'],
} as const;
const record = {
  provider: 'wecom',
  operation: 'text_delivery',
  state: 'not_run',
  reason: 'no_live_evidence',
  liveEnabled: false,
  adapterBuild: 'aicos-api/0.1.0/channel-adapters-21b',
  evidence,
} as const;

describe('channel qualification evidence (Cowork 21b)', () => {
  it('accepts manifest evidence and keeps stand-in runs non-qualifying', () => {
    expect(ChannelQualification.parse(record)).toEqual(record);
    expect(
      ChannelQualificationEvidence.safeParse({
        ...evidence,
        standIn: { ...evidence.standIn, qualifies: true },
      }).success,
    ).toBe(false);
    expect(
      ChannelQualificationEvidence.safeParse({
        ...evidence,
        standIn: { ...evidence.standIn, transport: 'provider_api' },
      }).success,
    ).toBe(false);
    expect(ChannelQualificationEvidence.safeParse({ ...evidence, extra: 1 }).success).toBe(false);
  });

  it('qualifies an operation only with current live evidence, never live-enabled', () => {
    const current = {
      ...evidence,
      live: {
        ...live,
        result: 'passed',
        missingPrerequisite: null,
        recordedOn: '2026-12-09',
        adapterBuild: 'b',
        transport: 'provider_api',
        owner: 'operator',
        scope: 'corp app, member DM',
        receipts: ['msgid'],
        current: true,
      },
    } as const;
    const qualified = {
      ...record,
      state: 'qualified',
      reason: 'live_evidence_current',
      evidence: current,
    } as const;
    expect(ChannelQualification.safeParse(qualified).success).toBe(true);
    // Stand-in evidence alone cannot carry a qualified state.
    expect(
      ChannelQualification.safeParse({ ...qualified, evidence: { ...evidence } }).success,
    ).toBe(false);
    expect(
      ChannelQualification.safeParse({ ...qualified, reason: 'no_live_evidence' }).success,
    ).toBe(false);
    expect(ChannelQualification.safeParse({ ...qualified, liveEnabled: true }).success).toBe(false);
    expect(
      ChannelQualification.safeParse({ ...record, reason: 'live_evidence_current' }).success,
    ).toBe(false);
  });

  it('takes stale-revision preconditions only where they apply', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    expect(
      ChannelAdapterTestRun.safeParse({
        operation: 'text_delivery',
        bindingId: id,
        expectedRevision: 2,
        expectedAccountVersion: 3,
      }).success,
    ).toBe(true);
    expect(
      ChannelAdapterTestRun.safeParse({ operation: 'credential_check', expectedRevision: 1 })
        .success,
    ).toBe(false);
    expect(
      ChannelAdapterTestRun.safeParse({ operation: 'credential_check', expectedAccountVersion: 0 })
        .success,
    ).toBe(false);
  });

  it('distinguishes each delivery outcome class', () => {
    expect(ChannelAdapterTest.shape.delivery.unwrap().options).toEqual([
      'confirmed',
      'accepted_pending',
      'definitive_refusal',
      'bounded_retry',
      'unknown',
    ]);
  });
});
