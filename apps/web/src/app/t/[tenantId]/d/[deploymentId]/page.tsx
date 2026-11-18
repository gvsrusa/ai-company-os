import Link from 'next/link';
import { DeploymentTrace } from '@aicos/contracts';
import { label, when } from '@/components/chrome';
import { shortDigest } from '@/components/catalog-bits';
import { api } from '@/server/api';
import { must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Deployment' };

export const dynamic = 'force-dynamic';

/** A link of the trace that could not be established: shown as unknown, with the reason. */
function Unknown({ reason }: { reason: string }) {
  return (
    <p className="empty">
      <strong>Unknown.</strong> {reason}
    </p>
  );
}

/**
 * Trace from a deployed revision (LIF-009): deployment → artifact → repository → pull requests
 * → tasks → tests and evidence → approved design. Links that are not established say so.
 */
export default async function DeploymentTracePage({
  params,
}: {
  params: Promise<{ tenantId: string; deploymentId: string }>;
}) {
  const { tenantId, deploymentId } = await params;
  const t = must(
    await api(DeploymentTrace, `/v1/deployments/${encodeURIComponent(deploymentId)}/trace`, {
      tenantId,
    }),
  );
  const d = t.deployment;
  return (
    <>
      <p>
        <Link href={`/t/${tenantId}/a/${d.applicationId}`}>Application</Link>
      </p>
      <h1>
        Deployment to {d.environment}: <code>{d.revision.slice(0, 12)}</code>
      </h1>
      <dl className="kv">
        <dt>Status</dt>
        <dd>{label(d.status.replace('_', ' '))}</dd>
        <dt>Artifact digest</dt>
        <dd>
          <code>{shortDigest(d.artifactDigest)}</code>
        </dd>
        <dt>Recorded on</dt>
        <dd>
          {d.provider === 'github'
            ? `GitHub deployment ${d.externalId ?? '(not created)'}`
            : d.provider === 'none'
              ? 'The platform only (no external deployment record)'
              : 'Not promoted yet'}
        </dd>
        <dt>Approval</dt>
        <dd>
          {d.approvalRequestId ? (
            <Link href={`/t/${tenantId}/approvals/${d.approvalRequestId}`}>Approved request</Link>
          ) : d.requiresApproval ? (
            'Required, not yet bound'
          ) : (
            'Not required for this environment'
          )}
        </dd>
        {d.startedAt && (
          <>
            <dt>Started</dt>
            <dd>{when(d.startedAt)}</dd>
          </>
        )}
      </dl>
      {d.statusDetail && <p className="hint">{d.statusDetail}</p>}

      <section className="section" aria-labelledby="artifact-h">
        <h2 id="artifact-h">Artifact and build</h2>
        {t.artifact.status === 'unknown' ? (
          <Unknown reason={t.artifact.reason} />
        ) : (
          <p>
            {t.artifact.value.name} <code>{shortDigest(t.artifact.value.digest)}</code> (
            {t.artifact.value.kind}), from a {t.artifact.value.build.source.replace('_', ' ')} build
            that {t.artifact.value.build.status}.
          </p>
        )}
        {t.repository.status === 'unknown' ? (
          <Unknown reason={t.repository.reason} />
        ) : (
          <p>
            Built from {t.repository.value.ownerName}/{t.repository.value.repoName}.
          </p>
        )}
      </section>

      <section className="section" aria-labelledby="prs-h">
        <h2 id="prs-h">Pull requests, tasks and evidence</h2>
        <p className="coverage">{t.coverage}</p>
        {t.pullRequests.status === 'unknown' ? (
          <Unknown reason={t.pullRequests.reason} />
        ) : (
          t.pullRequests.value.map((pr) => (
            <article key={pr.id} className="section">
              <h3>
                <a href={pr.url} rel="noreferrer noopener">
                  Pull request #{pr.number}
                </a>{' '}
                ({pr.state}, matched by its{' '}
                {pr.matchedBy === 'head_sha' ? 'head commit' : 'merge commit'})
              </h3>
              <p>
                Task: <Link href={`/t/${tenantId}/task/${pr.task.id}`}>{pr.task.title}</Link> (
                {pr.task.state.replace('_', ' ')})
              </p>
              <h4>Tests and checks</h4>
              {pr.task.tests.length === 0 ? (
                <p className="empty">No test or check evidence recorded.</p>
              ) : (
                <ul>
                  {pr.task.tests.map((e) => (
                    <li key={e.id}>
                      {e.evidenceType.replace('_', ' ')} from {e.origin}, {when(e.observedAt)}
                    </li>
                  ))}
                </ul>
              )}
              <h4>Other evidence</h4>
              {pr.task.evidence.length === 0 ? (
                <p className="empty">No other evidence recorded.</p>
              ) : (
                <ul>
                  {pr.task.evidence.map((e) => (
                    <li key={e.id}>
                      {e.evidenceType.replace('_', ' ')} from {e.origin}, {when(e.observedAt)}
                    </li>
                  ))}
                </ul>
              )}
              <h4>Design</h4>
              {pr.task.design.status === 'unknown' ? (
                <Unknown reason={pr.task.design.reason} />
              ) : (
                <p>
                  <Link href={`/t/${tenantId}/design/${pr.task.design.value.briefId}`}>
                    {pr.task.design.value.title}
                  </Link>{' '}
                  (version {pr.task.design.value.version}, {pr.task.design.value.status}).{' '}
                  {pr.task.design.value.approvedConcept.status === 'known'
                    ? `Approved concept: ${pr.task.design.value.approvedConcept.value.title}.`
                    : pr.task.design.value.approvedConcept.reason}
                </p>
              )}
            </article>
          ))
        )}
      </section>
    </>
  );
}
