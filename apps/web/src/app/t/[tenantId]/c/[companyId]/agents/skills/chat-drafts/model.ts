/**
 * Cowork 06c: pure helpers for skill drafts made from conversation history — the drafts' links,
 * redaction ranges (UTF-16 indices, as a textarea reports them) and a bounded line diff between
 * the installed and the proposed text of one file.
 */

export type Range = { start: number; end: number };

export const chatDraftsHref = (tenantId: string, companyId: string) =>
  `/t/${tenantId}/c/${companyId}/agents/skills/chat-drafts`;

export const chatDraftHref = (
  tenantId: string,
  companyId: string,
  draftId: string,
  file?: string,
) =>
  `${chatDraftsHref(tenantId, companyId)}/${encodeURIComponent(draftId)}${
    file ? `?file=${encodeURIComponent(file)}` : ''
  }`;

/** Adds a range to sorted, non-overlapping ranges, merging any it touches. */
export function addRange(ranges: Range[], r: Range): Range[] {
  if (r.end <= r.start) return ranges;
  const out: Range[] = [];
  let cur = { ...r };
  for (const x of ranges) {
    if (x.end < cur.start || x.start > cur.end) out.push(x);
    else cur = { start: Math.min(x.start, cur.start), end: Math.max(x.end, cur.end) };
  }
  out.push(cur);
  return out.sort((a, b) => a.start - b.start);
}

/** The text with each range replaced, exactly as the API redacts it. */
export function redacted(text: string, ranges: Range[]): string {
  let out = '';
  let at = 0;
  for (const r of ranges) {
    out += text.slice(at, r.start) + '[redacted]';
    at = r.end;
  }
  return out + text.slice(at);
}

/** Required tools typed one per line or comma-separated. */
export const parseTools = (s: string) =>
  [
    ...new Set(
      s
        .split(/[\n,]/)
        .map((t) => t.trim())
        .filter(Boolean),
    ),
  ] as string[];

export type DiffLine = {
  op: 'add' | 'remove' | 'context';
  oldLine: number | null;
  newLine: number | null;
  text: string;
};

/** Above this many lines on either side the diff shows the whole old text removed, then new. */
export const DIFF_LINES_MAX = 2000;

/**
 * A line diff (longest common subsequence) of `a` to `b`. `minimal` is false when either side is
 * too long to align, in which case every old line is removed and every new line added.
 */
export function lineDiff(a: string, b: string): { lines: DiffLine[]; minimal: boolean } {
  const x = a === '' ? [] : a.split('\n');
  const y = b === '' ? [] : b.split('\n');
  if (x.length > DIFF_LINES_MAX || y.length > DIFF_LINES_MAX) {
    return {
      minimal: false,
      lines: [
        ...x.map((text, i) => ({ op: 'remove' as const, oldLine: i + 1, newLine: null, text })),
        ...y.map((text, i) => ({ op: 'add' as const, oldLine: null, newLine: i + 1, text })),
      ],
    };
  }
  const n = x.length;
  const m = y.length;
  // lcs[i * w + j]: the longest common subsequence of x[i..] and y[j..].
  const w = m + 1;
  const lcs = new Uint16Array((n + 1) * w);
  const at = (i: number, j: number) => lcs[i * w + j] ?? 0;
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      lcs[i * w + j] = x[i] === y[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && x[i] === y[j]) {
      lines.push({ op: 'context', oldLine: i + 1, newLine: j + 1, text: x[i] ?? '' });
      i++;
      j++;
    } else if (i < n && (j >= m || at(i + 1, j) >= at(i, j + 1))) {
      lines.push({ op: 'remove', oldLine: i + 1, newLine: null, text: x[i] ?? '' });
      i++;
    } else {
      lines.push({ op: 'add', oldLine: null, newLine: j + 1, text: y[j] ?? '' });
      j++;
    }
  }
  return { lines, minimal: true };
}

export const CHANGE_LABEL = {
  added: 'Added',
  changed: 'Changed',
  removed: 'Removed',
  unchanged: 'Unchanged',
} as const;

/** One plain sentence for a draft's problem codes. */
export function draftProblem(code: string, fallback: string): string {
  if (code === 'skill_digest_mismatch')
    return 'The draft changed since this page was opened. Nothing was submitted. Review the current files, then submit again.';
  if (code === 'precondition_failed')
    return 'This draft or the installed version changed since you opened it. Nothing was saved. Reload to see what is current; your text is kept below.';
  return fallback;
}
