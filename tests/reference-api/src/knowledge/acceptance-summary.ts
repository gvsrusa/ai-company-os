import { acceptanceSummary } from '@aicos/backend-native';

/**
 * ADR-0120: the body of the knowledge summary written when a task is accepted with evidence,
 * budgeted in UTF-8 bytes so it always fits the knowledge body limit (`octet_length(body) <=
 * 51200`, migration 0011) and the accepted work stays searchable.
 *
 * Each cited record gets one short reference (`E1`, `E2`, …), listed once under "Cited by the
 * reviewer" and reused beside every criterion it supports, instead of repeating its description
 * per criterion. Linked records the reviewer did not cite are listed apart, never referenced
 * beside a criterion. The receipt link, every criterion's assessment and the exact counts of what
 * was left out are always kept; when the body would not fit, descriptive text (description,
 * criterion wording, reason, URIs) is shortened first, and only then is detail dropped (uncited
 * records, then cited records' URIs and digests). Every underlying evidence link is kept by the
 * caller regardless of what is listed here.
 */

/** The knowledge body limit, in UTF-8 bytes (knowledge_items.body CHECK, migration 0011). */
export const KNOWLEDGE_BODY_MAX_BYTES = 51_200;
/** Evidence records listed in a summary at most; every record is still linked. */
export const MAX_LISTED_EVIDENCE = 50;

export interface SummaryEvidence {
  id: string;
  evidence_type: string;
  origin: string;
  artifact_uri: string | null;
  content_sha256: string | null;
  observed_at: Date;
}

/** One recorded criterion assessment (ADR-0105) with the evidence it names. */
export interface Assessed {
  assessment: 'supported' | 'unassessed';
  evidenceIds: string[];
}

export interface AcceptanceSummaryInput {
  title: string;
  acceptedAt: Date;
  reason: string;
  /** Where the decision can be read in full (the task page at its receipt). */
  decisionLink: string;
  /** The receipt's transition and task version; null when the acceptance wrote no receipt. */
  receipt: { transitionId: string; taskVersion: number } | null;
  description: string | null;
  criteria: readonly string[];
  criteriaVersion: number;
  /** Per-criterion assessments by position; null when none was recorded. */
  assessed: ReadonlyMap<number, Assessed> | null;
  /** Every evidence record linked to the task, in listing order. */
  evidence: readonly SummaryEvidence[];
  /** The evidence the reviewer cited on acceptance (ADR-0073). */
  cited: ReadonlySet<string>;
  /**
   * ADR-0124: set when the summary is rebuilt after a recorded ingestion failure, from the
   * acceptance's immutable records; `omitted` names, in words, what could not be reconstructed.
   */
  rebuilt?: { failureId: string; rebuiltAt: Date; omitted: readonly string[] } | null;
}

export const utf8Bytes = (s: string) => Buffer.byteLength(s, 'utf8');

/** Cuts `s` to at most `n` code points (never inside a surrogate pair), marking the cut. */
export function shorten(s: string, n: number): string {
  if (!Number.isFinite(n) || s.length <= n) return s;
  const cps = Array.from(s);
  return cps.length > n ? `${cps.slice(0, Math.max(0, n - 1)).join('')}…` : s;
}

export function acceptanceSummaryBody(
  x: AcceptanceSummaryInput,
  maxBytes = KNOWLEDGE_BODY_MAX_BYTES,
): string {
  return acceptanceSummary(
    JSON.stringify({
      ...x,
      assessed: x.assessed ? Object.fromEntries(x.assessed) : null,
      cited: [...x.cited],
    }),
    maxBytes,
  );
}
