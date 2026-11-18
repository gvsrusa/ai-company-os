import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { CompanyPage } from '@aicos/contracts';
import { label, when } from '@/components/chrome';
import { CreateCompanyForm } from '@/components/forms';
import { ActionForm } from '@/components/action-form';
import { inviteAction } from '@/app/people-actions';
import { setDesignRolesAction } from '@/app/design-actions';
import { api } from '@/server/api';
import { canManageCompanies, loadPeople, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Companies' };

const DESIGN_ROLE: Record<string, string> = {
  creative_director: 'Creative director',
  product_designer: 'Product designer',
};

export const dynamic = 'force-dynamic';

export default async function TenantPage({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string }>;
  searchParams: Promise<{ cursor?: string }>;
}) {
  const { tenantId } = await params;
  const { cursor } = await searchParams;
  const q = new URLSearchParams({ limit: '25' });
  if (cursor) q.set('cursor', cursor);
  const [tenant, page, people] = await Promise.all([
    loadTenant(tenantId),
    api(CompanyPage, `/v1/tenants/${encodeURIComponent(tenantId)}/companies?${q}`).then(must),
    loadPeople(tenantId),
  ]);
  const manage = canManageCompanies(tenant.role);
  return (
    <>
      <h1>{tenant.name}</h1>
      <p className="hint">Companies in this organization. Each company owns its projects.</p>
      <section className="section" aria-labelledby="companies-h">
        <h2 id="companies-h">Companies</h2>
        {page.items.length === 0 ? (
          <p className="empty">
            {manage
              ? 'No companies yet. Create the first one below.'
              : 'No companies yet. An owner or admin can create one.'}
          </p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">URL name</th>
                  <th scope="col">Status</th>
                  <th scope="col">Version</th>
                  <th scope="col">Last changed</th>
                </tr>
              </thead>
              <tbody>
                {page.items.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <Link href={`/t/${tenantId}/c/${c.id}`}>{c.name}</Link>
                    </td>
                    <td className="slug">{c.slug}</td>
                    <td>{label(c.status)}</td>
                    <td>{c.version}</td>
                    <td>{when(c.updatedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {(cursor || page.nextCursor) && (
          <p>
            {cursor && <Link href={`/t/${tenantId}`}>First page</Link>}
            {cursor && page.nextCursor && ' '}
            {page.nextCursor && (
              <Link href={`/t/${tenantId}?cursor=${encodeURIComponent(page.nextCursor)}`}>
                Next page
              </Link>
            )}
          </p>
        )}
      </section>
      {manage ? (
        <section className="section" aria-labelledby="new-company-h">
          <h2 id="new-company-h">New company</h2>
          <CreateCompanyForm tenantId={tenantId} idempotencyKey={randomUUID()} />
        </section>
      ) : null}
      <section className="section" aria-labelledby="roles-h">
        <h2 id="roles-h">Design roles</h2>
        <p className="hint">
          Product designers and creative directors submit design concepts; creative directors (and
          owners and admins) approve designs and decide design re-reviews. Nobody approves their own
          work.
        </p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Person</th>
                <th scope="col">Organization role</th>
                <th scope="col">Design roles</th>
              </tr>
            </thead>
            <tbody>
              {people.members.map((m) => (
                <tr key={m.userId}>
                  <td>{m.displayName}</td>
                  <td>{label(m.role)}</td>
                  <td>
                    {m.designRoles.length
                      ? m.designRoles.map((r) => DESIGN_ROLE[r]).join(', ')
                      : 'None'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {manage && (
          <ActionForm
            id="design-roles"
            action={setDesignRolesAction.bind(null, tenantId)}
            submit="Save design roles"
            pending="Saving…"
            fields={[
              {
                kind: 'select',
                name: 'userId',
                label: 'Person',
                options: people.members
                  .filter((m) => m.state === 'active')
                  .map((m) => ({ value: m.userId, label: m.displayName })),
              },
              {
                kind: 'checkboxes',
                name: 'roles',
                label: 'Design roles (the selection replaces their current roles)',
                options: [
                  { value: 'product_designer', label: 'Product designer' },
                  { value: 'creative_director', label: 'Creative director' },
                ],
              },
            ]}
          />
        )}
      </section>
      {manage && (
        <section className="section" aria-labelledby="invite-h">
          <h2 id="invite-h">Invite a person</h2>
          <p className="hint">
            Creates a single-use link. The person signs in and joins with the role you choose. Only
            owners and admins can invite.
          </p>
          <ActionForm
            id="invite"
            action={inviteAction.bind(null, tenantId)}
            submit="Create invitation link"
            pending="Creating…"
            fields={[
              {
                kind: 'select',
                name: 'role',
                label: 'Role',
                defaultValue: 'member',
                options: [
                  { value: 'member', label: 'Member: works on tasks, catalog and designs' },
                  {
                    value: 'admin',
                    label: 'Admin: also manages companies, agents and integrations',
                  },
                  { value: 'auditor', label: 'Auditor: read-only' },
                ],
              },
              {
                kind: 'text',
                name: 'note',
                label: 'Note for yourself',
                help: 'Optional, e.g. who the link is for.',
                maxLength: 200,
              },
              {
                kind: 'number',
                name: 'expiresInHours',
                label: 'Expires after (hours)',
                min: 1,
                max: 336,
                defaultValue: 72,
              },
            ]}
          />
        </section>
      )}
    </>
  );
}
