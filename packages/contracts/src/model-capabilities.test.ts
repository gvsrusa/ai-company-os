import { describe, expect, it } from 'vitest';
import {
  ModelCapabilityDeclarationInput,
  ModelCapabilityOperation,
  ModelQualification,
  ModelQualificationRequest,
  operationState,
} from './model-capabilities.js';

const id = '0b9d3c4e-1f2a-4b5c-8d6e-7f8091a2b3c4';
const observation = {
  id,
  companyId: id,
  route: 'openai-compatible:local:good',
  operation: 'toolCall',
  reasoning: null,
  location: { kind: 'platform' },
  checked: {
    declarationRevision: null,
    endpointId: id,
    endpointVersion: 2,
    adapterProtocol: 'openai-chat-completions',
    adapterVersion: 'openai-compatible-chat@1',
    credentialRef: null,
    credentialRevision: null,
    policyVersion: 3,
  },
  destination: 'http://127.0.0.1:8080',
  outcome: { status: 'qualified', code: null, reason: 'Observed.' },
  requestsSent: 1,
  storeRequested: false,
  httpStatus: 200,
  latencyMs: 12,
  cost: {
    unit: 'microdollars',
    configuredPer1k: { promptMicros: 1000, completionMicros: 2000 },
    reservedMaxMicros: 600,
    settlement: 'settled',
    settledMicros: 30,
  },
  usage: { promptTokens: 10, completionTokens: 10 },
  toolCallObserved: true,
  evidenceRef: id,
  observedBy: id,
  observedAt: '2026-12-07T10:00:00.000Z',
} as const;

const op = (over: Partial<Record<string, unknown>>) =>
  ModelCapabilityOperation.parse({
    operation: 'toolCall',
    modality: 'text',
    sendable: true,
    quote: {
      destination: 'http://127.0.0.1:8080',
      location: { kind: 'platform' },
      maxChargeMicros: 600,
      requestsAtMost: 1,
      outputTokenBound: 64,
    },
    latest: observation,
    current: true,
    staleReason: null,
    qualified: true,
    eligible: true,
    eligibilityReason: null,
    ...over,
  });

describe('model capability contracts (ADR-0225)', () => {
  it('declarations are strict, unique and always include text', () => {
    const ok = ModelCapabilityDeclarationInput.parse({
      route: 'ollama:qwen3:4b',
      expectedRevision: 0,
      inputModalities: ['text', 'image'],
    });
    expect(ok).toMatchObject({ reasoningLevels: null, contextLimitTokens: null });
    for (const bad of [
      { inputModalities: ['image'] },
      { inputModalities: ['text', 'text'] },
      { inputModalities: ['text'], reasoningLevels: ['extreme'] },
      { inputModalities: ['text'], contextLimitTokens: 0 },
      { inputModalities: ['text'], declaredBy: id },
    ])
      expect(
        ModelCapabilityDeclarationInput.safeParse({
          route: 'ollama:qwen3:4b',
          expectedRevision: 0,
          ...bad,
        }).success,
      ).toBe(false);
  });

  it('a qualification request names the operation, location and confirmed maximum charge', () => {
    const base = {
      route: 'openai-compatible:local:good',
      operation: 'chat',
      location: { kind: 'platform' },
      declarationRevision: null,
      endpointVersion: 1,
      policyVersion: 0,
      maxChargeMicros: 0,
    };
    expect(ModelQualificationRequest.parse(base).reasoning).toBeNull();
    expect(ModelQualificationRequest.safeParse({ ...base, maxChargeMicros: 1.5 }).success).toBe(
      false,
    );
    expect(ModelQualificationRequest.safeParse({ ...base, operation: 'listModels' }).success).toBe(
      false,
    );
    expect(ModelQualificationRequest.safeParse({ ...base, fallback: true }).success).toBe(false);
  });

  it('keeps configured price, reserved maximum and settled charge apart', () => {
    const o = ModelQualification.parse(observation);
    expect(o.cost).toMatchObject({ reservedMaxMicros: 600, settledMicros: 30 });
    expect(
      ModelQualification.safeParse({
        ...observation,
        cost: { ...observation.cost, settledMicros: 1.5 },
      }).success,
    ).toBe(false);
  });

  it('shows qualified only for a current real observation', () => {
    expect(operationState(op({}))).toBe('eligible');
    expect(operationState(op({ eligible: false }))).toBe('qualified');
    expect(
      operationState(
        op({ eligible: false, qualified: false, current: false, staleReason: 'drift' }),
      ),
    ).toBe('stale');
    expect(operationState(op({ eligible: false, qualified: false, latest: null }))).toBe(
      'notYetQualified',
    );
  });
});
