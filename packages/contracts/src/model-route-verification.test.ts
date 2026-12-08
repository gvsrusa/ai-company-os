import { describe, expect, it } from 'vitest';
import {
  ModelRouteOutcome,
  ModelRoutePrice,
  ModelRouteVerificationRequest,
  ModelRouteVerificationResult,
} from './model-route-verification.js';

const AGENT = '00000000-0000-4000-8000-000000000001';
const COMPANY = '00000000-0000-4000-8000-000000000002';

describe('Cowork 07a model route verification contract', () => {
  it('accepts reviewed versions, with policy version 0 and no endpoint version by default', () => {
    expect(
      ModelRouteVerificationRequest.parse({
        agentId: AGENT,
        agentVersion: 1,
        route: 'ollama:qwen3:4b',
        policyVersion: 0,
      }),
    ).toMatchObject({ endpointVersion: null, policyVersion: 0 });
    for (const bad of [
      { agentId: AGENT, agentVersion: 0, route: 'ollama:x', policyVersion: 0 },
      { agentId: AGENT, agentVersion: 1, route: 'no-model', policyVersion: 0 },
      { agentId: AGENT, agentVersion: 1, route: 'ollama:x', policyVersion: -1 },
      { agentId: AGENT, agentVersion: 1, route: 'ollama:x', policyVersion: 0, extra: 1 },
    ])
      expect(ModelRouteVerificationRequest.safeParse(bad).success).toBe(false);
  });

  it('keeps each outcome distinct; observed must list the model', () => {
    expect(
      ModelRouteOutcome.safeParse({
        status: 'observed',
        operation: 'listModels',
        httpStatus: 200,
        modelListed: false,
        modelsReported: 3,
        latencyMs: 5,
      }).success,
    ).toBe(false);
    expect(
      ModelRouteOutcome.parse({ status: 'policyDenied', code: 'route_not_allowed', reason: 'x' }),
    ).toMatchObject({ status: 'policyDenied' });
    expect(ModelRouteOutcome.safeParse({ status: 'unreachable' }).success).toBe(false);
    expect(ModelRouteOutcome.safeParse({ status: 'healthy', reason: 'x' }).success).toBe(false);
  });

  it('separates a configured price, a zero price and an unknown price, in integer micro-dollars', () => {
    expect(
      ModelRoutePrice.safeParse({
        kind: 'configured',
        promptPer1kMicros: 1.5,
        completionPer1kMicros: 0,
      }).success,
    ).toBe(false);
    expect(ModelRoutePrice.parse({ kind: 'zero', local: true })).toEqual({
      kind: 'zero',
      local: true,
    });
    expect(ModelRoutePrice.parse({ kind: 'unknown' })).toEqual({ kind: 'unknown' });
  });

  it('describes a receipt without any credential value', () => {
    const r = ModelRouteVerificationResult.parse({
      evidenceRef: null,
      companyId: COMPANY,
      agentId: AGENT,
      route: 'ollama:qwen3:4b',
      location: { kind: 'platform' },
      checked: {
        agentVersion: 1,
        policyVersion: 0,
        endpointId: null,
        endpointVersion: null,
        credentialRef: null,
        credentialRevision: null,
      },
      checkedAt: '2026-12-07T10:00:00.000Z',
      requestsSent: 0,
      outcome: { status: 'unavailable', reason: 'No private probe.' },
      price: { kind: 'zero', local: true },
      recordedUse: { calls: 0, succeeded: 0, costMicros: 0, lastCallAt: null },
      current: true,
      staleReason: null,
    });
    expect(r.requestsSent).toBe(0);
    expect(ModelRouteVerificationResult.safeParse({ ...r, credentialValue: 'sk-x' }).success).toBe(
      false,
    );
  });
});
