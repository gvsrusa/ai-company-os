import { randomUUID } from 'node:crypto';
import { Company, ConnectionList } from '@aicos/contracts';
import { label, when } from '@/components/chrome';
import { CompanyNav } from '@/components/catalog-bits';
import { ActionForm } from '@/components/action-form';
import {
  createConnectionAction,
  reconcileAction,
  verifyConnectionAction,
} from '@/app/engineering-actions';
import { api } from '@/server/api';
import { canManageCompanies, loadTenant, must } from '@/server/data';

export const dynamic = 'force-dynamic';

export default async function Integrations({
  params,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
}) {
  const { tenantId, companyId } = await params;
  const t = { tenantId };
  const [tenant, company, conns] = await Promise.all([
    loadTenant(tenantId),
    api(Company, `/v1/companies/${encodeURIComponent(companyId)}`, t).then(must),
    api(ConnectionList, `/v1/companies/${encodeURIComponent(companyId)}/connections`, t).then(must),
  ]);
  const manage = canManageCompanies(tenant.role);
  return (
    <>
      <h1>{company.name}</h1>
      <CompanyNav tenantId={tenantId} companyId={companyId} current="integrations" />
      <p className="hint">
        Connections let the platform read repositories and open pull requests. A connection stores
        only a reference to a credential (for example <code>env:GITHUB_TOKEN</code>). The credential
        itself stays with the server process that uses it.
      </p>
      <section className="section" aria-labelledby="conns-h">
        <h2 id="conns-h">GitHub connections</h2>
        {conns.items.length === 0 ? (
          <p className="empty">No connections yet.</p>
        ) : (
          conns.items.map((c) => (
            <div key={c.id} className="conn">
              <h3>{c.displayName}</h3>
              <dl className="kv">
                <dt>Status</dt>
                <dd>
                  <span
                    className={`tag ${c.status === 'active' ? 'tag-verified' : c.status === 'failed' ? 'tag-stale' : ''}`}
                  >
                    {label(c.status)}
                  </span>
                </dd>
                <dt>Credential</dt>
                <dd>
                  <code>{c.credentialRef}</code>
                </dd>
                <dt>Signed in as</dt>
                <dd>{c.accountLogin ?? 'Not verified'}</dd>
                <dt>Last checked</dt>
                <dd>{c.lastVerifiedAt ? when(c.lastVerifiedAt) : 'Never'}</dd>
                {c.lastError && (
                  <>
                    <dt>Last error</dt>
                    <dd>{c.lastError}</dd>
                  </>
                )}
                <dt>Webhooks</dt>
                <dd>
                  {c.webhookSecretRef
                    ? `Signed with ${c.webhookSecretRef}; deliver to /webhooks/github/${c.id}`
                    : 'Not configured'}
                </dd>
              </dl>
              {manage && (
                <ActionForm
                  id={`verify-${c.id}`}
                  action={verifyConnectionAction.bind(null, tenantId, companyId, c.id)}
                  submit="Verify with GitHub"
                  pending="Checking…"
                  fields={[]}
                />
              )}
            </div>
          ))
        )}
      </section>
      {manage && conns.items.length > 0 && (
        <section className="section" aria-labelledby="recon-h">
          <h2 id="recon-h">Refresh from GitHub</h2>
          <p className="hint">
            Re-reads pull requests that a webhook marked as changed or that were last seen over an
            hour ago, and re-checks repositories last verified over a day ago.
          </p>
          <ActionForm
            id="reconcile"
            action={reconcileAction.bind(null, tenantId, companyId)}
            submit="Refresh now"
            pending="Checking GitHub…"
            fields={[]}
          />
        </section>
      )}
      {manage && (
        <section className="section" aria-labelledby="new-conn-h">
          <h2 id="new-conn-h">New GitHub connection</h2>
          <ActionForm
            id="conn"
            action={createConnectionAction.bind(null, tenantId, companyId)}
            idempotencyKey={randomUUID()}
            submit="Add connection"
            pending="Adding…"
            fields={[
              {
                kind: 'text',
                name: 'displayName',
                label: 'Name',
                required: true,
                maxLength: 200,
                defaultValue: 'GitHub',
              },
              {
                kind: 'text',
                name: 'credentialRef',
                label: 'Credential reference',
                help: 'env:NAME of a variable that holds a GitHub token on the API and worker servers. Never paste the token itself.',
                required: true,
                maxLength: 70,
                defaultValue: 'env:GITHUB_TOKEN',
              },
              {
                kind: 'text',
                name: 'webhookSecretRef',
                label: 'Webhook secret reference',
                help: 'Optional. env:NAME of the webhook signing secret.',
                maxLength: 70,
              },
            ]}
          />
        </section>
      )}
    </>
  );
}
