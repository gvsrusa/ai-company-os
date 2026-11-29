/**
 * ADR-0120: the body of the knowledge summary written when a task is accepted with evidence,
 * budgeted in UTF-8 bytes so it always fits the knowledge body limit (`octet_length(body) <=
 * 51200`, migration 0011) and the accepted work stays searchable.
 *
 * Each cited record gets one short reference (`E1`, `E2`, …), listed once under "Cited by the
 * reviewer" and reused beside every criterion it supports, instead of repeating its description
 * per criterion. Linked records the reviewer did not cite are listed apart, never referenced
 * beside a criterion. The receipt link, every criterion's assessment and the exact counts of what
 * was left out are always kept; when the body would not fit, descriptive text (description,
 * criterion wording, reason, URIs) is shortened first, and only then is detail dropped (uncited
 * records, then cited records' URIs and digests). Every underlying evidence link is kept by the
 * caller regardless of what is listed here.
 */

/** The knowledge body limit, in UTF-8 bytes (knowledge_items.body CHECK, migration 0011). */
export const KNOWLEDGE_BODY_MAX_BYTES = 51_200;
/** Evidence records listed in a summary at most; every record is still linked. */
export const MAX_LISTED_EVIDENCE = 50;

export interface SummaryEvidence {
  id: string;
  evidence_type: string;
  origin: string;
  artifact_uri: string | null;
  content_sha256: string | null;
  observed_at: Date;
}

/** One recorded criterion assessment (ADR-0105) with the evidence it names. */
export interface Assessed {
  assessment: 'supported' | 'unassessed';
  evidenceIds: string[];
}

export interface AcceptanceSummaryInput {
  title: string;
  acceptedAt: Date;
  reason: string;
  /** Where the decision can be read in full (the task page at its receipt). */
  decisionLink: string;
  /** The receipt's transition and task version; null when the acceptance wrote no receipt. */
  receipt: { transitionId: string; taskVersion: number } | null;
  description: string | null;
  criteria: readonly string[];
  criteriaVersion: number;
  /** Per-criterion assessments by position; null when none was recorded. */
  assessed: ReadonlyMap<number, Assessed> | null;
  /** Every evidence record linked to the task, in listing order. */
  evidence: readonly SummaryEvidence[];
  /** The evidence the reviewer cited on acceptance (ADR-0073). */
  cited: ReadonlySet<string>;
  /**
   * ADR-0124: set when the summary is rebuilt after a recorded ingestion failure, from the
   * acceptance's immutable records; `omitted` names, in words, what could not be reconstructed.
   */
  rebuilt?: { failureId: string; rebuiltAt: Date; omitted: readonly string[] } | null;
}

/** How much of the descriptive text and detail one rendering keeps. */
interface Fit {
  title: number;
  reason: number;
  description: number;
  criterion: number;
  uri: number;
  /** Uncited records listed (the rest are counted). */
  uncited: number;
  /** `full`: type, origin, URI, digest, time and id; `brief`: type, origin, id; `ref`: id only. */
  cited: 'full' | 'brief' | 'ref';
}

export const utf8Bytes = (s: string) => Buffer.byteLength(s, 'utf8');

/** Cuts `s` to at most `n` code points (never inside a surrogate pair), marking the cut. */
export function shorten(s: string, n: number): string {
  if (!Number.isFinite(n) || s.length <= n) return s;
  const cps = Array.from(s);
  return cps.length > n ? `${cps.slice(0, Math.max(0, n - 1)).join('')}…` : s;
}

const ALL = Number.POSITIVE_INFINITY;
/** Descriptive text is shortened in these steps before any detail is dropped. */
type Text = Omit<Fit, 'uncited' | 'cited'>;
const TEXT_STEPS: readonly Text[] = [
  { title: ALL, reason: ALL, description: ALL, criterion: ALL, uri: ALL },
  { title: ALL, reason: 1000, description: 2000, criterion: 500, uri: 300 },
  { title: 200, reason: 500, description: 500, criterion: 200, uri: 120 },
  { title: 120, reason: 300, description: 200, criterion: 100, uri: 80 },
];
/** The shortest text, used once uncited records and then cited detail are dropped. */
const SHORTEST: Text = { title: 80, reason: 120, description: 80, criterion: 40, uri: 40 };

