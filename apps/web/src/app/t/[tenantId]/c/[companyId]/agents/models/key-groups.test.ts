import { describe, expect, it } from 'vitest';
import type { ModelKeyAttempt, ModelKeyGroupItem, ModelKeyMember } from '@aicos/contracts';
import {
  attemptText,
  chargeText,
  healthText,
  modelFacts,
  referenceLines,
  totals,
} from './key-groups';

const id = '0b9d3c4e-1f2a-4b5c-8d6e-7f8091a2b3c4';
const attempt = (over: Partial<ModelKeyAttempt> = {}): ModelKeyAttempt => ({
  id,
  batchId: id,
  groupId: id,
  groupRevision: 1,
  sequence: 1,
  position: 1,
  credentialRef: 'vault:KEY_A',
  credentialRevision: 1,
  endpointVersion: 1,
  operation: 'chat',
  route: 'openai-compatible:acme:m',
  destination: 'https://api.example.com',
  state: 'finished',
  pending: null,
  disposition: 'ok',
  code: null,
  reason: 'The model answered the check with this reference.',
  requestsSent: 1,
  httpStatus: 200,
  latencyMs: 12,
  retryAfterUntil: null,
  observedModels: null,
  cost: { unit: 'microdollars', reservedMaxMicros: 500, settlement: 'settled', settledMicros: 40 },
  usage: { promptTokens: 30, completionTokens: 2 },
  evidenceRef: id,
  claimedBy: id,
  claimedAt: '2026-12-07T00:00:00.000Z',
  finishedAt: '2026-12-07T00:00:01.000Z',
  ...over,
});
const member = (over: Partial<ModelKeyMember> = {}): ModelKeyMember => ({
  position: 1,
  credentialRef: 'vault:KEY_A',
  enabled: true,
  reference: { state: 'active', revision: 1 },
  selection: { eligible: true, excludedBy: null },
  health: { latest: attempt(), current: true, staleReason: null },
  ...over,
});

describe('Cowork 08b key group wording', () => {
  it('keeps the reservation and the settlement apart', () => {
    expect(chargeText(attempt())).toMatch(/Settled 40 µ\$.*of 500 µ\$/);
    expect(
      chargeText(
        attempt({ cost: { ...attempt().cost, settlement: 'ambiguous', settledMicros: null } }),
      ),
    ).toMatch(/awaiting reconciliation/);
    expect(
      attemptText(
        attempt({ state: 'claimed', pending: 'awaitingReconciliation', disposition: null }),
      ),
    ).toMatch(/outcome unknown.*not sent again/);
  });

  it('distinguishes invalid, rate-limited, stale and revoked references', () => {
    expect(
      healthText(
        member({
          health: {
            latest: attempt({ disposition: 'invalidCredential', code: 'credential_refused' }),
            current: true,
            staleReason: null,
          },
        }),
      ),
    ).toMatch(/^Invalid credential/);
    expect(
      healthText(
        member({
          health: {
            latest: attempt({
              disposition: 'rateLimited',
              retryAfterUntil: '2026-12-07T00:01:00.000Z',
            }),
            current: true,
            staleReason: null,
          },
        }),
      ),
    ).toMatch(/Backoff until/);
    expect(
      healthText(
        member({
          health: {
            latest: attempt(),
            current: false,
            staleReason: 'The credential changed after this check.',
          },
        }),
      ),
    ).toMatch(/No longer current/);
    expect(healthText(member({ reference: { state: 'revoked', revision: 2 } }))).toMatch(/revoked/);
    expect(
      healthText(member({ health: { latest: null, current: false, staleReason: null } })),
    ).toBe('Never checked.');
  });

  it('shows four separate facts and computes totals like the API', () => {
    expect(
      modelFacts({
        model: 'm',
        route: 'openai-compatible:acme:m',
        discovered: true,
        declared: false,
        allowed: true,
        qualifiedOperations: [],
        eligibleOperations: [],
        chatProbeMaxMicros: 100,
      }),
    ).toBe('Discovered; not declared; not yet qualified; not eligible; allowed by policy');
    const item = {
      members: [
        member(),
        member({ position: 2, selection: { eligible: false, excludedBy: 'disabled' } }),
        member({ position: 3 }),
      ],
      models: [
        {
          model: 'm',
          route: 'openai-compatible:acme:m',
          discovered: true,
          declared: false,
          allowed: true,
          qualifiedOperations: [],
          eligibleOperations: [],
          chatProbeMaxMicros: 100,
        },
        {
          model: 'n',
          route: 'openai-compatible:acme:n',
          discovered: true,
          declared: false,
          allowed: false,
          qualifiedOperations: [],
          eligibleOperations: [],
          chatProbeMaxMicros: 100,
        },
      ],
    } as unknown as ModelKeyGroupItem;
    expect(totals(item, 'testAll')).toEqual({ m: 200 });
    expect(totals(item, 'rotate')).toEqual({ m: 100 });
    expect(referenceLines(' vault:A \n\n vault:B\r\n')).toEqual(['vault:A', 'vault:B']);
  });
});
