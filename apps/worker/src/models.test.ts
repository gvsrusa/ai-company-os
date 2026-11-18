import { describe, expect, it } from 'vitest';
import { modelRegistry } from './models.js';

const endpoint = (baseUrl: string) => ({
  alias: 'local',
  baseUrl,
  credentialRef: null,
  pricing: { promptPer1kMicros: 0, completionPer1kMicros: 0 },
});
const ctx = (baseUrl: string) => ({
  tenantId: '550e8400-e29b-41d4-a716-446655440000',
  endpoint: endpoint(baseUrl),
});

describe('worker model registry (RUN-007, ADR-0034)', () => {
  it('refuses loopback endpoints when ALLOW_LOOPBACK_MODEL_ENDPOINTS is off', () => {
    const off = modelRegistry('http://127.0.0.1:11434', { allowLoopbackEndpoints: false });
    expect(() => off('openai-compatible:local:m', ctx('http://127.0.0.1:11434/v1'))).toThrow(
      /loopback model endpoints are disabled/,
    );
    for (const u of ['https://localhost/v1', 'https://127.0.0.1:8443/v1', 'https://[::1]/v1'])
      expect(() => off('openai-compatible:local:m', ctx(u)), u).toThrow(
        /loopback model endpoints are disabled/,
      );
    expect(off('openai-compatible:local:m', ctx('https://llm.example/v1')).provider).toBe(
      'openai-compatible',
    );
    // The operator's own Ollama is configuration, not a tenant endpoint.
    expect(off('ollama:qwen3:4b', { tenantId: ctx('').tenantId, endpoint: null }).provider).toBe(
      'ollama',
    );
    const on = modelRegistry('http://127.0.0.1:11434', { allowLoopbackEndpoints: true });
    expect(on('openai-compatible:local:m', ctx('http://127.0.0.1:11434/v1')).id).toBe(
      'openai-compatible-chat@1',
    );
  });
  it('refuses a route whose endpoint is missing or another alias, and unknown providers', () => {
    const r = modelRegistry('http://127.0.0.1:11434', { allowLoopbackEndpoints: true });
    expect(() => r('openai-compatible:other:m', ctx('https://x/v1'))).toThrow(/no model endpoint/);
    expect(() => r('acme:m', { tenantId: ctx('').tenantId, endpoint: null })).toThrow(
      /not available/,
    );
  });
});
