import { Company, TenantSecretList } from '@aicos/contracts';
import { Plus } from 'lucide-react';
import { when } from '@/components/chrome';
import { Mono, Section, StatusBadge } from '@/components/bits';
import { FormOverlay } from '@/components/overlay';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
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
        lede={
          <>
            Secrets hold API keys and signing keys for this company. Records refer to them as{' '}
            <Mono>vault:NAME</Mono>; values are encrypted at rest, used only by the platform when it
            calls out, and never returned by any page or API.
          </>
        }
        readOnly={
          secrets === null
            ? 'Read-only: only owners and admins can see or change the company’s secrets.'
            : undefined
        }
        actions={
          secrets !== null && (
            <FormOverlay
              trigger={
                <>
                  <Plus aria-hidden="true" />
                  Add a secret
                </>
              }
              variant="default"
              title="Add a secret"
            >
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
            </FormOverlay>
          )
        }
      />
      {secrets !== null && (
        <Section id="secrets-h" title="Stored secrets">
          {secrets.length === 0 ? (
            <p className="m-0 px-4 py-5 text-muted-foreground">
              No secrets stored yet. Add one with Add a secret.
            </p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-4">Name</TableHead>
                  <TableHead>Reference</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Version</TableHead>
                  <TableHead>Updated</TableHead>
                  <TableHead>Last used</TableHead>
                  <TableHead className="pr-4">
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {secrets.map((s) => (
                  <TableRow key={s.name}>
                    <TableCell className="pl-4 font-semibold">
                      <Mono>{s.name}</Mono>
                    </TableCell>
                    <TableCell>
                      <Mono>{s.reference}</Mono>
                    </TableCell>
                    <TableCell>
                      <StatusBadge
                        status={s.status === 'active' ? 'active' : 'revoked'}
                        text={s.status === 'active' ? 'Active' : 'Revoked'}
                      />
                    </TableCell>
                    <TableCell>
                      <Mono>{s.version}</Mono>
                    </TableCell>
                    <TableCell>
                      <Mono>{when(s.updatedAt)}</Mono>
                    </TableCell>
                    <TableCell className={s.lastUsedAt ? '' : 'text-muted-foreground'}>
                      {s.lastUsedAt ? <Mono>{when(s.lastUsedAt)}</Mono> : 'Never'}
                    </TableCell>
                    <TableCell className="pr-4">
                      <div
                        role="group"
                        aria-label={s.name}
                        className="flex flex-wrap items-start justify-end gap-2"
                      >
                        <FormOverlay
                          trigger={
                            <>
                              {s.status === 'active' ? 'Replace value' : 'Set value again'}
                              <span className="sr-only"> of {s.name}</span>
                            </>
                          }
                          size="sm"
                          title={
                            s.status === 'active'
                              ? `Replace the value of ${s.name}`
                              : `Set the value of ${s.name} again`
                          }
                        >
                          <ActionForm
                            id={`replace-${s.name}`}
                            action={putSecretAction.bind(
                              null,
                              tenantId,
                              companyId,
                              s.name,
                              s.version,
                            )}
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
                        </FormOverlay>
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
                            confirmSubmit={`Revoke ${s.name}`}
                            pending="Revoking…"
                            destructive
                            fields={[]}
                          />
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </Section>
      )}
    </>
  );
}
