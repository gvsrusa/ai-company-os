/**
 * ADR-0169: a coding agent that keeps reading the same unchanged workspace page.
 *
 * The platform keys each successful `workspace_read` over the canonical path, the requested
 * window (cursor and page size), the returned revision and the returned page (its byte range,
 * the file's size and the digest of the page's content). A complete tool batch made only of such
 * reads has a signature (its keys, in order); any other batch (another tool, a refusal, a write,
 * a test run, a final answer) resets the streak, and so does a different page or revision. The
 * same signature twice in a row earns one explicit correction naming the path and the available
 * continuation; a third time in a row ends the run. Pure and deterministic: it runs inside the
 * Temporal workflow. Only event references are kept, never file contents.
 */

/** One successful workspace read as the platform recorded it. */
export interface WorkspaceRead {
  /** Digest of canonical path, requested window, returned revision and page identity. */
  key: string;
  /** The canonical path read. */
  path: string;
  /** Byte range of the returned page (a whole-file read: the whole file). */
  start: number;
  end: number;
  /** The page's continuation; null when the page reaches the end of the file. */
  nextCursor: string | null;
}

export interface ReadStreak {
  signature: string | null;
  count: number;
  /** The success event sequence numbers of every read in the streak, oldest first. */
  seqs: number[];
  /** The batch's reads (the latest batch; every batch of a streak holds the same reads). */
  reads: WorkspaceRead[];
}

export const NO_READ_STREAK: ReadStreak = { signature: null, count: 0, seqs: [], reads: [] };

/** The batch count at which the run is corrected once, and the one at which it ends. */
export const READ_CORRECTION_AT = 2;
export const READ_STOP_AT = 3;

/**
 * The streak after one complete batch: one entry per call, in order (`null`: anything but a
 * successful workspace read), each with its success event's sequence number.
 */
export function nextReadStreak(
  prev: ReadStreak,
  batch: readonly ({ read: WorkspaceRead; seq: number } | null)[],
): ReadStreak {
  if (batch.length === 0 || batch.some((b) => b === null)) return NO_READ_STREAK;
  const entries = batch as readonly { read: WorkspaceRead; seq: number }[];
  const signature = entries.map((e) => e.read.key).join('|');
  const seqs = entries.map((e) => e.seq);
  const reads = entries.map((e) => e.read);
  if (signature === prev.signature)
    return { signature, count: prev.count + 1, seqs: [...prev.seqs, ...seqs], reads };
  return { signature, count: 1, seqs, reads };
}

const others = (s: ReadStreak) =>
  s.reads.length > 1
    ? ` (and ${s.reads.length - 1} other read${s.reads.length === 2 ? '' : 's'} in the same turn)`
    : '';

/** What the model can do instead (platform text: the cursor is the platform's own). */
function continuation(r: WorkspaceRead): string {
  return r.nextCursor
    ? `The next page continues with cursor ${r.nextCursor} (call workspace_read with the same path and that cursor).`
    : 'This page reaches the end of the file, so there is nothing further to read in it.';
}

/** The one correction (platform text; the page itself is in the tool results above). */
export function readCorrection(s: ReadStreak): string {
  const r = s.reads[0];
  const path = r ? r.path : 'the same file';
  const range = r ? ` bytes ${r.start}-${r.end}` : '';
  return `[Platform note] Your last ${s.count} turns read the same unchanged page of ${path}${range}${others(s)} and got the same content each time; reading it again returns the same content. ${r ? continuation(r) : ''} Use what the page says: change a file, run the tests, read something else or give your final answer. If your next turn repeats only these reads, the run ends.`;
}

/** The run's failure reason when the streak reaches the cutoff. */
export function readStopReason(s: ReadStreak): string {
  const r = s.reads[0];
  const at = s.seqs.map((x) => `#${x}`).join(', ');
  return `repeated_workspace_read: the agent repeated the same workspace_read of ${r?.path ?? 'a file'}${r ? ` (bytes ${r.start}-${r.end})` : ''}${others(s)} after one correction while the file stayed unchanged; read at events ${at}.`;
}
