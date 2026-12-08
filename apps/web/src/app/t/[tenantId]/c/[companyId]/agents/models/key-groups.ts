import {
  batchMaxMicros,
  type ModelKeyAttempt,
  type ModelKeyDisposition,
  type ModelKeyGroupItem,
  type ModelKeyMember,
  type ModelKeyModel,
} from '@aicos/contracts';
import { micros } from './qualification';

/** Cowork 08b: plain words for each key attempt outcome. */
export const DISPOSITION_WORD: Record<ModelKeyDisposition, string> = {
  ok: 'Answered',
  invalidCredential: 'Invalid credential',
  notEntitled: 'Not entitled to this model',
  rateLimited: 'Rate limited',
  failed: 'Failed',
  unreachable: 'Unreachable',
  ambiguous: 'Outcome unknown',
  unsupported: 'Discovery not supported',
  skipped: 'Skipped',
  refused: 'Not sent',
};

export const STORAGE_WORD = {
  off: 'Not stored by the provider',
  acknowledged: 'Stored by the provider (acknowledged for this destination)',
  unacknowledged: 'Storage on without a current acknowledgement: checks are refused',
} as const;

/** The charge an attempt left, keeping the reservation and the settlement apart. */
export function chargeText(a: ModelKeyAttempt): string {
  const reserved = a.cost.reservedMaxMicros;
  switch (a.cost.settlement) {
    case 'pending':
      return `Up to ${micros(reserved)} reserved; outcome not yet known.`;
    case 'none':
      return 'Nothing charged.';
    case 'free':
      return 'No charge.';
    case 'settled':
      return `Settled ${micros(a.cost.settledMicros ?? 0)} of ${micros(reserved)} reserved.`;
    case 'ambiguous':
      return `Charge awaiting reconciliation (up to ${micros(reserved)} reserved).`;
  }
}

/** One line for an attempt: what happened, with which reference, and when. */
export function attemptText(a: ModelKeyAttempt): string {
  if (a.state === 'claimed')
    return a.pending === 'inFlight'
      ? 'In flight.'
      : 'The sender was lost after claiming this attempt: outcome unknown, charge awaiting reconciliation. It is not sent again.';
  const word = a.disposition ? DISPOSITION_WORD[a.disposition] : 'Unknown';
  const parts = [`${word}${a.code ? ` (${a.code})` : ''}.`];
  if (a.reason) parts.push(a.reason);
  if (a.latencyMs !== null) parts.push(`${a.latencyMs} ms.`);
  if (a.observedModels) parts.push(`${a.observedModels.length} models listed.`);
  if (a.retryAfterUntil) parts.push(`Backoff until ${a.retryAfterUntil}.`);
  parts.push(chargeText(a));
  return parts.join(' ');
}

export function healthText(m: ModelKeyMember): string {
  if (m.reference.state !== 'active')
    return m.reference.state === 'revoked'
      ? 'The secret was revoked: this reference is not used.'
      : 'The secret no longer exists in this company: this reference is not used.';
  const latest = m.health.latest;
  if (!latest) return 'Never checked.';
  const text = attemptText(latest);
  return m.health.staleReason ? `${text} No longer current: ${m.health.staleReason}` : text;
}

/** Four separate facts for a named model; none implies another. */
export function modelFacts(m: ModelKeyModel): string {
  return [
    m.discovered ? 'Discovered' : 'Not discovered',
    m.declared ? 'declared' : 'not declared',
    m.qualifiedOperations.length
      ? `qualified for ${m.qualifiedOperations.join(', ')}`
      : 'not yet qualified',
    m.eligibleOperations.length
      ? `eligible for ${m.eligibleOperations.join(', ')}`
      : 'not eligible',
    m.allowed ? 'allowed by policy' : 'not allowed by policy',
  ].join('; ');
}

/** Ordered references typed one per line. */
export const referenceLines = (text: string) =>
  text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

export type ChatKind = 'testOne' | 'testAll' | 'rotate';

/** Per model, the total maximum the batch would reserve, as the API computes it. */
export function totals(item: ModelKeyGroupItem, kind: ChatKind): Record<string, number> {
  return Object.fromEntries(
    item.models
      .filter((m) => m.allowed)
      .map((m) => [m.model, batchMaxMicros(kind, item.members, m.chatProbeMaxMicros)]),
  );
}

export const totalText = (n: number) => (n === 0 ? 'no charge' : `up to ${micros(n)}`);
