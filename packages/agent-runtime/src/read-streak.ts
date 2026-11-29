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

/**
 * ADR-0177: an agent alternating between the same two unchanged pages (`A B A B`). Each complete
 * batch of successful workspace reads has the signature above; the cycle is the run of batches
 * ending at the latest one that alternates between exactly two different signatures. Only a
 * bounded window of batches is kept (event references, never contents). Any other batch (another
 * tool, a refusal, a write, a test run, a final answer) clears it; a new page, a changed revision
 * or the same batch twice in a row (the consecutive streak's case) starts a new one.
 */
export interface ReadBatch {
  signature: string;
  reads: WorkspaceRead[];
  /** The success event sequence numbers of the batch's reads, in order. */
  seqs: number[];
}

export interface ReadCycle {
  /** The alternating batches, oldest first (at most READ_CYCLE_STOP_AT). */
  window: ReadBatch[];
}

export const NO_READ_CYCLE: ReadCycle = { window: [] };

/** `A B A B` earns one correction; completing the same cycle again (`A B A B A B`) ends it. */
export const READ_CYCLE_CORRECTION_AT = 4;
export const READ_CYCLE_STOP_AT = 6;

/** The cycle after one complete batch (entries as for `nextReadStreak`). */
export function nextReadCycle(
  prev: ReadCycle,
  batch: readonly ({ read: WorkspaceRead; seq: number } | null)[],
): ReadCycle {
  if (batch.length === 0 || batch.some((b) => b === null)) return NO_READ_CYCLE;
  const entries = batch as readonly { read: WorkspaceRead; seq: number }[];
  const b: ReadBatch = {
    signature: entries.map((e) => e.read.key).join('|'),
    reads: entries.map((e) => e.read),
    seqs: entries.map((e) => e.seq),
  };
  const w = prev.window;
  const last = w.at(-1);
  if (!last || last.signature === b.signature) return { window: [b] };
  const before = w.at(-2);
  if (before && before.signature === b.signature)
    return { window: [...w, b].slice(-READ_CYCLE_STOP_AT) };
  return { window: [last, b] };
}

const pageName = (r: WorkspaceRead) => `${r.path} bytes ${r.start}-${r.end}`;
const batchName = (b: ReadBatch | undefined) => {
  const r = b?.reads[0];
  if (!b || !r) return 'a page';
  const more = b.reads.length - 1;
  return `${pageName(r)}${more > 0 ? ` (with ${more} other read${more === 1 ? '' : 's'} in the same turn)` : ''}`;
};
/** The two alternating batches, in the order they first appeared in the window. */
const pair = (c: ReadCycle) => [c.window.at(-2), c.window.at(-1)] as const;

function pageContinuation(r: WorkspaceRead): string {
  return r.nextCursor
    ? `After ${pageName(r)}, the next page continues with cursor ${r.nextCursor} (call workspace_read with the same path and that cursor).`
    : `${pageName(r)} reaches the end of the file.`;
}

/** The one correction for a cycle (platform text; the pages are in the tool results above). */
export function readCycleCorrection(c: ReadCycle): string {
  const [a, b] = pair(c);
  const conts = [a, b]
    .map((x) => x?.reads[0])
    .filter((r): r is WorkspaceRead => r !== undefined)
    .map(pageContinuation)
    .join(' ');
  return `[Platform note] Your last ${c.window.length} turns alternated between the same two unchanged pages, ${batchName(a)} and ${batchName(b)}, and got the same content each time; reading them again returns the same content. ${conts} Use what the pages say: change a file, run the tests, read something else or give your final answer. If your next two turns read these two pages again, the run ends.`;
}

/** The run's failure reason when the cycle is completed again after the correction. */
export function readCycleStopReason(c: ReadCycle): string {
  const [a, b] = pair(c);
  const at = c.window
    .flatMap((x) => x.seqs)
    .map((x) => `#${x}`)
    .join(', ');
  return `repeated_workspace_read: the agent kept alternating between the same workspace_read of ${batchName(a)} and ${batchName(b)} after one correction while the files stayed unchanged; read at events ${at}.`;
}

/** The paths the cycle read (for the terminal record), each once, in order. */
export function readCyclePath(c: ReadCycle): string {
  return [...new Set(pair(c).flatMap((x) => x?.reads.map((r) => r.path) ?? []))].join(', ');
}