function render(x: AcceptanceSummaryInput, fit: Fit, maxBytes: number): string {
  const citedRows = x.evidence.filter((e) => x.cited.has(e.id));
  const uncited = x.evidence.filter((e) => !x.cited.has(e.id));
  const ref = new Map(citedRows.map((e, i) => [e.id, `E${i + 1}`]));
  const listedCited = citedRows.slice(0, MAX_LISTED_EVIDENCE);
  const uncitedRoom = Math.max(0, MAX_LISTED_EVIDENCE - listedCited.length);
  const listedUncited = uncited.slice(0, Math.min(uncitedRoom, fit.uncited));
  const notListed = x.evidence.length - listedCited.length - listedUncited.length;
  let shortened = false;
  const cut = (s: string, n: number) => {
    const out = shorten(s, n);
    if (out !== s) shortened = true;
    return out;
  };
  const describe = (e: SummaryEvidence, style: Fit['cited']) =>
    style === 'ref'
      ? `[evidence ${e.id}]`
      : style === 'brief'
        ? `${e.evidence_type} from ${e.origin} [evidence ${e.id}]`
        : `${e.evidence_type} from ${e.origin}${e.artifact_uri ? ` (${cut(e.artifact_uri, fit.uri)})` : ''}${e.content_sha256 ? ` ${e.content_sha256}` : ''}, observed ${e.observed_at.toISOString()} [evidence ${e.id}]`;

  const criteria = (): string[] => {
    if (x.criteria.length === 0) return [];
    if (!x.assessed)
      return [
        '',
        `Acceptance criteria (version ${x.criteriaVersion}; no per-criterion assessment was recorded, so the cited evidence below supports the acceptance as a whole, not a named criterion):`,
        ...x.criteria.map((c) => `- ${cut(c, fit.criterion)}`),
      ];
    const assessed = x.assessed;
    const all = x.criteria.map((_, i) => assessed.get(i));
    const supported = all.filter((a) => a?.assessment === 'supported').length;
    const unassessed = all.filter((a) => a?.assessment === 'unassessed').length;
    const missing = all.filter((a) => !a).length;
    return [
      '',
      `Acceptance criteria (version ${x.criteriaVersion}; ${supported} supported by cited evidence, ${unassessed} explicitly unassessed${missing ? `, ${missing} with no assessment recorded` : ''}):`,
      ...x.criteria.flatMap((c, i) => {
        const a = assessed.get(i);
        const head = `${i + 1}. ${cut(c, fit.criterion)}`;
        if (!a) return [head, '   No assessment recorded for this criterion.'];
        if (a.assessment === 'unassessed')
          return [head, '   Unassessed: the reviewer recorded that they did not assess it.'];
        const refs = a.evidenceIds.map((id) => ref.get(id) ?? `[evidence ${id}]`);
        return [head, `   Supported by cited evidence: ${refs.join(', ')}`];
      }),
    ];
  };

  const body = [
    `Task "${cut(x.title, fit.title)}" was accepted on ${x.acceptedAt.toISOString()}.`,
    `Acceptance reason: ${cut(x.reason, fit.reason)}`,
    x.receipt
      ? `Decision: acceptance ${x.receipt.transitionId} of version ${x.receipt.taskVersion}, receipt at ${x.decisionLink}`
      : `Decision: ${x.decisionLink}`,
    ...(x.rebuilt
      ? [
          `Rebuilt on ${x.rebuilt.rebuiltAt.toISOString()} from the acceptance's recorded receipt, assessments and citations, after ingestion failure ${x.rebuilt.failureId}.`,
          ...x.rebuilt.omitted.map((o) => `Not included: ${o}`),
        ]
      : []),
    ...(x.description ? ['', 'Description:', cut(x.description, fit.description)] : []),
    ...criteria(),
    '',
    x.cited.size
      ? `Evidence (${x.evidence.length}; the reviewer cited ${x.cited.size}):`
      : `Evidence (${x.evidence.length}; the reviewer cited none):`,
    ...(listedCited.length
      ? [
          'Cited by the reviewer:',
          ...listedCited.map((e) => `- [cited] ${describe(e, fit.cited)} (${ref.get(e.id)})`),
        ]
      : []),
    ...(listedUncited.length
      ? [
          ...(listedCited.length ? [''] : []),
          'Linked to the task, not cited by the reviewer:',
          ...listedUncited.map((e) => `- ${describe(e, 'full')}`),
        ]
      : []),
    ...(notListed > 0 ? [`- …and ${notListed} more linked evidence records`] : []),
  ];
  const omitted: string[] = [];
  if (shortened) omitted.push('text marked … was shortened');
  if (fit.cited !== 'full' && listedCited.length)
    omitted.push(
      fit.cited === 'brief'
        ? `URIs, digests and times of ${listedCited.length} cited records were left out`
        : `descriptions of ${listedCited.length} cited records were left out`,
    );
  const droppedUncited = Math.min(uncited.length, uncitedRoom) - listedUncited.length;
  if (droppedUncited > 0) omitted.push(`${droppedUncited} uncited records were not listed`);
  if (omitted.length)
    body.push(
      '',
      `To fit the ${maxBytes}-byte knowledge limit, ${omitted.join('; ')}. Full detail: ${x.decisionLink}`,
    );
  return body.join('\n');
}

/**
 * The summary body, the fullest rendering that fits `maxBytes` UTF-8 bytes: descriptive text is
 * shortened step by step first, then uncited records are dropped (largest count that fits), then
 * cited records lose their URIs and digests, then their descriptions. Returns the most compact
 * rendering when nothing fits, so the insert fails and the ingestion failure path applies.
 */
export function acceptanceSummaryBody(
  x: AcceptanceSummaryInput,
  maxBytes = KNOWLEDGE_BODY_MAX_BYTES,
): string {
  const fits = (s: string) => utf8Bytes(s) <= maxBytes;
  const uncitedAll = x.evidence.length;
  for (const text of [...TEXT_STEPS, SHORTEST]) {
    const s = render(x, { ...text, uncited: uncitedAll, cited: 'full' }, maxBytes);
    if (fits(s)) return s;
  }
  const text = SHORTEST;
  // Largest number of uncited records that still fits (monotone in the count).
  let lo = 0;
  let hi = Math.min(uncitedAll, MAX_LISTED_EVIDENCE);
  if (fits(render(x, { ...text, uncited: 0, cited: 'full' }, maxBytes))) {
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (fits(render(x, { ...text, uncited: mid, cited: 'full' }, maxBytes))) lo = mid;
      else hi = mid - 1;
    }
    return render(x, { ...text, uncited: lo, cited: 'full' }, maxBytes);
  }
  for (const cited of ['brief', 'ref'] as const) {
    const s = render(x, { ...text, uncited: 0, cited }, maxBytes);
    if (fits(s)) return s;
  }
  return render(x, { ...text, uncited: 0, cited: 'ref' }, maxBytes);
}
