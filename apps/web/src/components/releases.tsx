import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { BuildList, DeploymentList } from '@aicos/contracts';
import { label, when } from '@/components/chrome';
import { shortDigest } from '@/components/catalog-bits';
import { ActionForm } from '@/components/action-form';
import {
  abandonDeploymentAction,
  promoteDeploymentAction,
  reportDeploymentAction,
  requestPromotionAction,
} from '@/app/release-actions';
import { api } from '@/server/api';
import { must } from '@/server/data';

const STATUS_TAG: Record<string, string> = {
  succeeded: 'tag-verified',
  failed: 'tag-unreachable',
  rolled_back: 'tag-stale',
};
const statusText = (s: string) => label(s.replace('_', ' '));

/**
 * Releases (LIF-009, OPS-003): recorded builds and their artifacts, deployments per environment,
 * promotion (gated environments only through an approved request) and the trace of each one.
 */
export async function Releases({
  tenantId,
  applicationId,
  companyId,
  write,
  promote,
  manage,
}: {
  tenantId: string;
  applicationId: string;
  companyId: string;
  write: boolean;
  promote: boolean;
  /** Owners and admins: abandon a stuck promotion. */
  manage: boolean;
}) {
  const [builds, deployments] = await Promise.all([
    api(BuildList, `/v1/applications/${encodeURIComponent(applicationId)}/builds`, {
      tenantId,
    }).then(must),
    api(DeploymentList, `/v1/applications/${encodeURIComponent(applicationId)}/deployments`, {
      tenantId,
    }).then(must),
  ]);
  return (
    <section className="section" aria-labelledby="releases-h">
      <h2 id="releases-h">Releases</h2>
      <h3>Deployments</h3>
      {deployments.items.length === 0 ? (
        <p className="empty">
          No deployments recorded. A deployment names a built artifact of a recorded build.
        </p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Environment</th>
                <th scope="col">Revision</th>
                <th scope="col">Artifact</th>
                <th scope="col">Status</th>
                <th scope="col">Recorded on</th>
                <th scope="col">Next step</th>
              </tr>
            </thead>
            <tbody>
              {deployments.items.map((d) => (
                <tr key={d.id}>
                  <td>
                    {label(d.environment)}
                    {d.requiresApproval ? ' (approval required)' : ''}
                  </td>
                  <td>
                    <code>{d.revision.slice(0, 12)}</code>
                  </td>
                  <td>
                    <code>{shortDigest(d.artifactDigest)}</code>
                  </td>
                  <td>
                    <span className={`tag ${STATUS_TAG[d.status] ?? ''}`}>
                      {statusText(d.status)}
                    </span>
                    {d.statusDetail ? <p className="hint">{d.statusDetail}</p> : null}
                  </td>
                  <td>
                    {d.provider === 'github'
                      ? `GitHub deployment ${d.externalId ?? '(not created)'}`
                      : d.provider === 'none'
                        ? 'Platform only'
                        : '—'}
                  </td>
                  <td>
                    <Link href={`/t/${tenantId}/d/${d.id}`}>Trace</Link>
                    {d.status === 'requested' && promote && !d.requiresApproval && (
                      <ActionForm
                        id={`promote-${d.id}`}
                        confirm={{
                          title: 'Promote this deployment?',
                          description:
                            'The promotion is recorded and the deployment moves forward. It cannot be taken back.',
                          action: 'Promote',
                        }}
                        action={promoteDeploymentAction.bind(
                          null,
                          tenantId,
                          applicationId,
                          d.id,
                          d.version,
                        )}
                        fields={[]}
                        submit="Promote"
                        pending="Promoting…"
                      />
                    )}
                    {d.status === 'requested' && d.requiresApproval && write && (
                      <ActionForm
                        id={`ask-${d.id}`}
                        action={requestPromotionAction.bind(null, tenantId, companyId, d.id)}
                        idempotencyKey={randomUUID()}
                        fields={[
                          {
                            kind: 'text',
                            name: 'reason',
                            label: 'Why promote this artifact',
                            required: true,
                            maxLength: 2000,
                          },
                        ]}
                        submit="Request approval"
                        pending="Requesting…"
                      />
                    )}
                    {d.status === 'requested' && d.requiresApproval && promote && (
                      <ActionForm
                        id={`promote-${d.id}`}
                        confirm={{
                          title: 'Promote this deployment?',
                          description:
                            'The promotion is recorded and the deployment moves forward. It cannot be taken back.',
                          action: 'Promote',
                        }}
                        action={promoteDeploymentAction.bind(
                          null,
                          tenantId,
                          applicationId,
                          d.id,
                          d.version,
                        )}
                        fields={[]}
                        submit="Promote with approval"
                        pending="Checking approval…"
                      />
                    )}
                    {d.status === 'in_progress' && d.provider === 'github' && (
                      <p className="hint">The outcome is read from GitHub.</p>
                    )}
                    {d.status === 'in_progress' && d.provider === 'none' && write && (
                      <ActionForm
                        id={`report-${d.id}`}
                        action={reportDeploymentAction.bind(
                          null,
                          tenantId,
                          applicationId,
                          d.id,
                          d.version,
                        )}
                        fields={[
                          {
                            kind: 'select',
                            name: 'outcome',
                            label: 'Outcome',
                            options: [
                              { value: 'succeeded', label: 'Succeeded' },
                              { value: 'failed', label: 'Failed' },
                            ],
                          },
                          {
                            kind: 'text',
                            name: 'detail',
                            label: 'Detail',
                            help: 'Optional.',
                            maxLength: 1000,
                          },
                        ]}
                        submit="Report outcome"
                        pending="Recording…"
                      />
                    )}
                    {(d.status === 'in_progress' || d.status === 'approved') && manage && (
                      <ActionForm
                        id={`abandon-${d.id}`}
                        confirm={{
                          title: 'Abandon this deployment?',
                          description: 'The deployment ends here and cannot be resumed.',
                          action: 'Abandon deployment',
                        }}
                        destructive
                        action={abandonDeploymentAction.bind(
                          null,
                          tenantId,
                          applicationId,
                          d.id,
                          d.version,
                        )}
                        fields={[
                          {
                            kind: 'text',
                            name: 'reason',
                            label: 'Why abandon it',
                            help: 'Ends it as failed here; nothing is sent to the provider.',
                            required: true,
                            maxLength: 1000,
                          },
                        ]}
                        submit="Abandon"
                        pending="Abandoning…"
                      />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <h3>Builds</h3>
      {builds.items.length === 0 ? (
        <p className="empty">
          No builds recorded. Pipelines post builds to the API; GitHub Actions runs are read for
          recent pull request heads.
        </p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Revision</th>
                <th scope="col">Source</th>
                <th scope="col">Status</th>
                <th scope="col">Artifacts</th>
                <th scope="col">Finished</th>
              </tr>
            </thead>
            <tbody>
              {builds.items.map((b) => (
                <tr key={b.id}>
                  <td>
                    <code>{b.revision.slice(0, 12)}</code>
                  </td>
                  <td>
                    {b.url ? (
                      <a href={b.url} rel="noreferrer noopener">
                        {b.name ?? label(b.source.replace('_', ' '))}
                      </a>
                    ) : (
                      (b.name ?? label(b.source.replace('_', ' ')))
                    )}
                  </td>
                  <td>
                    <span className={`tag ${STATUS_TAG[b.status] ?? ''}`}>
                      {statusText(b.status)}
                    </span>
                    {b.conclusion && b.conclusion !== 'success' ? ` (${b.conclusion})` : ''}
                  </td>
                  <td>
                    {b.artifacts.length === 0
                      ? 'None'
                      : b.artifacts.map((a) => (
                          <div key={a.id}>
                            {a.name} <code>{shortDigest(a.digest)}</code>
                          </div>
                        ))}
                  </td>
                  <td>{b.finishedAt ? when(b.finishedAt) : 'Not finished'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
