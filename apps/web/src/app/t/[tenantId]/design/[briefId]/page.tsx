import Link from 'next/link';
import { DesignBriefDetail, Project } from '@aicos/contracts';
import { VersionStamp, label, when } from '@/components/chrome';
import { ActionForm } from '@/components/action-form';
import { renderConceptAction, reviewAction, submitConceptAction } from '@/app/engineering-actions';
import { api } from '@/server/api';
import { canCreateProjects, loadTenant, must } from '@/server/data';

export const dynamic = 'force-dynamic';

export default async function DesignBriefPage({
  params,
}: {
  params: Promise<{ tenantId: string; briefId: string }>;
}) {
  const { tenantId, briefId } = await params;
  const t = { tenantId };
  const [tenant, d] = await Promise.all([
    loadTenant(tenantId),
    api(DesignBriefDetail, `/v1/design-briefs/${encodeURIComponent(briefId)}`, t).then(must),
  ]);
  const project = must(
    await api(Project, `/v1/projects/${encodeURIComponent(d.brief.projectId)}`, t),
  );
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
                reviewer who did not author the concept.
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
