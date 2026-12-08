import { describe, expect, it } from 'vitest';
import {
  AgentSessionCreate,
  DisclosureCreate,
  DisclosurePreviewRequest,
  ForkCreate,
  SessionAllowanceCreate,
} from './session-lineage.js';

const digest = `sha256:${'a'.repeat(64)}`;
const uuid = '0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b';
const at = '2026-12-08T10:00:00.000Z';

describe('session lineage contracts (14f)', () => {
  it('binds a fork to its review and refuses an owner or scope from the body', () => {
    const fork = {
      clientRequestId: uuid,
      messageId: uuid,
      messageSequence: 3,
      prefixDigest: digest,
      reviewDigest: digest,
      title: 'Fork of Funnel',
    };
    expect(ForkCreate.parse(fork).messageSequence).toBe(3);
    expect(ForkCreate.safeParse({ ...fork, ownerId: uuid }).success).toBe(false);
    expect(ForkCreate.safeParse({ ...fork, title: '   ' }).success).toBe(false);
    expect(ForkCreate.safeParse({ ...fork, reviewDigest: 'x' }).success).toBe(false);
  });

  it('only takes a conversation as a destination and a bounded, non-blank excerpt', () => {
    const base = {
      messageId: uuid,
      excerpt: 'totals',
      destination: { kind: 'session', sessionId: uuid },
    };
    expect(DisclosurePreviewRequest.parse(base).destination.kind).toBe('session');
    for (const destination of [
      { kind: 'assignment', assignmentId: uuid },
      { kind: 'session', sessionId: uuid, tenantId: uuid },
    ])
      expect(DisclosurePreviewRequest.safeParse({ ...base, destination }).success).toBe(false);
    expect(DisclosurePreviewRequest.safeParse({ ...base, excerpt: ' ' }).success).toBe(false);
    expect(DisclosurePreviewRequest.safeParse({ ...base, excerpt: 'x'.repeat(4001) }).success).toBe(
      false,
    );
    const create = {
      ...base,
      clientRequestId: uuid,
      recipientRevision: 2,
      expiresAt: at,
      reviewDigest: digest,
    };
    expect(DisclosureCreate.parse(create).recipientRevision).toBe(2);
    expect(DisclosureCreate.safeParse({ ...create, hop: 2 }).success).toBe(false);
  });

  it('bounds an allowance and never takes a sponsor or project from an agent', () => {
    expect(SessionAllowanceCreate.parse({ maxSessions: 5, expiresAt: at }).maxSessions).toBe(5);
    expect(SessionAllowanceCreate.safeParse({ maxSessions: 6, expiresAt: at }).success).toBe(false);
    expect(SessionAllowanceCreate.safeParse({ maxSessions: 0, expiresAt: at }).success).toBe(false);
    const ask = { clientRequestId: uuid, title: 'Follow-up' };
    expect(AgentSessionCreate.parse(ask).title).toBe('Follow-up');
    for (const extra of [{ sponsorId: uuid }, { projectId: uuid }, { ownerId: uuid }])
      expect(AgentSessionCreate.safeParse({ ...ask, ...extra }).success).toBe(false);
  });
});
