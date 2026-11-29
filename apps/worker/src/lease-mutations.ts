/**
 * ADR-0162: the provider writes a leased job sent, by the job's own signal, so the pool client
 * can name them in its stop report without the job handler returning anything after its lease
 * ended. Entries go away with the signal.
 */
export interface TrackedMutation {
  method: string;
  acknowledged: boolean;
}

const ledger = new WeakMap<AbortSignal, TrackedMutation[]>();

/** Called by a job that records its provider writes (the list keeps changing in place). */
export function trackMutations(signal: AbortSignal, sent: TrackedMutation[]): void {
  ledger.set(signal, sent);
}

/** What the job under `signal` had sent so far, with each acknowledgement as of now (a copy). */
export function mutationsSent(signal: AbortSignal): TrackedMutation[] {
  return (ledger.get(signal) ?? []).map((m) => ({
    method: m.method,
    acknowledged: m.acknowledged,
  }));
}
