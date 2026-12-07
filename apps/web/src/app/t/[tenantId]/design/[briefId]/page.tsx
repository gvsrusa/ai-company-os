import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { Company, DesignBriefDetail, Project, ProjectDesignSystem } from '@aicos/contracts';
import { Plus } from 'lucide-react';
import { label, when } from '@/components/chrome';
import { Mono, PageHead, Section, StatusBadge, TabNav } from '@/components/bits';
import { FormOverlay } from '@/components/overlay';
import { ActionForm } from '@/components/action-form';
import { RailPlace } from '@/components/rail';
import { renderConceptAction, reviewAction, submitConceptAction } from '@/app/engineering-actions';
import { createImplReviewAction, decideImplReviewAction } from '@/app/design-actions';
import { personLabel } from '@/components/person';
import { api } from '@/server/api';
import { canCreateProjects, loadPeople, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2): the brief's title; the root layout appends the product name. */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ tenantId: string; briefId: string }>;
}): Promise<Metadata> {
  const { tenantId, briefId } = await params;
  // ponytail: a second read of the brief per request; share it with the page if it shows up in
  // timings.
  const r = await api(DesignBriefDetail, `/v1/design-briefs/${encodeURIComponent(briefId)}`, {
    tenantId,
  });
  return { title: r.ok ? r.data.brief.title : 'Design brief' };
}

const pct = (n: number | null) => (n === null ? 'not measured' : `${(n * 100).toFixed(1)}%`);
const IMPL_STATUS: Record<string, string> = {
  passed: 'Matches the approved design',
  re_review_required: 'Needs design re-review: blocks task acceptance',
  deviation_approved: 'Deviation approved by design re-review',
  deviation_rejected: 'Deviation rejected: blocks task acceptance until a new review passes',
  render_failed: 'Not compared: rendering failed',
};
const H3 = 'm-0 text-base font-medium';

export const dynamic = 'force-dynamic';

