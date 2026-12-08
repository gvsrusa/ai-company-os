import Link from 'next/link';
import type { z } from 'zod';
import { ArtifactDerivative, ArtifactDerivativePage } from '@aicos/contracts';
import { api } from '@/server/api';
import { RenderDerivative } from '@/components/render-derivative';

type Derivative = z.infer<typeof ArtifactDerivative>;

const FORMAT_LABEL: Record<string, string> = {
  text: 'Plain text',
  markdown: 'Markdown (shown as source)',
  code: 'Code',
  diff: 'Diff',
  csv: 'CSV table',
  html: 'HTML (flattened to text)',
  png: 'PNG image',
};
const FIDELITY: Record<Derivative['fidelityLoss'][number], string> = {
  markup_removed: 'markup removed',
  scripts_removed: 'scripts and styles removed',
  external_references_dropped: 'links to outside resources dropped, nothing fetched',
  shown_as_source: 'Markdown shown as written, not formatted',
};

/** Why there is no safe view, one sentence per reason. */
function refusal(d: Derivative): [string, string] {
  const format = d.format ? d.format.toUpperCase() : 'This format';
  switch (d.reason) {
    case 'not_qualified':
      return [
        `${format} is not rendered here yet.`,
        `${format} files need a converter that runs in an isolated, network-denied worker. None is qualified for this format yet, so nothing was converted.`,
      ];
    case 'type_mismatch':
      return [
        'The file does not match its type.',
        'Its name, stored type and contents disagree, so it is not rendered as either.',
      ];
    case 'invalid_encoding':
      return ['The text is damaged.', 'It is not valid UTF-8 text, so it is not shown.'];
    case 'invalid_image':
      return ['The image is damaged.', 'The PNG does not decode completely, so it is not shown.'];
    case 'invalid_table':
      return ['The table is damaged.', 'The CSV has an unbalanced quote, so it is not shown.'];
    case 'exceeds_limits':
      return [
        'Too large to render safely.',
        'The image is larger than the 16-megapixel or 8,192-pixel bound for a safe view.',
      ];
    case 'external_source':
      return [
        'Outside the platform.',
        'This evidence links to an address outside the platform. Nothing remote is fetched.',
      ];
    case 'renderer_retired':
      return [
        'The renderer was retired.',
        'The renderer build that makes safe views was withdrawn. Earlier safe views are no longer served.',
      ];
    case 'worker_lost':
    case 'render_failed':
      return ['Rendering did not finish.', 'The render job stopped before it completed.'];
    default:
      return ['No safe view.', 'There is no safe view of this evidence.'];
  }
}

function Fact({ term, children }: { term: string; children: React.ReactNode }) {
  return (
    <>
      <dt>{term}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </>
  );
}

function Status({ title, detail }: { title: string; detail: string }) {
  return (
    <div role="status" className="border-l-2 border-border-strong py-1 pl-4">
      <p className="m-0 font-medium">{title}</p>
      <p className="m-0 mt-1 text-muted-foreground">{detail}</p>
    </div>
  );
}

/**
 * Cowork 22b (ADR-0233): the safe, paged view of the criterion's evidence, rendered from the exact
 * reviewed bytes. Every request carries the criterion selection, which the API reauthorizes; page
 * links keep the criterion, evidence and reader focus in the URL. Text and tables render as React
 * text (escaped); an image only after the API and the BFF validated it.
 */
export async function ArtifactDerivativePanel({
  tenantId,
  taskId,
  selection,
  pageHref,
  page: asked,
}: {
  tenantId: string;
  taskId: string;
  /** The criterion selection (position, criterion, taskVersion|transitionId, evidenceId). */
  selection: URLSearchParams;
  /** The reader URL for page `n` (keeps the criterion and evidence). */
  pageHref: (n: number) => string;
  page: number;
}) {
  const res = await api(
    ArtifactDerivative,
    `/v1/tasks/${encodeURIComponent(taskId)}/artifact-derivatives?${selection}`,
    { tenantId },
  );
  const fields = Object.fromEntries(selection);
  const heading = (
    <h4 id="derivative-h" className="m-0 text-sm font-medium">
      Safe view
    </h4>
  );
  if (!res.ok)
    return (
      <section aria-labelledby="derivative-h" className="mt-4 grid gap-2">
        {heading}
        <Status
          title={
            res.status === 403 ? 'You may not read this view.' : 'The safe view is unavailable.'
          }
          detail={res.problem.detail ?? 'Reload the task to try again.'}
        />
      </section>
    );
  const d = res.data;
  const button = (label: string) => (
    <RenderDerivative tenantId={tenantId} taskId={taskId} selection={fields} label={label} />
  );
  let body: React.ReactNode;
  if (d.state === 'available') {
    body = (
      <Pages
        tenantId={tenantId}
        taskId={taskId}
        d={d}
        selection={selection}
        pageHref={pageHref}
        asked={asked}
      />
    );
  } else if (d.state === 'not_requested') {
    body = (
      <>
        <p className="m-0 text-muted-foreground">
          Render a paged view of these exact bytes. Text and tables are shown as text, HTML is
          flattened to its text, and nothing is fetched from outside.
        </p>
        {button('Render safe view')}
      </>
    );
  } else if (d.state === 'expired') {
    body = (
      <>
        <Status
          title="The safe view was removed."
          detail="Safe views not used for 30 days are deleted. The reviewed bytes are unchanged."
        />
        {button('Render again')}
      </>
    );
  } else if (d.state === 'rendering') {
    body = <Status title="Rendering." detail="The safe view is being rendered. Reload to check." />;
  } else {
    const [title, detail] = refusal(d);
    body = (
      <>
        <Status title={title} detail={detail} />
        {d.state === 'unavailable' && (d.reason === 'worker_lost' || d.reason === 'render_failed')
          ? button('Try again')
          : null}
      </>
    );
  }
  return (
    <section aria-labelledby="derivative-h" className="mt-4 grid min-w-0 gap-2">
      {heading}
      {body}
    </section>
  );
}

