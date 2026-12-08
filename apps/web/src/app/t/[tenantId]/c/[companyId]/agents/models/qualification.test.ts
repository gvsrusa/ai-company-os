import { describe, expect, it } from 'vitest';
import type { ModelCapability, ModelQualification } from '@aicos/contracts';
import {
  costText,
  declarationText,
  factsText,
  outcomeText,
  reasoningChoices,
  summary,
} from './qualification';

const id = '0b9d3c4e-1f2a-4b5c-8d6e-7f8091a2b3c4';
const obs = (over: Partial<ModelQualification> = {}): ModelQualification => ({
  id,
  companyId: id,
  route: 'openai-compatible:acme:m',
  operation: 'chat',
  reasoning: null,
  location: { kind: 'platform' },
  checked: {
    declarationRevision: null,
    endpointId: id,
    endpointVersion: 1,
    adapterProtocol: 'openai-chat-completions',
    adapterVersion: 'openai-compatible-chat@1',
    credentialRef: null,
    credentialRevision: null,
    policyVersion: 1,
  },
  destination: 'https://api.example.com',
  outcome: { status: 'qualified', code: null, reason: 'Answered.' },
  requestsSent: 1,
  storeRequested: false,
  httpStatus: 200,
  latencyMs: 5,
  cost: {
    unit: 'microdollars',
    configuredPer1k: { promptMicros: 1000, completionMicros: 2000 },
    reservedMaxMicros: 700,
    settlement: 'settled',
    settledMicros: 46,
  },
  usage: { promptTokens: 40, completionTokens: 3 },
  toolCallObserved: false,
  evidenceRef: id,
  observedBy: id,
  observedAt: '2026-12-07T10:00:00.000Z',
  ...over,
});

const capability = (over: Partial<ModelCapability> = {}): ModelCapability => ({
  route: 'openai-compatible:acme:m',
  model: 'm',
  family: {
    provider: 'openai-compatible',
    protocol: 'openai-chat-completions',
    adapterVersion: 'openai-compatible-chat@1',
    location: 'configuredEndpoint',
  },
  endpoint: null,
  policy: { allowed: true, policyVersion: 1 },
  price: { kind: 'unknown' },
  declaration: null,
  facts: {
    configured: { state: 'configured', reason: null },
    reachable: { state: 'unknown', checkedAt: null },
    qualified: { operations: [] },
    eligible: { operations: [] },
  },
  operations: [],
  history: [],
  ...over,
});

describe('model qualification view (Cowork 08)', () => {
  it('keeps reserved maximum and settled charge apart, and names an unknown charge', () => {
    expect(costText(obs())).toBe(
      'Reserved up to 700 µ$ ($0.000700); settled 46 µ$ ($0.000046) from reported usage.',
    );
    expect(
      costText(obs({ cost: { ...obs().cost, settlement: 'ambiguous', settledMicros: null } })),
    ).toMatch(/unknown and needs reconciliation/);
    expect(
      costText(
        obs({
          requestsSent: 0,
          cost: { ...obs().cost, reservedMaxMicros: 0, settlement: 'none', settledMicros: null },
        }),
      ),
    ).toBe('Nothing sent, nothing reserved.');
  });

  it('says when nothing was sent and names the stable code', () => {
    expect(
      outcomeText(
        obs({
          requestsSent: 0,
          outcome: { status: 'policyDenied', code: 'route_not_allowed', reason: 'Not allowed.' },
        }),
      ),
    ).toBe('Denied by policy (route_not_allowed): Not allowed. Nothing was sent.');
  });

  it('shows unknown declarations as unknown and declared limits as declared', () => {
    expect(declarationText(null)).toMatch(/unknown/);
    expect(
      declarationText({
        route: 'ollama:q',
        revision: 2,
        inputModalities: ['text', 'image'],
        reasoningLevels: [],
        contextLimit: { state: 'declared', tokens: 8192 },
        declaredBy: id,
        declaredAt: '2026-12-07T10:00:00.000Z',
      }),
    ).toBe(
      'Revision 2: input text, image; no reasoning control; context limit 8,192 tokens (declared, not observed).',
    );
  });

  it('keeps the four facts separate and never calls an unqualified route qualified', () => {
    const f = factsText(capability());
    expect(f).toEqual({
      configured: 'Yes',
      reachable: 'Unknown: no current check sent a request',
      qualified: 'None',
      eligible: 'None',
    });
    expect(summary(undefined)).toBe('not yet qualified');
    expect(summary(capability())).toBe('not yet qualified');
    expect(
      summary(
        capability({
          facts: { ...capability().facts, qualified: { operations: ['toolCall'] } },
        }),
      ),
    ).toBe('qualified, not eligible');
    expect(
      summary(
        capability({
          facts: {
            ...capability().facts,
            qualified: { operations: ['toolCall'] },
            eligible: { operations: ['toolCall'] },
          },
        }),
      ),
    ).toBe('eligible for tool call');
  });

  it('offers reasoning values only for a sendable operation of a declared route', () => {
    const op = {
      operation: 'chat' as const,
      modality: 'text' as const,
      sendable: true,
      quote: {
        destination: null,
        location: { kind: 'platform' as const },
        maxChargeMicros: 0,
        requestsAtMost: 1 as const,
        outputTokenBound: 64,
      },
      latest: null,
      current: false,
      staleReason: null,
      qualified: false,
      eligible: false,
      eligibilityReason: null,
    };
    expect(reasoningChoices(capability(), op)).toEqual([]);
    const declared = capability({
      declaration: {
        route: 'openai-compatible:acme:m',
        revision: 1,
        inputModalities: ['text'],
        reasoningLevels: ['low', 'high'],
        contextLimit: { state: 'unknown' },
        declaredBy: id,
        declaredAt: '2026-12-07T10:00:00.000Z',
      },
    });
    expect(reasoningChoices(declared, op)).toEqual(['low', 'high']);
    expect(reasoningChoices(declared, { ...op, sendable: false })).toEqual([]);
  });
});