export default async function DesignBriefPage({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; briefId: string }>;
  searchParams: Promise<{ tab?: string }>;
}) {
  const { tenantId, briefId } = await params;
  const asked = (await searchParams).tab;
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
  // Only the breadcrumb needs the company's name; the page still renders without it.
  const company = await api(Company, `/v1/companies/${encodeURIComponent(project.companyId)}`, t);
  const write = canCreateProjects(tenant.role);
  const approved = d.concepts.find((c) => c.id === d.brief.approvedConceptId);
  const rendered = d.concepts.filter((c) => c.renderStatus === 'rendered');
  // Reviews exist once one is recorded; implementation reviews once a concept is approved.
  const tabs = [
    { key: 'brief', text: 'Brief' },
    { key: 'concepts', text: 'Concepts', count: d.concepts.length },
    ...(d.reviews.length > 0 ? [{ key: 'reviews', text: 'Reviews', count: d.reviews.length }] : []),
    ...(d.brief.status === 'approved'
      ? [{ key: 'implementation', text: 'Implementation reviews', count: d.implReviews.length }]
      : []),
  ];
  const tab = tabs.find((x) => x.key === asked)?.key ?? 'brief';
  const here = `/t/${tenantId}/design/${briefId}`;
  return (
    <>
      <RailPlace companyId={project.companyId} label={project.name} />
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}/c/${project.companyId}`}>
          {company.ok ? company.data.name : 'Company'}
        </Link>{' '}
        › <Link href={`/t/${tenantId}/p/${project.id}`}>{project.name}</Link> ›{' '}
        <span>{d.brief.title}</span>
      </nav>
      <PageHead
        title={d.brief.title}
        lede={
          d.brief.status === 'approved'
            ? `Approved design: ${approved?.title ?? 'unknown'}`
            : `Exploring: ${d.concepts.length} concept${d.concepts.length === 1 ? '' : 's'}, at least two rendered concepts are needed before approval.`
        }
        meta={
          <>
            <StatusBadge status={d.brief.status} />
            <span title="Record version. Edits must start from the latest version.">
              <Mono>v{d.brief.version}</Mono>
            </span>
          </>
        }
        readOnly={write ? undefined : 'Read-only: owners, admins and members make changes.'}
        actions={
          write &&
          d.brief.status === 'exploring' && (
            <FormOverlay
              kind="sheet"
              trigger={
                <>
                  <Plus aria-hidden="true" />
                  Submit a concept
                </>
              }
              variant="default"
              title="Submit a concept"
              description="Submit at least two genuinely different directions. Submitting a concept needs a design role."
            >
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
            </FormOverlay>
          )
        }
      />

      {write && d.brief.status === 'exploring' && rendered.length > 0 && (
        <section
          aria-labelledby="review-h"
          className="mb-5 grid gap-3 border-l-2 border-border-strong py-1 pl-4"
        >
          <div>
            <h2 id="review-h" className="m-0 text-sm font-medium">
              Review
            </h2>
            <p className="m-0 text-muted-foreground">
              Approval needs two rendered concepts, no blocking accessibility findings, and a
              creative director (or an owner or admin) who wrote neither the brief nor the concept.
              Submitting a concept needs a design role.
            </p>
          </div>
          <div className="max-w-xl">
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
          </div>
        </section>
      )}

      <TabNav
        label="Design brief sections"
        current={tab}
        href={(k) => (k === 'brief' ? here : `${here}?tab=${k}`)}
        tabs={tabs}
      />

      {tab === 'brief' && (
        <div className="grid gap-5 md:grid-cols-2">
          <Section id="brief-h" title="Brief" className="md:col-span-2">
            <dl className="kv px-4 py-3">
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
                {pct(d.brief.deviationThreshold)} of pixels, or any new blocking accessibility
                finding
              </dd>
            </dl>
          </Section>
          <Section id="journeys-h" title="Journeys">
            <ol className="m-0 list-decimal px-4 py-3 pl-9">
              {d.brief.journeys.map((j) => (
                <li key={j}>{j}</li>
              ))}
            </ol>
          </Section>
          <Section id="criteria-h" title="Acceptance criteria">
            <ol className="m-0 list-decimal px-4 py-3 pl-9">
              {d.brief.acceptanceCriteria.map((j) => (
                <li key={j}>{j}</li>
              ))}
            </ol>
          </Section>
        </div>
      )}

      {tab === 'concepts' && (
        <Section id="concepts-h" title="Concepts" count={d.concepts.length}>
          {d.concepts.length === 0 ? (
            <p className="m-0 px-4 py-5 text-muted-foreground">
              No concepts yet. Submit at least two genuinely different directions.
            </p>
          ) : (
            <div className="divide-y">
              {d.concepts.map((c) => {
                const blocking = c.renders.reduce((n, r) => n + r.a11yCritical + r.a11ySerious, 0);
                return (
                  <article
                    key={c.id}
                    className="grid gap-3 px-4 py-4"
                    aria-labelledby={`c-${c.id}`}
                  >
                    <h3 id={`c-${c.id}`} className={`${H3} flex flex-wrap items-center gap-2`}>
                      {c.title}{' '}
                      {c.id === d.brief.approvedConceptId && (
                        <StatusBadge status="approved" text="Approved" />
                      )}
                    </h3>
                    <p className="m-0 text-muted-foreground">
                      By {c.authorType === 'agent' ? 'an AI employee' : 'a person'},{' '}
                      <span className="tabular-nums">{when(c.createdAt)}</span>.{' '}
                      {c.renderStatus === 'rendered'
                        ? blocking
                          ? `${blocking} blocking accessibility findings.`
                          : 'No blocking accessibility findings.'
                        : c.renderStatus === 'pending'
                          ? 'Not rendered yet.'
                          : 'Rendering failed.'}
                    </p>
                    <p className="m-0">{c.rationale}</p>
                    {c.renders.length > 0 && (
                      <div className="shots">
                        {c.renders.map((r) => (
                          <figure key={r.viewport}>
                            {/* eslint-disable-next-line @next/next/no-img-element -- authenticated BFF route, not a static asset */}
                            <img
                              src={`/artifact/${tenantId}/${r.screenshotArtifactId}`}
                              alt={`${c.title} rendered at ${r.width} pixels wide`}
                              width={r.width}
                              height={r.height}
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
            </div>
          )}
        </Section>
      )}

      {tab === 'reviews' && (
        <Section id="reviews-h" title="Reviews" count={d.reviews.length}>
          <ol className="m-0 list-none divide-y p-0">
            {d.reviews.map((r) => (
              <li key={r.id} className="px-4 py-2">
                <span className="tabular-nums">{when(r.createdAt)}</span>:{' '}
                {r.decision === 'approved' ? 'Approved' : 'Changes requested for'}{' '}
                {d.concepts.find((c) => c.id === r.conceptId)?.title ?? 'a concept'}. “{r.notes}”
              </li>
            ))}
          </ol>
        </Section>
      )}

      {tab === 'implementation' && (
        <Section
          id="impl-h"
          title="Implementation reviews"
          count={d.implReviews.length}
          action={
            write &&
            d.pullRequests.length > 0 && (
              <FormOverlay
                kind="sheet"
                trigger="Review implementation"
                size="sm"
                title="Review implementation"
                description="The page a pull request implements, rendered in the same sandbox and compared with the approved concept at each viewport."
              >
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
              </FormOverlay>
            )
          }
        >
          <p className="m-0 border-b px-4 py-3 text-muted-foreground">
            The page a pull request implements, rendered in the same sandbox and compared with the
            approved concept at each viewport.
          </p>
          {write && d.pullRequests.length === 0 && (
            <p className="m-0 border-b px-4 py-3 text-muted-foreground">
              A task linked to this brief has no pull request yet. Reviews compare a pull
              request&apos;s page with the approved design.
            </p>
          )}
          {d.implReviews.length === 0 ? (
            <p className="m-0 px-4 py-5 text-muted-foreground">No implementation reviewed yet.</p>
          ) : (
            <div className="divide-y">
              {d.implReviews.map((r) => {
                const pr = d.pullRequests.find((x) => x.id === r.pullRequestId);
                const name = pr ? `Pull request #${pr.number}` : 'A pull request';
                return (
                  <article
                    key={r.id}
                    className="grid gap-3 px-4 py-4"
                    aria-labelledby={`ir-${r.id}`}
                  >
                    <h3 id={`ir-${r.id}`} className={H3}>
                      {name}: {IMPL_STATUS[r.status]}
                    </h3>
                    <p className="m-0 text-muted-foreground">
                      Requested by {personLabel(r.requestedBy, people)},{' '}
                      <span className="tabular-nums">{when(r.createdAt)}</span>.{' '}
                      {r.status === 'render_failed'
                        ? r.failureReason
                        : `${pct(r.deviationScore)} of pixels differ (threshold ${pct(r.threshold)}); ${r.newBlockingA11y} new blocking accessibility findings.`}
                      {pr && (
                        <>
                          {' '}
                          Task:{' '}
                          <Link href={`/t/${tenantId}/task/${pr.taskId}`}>{pr.taskTitle}</Link>.
                        </>
                      )}
                    </p>
                    {r.decidedBy && (
                      <p className="m-0">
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
                            width={x.width}
                            height={x.height}
                            loading="lazy"
                          />
                          <figcaption>Approved concept, {label(x.viewport)}</figcaption>
                        </figure>
                        <figure>
                          {/* eslint-disable-next-line @next/next/no-img-element -- authenticated BFF route, not a static asset */}
                          <img
                            src={`/artifact/${tenantId}/${x.screenshotArtifactId}`}
                            alt={`Implementation at ${x.width} pixels wide`}
                            width={x.width}
                            height={x.height}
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
                      <div>
                        <FormOverlay
                          trigger={
                            <>
                              Record re-review<span className="sr-only"> of {name}</span>
                            </>
                          }
                          variant="default"
                          size="sm"
                          title="Record re-review"
                          description={`${name}: ${IMPL_STATUS[r.status]}`}
                        >
                          <ActionForm
                            id={`decide-${r.id}`}
                            action={decideImplReviewAction.bind(
                              null,
                              tenantId,
                              briefId,
                              r.id,
                              r.version,
                            )}
                            submit="Record re-review"
                            pending="Saving…"
                            fields={[
                              {
                                kind: 'select',
                                name: 'decision',
                                label: 'Design re-review',
                                options: [
                                  { value: 'approved', label: 'Approve this deviation' },
                                  {
                                    value: 'rejected',
                                    label: 'Reject: the implementation must change',
                                  },
                                ],
                              },
                              { kind: 'textarea', name: 'notes', label: 'Reason', maxLength: 5000 },
                            ]}
                          />
                        </FormOverlay>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </Section>
      )}
    </>
  );
}
