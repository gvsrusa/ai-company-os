import { describe, expect, it } from 'vitest';
import {
  NO_READ_CYCLE,
  NO_READ_STREAK,
  nextReadCycle,
  nextReadStreak,
  READ_CYCLE_CORRECTION_AT,
  READ_CYCLE_STOP_AT,
  readCycleCorrection,
  readCyclePath,
  readCycleStopReason,
  READ_CORRECTION_AT,
  READ_STOP_AT,
  readCorrection,
  readStopReason,
  type WorkspaceRead,
} from './read-streak.js';

const page = (key: string, over: Partial<WorkspaceRead> = {}): WorkspaceRead => ({
  key,
  path: 'src/big.txt',
  start: 0,
  end: 64,
  nextCursor: 'wr1:abc',
  ...over,
});

describe('nextReadStreak (ADR-0169)', () => {
  it('counts the same read-only batch in a row: one correction, then the cutoff', () => {
    let s = NO_READ_STREAK;
    s = nextReadStreak(s, [{ read: page('k'), seq: 10 }]);
    expect(s.count).toBe(1);
    s = nextReadStreak(s, [{ read: page('k'), seq: 20 }]);
    expect(s.count).toBe(READ_CORRECTION_AT);
    expect(readCorrection(s)).toBe(
      '[Platform note] Your last 2 turns read the same unchanged page of src/big.txt bytes 0-64 and got the same content each time; reading it again returns the same content. The next page continues with cursor wr1:abc (call workspace_read with the same path and that cursor). Use what the page says: change a file, run the tests, read something else or give your final answer. If your next turn repeats only these reads, the run ends.',
    );
    s = nextReadStreak(s, [{ read: page('k'), seq: 30 }]);
    expect(s.count).toBe(READ_STOP_AT);
    expect(s.seqs).toEqual([10, 20, 30]);
    expect(readStopReason(s)).toBe(
      'repeated_workspace_read: the agent repeated the same workspace_read of src/big.txt (bytes 0-64) after one correction while the file stayed unchanged; read at events #10, #20, #30.',
    );
  });

  it('a final page names the end of the file; several reads are counted', () => {
    let s = NO_READ_STREAK;
    const batch = (seq: number) => [
      { read: page('a', { nextCursor: null, start: 64, end: 90 }), seq },
      { read: page('b', { path: 'README.md' }), seq: seq + 3 },
    ];
    s = nextReadStreak(s, batch(1));
    s = nextReadStreak(s, batch(11));
    expect(readCorrection(s)).toMatch(
      /page of src\/big\.txt bytes 64-90 \(and 1 other read in the same turn\).*reaches the end of the file/,
    );
    s = nextReadStreak(s, batch(21));
    expect(s.seqs).toEqual([1, 4, 11, 14, 21, 24]);
  });

  it('a different page, revision, order, an empty batch or any other call resets it', () => {
    let s = nextReadStreak(NO_READ_STREAK, [{ read: page('k'), seq: 1 }]);
    s = nextReadStreak(s, [{ read: page('k2'), seq: 2 }]);
    expect(s.count).toBe(1);
    s = nextReadStreak(s, [{ read: page('k2'), seq: 3 }, null]);
    expect(s).toEqual(NO_READ_STREAK);
    s = nextReadStreak(nextReadStreak(s, [{ read: page('k'), seq: 4 }]), []);
    expect(s).toEqual(NO_READ_STREAK);
    const ab = [
      { read: page('a'), seq: 5 },
      { read: page('b'), seq: 6 },
    ];
    s = nextReadStreak(NO_READ_STREAK, ab);
    s = nextReadStreak(s, [...ab].reverse());
    expect(s.count).toBe(1);
  });
});

