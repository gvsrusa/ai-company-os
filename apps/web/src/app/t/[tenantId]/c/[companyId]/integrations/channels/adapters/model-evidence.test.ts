import { describe, expect, it } from 'vitest';
import type { ChannelQualification, ChannelQualificationEvidence } from '@aicos/contracts';
import { evidenceText, qualificationLabel } from './model';

/** Cowork 21b: per-operation evidence in plain words, never claiming more than recorded. */
const evidence: ChannelQualificationEvidence = {
  manifestVersion: 1,
  standIn: {
    suite: 'cowork-slack-qualification',
    result: 'passed',
    recordedOn: '2026-12-08',
    adapterBuild: 'b',
    transport: 'loopback_stand_in',
    owner: 'cowork-21b',
    receipts: ['r'],
    current: true,
    qualifies: false,
  },
  live: {
    result: 'blocked',
    missingPrerequisite: 'authorized_slack_workspace_and_installed_app',
    recordedOn: null,
    adapterBuild: null,
    transport: null,
    owner: null,
    scope: null,
    receipts: [],
    current: false,
    invalidation: null,
  },
  limits: [],
  invalidatedBy: ['identity', 'build'],
};

const record: ChannelQualification = {
  provider: 'slack',
  operation: 'text_delivery',
  state: 'not_run',
  reason: 'no_live_evidence',
  liveEnabled: false,
  adapterBuild: 'b',
  evidence,
};

describe('channel qualification evidence (Cowork 21b)', () => {
  it('names the missing live prerequisite and keeps the stand-in non-qualifying', () => {
    const t = evidenceText(record)!;
    expect(t.live).toBe(
      'Live run blocked: needs an authorized Slack workspace with the app installed.',
    );
    expect(t.standIn).toBe('Stand-in suite passed on 2026-12-08; does not qualify.');
    expect(t.invalidates).toBe(
      'Invalidated when the provider account changes, the adapter build changes.',
    );
  });

  it('marks stand-in evidence from an earlier build and an invalidated live run', () => {
    const stale = evidenceText({
      ...record,
      reason: 'evidence_invalidated',
      evidence: {
        ...evidence,
        standIn: { ...evidence.standIn!, current: false },
        live: {
          ...evidence.live,
          result: 'passed',
          missingPrerequisite: null,
          recordedOn: '2026-12-01',
          invalidation: 'credential',
        },
      },
    })!;
    expect(stale.standIn).toContain('(earlier build)');
    expect(stale.live).toBe('Live run on 2026-12-01 no longer applies: its credentials change.');
  });

  it('has no evidence text for providers without a manifest entry', () => {
    expect(evidenceText({ ...record, provider: 'lark', evidence: null })).toBeNull();
  });

  it('labels a qualified record only from current live evidence', () => {
    expect(
      qualificationLabel({ ...record, state: 'qualified', reason: 'live_evidence_current' }).text,
    ).toBe('Qualified');
    expect(
      qualificationLabel({
        ...record,
        state: 'unsupported',
        reason: 'return_custody_unrepresentable',
      }).detail,
    ).toContain('provider receipt');
  });
});
