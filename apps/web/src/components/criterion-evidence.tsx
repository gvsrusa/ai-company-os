import Link from 'next/link';
import type { z } from 'zod';
import {
  CriterionEvidence,
  CRITERION_TEXT_PREVIEW_CHARS_MAX,
  type RunEventPlace,
} from '@aicos/contracts';
import { label, when } from '@/components/chrome';
import { FocusOnHash } from '@/components/keep-in-view';
import { FileComparisonView } from '@/components/run-file-compare';
import { ArtifactDerivativePanel } from '@/components/artifact-derivative';
import { ArtifactEditor } from '@/components/artifact-editor';
import { ArtifactWorkbenchPanel } from '@/components/artifact-workbench';
import { ArtifactProductionPanel } from '@/components/artifact-production';
import { ImageProductionPanel } from '@/components/production/image/image-production-panel';
import { ConversionPanel } from '@/components/production/conversion/conversion-panel';
import { WordProductionPanel } from '@/components/production/word/word-production';
import { DeckProductionPanel } from '@/components/production/decks/deck-production-panel';
import { api } from '@/server/api';

type Projection = z.infer<typeof CriterionEvidence>;
type Disposition = Projection['preview']['disposition'];

/** One piece of evidence the reviewer may pick, labelled as on the Evidence tab. */
export interface EvidenceChoice {
  id: string;
  evidenceType: string;
  origin: string;
  observedAt: string | null;
}

/** Where the reader is opened: a proposed citation for the version under review, or a receipt. */
export type ReaderAddress =
  { kind: 'live'; taskVersion: number } | { kind: 'recorded'; transitionId: string };

/** The element the reader focuses when it opens, and the anchor of each criterion it returns to. */
export const READER_ID = 'criterion-reader';
export const criterionAnchor = (address: ReaderAddress, position: number) =>
  address.kind === 'live' ? `criterion-${position}` : `receipt-criterion-${position}`;

const choiceLabel = (e: EvidenceChoice) =>
  `${label(e.evidenceType.replace(/_/g, ' '))} from ${e.origin}${e.observedAt ? `, observed ${when(e.observedAt)}` : ''}`;

/** Why nothing is shown: one sentence per state, never a blank pane. */
const STATE_TEXT: Record<Exclude<Disposition, 'text' | 'diff' | 'png'>, [string, string]> = {
  none_recorded: [
    'None recorded.',
    'No evidence is recorded for this criterion, so there is nothing to preview against it.',
  ],
  missing_bytes: [
    'Bytes not stored.',
    'This evidence names no stored content, or its content is no longer stored, so it cannot be shown.',
  ],
  stale_selection: [
    'The task changed.',
    'The task has moved to a newer version since you opened this criterion. Reload the task to review the version as it is now.',
  ],
  digest_mismatch: [
    'Digest does not match.',
    'The stored bytes do not hash to the digest this evidence recorded, or it recorded none, so they are not shown as the reviewed bytes.',
  ],
  unsupported_format: [
    'Can’t preview this format.',
    'This page shows only plain text, a recorded file write or a valid PNG within its bounds. HTML and other active content, and links outside the platform, are never rendered or fetched.',
  ],
  access_lost: [
    'You can no longer open this.',
    'Your access to the underlying artifact or run no longer allows reading its bytes.',
  ],
};

/** Cowork 22b: verified bytes a safe view can be derived from (the others show why not above). */
const DERIVABLE = new Set<Disposition>(['text', 'diff', 'png', 'unsupported_format']);

function Fact({ term, children }: { term: string; children: React.ReactNode }) {
  return (
    <>
      <dt>{term}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </>
  );
}

/**
 * Cowork 22a (reuses ADR-0214): one criterion and one piece of evidence beside it. The bytes are
 * resolved by the API through the evidence's own source and checked against its recorded digest;
 * text and diffs render as React text (escaped), a PNG only after the API decoded it, through a
 * criterion-bound no-store route. Opening it never records acceptance.
 */
