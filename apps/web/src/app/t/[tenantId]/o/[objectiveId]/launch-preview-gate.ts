/**
 * ADR-0139: which launch-row preview response may be shown. A row asks again whenever its
 * employee or repository changes; only the latest request counts, and its answer must describe
 * the task version and employee that were asked about. So a slow response for an earlier
 * selection (even one equal to the current selection, asked before it) never replaces a newer
 * one, and never restores a tested-revision choice that belonged to another selection.
 */
export type PreviewKey = { version: number; agentId: string; repositoryId: string | null };
export type PreviewTicket = { seq: number; key: PreviewKey };

export const sameKey = (a: PreviewKey, b: PreviewKey) =>
  a.version === b.version && a.agentId === b.agentId && a.repositoryId === b.repositoryId;

export class PreviewGate {
  private seq = 0;
  private latest: PreviewTicket | null = null;

  /** A new request for `key`; every earlier ticket is void from now on. */
  begin(key: PreviewKey): PreviewTicket {
    this.seq += 1;
    this.latest = { seq: this.seq, key };
    return this.latest;
  }

  /** Whether the ticket is still the latest request (its answer may be shown at all). */
  current(t: PreviewTicket): boolean {
    return this.latest?.seq === t.seq;
  }

  /** Whether an answer describes what the ticket asked about (task version and employee). */
  static matches(t: PreviewTicket, r: { taskVersion: number; agentId: string }): boolean {
    return r.taskVersion === t.key.version && r.agentId === t.key.agentId;
  }
}
