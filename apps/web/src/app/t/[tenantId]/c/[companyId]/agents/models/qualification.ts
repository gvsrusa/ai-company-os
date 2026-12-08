import {
  operationState,
  type ModelCapability,
  type ModelCapabilityDeclaration,
  type ModelCapabilityOperation,
  type ModelOperation,
  type ModelQualification,
  type ModelQualificationStatus,
} from '@aicos/contracts';

/**
 * Cowork 08 (ADR-0225): what the route pane says about capabilities. Configured, reachable,
 * qualified and eligible are four separate facts; only a current observation of the exact
 * operation, from the platform worker, is ever called qualified.
 */
export const OPERATION_LABEL: Record<ModelOperation, string> = {
  chat: 'Text answer',
  toolCall: 'Tool call',
  imageInput: 'Image input',
};

export const STATE_WORD = {
  eligible: 'Eligible',
  qualified: 'Qualified, not eligible',
  stale: 'No longer current',
  notYetQualified: 'Not yet qualified',
} as const;
export type OperationState = keyof typeof STATE_WORD;
export const stateOf = (op: ModelCapabilityOperation): OperationState => operationState(op);

export const STATUS_WORD: Record<ModelQualificationStatus, string> = {
  qualified: 'Qualified',
  failed: 'Failed',
  unreachable: 'Unreachable',
  authRequired: 'Credential refused',
  unsupported: 'Unsupported',
  policyDenied: 'Denied by policy',
  unavailable: 'Unavailable',
};

const usd = (micros: number) =>
  `$${(micros / 1e6).toFixed(micros !== 0 && Math.abs(micros) < 10_000 ? 6 : 2)}`;
/** Integer microdollars with their unit, then dollars. */
export const micros = (n: number) => `${n.toLocaleString('en-US')} µ$ (${usd(n)})`;

/** The charge of one observation: reserved maximum and settled charge, never merged. */
export function costText(o: ModelQualification): string {
  const c = o.cost;
  switch (c.settlement) {
    case 'free':
      return 'No charge (local or zero-priced route).';
    case 'none':
      return o.requestsSent === 0
        ? 'Nothing sent, nothing reserved.'
        : 'Nothing chargeable was delivered.';
    case 'settled':
      return `Reserved up to ${micros(c.reservedMaxMicros)}; settled ${micros(c.settledMicros ?? 0)} from reported usage.`;
    case 'ambiguous':
      return `Reserved up to ${micros(c.reservedMaxMicros)}; the charge is unknown and needs reconciliation.`;
  }
}

export function outcomeText(o: ModelQualification): string {
  const sent = o.requestsSent === 0 ? ' Nothing was sent.' : '';
  return `${STATUS_WORD[o.outcome.status]}${o.outcome.code ? ` (${o.outcome.code})` : ''}: ${o.outcome.reason}${sent}`;
}

export function declarationText(d: ModelCapabilityDeclaration | null): string {
  if (!d)
    return 'Nothing declared: modalities other than text, reasoning values and the context limit are unknown.';
  const reasoning =
    d.reasoningLevels === null
      ? 'reasoning unknown'
      : d.reasoningLevels.length === 0
        ? 'no reasoning control'
        : `reasoning ${d.reasoningLevels.join(', ')}`;
  const context =
    d.contextLimit.state === 'declared'
      ? `context limit ${d.contextLimit.tokens.toLocaleString('en-US')} tokens (declared, not observed)`
      : 'context limit unknown';
  return `Revision ${d.revision}: input ${d.inputModalities.join(', ')}; ${reasoning}; ${context}.`;
}

export function factsText(c: ModelCapability) {
  const ops = (list: ModelOperation[]) =>
    list.length === 0 ? 'None' : list.map((o) => OPERATION_LABEL[o]).join(', ');
  const f = c.facts;
  return {
    configured:
      f.configured.state === 'configured' ? 'Yes' : `No. ${f.configured.reason ?? ''}`.trim(),
    reachable:
      f.reachable.state === 'unknown'
        ? 'Unknown: no current check sent a request'
        : f.reachable.state === 'reachable'
          ? 'Answered the last current check'
          : 'Did not answer the last current check',
    qualified: ops(f.qualified.operations),
    eligible: ops(f.eligible.operations),
  };
}

/** One line for the route list. */
export function summary(c: ModelCapability | undefined): string {
  if (!c) return 'not yet qualified';
  const ops = c.facts.eligible.operations;
  if (ops.length > 0)
    return `eligible for ${ops.map((o) => OPERATION_LABEL[o].toLowerCase()).join(', ')}`;
  return c.facts.qualified.operations.length > 0 ? 'qualified, not eligible' : 'not yet qualified';
}

/** Reasoning values the person may pick for this operation: only declared ones, only when sendable. */
export function reasoningChoices(c: ModelCapability, op: ModelCapabilityOperation): string[] {
  if (!op.sendable || !c.declaration?.reasoningLevels) return [];
  return c.declaration.reasoningLevels;
}
