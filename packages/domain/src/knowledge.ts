/**
 * Knowledge kinds and their authority rules (PRD KNW-008). Mirrored by CHECK constraints on
 * knowledge_items so no writer, human API or agent path, can store an item that breaks them.
 */
export const KNOWLEDGE_KINDS = ['fact', 'decision', 'summary', 'inference'] as const;
export type KnowledgeKind = (typeof KNOWLEDGE_KINDS)[number];

export const KNOWLEDGE_SOURCE_TYPES = [
  'human',
  'document',
  'repository',
  'api_spec',
  'run_output',
  'task_completion',
] as const;
export type KnowledgeSourceType = (typeof KNOWLEDGE_SOURCE_TYPES)[number];

/** Sources that are records of truth in their own right: a fact may cite them without a URI. */
export const AUTHORITATIVE_SOURCE_TYPES: readonly KnowledgeSourceType[] = [
  'document',
  'repository',
  'api_spec',
];

export const KNOWLEDGE_AUTHOR_TYPES = ['human', 'agent', 'service'] as const;
export type KnowledgeAuthorType = (typeof KNOWLEDGE_AUTHOR_TYPES)[number];

export const KNOWLEDGE_STATUSES = ['current', 'stale', 'invalidated', 'superseded'] as const;
export type KnowledgeStatus = (typeof KNOWLEDGE_STATUSES)[number];

export const KNOWLEDGE_SCOPE_TYPES = ['company', 'project', 'agent', 'application'] as const;
export type KnowledgeScopeType = (typeof KNOWLEDGE_SCOPE_TYPES)[number];

/** Largest body in bytes (UTF-8): 50 KB. */
export const KNOWLEDGE_BODY_MAX_BYTES = 51_200;

/**
 * Returns why an item breaks the authority rules, or null when it is allowed.
 * - A fact needs a source URI or an authoritative source type.
 * - A decision is made by a person.
 * - An agent may only write summaries and inferences.
 */
export function knowledgeAuthorityViolation(item: {
  kind: KnowledgeKind;
  authorType: KnowledgeAuthorType;
  sourceType: KnowledgeSourceType;
  sourceUri: string | null;
}): string | null {
  if (item.authorType === 'agent' && item.kind !== 'summary' && item.kind !== 'inference')
    return 'An agent can record only summaries and inferences.';
  if (item.kind === 'decision' && item.authorType !== 'human')
    return 'A decision must be recorded by a person.';
  if (
    item.kind === 'fact' &&
    !item.sourceUri &&
    !AUTHORITATIVE_SOURCE_TYPES.includes(item.sourceType)
  )
    return 'A fact needs a source URI or an authoritative source (document, repository or API spec).';
  return null;
}

/** Status moves; invalidated and superseded are terminal. */
export const KNOWLEDGE_MOVES: Readonly<Record<KnowledgeStatus, readonly KnowledgeStatus[]>> = {
  current: ['stale', 'invalidated', 'superseded'],
  stale: ['current', 'invalidated', 'superseded'],
  invalidated: [],
  superseded: [],
};

/** Freshness as shown with every retrieved item (KNW-003, KNW-009). */
export function knowledgeFreshness(
  item: { status: KnowledgeStatus; capturedAt: Date; validUntil: Date | null },
  now: Date,
): { status: KnowledgeStatus; ageDays: number; validUntil: string | null; isExpired: boolean } {
  return {
    status: item.status,
    ageDays: Math.max(0, Math.floor((now.getTime() - item.capturedAt.getTime()) / 86_400_000)),
    validUntil: item.validUntil ? item.validUntil.toISOString() : null,
    isExpired: item.validUntil !== null && item.validUntil.getTime() <= now.getTime(),
  };
}
