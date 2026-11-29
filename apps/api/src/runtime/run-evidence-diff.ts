/**
 * ADR-0157: a bounded line diff of two recorded file versions for the run inspector. Pure: no
 * I/O. Work is bounded (a Myers alignment that gives up past `maxWork` steps and then shows the
 * changed region as removed then added), and so is output (`maxLines` diff lines, each cut at
 * `maxChars` characters). Texts are untrusted content: returned as data, never interpreted.
 */

export interface DiffLine {
  op: 'context' | 'add' | 'remove';
  oldLine: number | null;
  newLine: number | null;
  text: string;
  clipped: boolean;
  noNewline: boolean;
}
export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}
export interface LineDiff {
  added: number;
  removed: number;
  hunks: DiffHunk[];
  truncated: boolean;
  minimal: boolean;
}
export interface DiffLimits {
  maxLines: number;
  maxChars: number;
  /** Most alignment steps before giving up on a minimal diff. */
  maxWork?: number;
  context?: number;
}

/** Lines with their terminator, so a missing final newline is a change of that line. */
function linesOf(s: string): string[] {
  if (s === '') return [];
  const out = s.split('\n').map((l) => `${l}\n`);
  const last = out.length - 1;
  // `split` yields a final '' when the text ends with '\n': drop it; otherwise the last line
  // has no terminator.
  if (s.endsWith('\n')) out.pop();
  else out[last] = (out[last] ?? '').slice(0, -1);
  return out;
}

type Op = { op: DiffLine['op']; a: number; b: number };

/**
 * The shortest edit script of a[lo..] vs b[lo..] by Myers' O(ND) algorithm, or null once more
 * than `maxWork` steps were spent.
 */
function myers(a: string[], b: string[], maxWork: number): Op[] | null {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const off = max + 1;
  let v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let work = 0;
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2));
    const next = v;
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && (next[off + k - 1] ?? 0) < (next[off + k + 1] ?? 0))
          ? (next[off + k + 1] ?? 0)
          : (next[off + k - 1] ?? 0) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
        work++;
      }
      next[off + k] = x;
      work++;
      if (work > maxWork) return null;
      if (x >= n && y >= m) return backtrack(trace, a.length, b.length, d);
    }
    v = next;
  }
  return null;
}

/** Walks the saved frontier of each step back from (n, m); trace[d] covers k ∈ [-d-1, d+1]. */
function backtrack(trace: Int32Array[], n: number, m: number, dEnd: number): Op[] {
  const ops: Op[] = [];
  let x = n;
  let y = m;
  for (let d = dEnd; d > 0; d--) {
    const t = trace[d] ?? new Int32Array(0);
    const at = (k: number) => t[k + d + 1] ?? 0;
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) ops.push({ op: 'context', a: --x, b: --y });
    if (x === prevX) ops.push({ op: 'add', a: x, b: --y });
    else ops.push({ op: 'remove', a: --x, b: y });
  }
  while (x > 0 && y > 0) ops.push({ op: 'context', a: --x, b: --y });
  return ops.reverse();
}

export function lineDiff(before: string, after: string, limits: DiffLimits): LineDiff {
  const a = linesOf(before);
  const b = linesOf(after);
  const ctx = limits.context ?? 3;
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (
    suf < a.length - pre &&
    suf < b.length - pre &&
    a[a.length - 1 - suf] === b[b.length - 1 - suf]
  )
    suf++;
  const midA = a.slice(pre, a.length - suf);
  const midB = b.slice(pre, b.length - suf);
  let mid = myers(midA, midB, limits.maxWork ?? 1_000_000);
  const minimal = mid !== null;
  mid ??= [
    ...midA.map((_, i) => ({ op: 'remove' as const, a: i, b: 0 })),
    ...midB.map((_, i) => ({ op: 'add' as const, a: midA.length, b: i })),
  ];
  const script: Op[] = [];
  for (let i = 0; i < pre; i++) script.push({ op: 'context', a: i, b: i });
  for (const o of mid) script.push({ op: o.op, a: o.a + pre, b: o.b + pre });
  for (let i = suf; i > 0; i--) script.push({ op: 'context', a: a.length - i, b: b.length - i });

  let added = 0;
  let removed = 0;
  for (const o of script) {
    if (o.op === 'add') added++;
    else if (o.op === 'remove') removed++;
  }

  // Group changes into hunks with `ctx` unchanged lines around each.
  const hunks: DiffHunk[] = [];
  let emitted = 0;
  let truncated = false;
  const changed = script.map((o, i) => (o.op === 'context' ? -1 : i)).filter((i) => i >= 0);
  let ci = 0;
  while (ci < changed.length) {
    const first = changed[ci] ?? 0;
    let last = first;
    while (ci + 1 < changed.length && (changed[ci + 1] ?? 0) - last <= 2 * ctx + 1)
      last = changed[++ci] ?? last;
    ci++;
    const from = Math.max(0, first - ctx);
    const to = Math.min(script.length - 1, last + ctx);
    const lines: DiffLine[] = [];
    for (let i = from; i <= to; i++) {
      if (emitted >= limits.maxLines) {
        truncated = true;
        break;
      }
      const o = script[i] ?? { op: 'context', a: 0, b: 0 };
      const raw = o.op === 'add' ? (b[o.b] ?? '') : (a[o.a] ?? '');
      const eol = raw.endsWith('\n');
      const text = eol ? raw.slice(0, -1) : raw;
      const chars = [...text];
      lines.push({
        op: o.op,
        oldLine: o.op === 'add' ? null : o.a + 1,
        newLine: o.op === 'remove' ? null : o.b + 1,
        text: chars.length > limits.maxChars ? chars.slice(0, limits.maxChars).join('') : text,
        clipped: chars.length > limits.maxChars,
        noNewline: !eol,
      });
      emitted++;
    }
    if (lines.length) {
      const olds = lines.filter((l) => l.oldLine !== null);
      const news = lines.filter((l) => l.newLine !== null);
      const head = script[from] ?? { a: 0, b: 0 };
      hunks.push({
        oldStart: olds.length ? (olds[0]?.oldLine ?? 0) : head.a,
        oldLines: olds.length,
        newStart: news.length ? (news[0]?.newLine ?? 0) : head.b,
        newLines: news.length,
        lines,
      });
    }
    if (truncated) break;
  }
  return { added, removed, hunks, truncated, minimal };
}
