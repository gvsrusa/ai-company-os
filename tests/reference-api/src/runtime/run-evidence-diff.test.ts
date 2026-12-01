import { describe, expect, it } from 'vitest';
import { lineDiff, type LineDiff } from './run-evidence-diff.js';

const L = { maxLines: 400, maxChars: 500 };

/** Applies a diff's hunks to `before`; only valid for an untruncated diff of full hunks. */
function ops(d: LineDiff) {
  return d.hunks.flatMap((h) =>
    h.lines.map((l) => `${l.op === 'add' ? '+' : l.op === 'remove' ? '-' : ' '}${l.text}`),
  );
}

describe('lineDiff (ADR-0157)', () => {
  it('reports no change for identical text', () => {
    expect(lineDiff('a\nb\n', 'a\nb\n', L)).toEqual({
      added: 0,
      removed: 0,
      hunks: [],
      truncated: false,
      minimal: true,
    });
  });

  it('finds a minimal edit with context and line numbers', () => {
    const before = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'].join('\n') + '\n';
    const after = ['1', '2', '3', '4', 'five', '6', '7', '8', '9', '10', '11'].join('\n') + '\n';
    const d = lineDiff(before, after, L);
    expect(d).toMatchObject({ added: 2, removed: 1, truncated: false, minimal: true });
    expect(ops(d)).toEqual([' 2', ' 3', ' 4', '-5', '+five', ' 6', ' 7', ' 8', ' 9', ' 10', '+11']);
    const h = d.hunks[0]!;
    expect(h).toMatchObject({ oldStart: 2, newStart: 2, oldLines: 9, newLines: 10 });
    expect(h.lines.find((l) => l.op === 'add')).toMatchObject({ newLine: 5, oldLine: null });
  });

  it('splits distant changes into separate hunks', () => {
    const a = Array.from({ length: 40 }, (_, i) => `l${i}`);
    const b = [...a];
    b[2] = 'x';
    b[35] = 'y';
    const d = lineDiff(a.join('\n'), b.join('\n'), L);
    expect(d.hunks).toHaveLength(2);
    expect(d.added).toBe(2);
    expect(d.removed).toBe(2);
  });

  it('treats a missing final newline as a change of that line', () => {
    const d = lineDiff('a\nb', 'a\nb\n', L);
    expect(ops(d)).toEqual([' a', '-b', '+b']);
    expect(d.hunks[0]!.lines[1]).toMatchObject({ op: 'remove', noNewline: true });
    expect(d.hunks[0]!.lines[2]).toMatchObject({ op: 'add', noNewline: false });
  });

  it('handles empty sides', () => {
    expect(ops(lineDiff('', 'x\n', L))).toEqual(['+x']);
    expect(ops(lineDiff('x\n', '', L))).toEqual(['-x']);
  });

  it('bounds output lines and clips long lines, keeping exact counts', () => {
    const many = Array.from({ length: 1000 }, (_, i) => `n${i}`).join('\n');
    const d = lineDiff('', many, { maxLines: 10, maxChars: 500 });
    expect(d.truncated).toBe(true);
    expect(d.added).toBe(1000);
    expect(d.hunks.flatMap((h) => h.lines)).toHaveLength(10);
    const long = lineDiff('', `${'é'.repeat(600)}\n`, { maxLines: 10, maxChars: 500 });
    expect(long.hunks[0]!.lines[0]).toMatchObject({ clipped: true });
    expect([...long.hunks[0]!.lines[0]!.text]).toHaveLength(500);
  });

  it('gives up alignment past the work bound and shows the region removed then added', () => {
    const a = Array.from({ length: 300 }, (_, i) => `a${i}`).join('\n');
    const b = Array.from({ length: 300 }, (_, i) => `b${i}`).join('\n');
    const d = lineDiff(a, b, { maxLines: 2000, maxChars: 500, maxWork: 100 });
    expect(d.minimal).toBe(false);
    expect(d.added).toBe(300);
    expect(d.removed).toBe(300);
    const o = ops(d);
    expect(o.slice(0, 300).every((x) => x.startsWith('-'))).toBe(true);
    expect(o.slice(300).every((x) => x.startsWith('+'))).toBe(true);
  });

  it('returns untrusted text verbatim as data', () => {
    const d = lineDiff('<p>a</p>\n', '<script>alert(1)</script>\n', L);
    expect(ops(d)).toEqual(['-<p>a</p>', '+<script>alert(1)</script>']);
  });

  it('agrees with a brute-force edit distance on random inputs', () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let t = 0; t < 200; t++) {
      const a = Array.from({ length: Math.floor(rnd() * 12) }, () => 'abc'[Math.floor(rnd() * 3)]);
      const b = Array.from({ length: Math.floor(rnd() * 12) }, () => 'abc'[Math.floor(rnd() * 3)]);
      const d = lineDiff(a.join('\n'), b.join('\n'), { ...L, context: 1000 });
      // LCS length by DP.
      const dp = Array.from({ length: a.length + 1 }, () =>
        new Array<number>(b.length + 1).fill(0),
      );
      for (let i = 1; i <= a.length; i++)
        for (let j = 1; j <= b.length; j++)
          dp[i]![j] =
            a[i - 1] === b[j - 1]
              ? dp[i - 1]![j - 1]! + 1
              : Math.max(dp[i - 1]![j]!, dp[i]![j - 1]!);
      // Terminators make the last line differ when only one side ends there; compare by
      // rebuilding both sides from the diff instead of asserting the count only.
      const lines = d.hunks.flatMap((h) => h.lines);
      const rebuilt = (side: 'old' | 'new') =>
        lines
          .filter((l) => (side === 'old' ? l.op !== 'add' : l.op !== 'remove'))
          .map((l) => l.text);
      if (!lines.length) {
        expect(a).toEqual(b);
        continue;
      }
      expect(rebuilt('old')).toEqual(a);
      expect(rebuilt('new')).toEqual(b);
      expect(d.added + d.removed).toBeLessThanOrEqual(
        a.length + b.length - 2 * dp[a.length]![b.length]! + 2,
      );
    }
  });
});
