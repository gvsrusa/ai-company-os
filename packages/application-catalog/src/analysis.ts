import { canonicalJson } from './digest.js';
import type { Finding } from './diff.js';
import { own, resolveLocal, type Obj } from './json-pointer.js';

/** Most schema comparisons one diff may perform before it gives up with `unknown`. */
export const MAX_COMPARISONS = 10_000;
/** Deepest schema nesting a diff follows; beyond it the result is `unknown`, never compatible. */
export const MAX_SCHEMA_DEPTH = 32;
/** Values in one collection (enum, required, …) that cost one comparison step. */
const VALUES_PER_STEP = 50;

const RANK: Record<Finding['severity'], number> = {
  info: 0,
  potentially_breaking: 1,
  unknown: 2,
  breaking: 3,
};

/** What a structural comparison of one (baseline, candidate) pair produced. */
export type Visit =
  | { state: 'new'; key: string }
  | { state: 'pending' }
  | { state: 'done'; worst: Finding['severity'] | null; at: string };

/**
 * Work accounting for one contract diff. Contracts are untrusted: self-referencing `$ref`s would
 * otherwise expand exponentially. Every comparison costs one step (large collections cost one step
 * per 50 values); a pair already compared is not compared again, but its outcome is.
 */
export class Analysis {
  private steps = 0;
  private ids = new WeakMap<object, number>();
  private next = 0;
  /** Structural comparisons in the current operation: pending, or their worst finding. */
  private visits = new Map<string, Visit>();
  /** Proven results of `sameResolved` (location-independent, kept for the whole diff). */
  private equal = new Map<string, boolean>();
  /** Pairs whose equality is being decided (assumed equal while in progress: coinduction). */
  private inProgress = new Set<string>();
  /** `true` results that relied on an in-progress assumption; committed with the outermost pair. */
  private provisional: string[] = [];
  exhausted = false;
  depthExceeded = false;

  /** Spends comparisons; false once the budget is gone. */
  step(cost = 1): boolean {
    if (this.exhausted) return false;
    this.steps += cost;
    if (this.steps > MAX_COMPARISONS) {
      this.exhausted = true;
      return false;
    }
    return true;
  }
  /** Spends the cost of comparing a collection of `n` values. */
  collection(n: number): boolean {
    return this.step(Math.ceil(n / VALUES_PER_STEP));
  }

  key(mode: string, a: unknown, b: unknown): string {
    const id = (o: unknown) => {
      if (typeof o !== 'object' || o === null) return `v${String(o)}`;
      let n = this.ids.get(o);
      if (n === undefined) {
        n = ++this.next;
        this.ids.set(o, n);
      }
      return String(n);
    };
    return `${mode}:${id(a)}:${id(b)}`;
  }

  /** Structural comparison bookkeeping: new (now pending), pending (a cycle), or done. */
  visit(mode: string, a: unknown, b: unknown): Visit {
    const key = this.key(mode, a, b);
    const seen = this.visits.get(key);
    if (seen) return seen;
    this.visits.set(key, { state: 'pending' });
    return { state: 'new', key };
  }
  /** Records the outcome of a structural comparison: its worst non-info finding. */
  done(key: string, findings: Finding[], at: string): void {
    let worst: Finding['severity'] | null = null;
    for (const f of findings)
      if (f.severity !== 'info' && (worst === null || RANK[f.severity] > RANK[worst]))
        worst = f.severity;
    this.visits.set(key, { state: 'done', worst, at });
  }

  /**
   * Starts a new operation/message: findings are located per operation, so a schema shared by two
   * operations is compared (and reported) for each of them. The step budget is not reset.
   */
  scope(): void {
    this.visits.clear();
  }

  /** Equality memo: a proven result, `true` while in progress (a cycle), else undefined. */
  knownEqual(key: string): boolean | undefined {
    if (this.inProgress.has(key)) return true;
    return this.equal.get(key);
  }
  beginEqual(key: string): void {
    this.inProgress.add(key);
  }
  endEqual(key: string, result: boolean): void {
    this.inProgress.delete(key);
    if (!result) {
      // "Not equal" never depends on an assumption: always sound to keep.
      this.equal.set(key, false);
      if (this.inProgress.size === 0) this.provisional = [];
    } else if (this.inProgress.size === 0) {
      // The outermost pair held, so every assumption made on the way held too.
      for (const k of this.provisional) this.equal.set(k, true);
      this.provisional = [];
      this.equal.set(key, true);
    } else this.provisional.push(key);
  }

