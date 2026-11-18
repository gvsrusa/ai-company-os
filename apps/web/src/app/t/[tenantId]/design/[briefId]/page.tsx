import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { DesignBriefDetail, Project, ProjectDesignSystem } from '@aicos/contracts';
import { VersionStamp, label, when } from '@/components/chrome';
import { ActionForm } from '@/components/action-form';
import { renderConceptAction, reviewAction, submitConceptAction } from '@/app/engineering-actions';
import { createImplReviewAction, decideImplReviewAction } from '@/app/design-actions';
import { personLabel } from '@/components/person';
import { api } from '@/server/api';
import { canCreateProjects, loadPeople, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Design brief' };

const pct = (n: number | null) => (n === null ? 'not measured' : `${(n * 100).toFixed(1)}%`);
const IMPL_STATUS: Record<string, string> = {
  passed: 'Matches the approved design',
  re_review_required: 'Needs design re-review: blocks task acceptance',
  deviation_approved: 'Deviation approved by design re-review',
  deviation_rejected: 'Deviation rejected: blocks task acceptance until a new review passes',
  render_failed: 'Not compared: rendering failed',
};

export const dynamic = 'force-dynamic';

export default async function DesignBriefPage({
  params,
}: {
  params: Promise<{ tenantId: string; briefId: string }>;
}) {
  const { tenantId, briefId } = await params;
  const t = { tenantId };
  const [tenant, d, people] = await Promise.all([
    loadTenant(tenantId),
    api(DesignBriefDetail, `/v1/design-briefs/${encodeURIComponent(briefId)}`, t).then(must),
    loadPeople(tenantId),
  ]);
  const [project, adoption] = await Promise.all([
    api(Project, `/v1/projects/${encodeURIComponent(d.brief.projectId)}`, t).then(must),
    api(
      ProjectDesignSystem,
      `/v1/projects/${encodeURIComponent(d.brief.projectId)}/design-system`,
      t,
    ).then(must),
  ]);
  const write = canCreateProjects(tenant.role);
  const approved = d.concepts.find((c) => c.id === d.brief.approvedConceptId);
  const rendered = d.concepts.filter((c) => c.renderStatus === 'rendered');
  return (
    <>
      <p>
        <Link href={`/t/${tenantId}/p/${project.id}`}>{project.name}</Link>
      </p>
      <div className="record-head">
        <div>
          <h1>{d.brief.title}</h1>
          <p className="record-meta">
            {d.brief.status === 'approved'
              ? `Approved design: ${approved?.title ?? 'unknown'}`
              : `Exploring: ${d.concepts.length} concept${d.concepts.length === 1 ? '' : 's'}, at least two rendered concepts are needed before approval.`}
          </p>
        </div>
        <VersionStamp version={d.brief.version} />
      </div>

      <section className="section" aria-labelledby="brief-h">
        <h2 id="brief-h">Brief</h2>
        <dl className="kv">
          <dt>Problem</dt>
          <dd>{d.brief.problem}</dd>
          <dt>For</dt>
          <dd>{d.brief.audience}</dd>
          <dt>Design tokens</dt>
          <dd>
            {!d.brief.designSystemVersionId ? (
              'None: the project had no design system when this brief was written.'
            ) : adoption.designSystemVersionId === d.brief.designSystemVersionId ? (
              <Link href={`/t/${tenantId}/ds/${adoption.designSystemId}`}>
                {adoption.designSystemName} {adoption.semver}
              </Link>
            ) : (
              'A design system version the project has since moved on from.'
            )}
          </dd>
          <dt>Re-review threshold</dt>
          <dd>
            {pct(d.brief.deviationThreshold)} of pixels, or any new blocking accessibility finding
          </dd>
        </dl>
        <div className="grid-2">
          <div>
            <h3>Journeys</h3>
            <ol>
              {d.brief.journeys.map((j) => (
                <li key={j}>{j}</li>
              ))}
            </ol>
          </div>
          <div>
            <h3>Acceptance criteria</h3>
            <ol>
              {d.brief.acceptanceCriteria.map((j) => (
                <li key={j}>{j}</li>
              ))}
            </ol>
          </div>
        </div>
      </section>

      <section className="section" aria-labelledby="concepts-h">
        <h2 id="concepts-h">Concepts</h2>
        {d.concepts.length === 0 && (
          <p className="empty">
            No concepts yet. Submit at least two genuinely different directions.
          </p>
        )}
        {d.concepts.map((c) => {
          const blocking = c.renders.reduce((n, r) => n + r.a11yCritical + r.a11ySerious, 0);
          return (
            <article key={c.id} className="concept" aria-labelledby={`c-${c.id}`}>
              <h3 id={`c-${c.id}`}>
                {c.title}{' '}
                {c.id === d.brief.approvedConceptId && (
                  <span className="tag tag-verified">Approved</span>
                )}
              </h3>
              <p className="coverage">
                By {c.authorType === 'agent' ? 'an AI employee' : 'a person'}, {when(c.createdAt)}.{' '}
                {c.renderStatus === 'rendered'
                  ? blocking
                    ? `${blocking} blocking accessibility findings.`
                    : 'No blocking accessibility findings.'
                  : c.renderStatus === 'pending'
                    ? 'Not rendered yet.'
                    : 'Rendering failed.'}
              </p>
              <p>{c.rationale}</p>
              {c.renders.length > 0 && (
                <div className="shots">
                  {c.renders.map((r) => (
                    <figure key={r.viewport}>
                      {/* eslint-disable-next-line @next/next/no-img-element -- authenticated BFF route, not a static asset */}
                      <img
                        src={`/artifact/${tenantId}/${r.screenshotArtifactId}`}
                        alt={`${c.title} rendered at ${r.width} pixels wide`}
                        loading="lazy"
                      />
                      <figcaption>
                        {label(r.viewport)} ({r.width}px): {r.a11yCritical} critical,{' '}
                        {r.a11ySerious} serious
                        {r.a11yViolations.length > 0 &&
                          ` (${r.a11yViolations.map((v) => v.id).join(', ')})`}
                      </figcaption>
                    </figure>
                  ))}
                </div>
              )}
              {write && c.renderStatus === 'pending' && (
                <ActionForm
                  id={`render-${c.id}`}
                  action={renderConceptAction.bind(null, tenantId, briefId, c.id)}
                  submit="Render now"
                  pending="Rendering…"
                  fields={[]}
                />
              )}
            </article>
          );
        })}
      </section>

      {d.reviews.length > 0 && (
        <section className="section" aria-labelledby="reviews-h">
          <h2 id="reviews-h">Reviews</h2>
          <ol>
            {d.reviews.map((r) => (
              <li key={r.id}>
                {when(r.createdAt)}:{' '}
                {r.decision === 'approved' ? 'Approved' : 'Changes requested for'}{' '}
                {d.concepts.find((c) => c.id === r.conceptId)?.title ?? 'a concept'}. “{r.notes}”
              </li>
            ))}
          </ol>
        </section>
      )}

      {d.brief.status === 'approved' && (
        <section className="section" aria-labelledby="impl-h">
          <h2 id="impl-h">Implementation reviews</h2>
          <p className="hint">
            The page a pull request implements, rendered in the same sandbox and compared with the
            approved concept at each viewport.
          </p>
          {d.implReviews.length === 0 && <p className="empty">No implementation reviewed yet.</p>}
          {d.implReviews.map((r) => {
            const pr = d.pullRequests.find((x) => x.id === r.pullRequestId);
            return (
              <article key={r.id} className="concept" aria-labelledby={`ir-${r.id}`}>
                <h3 id={`ir-${r.id}`}>
                  {pr ? `Pull request #${pr.number}` : 'A pull request'}: {IMPL_STATUS[r.status]}
                </h3>
                <p className="coverage">
                  Requested by {personLabel(r.requestedBy, people)}, {when(r.createdAt)}.{' '}
                  {r.status === 'render_failed'
                    ? r.failureReason
                    : `${pct(r.deviationScore)} of pixels differ (threshold ${pct(r.threshold)}); ${r.newBlockingA11y} new blocking accessibility findings.`}
                  {pr && (
                    <>
                      {' '}
                      Task: <Link href={`/t/${tenantId}/task/${pr.taskId}`}>{pr.taskTitle}</Link>.
                    </>
                  )}
                </p>
                {r.decidedBy && (
                  <p>
                    Decided by {personLabel(r.decidedBy, people)}
                    {r.decidedAt && `, ${when(r.decidedAt)}`}: “{r.decisionNotes}”
                  </p>
                )}
                {r.renders.map((x) => (
                  <div key={x.viewport} className="compare">
                    <figure>
                      {/* eslint-disable-next-line @next/next/no-img-element -- authenticated BFF route, not a static asset */}
                      <img
                        src={`/artifact/${tenantId}/${x.conceptScreenshotArtifactId}`}
                        alt={`Approved concept at ${x.width} pixels wide`}
                        loading="lazy"
                      />
                      <figcaption>Approved concept, {label(x.viewport)}</figcaption>
                    </figure>
                    <figure>
                      {/* eslint-disable-next-line @next/next/no-img-element -- authenticated BFF route, not a static asset */}
                      <img
                        src={`/artifact/${tenantId}/${x.screenshotArtifactId}`}
                        alt={`Implementation at ${x.width} pixels wide`}
                        loading="lazy"
                      />
                      <figcaption>
                        Implementation, {label(x.viewport)}: {pct(x.deviation)} differ
                        {x.newBlocking.length > 0 && `; new: ${x.newBlocking.join(', ')}`}
                      </figcaption>
                    </figure>
                  </div>
                ))}
                {write && r.status === 're_review_required' && (
                  <ActionForm
                    id={`decide-${r.id}`}
                    action={decideImplReviewAction.bind(null, tenantId, briefId, r.id, r.version)}
                    submit="Record re-review"
                    pending="Saving…"
                    fields={[
                      {
                        kind: 'select',
                        name: 'decision',
                        label: 'Design re-review',
                        options: [
                          { value: 'approved', label: 'Approve this deviation' },
                          { value: 'rejected', label: 'Reject: the implementation must change' },
                        ],
                      },
                      { kind: 'textarea', name: 'notes', label: 'Reason', maxLength: 5000 },
                    ]}
                  />
                )}
              </article>
            );
          })}
          {write &&
            (d.pullRequests.length === 0 ? (
              <p className="hint">
                A task linked to this brief has no pull request yet. Reviews compare a pull
                request&apos;s page with the approved design.
              </p>
            ) : (
              <ActionForm
                id="impl"
                action={createImplReviewAction.bind(null, tenantId, briefId)}
                idempotencyKey={randomUUID()}
                submit="Review implementation"
                pending="Rendering and comparing…"
                fields={[
                  {
                    kind: 'select',
                    name: 'pullRequestId',
                    label: 'Pull request',
                    options: d.pullRequests.map((x) => ({
                      value: x.id,
                      label: `#${x.number} ${x.taskTitle} (${x.state})`,
                    })),
                  },
                  {
                    kind: 'textarea',
                    name: 'html',
                    label: 'Implemented page (HTML with inline CSS)',
                    help: 'The page as the pull request serves it. Scripts and external resources are blocked.',
                    code: true,
                    maxLength: 200000,
                  },
                ]}
              />
            ))}
        </section>
      )}

      {write && d.brief.status === 'exploring' && (
        <div className="grid-2">
          <section className="section" aria-labelledby="submit-h">
            <h2 id="submit-h">Submit a concept</h2>
            <ActionForm
              id="concept"
              action={submitConceptAction.bind(null, tenantId, briefId)}
              submit="Submit and render"
              pending="Rendering…"
              fields={[
                {
                  kind: 'text',
                  name: 'title',
                  label: 'Concept name',
                  required: true,
                  maxLength: 200,
                },
                {
                  kind: 'textarea',
                  name: 'rationale',
                  label: 'Rationale',
                  help: 'Why this direction fits the brief, and what it gives up.',
                  maxLength: 5000,
                },
                {
                  kind: 'textarea',
                  name: 'html',
                  label: 'Prototype (HTML with inline CSS)',
                  help: 'Static only: scripts and external resources are blocked when rendering.',
                  code: true,
                  maxLength: 200000,
                },
              ]}
            />
          </section>
          {rendered.length > 0 && (
            <section className="section" aria-labelledby="review-h">
              <h2 id="review-h">Review</h2>
              <p className="hint">
                Approval needs two rendered concepts, no blocking accessibility findings, and a
                creative director (or an owner or admin) who wrote neither the brief nor the
                concept. Submitting a concept needs a design role.
              </p>
              <ActionForm
                id="review"
                action={reviewAction.bind(null, tenantId, briefId, d.brief.version)}
                submit="Record review"
                pending="Saving…"
                fields={[
                  {
                    kind: 'select',
                    name: 'conceptId',
                    label: 'Concept',
                    options: rendered.map((c) => ({ value: c.id, label: c.title })),
                  },
                  {
                    kind: 'select',
                    name: 'decision',
                    label: 'Decision',
                    options: [
                      { value: 'approved', label: 'Approve this direction' },
                      { value: 'changes_requested', label: 'Request changes' },
                    ],
                  },
                  { kind: 'textarea', name: 'notes', label: 'Notes', maxLength: 5000 },
                ]}
              />
            </section>
          )}
        </div>
      )}
    </>
  );
}
