import { Company, TenantSecretList } from '@aicos/contracts';
import { when } from '@/components/chrome';
import { ActionForm } from '@/components/action-form';
import { putSecretAction, revokeSecretAction } from '@/app/admin-actions';
import { SectionTitle } from '@/components/catalog-bits';
import { api } from '@/server/api';
import { canManageCompanies, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Secrets' };

export const dynamic = 'force-dynamic';

const VALUE_HELP =
  'Up to 16 KB. Stored encrypted; it is never shown again, not even to you. Leave the page to cancel.';

/**
 * The company's secret store (INT-001, ADR-0047): write-only values that connections, model
 * endpoints, signal sources and subscriptions reference as vault:NAME. Only names and dates are
 * ever read back.
 */
export default async function Secrets({
  params,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
}) {
  const { tenantId, companyId } = await params;
  const t = { tenantId };
  const c = encodeURIComponent(companyId);
  const [tenant, company] = await Promise.all([
    loadTenant(tenantId),
    api(Company, `/v1/companies/${c}`, t).then(must),
  ]);
  const manage = canManageCompanies(tenant.role);
  // Listing names is an owner/admin action too; others see why the page is empty.
  const secrets = manage
    ? must(await api(TenantSecretList, `/v1/companies/${c}/secrets`, t)).items
    : null;
  return (
    <>
      <SectionTitle
        tenantId={tenantId}
        companyId={companyId}
        companyName={company.name}
        title="Secrets"
      />
      <p className="hint">
        Secrets hold API keys and signing keys for this company. Records refer to them as{' '}
        <code>vault:NAME</code>; values are encrypted at rest, used only by the platform when it
        calls out, and never returned by any page or API.
      </p>
      {secrets === null ? (
        <p className="empty">Only owners and admins can see or change the company’s secrets.</p>
      ) : (
        <>
          <section className="section" aria-labelledby="secrets-h">
            <h2 id="secrets-h">Stored secrets</h2>
            {secrets.length === 0 ? (
              <p className="empty">No secrets stored yet. Add one below.</p>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Name</th>
                      <th scope="col">Reference</th>
                      <th scope="col">Status</th>
                      <th scope="col">Version</th>
                      <th scope="col">Updated</th>
                      <th scope="col">Last used</th>
                    </tr>
                  </thead>
                  <tbody>
                    {secrets.map((s) => (
                      <tr key={s.name}>
                        <td>
                          <code>{s.name}</code>
                        </td>
                        <td>
                          <code>{s.reference}</code>
                        </td>
                        <td>{s.status === 'active' ? 'Active' : 'Revoked'}</td>
                        <td>{s.version}</td>
                        <td>{when(s.updatedAt)}</td>
                        <td>{s.lastUsedAt ? when(s.lastUsedAt) : 'Never'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {secrets.length > 0 && (
            <section className="section" aria-labelledby="change-h">
              <h2 id="change-h">Replace or revoke</h2>
              {secrets.map((s) => (
                <div
                  key={s.name}
                  className="conn"
                  role="group"
                  aria-labelledby={`secret-${s.name}-h`}
                >
                  <h3 id={`secret-${s.name}-h`}>
                    <code>{s.name}</code>
                  </h3>
                  <div className="inline-forms">
                    <ActionForm
                      id={`replace-${s.name}`}
                      action={putSecretAction.bind(null, tenantId, companyId, s.name, s.version)}
                      submit={s.status === 'active' ? 'Replace value' : 'Set value again'}
                      pending="Saving…"
                      fields={[
                        {
                          kind: 'password',
                          name: 'value',
                          label: `New value for ${s.name}`,
                          help: VALUE_HELP,
                        },
                      ]}
                    />
                    {s.status === 'active' && (
                      <ActionForm
                        id={`revoke-${s.name}`}
                        action={revokeSecretAction.bind(
                          null,
                          tenantId,
                          companyId,
                          s.name,
                          s.version,
                        )}
                        submit={`Revoke ${s.name}`}
                        confirmSubmit={`Confirm: revoke ${s.name}`}
                        pending="Revoking…"
                        fields={[]}
                      />
                    )}
                  </div>
                </div>
              ))}
            </section>
          )}

          <section className="section" aria-labelledby="new-secret-h">
            <h2 id="new-secret-h">Add a secret</h2>
            <ActionForm
              id="secret"
              action={putSecretAction.bind(null, tenantId, companyId, null, null)}
              submit="Store secret"
              pending="Storing…"
              fields={[
                {
                  kind: 'text',
                  name: 'name',
                  label: 'Name',
                  help: '3 to 64 characters: A-Z, 0-9 and _, starting with a letter, e.g. OPENAI_API_KEY.',
                  required: true,
                  pattern: '[A-Z][A-Z0-9_]{2,63}',
                  maxLength: 64,
                },
                { kind: 'password', name: 'value', label: 'Value', help: VALUE_HELP },
              ]}
            />
          </section>
        </>
      )}
    </>
  );
}
