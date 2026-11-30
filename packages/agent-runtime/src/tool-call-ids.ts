/**
 * ADR-0184: tool-call IDs of one model response. Workflow-safe (pure, no I/O): the workflow uses
 * it between the recorded model step and the first tool of the batch.
 *
 * A batch's tool results are associated with its calls by ID (the conversation, its bounded
 * window and the provider all pair a result with its call that way), so two calls of one
 * response sharing an ID are ambiguous: the batch is refused before its first effect. IDs need
 * only be unique within one response; a later turn may reuse an earlier ID.
 */

/**
 * The IDs of one response's calls: an explicit provider ID (a non-empty string) is kept as it is
 * (duplicates included, so the batch check sees them); a missing one is generated as `call_<i>`
 * (`i` its 0-based position), or, when that is taken by an explicit or an earlier generated ID,
 * `call_<i>_<n>` with the smallest free `n` from 1. A generated ID never collides.
 */
export function assignToolCallIds(explicit: readonly (string | null | undefined)[]): string[] {
  const given = (v: string | null | undefined) => (typeof v === 'string' && v ? v : null);
  const taken = new Set(explicit.map(given).filter((v): v is string => v !== null));
  return explicit.map((v, i) => {
    const id = given(v);
    if (id !== null) return id;
    let next = `call_${i}`;
    for (let n = 1; taken.has(next); n += 1) next = `call_${i}_${n}`;
    taken.add(next);
    return next;
  });
}

/** Most duplicate groups (and positions per group) a refusal records. */
export const AMBIGUOUS_CALLS_MAX = 32;

/** ADR-0184: calls of one response that share an ID (1-based positions, in response order). */
export interface AmbiguousToolBatch {
  /** Calls in the response. */
  calls: number;
  /** Each group of positions sharing one ID (two or more each), by first position. */
  positions: number[][];
  reason: string;
}

const list = (ps: readonly number[]) =>
  ps.length <= 2
    ? ps.join(' and ')
    : `${ps.slice(0, -1).join(', ')} and ${ps[ps.length - 1] ?? ''}`;

/**
 * The batch's duplicate ID groups, or null when every call has its own ID. Only positions are
 * recorded: neither the IDs (provider data) nor any argument goes into the failure record.
 */
export function ambiguousToolBatch(calls: readonly { id: string }[]): AmbiguousToolBatch | null {
  const groups = new Map<string, number[]>();
  calls.forEach((c, i) => {
    const g = groups.get(c.id);
    if (g) g.push(i + 1);
    else groups.set(c.id, [i + 1]);
  });
  const positions = [...groups.values()]
    .filter((g) => g.length > 1)
    .slice(0, AMBIGUOUS_CALLS_MAX)
    .map((g) => g.slice(0, AMBIGUOUS_CALLS_MAX));
  if (positions.length === 0) return null;
  const what = positions.map((g) => `calls ${list(g)}`).join('; ');
  return {
    calls: calls.length,
    positions,
    reason: `ambiguous_tool_batch: the model's answer gave more than one of its ${calls.length} tool calls the same call ID (${what}), so their results could not be told apart; none of its tool calls ran and nothing was published`,
  };
}
