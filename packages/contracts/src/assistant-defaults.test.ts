import { describe, expect, it } from 'vitest';
import {
  AssistantDuplicate,
  AssistantEmoji,
  AssistantOrderUpdate,
  AssistantSettingsUpdate,
  PickerDefaultsUpdate,
  resolvePickerDefaults,
  type PickerFacts,
} from './assistant-defaults.js';

const A = '00000000-0000-4000-8000-000000000001';
const B = '00000000-0000-4000-8000-000000000002';

describe('assistant settings contracts (ADR-0222)', () => {
  it('accepts one emoji and refuses text', () => {
    for (const ok of ['🦊', '👩‍💻', '❤️', '🇯🇵'])
      expect(AssistantEmoji.safeParse(ok).success).toBe(true);
    for (const bad of ['', 'A', '🦊 ', '🦊a', '🦊'.repeat(9)])
      expect(AssistantEmoji.safeParse(bad).success, bad).toBe(false);
  });

  it('keeps the settings patch strict, bounded and non-empty', () => {
    expect(
      AssistantSettingsUpdate.safeParse({ suggestions: ['Plan the launch'], enabled: false })
        .success,
    ).toBe(true);
    expect(AssistantSettingsUpdate.safeParse({ emoji: null }).success).toBe(true);
    for (const bad of [
      {},
      { avatar: 'photo' },
      { suggestions: Array(7).fill('x') },
      { suggestions: [' padded'] },
      { suggestions: ['x'.repeat(501)] },
      { status: 'active' },
      { allowedTools: ['run_tests'] },
    ])
      expect(AssistantSettingsUpdate.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it('names every employee of an order once', () => {
    expect(AssistantOrderUpdate.safeParse({ revision: 0, agentIds: [A, B] }).success).toBe(true);
    expect(AssistantOrderUpdate.safeParse({ revision: 0, agentIds: [A, A] }).success).toBe(false);
    expect(AssistantOrderUpdate.safeParse({ revision: 0, agentIds: [] }).success).toBe(false);
  });

  it('duplicates only from a reviewed revision, without grants', () => {
    const ok = { sourceRevision: 2, sourceSettingsRevision: 0, slug: 'ada-copy', name: 'Ada 2' };
    expect(AssistantDuplicate.safeParse(ok).success).toBe(true);
    expect(AssistantDuplicate.safeParse({ ...ok, sourceRevision: 0 }).success).toBe(false);
    expect(AssistantDuplicate.safeParse({ ...ok, allowedTools: ['x'] }).success).toBe(false);
  });

  it('requires a value for fixed choices and none for last-used', () => {
    const ok = {
      agentId: A,
      projectId: null,
      revision: 0,
      model: { mode: 'fixed', value: 'ollama:qwen3:4b' },
      permission: { mode: 'fixed', value: 'ask' },
      reasoning: { mode: 'lastUsed' },
    };
    expect(PickerDefaultsUpdate.safeParse(ok).success).toBe(true);
    for (const patch of [
      { model: { mode: 'fixed' } },
      { model: { mode: 'lastUsed', value: 'ollama:qwen3:4b' } },
      { permission: { mode: 'fixed', value: 'yolo' } },
      { reasoning: { mode: 'fixed', value: 'max' } },
      { projectId: undefined },
    ])
      expect(PickerDefaultsUpdate.safeParse({ ...ok, ...patch }).success).toBe(false);
  });
});

describe('resolvePickerDefaults', () => {
  const facts: PickerFacts = {
    name: 'Ada',
    status: 'active',
    routes: ['ollama:qwen3:4b', 'openai:gpt-4.1'],
    allowed: ['ollama:qwen3:4b'],
    policyVersion: 4,
    permissionModes: null,
    reasoningLevels: null,
  };
  const last = { model: null, permission: null, reasoning: null, at: null };
  const base = {
    model: { mode: 'lastUsed' as const },
    permission: { mode: 'fixed' as const, value: 'ask' as const },
    reasoning: { mode: 'lastUsed' as const },
    lastUsed: last,
  };

  it('falls back to the first allowed route and never sends unknown capabilities', () => {
    const r = resolvePickerDefaults(facts, base);
    expect(r.eligible).toBe(true);
    expect(r.model).toEqual({ state: 'ready', value: 'ollama:qwen3:4b', source: 'employee' });
    expect(r.permission.state).toBe('unavailable');
    expect(r.reasoning).toMatchObject({ state: 'unavailable', reason: 'capabilityUnknown' });
  });

  it('gives a field-specific reason for a remembered route outside current authority', () => {
    expect(
      resolvePickerDefaults(facts, {
        ...base,
        model: { mode: 'fixed', value: 'openai:gpt-4.1' },
      }).model,
    ).toMatchObject({ state: 'needsReview', reason: 'routeNotAllowed' });
    expect(
      resolvePickerDefaults(facts, { ...base, lastUsed: { ...last, model: 'x:removed' } }).model,
    ).toMatchObject({ state: 'needsReview', reason: 'routeRemoved' });
    expect(resolvePickerDefaults({ ...facts, allowed: [] }, base).model).toMatchObject({
      reason: 'noAllowedRoute',
    });
  });

  it('marks a paused employee ineligible and checks known capabilities', () => {
    const r = resolvePickerDefaults(
      { ...facts, status: 'paused', permissionModes: ['ask'], reasoningLevels: ['low', 'high'] },
      { ...base, permission: { mode: 'fixed', value: 'autoReadOnly' } },
    );
    expect(r.eligible).toBe(false);
    expect(r.reason).toContain('paused');
    expect(r.permission).toMatchObject({ state: 'needsReview', reason: 'valueUnavailable' });
    expect(r.reasoning).toEqual({ state: 'ready', value: 'low', source: 'default' });
  });
});
