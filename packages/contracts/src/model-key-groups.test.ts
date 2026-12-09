import { describe, expect, it } from 'vitest';
import {
  batchMaxMicros,
  billableProbes,
  ModelKeyBatchRequest,
  ModelKeyGroupInput,
} from './model-key-groups.js';

const member = (eligible: boolean) => ({
  selection: { eligible, excludedBy: eligible ? null : ('disabled' as const) },
});

describe('Cowork 08b key-group contracts', () => {
  it('accepts only ordered, unique company vault references', () => {
    expect(
      ModelKeyGroupInput.safeParse({
        expectedRevision: 0,
        members: [
          { credentialRef: 'vault:KEY_A', enabled: true },
          { credentialRef: 'vault:KEY_B', enabled: false },
        ],
      }).success,
    ).toBe(true);
    for (const credentialRef of [
      'env:KEY_A',
      ['sk', 'live', '123456'].join('-'),
      'vault:lower',
      'vault:AB',
    ])
      expect(
        ModelKeyGroupInput.safeParse({
          expectedRevision: 0,
          members: [{ credentialRef, enabled: true }],
        }).success,
      ).toBe(false);
    expect(
      ModelKeyGroupInput.safeParse({
        expectedRevision: 0,
        members: [
          { credentialRef: 'vault:KEY_A', enabled: true },
          { credentialRef: 'vault:KEY_A', enabled: true },
        ],
      }).success,
    ).toBe(false);
    expect(ModelKeyGroupInput.safeParse({ expectedRevision: 0, members: [] }).success).toBe(false);
    expect(
      ModelKeyGroupInput.safeParse({
        expectedRevision: 0,
        members: [{ credentialRef: 'vault:KEY_A', enabled: true, value: 'secret' }],
      }).success,
    ).toBe(false);
  });

  it('ties model and position to the batch kind', () => {
    const base = {
      groupRevision: 1,
      endpointVersion: 1,
      policyVersion: 0,
      maxTotalChargeMicros: 0,
    };
    const ok = (b: object) => ModelKeyBatchRequest.safeParse({ ...base, ...b }).success;
    expect(ok({ kind: 'discover', model: null, position: null })).toBe(true);
    expect(ok({ kind: 'discover', model: 'gpt', position: 1 })).toBe(false);
    expect(ok({ kind: 'testOne', model: 'gpt', position: 2 })).toBe(true);
    expect(ok({ kind: 'testOne', model: 'gpt', position: null })).toBe(false);
    expect(ok({ kind: 'testAll', model: 'gpt', position: null })).toBe(true);
    expect(ok({ kind: 'rotate', model: 'gpt', position: 1 })).toBe(false);
    expect(ok({ kind: 'rotate', model: 'has space', position: null })).toBe(false);
    expect(ok({ kind: 'rotate', model: 'gpt', position: null, extra: 1 })).toBe(false);
  });

  it('reserves one probe per billable reference', () => {
    const ms = [member(true), member(false), member(true)];
    expect(billableProbes('discover', ms)).toBe(0);
    expect(billableProbes('testAll', ms)).toBe(2);
    expect(billableProbes('rotate', ms)).toBe(1);
    expect(batchMaxMicros('testAll', ms, 400)).toBe(800);
    expect(batchMaxMicros('testOne', ms, 400)).toBe(400);
  });
});
