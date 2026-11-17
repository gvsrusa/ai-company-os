import type { Finding } from './diff.js';
import { own, resolveLocal, type Obj } from './json-pointer.js';

/** Most schema comparisons one diff may perform before it gives up with `unknown`. */
export const MAX_COMPARISONS = 10_000;
/** Deepest schema nesting a diff follows; beyond it the result is `unknown`, never compatible. */
export const MAX_SCHEMA_DEPTH = 32;

/**
 * Work accounting for one contract diff. Contracts are untrusted: self-referencing `$ref`s would
 * otherwise expand exponentially. Every comparison costs one step; a (mode, baseline node,
 * candidate node) pair already compared within the same operation is not compared again.
 */
export class Analysis {
  private steps = 0;
  private ids = new WeakMap<object, number>();
  private next = 0;
  private pairs = new Set<string>();
  exhausted = false;

  /** Spends one comparison; false once the budget is gone. */
  step(): boolean {
    if (this.exhausted) return false;
    if (++this.steps > MAX_COMPARISONS) {
      this.exhausted = true;
      return false;
    }
    return true;
  }

  private id(o: object): number {
    let n = this.ids.get(o);
    if (n === undefined) {
      n = ++this.next;
      this.ids.set(o, n);
    }
    return n;
  }

  /** True the first time this pair is seen in this mode (since the last `scope`). */
  firstVisit(mode: string, a: unknown, b: unknown): boolean {
    const ka = typeof a === 'object' && a !== null ? this.id(a) : String(a);
    const kb = typeof b === 'object' && b !== null ? this.id(b) : String(b);
    const key = `${mode}:${ka}:${kb}`;
    if (this.pairs.has(key)) return false;
    this.pairs.add(key);
    return true;
  }

  /**
   * Starts a new operation/message: findings are located per operation, so a schema shared by two
   * operations is compared (and reported) for each of them. The step budget is not reset.
   */
  scope(): void {
    this.pairs.clear();
  }

  /** The findings that say the analysis was cut short. */
  limits(out: Finding[]): void {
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

/**
 * Structural equality of two schema subtrees with local `$ref`s expanded on both sides (so a
 * changed reference target is a difference). Cycles are compared coinductively. Returns false
 * when the budget or depth runs out: "not proven equal" is never reported as compatible.
 */
export function sameResolved(
  docs: [Obj, Obj],
  a: unknown,
  b: unknown,
  an: Analysis,
  depth = 0,
): boolean {
  if (!an.step() || depth > MAX_SCHEMA_DEPTH) return false;
  const x = resolveLocal(docs[0], a);
  const y = resolveLocal(docs[1], b);
  if (typeof x !== 'object' || x === null || typeof y !== 'object' || y === null) return x === y;
  if (Array.isArray(x) || Array.isArray(y)) {
    if (!Array.isArray(x) || !Array.isArray(y) || x.length !== y.length) return false;
    if (!an.firstVisit('eq', x, y)) return true;
    return x.every((v, i) => sameResolved(docs, v, y[i], an, depth + 1));
  }
  if (!an.firstVisit('eq', x, y)) return true;
  const kx = Object.keys(x).sort();
  const ky = Object.keys(y).sort();
  if (kx.length !== ky.length || kx.some((k, i) => k !== ky[i])) return false;
  return kx.every((k) => sameResolved(docs, own(x as Obj, k), own(y as Obj, k), an, depth + 1));
}
