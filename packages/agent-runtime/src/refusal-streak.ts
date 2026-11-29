/**
 * ADR-0137: a coding agent that repeats a deterministic workspace refusal.
 *
 * The platform records each structured, deterministic workspace refusal (an invalid path, an
 * oversized write) with a key over the normalized operation, the arguments' digest, the refusal
 * code and the run's committed workspace state. A complete tool batch made only of refusals has
 * a signature (its distinct keys); any other batch (a success, an authorization refusal, a test
 * run, a final answer) resets the streak. The same signature twice in a row earns one explicit
 * correction; a third time in a row ends the run. Pure and deterministic: it runs inside the
 * Temporal workflow.
 */

/** One deterministic workspace refusal as the platform recorded it. */
export interface ToolRefusal {
  /** Digest of operation, arguments digest, refusal code, message digest and workspace state. */
  key: string;
  tool: string;
  code: string;
  /** The refusal message (for the run's failure reason; untrusted when a pool produced it). */
  message: string;
}

export interface RefusalStreak {
  signature: string | null;
  count: number;
  /** The failure event sequence numbers of every refused call in the streak, oldest first. */
  seqs: number[];
  refusal: ToolRefusal | null;
}

export const NO_REFUSAL_STREAK: RefusalStreak = {
  signature: null,
  count: 0,
  seqs: [],
  refusal: null,
};

/** The batch count at which the run is corrected once, and the one at which it ends. */
export const REFUSAL_CORRECTION_AT = 2;
export const REFUSAL_STOP_AT = 3;

/**
 * The streak after one complete batch: one entry per call, in order (`null`: not a structured
 * refusal), each with its failure event's sequence number.
 */
export function nextRefusalStreak(
  prev: RefusalStreak,
  batch: readonly ({ refusal: ToolRefusal; seq: number } | null)[],
): RefusalStreak {
  if (batch.length === 0 || batch.some((b) => b === null)) return NO_REFUSAL_STREAK;
  const entries = batch as readonly { refusal: ToolRefusal; seq: number }[];
  const signature = [...new Set(entries.map((e) => e.refusal.key))].sort().join('|');
  const seqs = entries.map((e) => e.seq);
  const refusal = entries[0]?.refusal ?? null;
  if (signature === prev.signature)
    return { signature, count: prev.count + 1, seqs: [...prev.seqs, ...seqs], refusal };
  return { signature, count: 1, seqs, refusal };
}

/** The one correction (platform text; the refusal itself is in the tool results above). */
export function refusalCorrection(s: RefusalStreak): string {
  const r = s.refusal;
  const tool = r ? r.tool : 'tool';
  const code = r ? r.code : 'refused';
  return `[Platform note] Your last ${s.count} turns made the same ${tool} call with the same arguments, and it was refused the same way each time (${code}) while the working copy stayed unchanged. Repeating it cannot succeed. Read the refusal in the tool result above, then change the call (for example a different path or smaller content) or continue without it. If your next turn repeats only this refused call, the run ends.`;
}

/** The run's failure reason when the streak reaches the cutoff. */
export function refusalStopReason(s: RefusalStreak): string {
  const r = s.refusal;
  const at = s.seqs.map((x) => `#${x}`).join(', ');
  return `repeated_tool_refusal: the agent repeated the same refused ${r?.tool ?? 'tool'} call after one correction (${r?.code ?? 'refused'}: ${(r?.message ?? '').slice(0, 300)}); refused at events ${at}. Nothing was published.`;
}
