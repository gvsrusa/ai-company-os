import { describe, expect, it } from 'vitest';
import {
  NO_READ_STREAK,
  nextReadStreak,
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