export async function CriterionEvidenceReader({
  tenantId,
  taskId,
  here,
  address,
  position,
  criterion,
  evidenceId,
  choices,
  derivativePage = 0,
  projectId,
}: {
  tenantId: string;
  taskId: string;
  /** Cowork 22d: the task's project, whose personal workbench is shown below the editor. */
  projectId?: string;
  /** The task page URL this reader is mounted in (no query). */
  here: string;
  address: ReaderAddress;
  position: number;
  criterion: string;
  evidenceId: string | null;
  /** The evidence that may be picked: admissible citations (live) or the receipt's (recorded). */
  choices: EvidenceChoice[];
  /** Cowork 22b: the page of the safe view (derivative) to show. */
  derivativePage?: number;
}) {
  const n = position + 1;
  const base = new URLSearchParams({ crit: String(position) });
  if (address.kind === 'recorded') base.set('receipt', address.transitionId);
  const pick = (id: string) => {
    const q = new URLSearchParams(base);
    q.set('ev', id);
    return `${here}?${q}#${READER_ID}`;
  };
  const back = `${here}#${criterionAnchor(address, position)}`;
  const q = new URLSearchParams({ position: String(position), criterion });
  if (address.kind === 'live') q.set('taskVersion', String(address.taskVersion));
  else q.set('transitionId', address.transitionId);
  if (evidenceId) q.set('evidenceId', evidenceId);
  const res =
    evidenceId || (address.kind === 'recorded' && choices.length === 0)
      ? await api(
          CriterionEvidence,
          `/v1/tasks/${encodeURIComponent(taskId)}/criterion-evidence?${q}`,
          { tenantId },
        )
      : null;
  const p = res?.ok ? res.data : null;
  const proposed = address.kind === 'live';
  const heading = proposed
    ? `Proposed citation for criterion ${n}`
    : `Recorded evidence for criterion ${n}`;

  return (
    <section
      id={READER_ID}
      aria-labelledby={`${READER_ID}-h`}
      className="basis-full min-w-0 border-l-2 border-accent-mark pl-4"
    >
      <FocusOnHash key={`${position}-${evidenceId ?? ''}`} id={READER_ID} />
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <h3 id={`${READER_ID}-h`} className="m-0 text-sm font-medium">
          {heading}
        </h3>
        <Link href={back} className="text-[13px]">
          Back to criterion {n}
        </Link>
      </div>
      <p className="m-0 mt-1">“{criterion}”</p>
      <p className="m-0 mt-1 text-[13px] text-muted-foreground">
        {proposed
          ? 'Not saved. Inspecting evidence here records nothing; only Accept work saves which evidence supports each criterion.'
          : p
            ? `Saved with the acceptance of version ${p.taskVersion}${p.assessment ? `, assessed as ${p.assessment}` : ', with no criterion assessment recorded'}.`
            : 'Saved with the acceptance.'}
      </p>

      {choices.length > 0 ? (
        <nav aria-label={`Evidence for criterion ${n}`} className="mt-2">
          <ul className="m-0 grid list-none gap-1 p-0">
            {choices.map((e) => (
              <li key={e.id}>
                <Link href={pick(e.id)} aria-current={e.id === evidenceId ? 'true' : undefined}>
                  {choiceLabel(e)}
                </Link>
                {e.id === evidenceId && <span className="text-muted-foreground"> (shown)</span>}
              </li>
            ))}
          </ul>
        </nav>
      ) : null}

      <div className="mt-3 min-w-0" aria-live="polite">
        {res && !res.ok ? (
          <div role="status" className="border-l-2 border-border-strong py-1 pl-4">
            <p className="m-0 font-medium">
              {res.status === 403
                ? 'You may not read this task’s evidence.'
                : res.status === 404
                  ? 'This evidence is not recorded for this criterion.'
                  : 'This criterion no longer reads the same.'}
            </p>
            <p className="m-0 mt-1 text-muted-foreground">{res.problem.detail}</p>
          </div>
        ) : !p ? (
          <p className="m-0 text-muted-foreground">
            {choices.length
              ? 'Choose evidence above to inspect its bytes beside this criterion.'
              : 'None recorded. No evidence is recorded for this task, so there is nothing to preview against this criterion.'}
          </p>
        ) : (
          <>
            <Preview tenantId={tenantId} taskId={taskId} p={p} q={q} />
            {p.evidence &&
              (p.source.kind === 'artifact' || p.source.kind === 'run_file') &&
              DERIVABLE.has(p.preview.disposition) && (
                <ArtifactDerivativePanel
                  tenantId={tenantId}
                  taskId={taskId}
                  selection={q}
                  page={derivativePage}
                  pageHref={(page) => {
                    const at = new URLSearchParams(base);
                    at.set('ev', p.evidence?.evidenceId ?? '');
                    at.set('dpage', String(page));
                    return `${here}?${at}#${READER_ID}`;
                  }}
                />
              )}
            {/* Cowork 22c: edit text evidence as a successor revision; each choice is a file. */}
            {p.evidence &&
              (p.source.kind === 'artifact' || p.source.kind === 'run_file') &&
              DERIVABLE.has(p.preview.disposition) && (
                <ArtifactEditor
                  tenantId={tenantId}
                  taskId={taskId}
                  initial={p.evidence.evidenceId}
                  files={(choices.some((c) => c.id === p.evidence?.evidenceId)
                    ? choices
                    : [
                        ...choices,
                        {
                          id: p.evidence.evidenceId,
                          evidenceType: p.evidence.evidenceType,
                          origin: p.evidence.origin,
                          observedAt: p.evidence.observedAt,
                        },
                      ]
                  ).map((e) => {
                    const sel = new URLSearchParams(q);
                    sel.set('evidenceId', e.id);
                    return { id: e.id, label: choiceLabel(e), selection: Object.fromEntries(sel) };
                  })}
                />
              )}
            {/* Cowork 22d: the person's workbench (pinned tabs, drafts, snapshots) in this project. */}
            {projectId &&
              p.evidence &&
              (p.source.kind === 'artifact' || p.source.kind === 'run_file') &&
              DERIVABLE.has(p.preview.disposition) && (
                <ArtifactWorkbenchPanel
                  tenantId={tenantId}
                  projectId={projectId}
                  pin={{
                    taskId,
                    label: choiceLabel({
                      id: p.evidence.evidenceId,
                      evidenceType: p.evidence.evidenceType,
                      origin: p.evidence.origin,
                      observedAt: p.evidence.observedAt,
                    }),
                    selection: {
                      position,
                      criterion,
                      taskVersion: address.kind === 'live' ? address.taskVersion : null,
                      transitionId: address.kind === 'recorded' ? address.transitionId : null,
                      evidenceId: p.evidence.evidenceId,
                    },
                  }}
                />
              )}
            {/* Cowork 23a: an editable workbook produced from text (CSV) evidence. */}
            {p.evidence &&
              address.kind === 'live' &&
              (p.source.kind === 'artifact' || p.source.kind === 'run_file') &&
              p.preview.disposition === 'text' && (
                <ArtifactProductionPanel
                  tenantId={tenantId}
                  taskId={taskId}
                  position={position}
                  criterion={criterion}
                  taskVersion={address.taskVersion}
                  evidenceId={p.evidence.evidenceId}
                  headers={(p.preview.text ?? '')
                    .split(/\r?\n/, 1)
                    .join('')
                    .split(',')
                    .map((h) => h.trim())
                    .filter(Boolean)
                    .slice(0, 30)}
                />
              )}
            {/* Cowork 23b: images processed from image (PNG) evidence. */}
            {p.evidence &&
              address.kind === 'live' &&
              (p.source.kind === 'artifact' || p.source.kind === 'run_file') &&
              p.preview.disposition === 'png' && (
                <ImageProductionPanel
                  tenantId={tenantId}
                  taskId={taskId}
                  position={position}
                  criterion={criterion}
                  taskVersion={address.taskVersion}
                  evidenceId={p.evidence.evidenceId}
                  choices={choices.map((e) => ({ id: e.id, label: choiceLabel(e) }))}
                />
              )}
            {/* Cowork 23c: a Word document or form produced from text (Markdown) evidence. */}
            {p.evidence &&
              address.kind === 'live' &&
              (p.source.kind === 'artifact' || p.source.kind === 'run_file') &&
              p.preview.disposition === 'text' && (
                <WordProductionPanel
                  tenantId={tenantId}
                  taskId={taskId}
                  position={position}
                  criterion={criterion}
                  taskVersion={address.taskVersion}
                  evidenceId={p.evidence.evidenceId}
                  text={p.preview.text ?? ''}
                />
              )}
            {/* Cowork 23d: an editable deck drawn from this evidence (an image can be placed). */}
            {p.evidence &&
              address.kind === 'live' &&
              (p.source.kind === 'artifact' || p.source.kind === 'run_file') &&
              (p.preview.disposition === 'text' || p.preview.disposition === 'png') && (
                <DeckProductionPanel
                  tenantId={tenantId}
                  taskId={taskId}
                  position={position}
                  criterion={criterion}
                  taskVersion={address.taskVersion}
                  evidenceId={p.evidence.evidenceId}
                  image={p.preview.disposition === 'png'}
                />
              )}
            {/* Cowork 23e: Markdown (text) or PDF evidence converted by a qualified profile. */}
            {p.evidence &&
              address.kind === 'live' &&
              (p.source.kind === 'artifact' || p.source.kind === 'run_file') &&
              (p.preview.disposition === 'text' ||
                p.preview.observedMime === 'application/pdf') && (
                <ConversionPanel
                  tenantId={tenantId}
                  taskId={taskId}
                  position={position}
                  criterion={criterion}
                  taskVersion={address.taskVersion}
                  evidenceId={p.evidence.evidenceId}
                  sourceMime={
                    p.preview.disposition === 'text' ? 'text/markdown' : 'application/pdf'
                  }
                />
              )}
          </>
        )}
      </div>
    </section>
  );
}