describe('nextReadCycle (ADR-0177)', () => {
  const a = page('a');
  const b = page('b', { start: 64, end: 128, nextCursor: 'wr1:def' });
  const step = (c: typeof NO_READ_CYCLE, r: ReturnType<typeof page>, seq: number) =>
    nextReadCycle(c, [{ read: r, seq }]);
  const run = (pages: ReturnType<typeof page>[], from = NO_READ_CYCLE) =>
    pages.reduce((c, r, i) => step(c, r, (i + 1) * 10), from);

  it('A B A B earns one correction naming both pages; A B again ends it, citing every read', () => {
    let c = run([a, b, a]);
    expect(c.window).toHaveLength(3);
    c = step(c, b, 40);
    expect(c.window).toHaveLength(READ_CYCLE_CORRECTION_AT);
    expect(readCycleCorrection(c)).toBe(
      '[Platform note] Your last 4 turns alternated between the same two unchanged pages, src/big.txt bytes 0-64 and src/big.txt bytes 64-128, and got the same content each time; reading them again returns the same content. After src/big.txt bytes 0-64, the next page continues with cursor wr1:abc (call workspace_read with the same path and that cursor). After src/big.txt bytes 64-128, the next page continues with cursor wr1:def (call workspace_read with the same path and that cursor). Use what the pages say: change a file, run the tests, read something else or give your final answer. If your next two turns read these two pages again, the run ends.',
    );
    c = step(c, a, 50);
    expect(c.window).toHaveLength(5);
    c = step(c, b, 60);
    expect(c.window).toHaveLength(READ_CYCLE_STOP_AT);
    expect(readCycleStopReason(c)).toBe(
      'repeated_workspace_read: the agent kept alternating between the same workspace_read of src/big.txt bytes 0-64 and src/big.txt bytes 64-128 after one correction while the files stayed unchanged; read at events #10, #20, #30, #40, #50, #60.',
    );
    expect(readCyclePath(c)).toBe('src/big.txt');
  });

  it('names two files, an end of file and the other reads of a batch', () => {
    const end = page('e', { path: 'README.md', start: 0, end: 12, nextCursor: null });
    const two = (seq: number) => [
      { read: a, seq },
      { read: page('x', { path: 'src/x.ts' }), seq: seq + 3 },
    ];
    let c = NO_READ_CYCLE;
    for (let i = 0; i < 4; i += 1)
      c = i % 2 === 0 ? nextReadCycle(c, two(i * 10)) : step(c, end, i * 10);
    expect(readCycleCorrection(c)).toContain(
      'pages, src/big.txt bytes 0-64 (with 1 other read in the same turn) and README.md bytes 0-12,',
    );
    expect(readCycleCorrection(c)).toContain('README.md bytes 0-12 reaches the end of the file.');
    expect(readCyclePath(c)).toBe('src/big.txt, src/x.ts, README.md');
    expect(c.window.flatMap((x) => x.seqs)).toEqual([0, 3, 10, 20, 23, 30]);
  });

  it('pagination, a new page, a changed revision, a repeat in a row or any other call clear it', () => {
    const p3 = page('c', { start: 128, end: 192 });
    // Pagination: every page is another page.
    expect(run([a, b, p3, page('d')]).window).toHaveLength(2);
    // A changed second page (new key): a new pair, not a completed cycle.
    expect(run([a, b, a, page('b2')]).window.map((x) => x.signature)).toEqual(['a', 'b2']);
    // A revision change of either page is a new key, so A B A B' starts again.
    expect(run([a, b, a, b, a, page('b-rev2')]).window).toHaveLength(2);
    // The same batch twice in a row is the streak's case: the cycle starts over.
    expect(run([a, b, a, a]).window).toHaveLength(1);
    // A non-read call, a refusal (null) or an empty batch in between clears it.
    let c = run([a, b, a]);
    c = nextReadCycle(c, [null]);
    expect(c).toEqual(NO_READ_CYCLE);
    expect(run([b], nextReadCycle(run([a, b, a]), [])).window).toHaveLength(1);
    c = nextReadCycle(run([a, b, a]), [{ read: b, seq: 99 }, null]);
    expect(c).toEqual(NO_READ_CYCLE);
    // Only the last READ_CYCLE_STOP_AT batches are kept.
    expect(run([a, b, a, b, a, b, a, b]).window).toHaveLength(READ_CYCLE_STOP_AT);
  });
});