  /** The findings that say the analysis was cut short. */
  limits(out: Finding[]): void {
    if (this.depthExceeded && !out.some((f) => f.rule === 'analysis-depth-exceeded'))
      out.push(depthExceeded('#'));
    if (this.exhausted)
      out.push({
        severity: 'unknown',
        rule: 'analysis-budget-exceeded',
        location: '#',
        message: `The contracts needed more than ${MAX_COMPARISONS} schema comparisons; the remaining changes were not analysed.`,
      });
  }
}

export const depthExceeded = (loc: string): Finding => ({
  severity: 'unknown',
  rule: 'analysis-depth-exceeded',
  location: loc,
  message: `The schema is nested deeper than ${MAX_SCHEMA_DEPTH} levels; deeper changes were not analysed.`,
});

/** A finding repeating, at another location, the outcome of a pair already compared. */
export const sameChangeAs = (v: Extract<Visit, { state: 'done' }>, loc: string): Finding | null =>
  v.worst === null
    ? null
    : {
        severity: v.worst,
        rule: 'same-change-as',
        location: loc,
        message: `The same schema change as at ${v.at} applies here.`,
      };

/**
 * Structural equality of two schema subtrees with local `$ref`s expanded on both sides (so a
 * changed reference target is a difference). Results are memoised; a pair still being decided is
 * assumed equal (cycles, coinduction). Returns false when the budget or depth runs out: "not proven
 * equal" is never reported as compatible.
 */
export function sameResolved(
  docs: [Obj, Obj],
  a: unknown,
  b: unknown,
  an: Analysis,
  depth = 0,
): boolean {
  if (!an.step()) return false;
  if (depth > MAX_SCHEMA_DEPTH) {
    an.depthExceeded = true;
    return false;
  }
  const x = resolveLocal(docs[0], a);
  const y = resolveLocal(docs[1], b);
  if (typeof x !== 'object' || x === null || typeof y !== 'object' || y === null) return x === y;
  const key = an.key('eq', x, y);
  const known = an.knownEqual(key);
  if (known !== undefined) return known;
  an.beginEqual(key);
  let result: boolean;
  if (Array.isArray(x) || Array.isArray(y)) {
    result =
      Array.isArray(x) &&
      Array.isArray(y) &&
      x.length === y.length &&
      x.every((v, i) => sameResolved(docs, v, y[i], an, depth + 1));
  } else {
    const kx = Object.keys(x).sort();
    const ky = Object.keys(y).sort();
    result =
      kx.length === ky.length &&
      kx.every((k, i) => k === ky[i]) &&
      kx.every((k) => sameResolved(docs, own(x as Obj, k), own(y as Obj, k), an, depth + 1));
  }
  an.endEqual(key, result);
  return result;
}

/** Values of `b` that are not in `a`, compared as canonical JSON through a Set (linear). */
export function valuesNotIn(a: readonly unknown[], b: readonly unknown[]): unknown[] {
  const have = new Set(a.map(canonical));
  return b.filter((v) => !have.has(canonical(v)));
}
const canonical = (v: unknown): string => {
  try {
    return canonicalJson(v);
  } catch {
    return String(v);
  }
};

/** Most findings a diff returns; the verdict is always computed from all of them first. */
export const MAX_FINDINGS = 1000;
/**
 * Keeps the most severe findings (stable within a severity) and says how many were left out. The
 * `analysis-*` limit markers (the analysis was cut short) are always kept, whatever else is cut.
 */
export function capFindings(findings: Finding[]): Finding[] {
  if (findings.length <= MAX_FINDINGS) return findings;
  const isLimit = (f: Finding) => f.rule.startsWith('analysis-');
  const indexed = findings.map((f, i) => ({ f, i }));
  const limits = indexed.filter((x) => isLimit(x.f)).slice(0, MAX_FINDINGS - 1);
  const kept = indexed
    .filter((x) => !isLimit(x.f))
    .sort((a, b) => RANK[b.f.severity] - RANK[a.f.severity] || a.i - b.i)
    .slice(0, MAX_FINDINGS - 1 - limits.length)
    .concat(limits)
    .sort((a, b) => a.i - b.i)
    .map((x) => x.f);
  kept.push({
    severity: 'info',
    rule: 'findings-truncated',
    location: '#',
    message: `${findings.length - kept.length} further findings were not listed (at most ${MAX_FINDINGS}).`,
  });
  return kept;
}
