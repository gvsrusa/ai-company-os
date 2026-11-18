import { describe, expect, it } from 'vitest';
import {
  KNOWLEDGE_KINDS,
  KNOWLEDGE_SOURCE_TYPES,
  knowledgeAuthorityViolation,
  knowledgeFreshness,
} from './knowledge.js';

describe('knowledge authority rules (KNW-008)', () => {
  it('an agent records only summaries and inferences', () => {
    const allowed = KNOWLEDGE_KINDS.filter(
      (kind) =>
        knowledgeAuthorityViolation({
          kind,
          authorType: 'agent',
          sourceType: 'repository',
          sourceUri: 'https://example.test/r',
        }) === null,
    );
    expect(allowed).toEqual(['summary', 'inference']);
  });
  it('a decision needs a person', () => {
    for (const authorType of ['agent', 'service'] as const)
      expect(
        knowledgeAuthorityViolation({
          kind: 'decision',
          authorType,
          sourceType: 'human',
          sourceUri: null,
        }),
      ).not.toBeNull();
    expect(
      knowledgeAuthorityViolation({
        kind: 'decision',
        authorType: 'human',
        sourceType: 'human',
        sourceUri: null,
      }),
    ).toBeNull();
  });
  it('a fact needs a source URI or an authoritative source type', () => {
    const withoutUri = KNOWLEDGE_SOURCE_TYPES.filter(
      (sourceType) =>
        knowledgeAuthorityViolation({
          kind: 'fact',
          authorType: 'human',
          sourceType,
          sourceUri: null,
        }) === null,
    );
    expect(withoutUri).toEqual(['document', 'repository', 'api_spec']);
    expect(
      knowledgeAuthorityViolation({
        kind: 'fact',
        authorType: 'human',
        sourceType: 'human',
        sourceUri: 'https://wiki.example.test/page',
      }),
    ).toBeNull();
  });
});

describe('knowledge freshness (KNW-003)', () => {
  const now = new Date('2026-11-17T12:00:00Z');
  it('reports age in whole days and expiry', () => {
    expect(
      knowledgeFreshness(
        {
          status: 'current',
          capturedAt: new Date('2026-11-07T13:00:00Z'),
          validUntil: new Date('2026-11-17T11:59:59Z'),
        },
        now,
      ),
    ).toEqual({
      status: 'current',
      ageDays: 9,
      validUntil: '2026-11-17T11:59:59.000Z',
      isExpired: true,
    });
    expect(knowledgeFreshness({ status: 'stale', capturedAt: now, validUntil: null }, now)).toEqual(
      { status: 'stale', ageDays: 0, validUntil: null, isExpired: false },
    );
  });
});
