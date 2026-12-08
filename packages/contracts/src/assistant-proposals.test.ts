import { describe, expect, it } from 'vitest';
import {
  AssistantProposal,
  AssistantProposalCreate,
  AssistantProposalReject,
  RoleplayCardPreviewCreate,
  ROLEPLAY_CARD_MAX_BYTES,
} from './assistant-proposals.js';

const A = '00000000-0000-4000-8000-000000000001';
const U = '00000000-0000-4000-8000-000000000002';
const D = `sha256:${'a'.repeat(64)}`;
const T = '2026-12-08T10:00:00.000Z';

describe('assistant proposal contracts (ADR-0240)', () => {
  const settings = {
    target: { type: 'assistantSettings', agentId: A },
    baseRevision: 0,
    changes: { avatar: 'chip', suggestions: ['Plan the week'] },
    originField: 'avatar',
  };

  it('accepts allowlisted changes for each editor', () => {
    expect(AssistantProposalCreate.safeParse(settings).success).toBe(true);
    expect(
      AssistantProposalCreate.safeParse({
        target: { type: 'pickerDefaults', agentId: A, projectId: null },
        baseRevision: 3,
        changes: { reasoning: { mode: 'fixed', value: 'high' } },
        originField: 'reasoning',
        originTurnId: null,
      }).success,
    ).toBe(true);
  });

  it('refuses authority fields, foreign fields, empty changes and unknown keys', () => {
    for (const bad of [
      { ...settings, changes: {} },
      { ...settings, changes: { enabled: true } },
      { ...settings, changes: { model: { mode: 'lastUsed' } } },
      { ...settings, originField: 'model' },
      { ...settings, target: { type: 'skill', agentId: A } },
      { ...settings, target: { type: 'assistantSettings', agentId: A, projectId: null } },
      {
        ...settings,
        target: { type: 'pickerDefaults', agentId: A, projectId: null },
        changes: { permission: { mode: 'fixed', value: 'autoReadOnly' } },
        originField: 'model',
      },
      { ...settings, baseRevision: -1 },
      { ...settings, grant: 'x' },
    ])
      expect(AssistantProposalCreate.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it('bounds a rejection reason', () => {
    expect(AssistantProposalReject.safeParse({}).success).toBe(true);
    expect(AssistantProposalReject.safeParse({ reason: 'x'.repeat(501) }).success).toBe(false);
    expect(AssistantProposalReject.safeParse({ why: 'x' }).success).toBe(false);
  });

  it('parses a stored proposal with its live review', () => {
    const p = {
      id: A,
      companyId: A,
      status: 'applied',
      expired: false,
      proposer: { userId: U, agentId: null, turnId: null },
      target: { type: 'assistantSettings', agentId: A, projectId: null, ownerUserId: null },
      affectedScope: 'company',
      originField: 'avatar',
      baseRevision: 0,
      changes: [{ field: 'avatar', before: 'initials', after: 'chip' }],
      dependencies: { agentVersion: 1, agentStatus: 'active' },
      digest: D,
      expiresAt: T,
      createdAt: T,
      supersedesId: null,
      disposition: {
        status: 'applied',
        by: U,
        at: T,
        appliedRevision: 1,
        reason: null,
        supersededBy: null,
      },
      review: {
        assistantName: 'Ada',
        currentRevision: 1,
        currentValues: { avatar: 'chip' },
        stale: true,
        staleReasons: ['x'],
        appliers: 'ownersAndAdmins',
        canApply: false,
        canReject: false,
      },
    };
    expect(AssistantProposal.parse(p).changes[0]!.field).toBe('avatar');
    expect(AssistantProposal.safeParse({ ...p, extra: 1 }).success).toBe(false);
  });
});

describe('roleplay card upload contract', () => {
  it('takes one bounded base64 file and nothing else', () => {
    expect(
      RoleplayCardPreviewCreate.safeParse({ encoding: 'json', contentBase64: 'e30=' }).success,
    ).toBe(true);
    for (const bad of [
      { encoding: 'gif', contentBase64: 'e30=' },
      { encoding: 'json', contentBase64: '' },
      { encoding: 'json', contentBase64: 'not base64!' },
      { encoding: 'json', contentBase64: 'e30=', url: 'https://example.test/card.png' },
      {
        encoding: 'png',
        contentBase64: 'A'.repeat(Math.ceil(ROLEPLAY_CARD_MAX_BYTES / 3) * 4 + 4),
      },
    ])
      expect(RoleplayCardPreviewCreate.safeParse(bad).success).toBe(false);
  });
});