function Preview({
  tenantId,
  taskId,
  p,
  q,
}: {
  tenantId: string;
  taskId: string;
  p: Projection;
  q: URLSearchParams;
}) {
  const v = p.preview;
  const s = p.source;
  const facts = (
    <dl className="kv mb-3">
      {p.evidence && (
        <>
          <Fact term="Evidence">
            {label(p.evidence.evidenceType.replace(/_/g, ' '))} from {p.evidence.origin}
            {p.evidence.observedAt ? `, observed ${when(p.evidence.observedAt)}` : ''}
          </Fact>
          <Fact term="Expected digest">
            {p.evidence.expectedSha256 ? (
              <span className="digest">{p.evidence.expectedSha256}</span>
            ) : (
              'None recorded'
            )}
          </Fact>
        </>
      )}
      {v.observedSha256 && (
        <Fact term="Stored digest">
          <span className="digest">{v.observedSha256}</span>
          {v.observedMime ? ` (${v.observedMime}, ${v.bytes?.toLocaleString('en')} bytes)` : ''}
        </Fact>
      )}
      {s.kind === 'run_file' && s.runId && (
        <Fact term="Source">
          Write of <span className="digest">{s.path}</span> at event sequence {s.seq} in{' '}
          <Link href={`/t/${tenantId}/run/${s.runId}`}>its run</Link>
          {s.newerSeq !== null && (
            <span className="block text-muted-foreground">
              A newer write of this path was recorded at sequence {s.newerSeq}. You are inspecting
              the write this evidence pinned.
            </span>
          )}
        </Fact>
      )}
      {s.kind === 'artifact' && s.runId && (
        <Fact term="Source">
          Artifact of <Link href={`/t/${tenantId}/run/${s.runId}`}>a run</Link>
        </Fact>
      )}
    </dl>
  );
  if (v.disposition === 'text')
    return (
      <>
        {facts}
        <pre
          tabIndex={0}
          aria-label="Evidence text"
          className="m-0 max-h-[32rem] overflow-auto border border-border p-3 text-[13px] whitespace-pre-wrap break-words"
        >
          {v.text}
        </pre>
        {v.truncated && (
          <p className="m-0 mt-1 text-[13px] text-muted-foreground">
            Showing the first {CRITERION_TEXT_PREVIEW_CHARS_MAX.toLocaleString('en')} characters.
          </p>
        )}
      </>
    );
  if (v.disposition === 'diff' && v.comparison && s.runId) {
    const runId = s.runId;
    const eventLink = (place: z.infer<typeof RunEventPlace>, text = `event ${place.position}`) => (
      <Link
        href={`/t/${tenantId}/run/${runId}${place.pageAfter < 0 ? '' : `?after=${place.pageAfter}`}#event-${place.seq}`}
        title={`Event sequence ${place.seq}`}
      >
        {text}
      </Link>
    );
    return (
      <>
        {facts}
        <FileComparisonView tenantId={tenantId} c={v.comparison} eventLink={eventLink} />
      </>
    );
  }
  if (v.disposition === 'png' && v.png && v.observedSha256 && p.evidence) {
    const img = new URLSearchParams(q);
    img.set('evidenceId', p.evidence.evidenceId);
    img.set('sha256', v.observedSha256);
    return (
      <>
        {facts}
        <div className="max-h-[40rem] overflow-auto border border-border">
          {/* Verified, criterion-bound bytes served no-store; next/image would re-encode them. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={`/criterion-evidence/${tenantId}/${taskId}/png?${img}`}
            width={v.png.width}
            height={v.png.height}
            alt={`PNG evidence for criterion ${p.position + 1}, ${v.png.width} by ${v.png.height} pixels`}
            className="block h-auto max-w-full"
          />
        </div>
      </>
    );
  }
  // A text/diff/png disposition without its payload cannot be shown either.
  const [title, detail] =
    v.disposition in STATE_TEXT
      ? STATE_TEXT[v.disposition as keyof typeof STATE_TEXT]
      : STATE_TEXT.missing_bytes;
  return (
    <>
      {facts}
      <div role="status" className="border-l-2 border-border-strong py-1 pl-4">
        <p className="m-0 font-medium">{title}</p>
        <p className="m-0 mt-1 text-muted-foreground">{detail}</p>
      </div>
    </>
  );
}