async function Pages({
  tenantId,
  taskId,
  d,
  selection,
  pageHref,
  asked,
}: {
  tenantId: string;
  taskId: string;
  d: Derivative;
  selection: URLSearchParams;
  pageHref: (n: number) => string;
  asked: number;
}) {
  const n = d.pages.length;
  const i = asked >= 0 && asked < n ? asked : 0;
  const summary = d.pages[i];
  if (!summary) return null;
  const q = new URLSearchParams(selection);
  q.set('sha256', summary.sha256);
  const res = await api(
    ArtifactDerivativePage,
    `/v1/tasks/${encodeURIComponent(taskId)}/artifact-derivatives/pages/${i}?${q}`,
    { tenantId },
  );
  const unit = d.format === 'csv' ? 'Sheet page' : d.format === 'png' ? 'Image' : 'Page';
  return (
    <>
      <dl className="kv">
        <Fact term="Format">{FORMAT_LABEL[d.format ?? ''] ?? d.format}</Fact>
        {d.source && (
          <Fact term="Source digest">
            <span className="digest">{d.source.sha256}</span>
          </Fact>
        )}
        {d.renderer && (
          <Fact term="Rendered by">
            {d.renderer.build} ({d.renderer.profile})
          </Fact>
        )}
        <Fact term="Output digest">
          <span className="digest">{d.outputSha256}</span>
        </Fact>
        <Fact term={`${unit} digest`}>
          <span className="digest">{summary.sha256}</span>
        </Fact>
        {d.fidelityLoss.length > 0 && (
          <Fact term="Not shown">{d.fidelityLoss.map((f) => FIDELITY[f]).join('; ')}</Fact>
        )}
        <Fact term="Kept">
          {d.pinned
            ? 'With the acceptance receipt'
            : d.expiresAt
              ? `Until 30 days after last use`
              : '—'}
        </Fact>
      </dl>
      {n > 1 && (
        <nav
          aria-label="Safe view pages"
          className="flex flex-wrap items-baseline gap-x-4 text-[13px]"
        >
          <span>
            {unit} {i + 1} of {n}
          </span>
          {i > 0 && <Link href={pageHref(i - 1)}>Previous</Link>}
          {i + 1 < n && <Link href={pageHref(i + 1)}>Next</Link>}
        </nav>
      )}
      {!res.ok ? (
        <Status
          title="This page is no longer available."
          detail="Its bytes or your access changed since the view was listed. Reload the task."
        />
      ) : res.data.text !== null ? (
        <pre
          tabIndex={0}
          aria-label="Page text"
          className="m-0 max-h-[32rem] overflow-auto border border-border p-3 text-[13px] whitespace-pre-wrap break-words"
        >
          {res.data.text}
        </pre>
      ) : res.data.table ? (
        <div
          tabIndex={0}
          role="region"
          aria-label="Page table"
          className="max-h-[32rem] overflow-auto border border-border"
        >
          <table className="w-max min-w-full border-collapse text-[13px]">
            <tbody>
              {res.data.table.rows.map((row, r, rows) => (
                <tr key={r} className="border-b border-border">
                  {Array.from({ length: Math.max(...rows.map((x) => x.length), 0) }, (_, c) => (
                    <td key={c} className="max-w-[24rem] px-2 py-1 align-top break-words">
                      {row[c] ?? ''}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : res.data.image ? (
        <div className="max-h-[40rem] overflow-auto border border-border">
          {/* Validated, criterion-bound bytes served no-store; next/image would re-encode them. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={`/criterion-evidence/${tenantId}/${taskId}/derivative/${i}?${q}`}
            width={res.data.image.width}
            height={res.data.image.height}
            alt={`Safe view of the evidence, ${res.data.image.width} by ${res.data.image.height} pixels`}
            className="block h-auto max-w-full"
          />
        </div>
      ) : null}
      {(d.truncated || (res.ok && res.data.truncated)) && (
        <p className="m-0 text-[13px] text-muted-foreground">
          The source is longer than the safe view’s bounds; the rest is not shown.
        </p>
      )}
    </>
  );
}
