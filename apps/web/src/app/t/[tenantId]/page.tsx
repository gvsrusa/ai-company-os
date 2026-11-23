import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { ApprovalList, CompanyPage } from '@aicos/contracts';
import { ago, label } from '@/components/chrome';
import { Waiting } from '@/components/approvals';
import { CreateCompanyForm } from '@/components/forms';
import { ActionForm } from '@/components/action-form';
import { inviteAction } from '@/app/people-actions';
import { setDesignRolesAction } from '@/app/design-actions';
import { api } from '@/server/api';
import { canManageCompanies, loadPeople, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Home' };

const DESIGN_ROLE: Record<string, string> = {
  creative_director: 'Creative director',
  product_designer: 'Product designer',
};
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export const dynamic = 'force-dynamic';

/** Organization home (docs/design/visual-refresh.md): what waits for you, companies, people. */
export default async function TenantPage({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string }>;
  searchParams: Promise<{ cursor?: string }>;
}) {
  const { tenantId } = await params;
  const { cursor } = await searchParams;
  const t = encodeURIComponent(tenantId);
  const q = new URLSearchParams({ limit: '25' });
  if (cursor) q.set('cursor', cursor);
  const [tenant, page, people, approvals] = await Promise.all([
    loadTenant(tenantId),
    api(CompanyPage, `/v1/tenants/${t}/companies?${q}`).then(must),
    loadPeople(tenantId),
    api(ApprovalList, `/v1/tenants/${t}/approvals`, { tenantId }).then(must),
  ]);
  const manage = canManageCompanies(tenant.role);
  const paged = Boolean(cursor || page.nextCursor);
  const empty = page.items.length === 0 && !cursor;
  const yours = approvals.items.filter((a) => a.canDecide);
  const names = new Map(page.items.map((c) => [c.id, c.name]));
  const waitingIn = (companyId: string) => yours.filter((a) => a.companyId === companyId).length;
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <span aria-current="page">Home</span>
      </nav>
      <div className="record-head">
        <div>
          <h1>{tenant.name}</h1>
          <p className="record-meta">
            {paged
              ? ''
              : `${empty ? 'No companies yet' : count(page.items.length, 'company', 'companies')} · `}
            {count(people.members.length, 'person', 'people')}
          </p>
        </div>
        {manage && !empty && (
          <div className="head-actions">
            {/* Plain anchor: the form below is revealed by :target, no script needed. */}
            <a className="btn secondary" id="open-new-company" href="#new-company">
              New company
            </a>
          </div>
        )}
        {!manage && (
          <div className="head-actions">
            <p className="readonly-note">
              {tenant.role === 'auditor'
                ? 'You have read-only access. Owners and admins make changes.'
                : 'Owners and admins manage companies and people.'}
            </p>
          </div>
        )}
      </div>

      <Waiting tenantId={tenantId} items={yours} companyName={(id) => names.get(id)} />

      {manage && (
        <section
          className={`band composer${empty ? '' : ' on-demand'}`}
          id="new-company"
          tabIndex={-1}
          aria-labelledby="new-company-h"
        >
          <h2 id="new-company-h">{empty ? 'Create the first company' : 'New company'}</h2>
          {empty && <p className="hint">Each company owns its projects.</p>}
          <CreateCompanyForm tenantId={tenantId} idempotencyKey={randomUUID()} />
          {!empty && (
            <a className="cancel" href="#open-new-company">
              Cancel
            </a>
          )}
        </section>
      )}

      {(!empty || !manage) && (
        <section className="band" aria-labelledby="companies-h">
          <h2 id="companies-h">Companies{paged ? '' : ` (${page.items.length})`}</h2>
          {page.items.length === 0 ? (
            <p className="band-empty">No companies yet. An owner or admin can create one.</p>
          ) : (
            <ul className="rows">
              {page.items.map((c) => {
                const n = waitingIn(c.id);
                return (
                  <li key={c.id}>
                    <Link href={`/t/${tenantId}/c/${c.id}`}>{c.name}</Link>
                    <span className="meta facts">
                      {n > 0 ? `${count(n, 'approval', 'approvals')} waiting for you` : ''}
                    </span>
                    <span>
                      <span className="tag">{label(c.status)}</span>
                    </span>
                    <span className="meta r-time">Changed {ago(c.updatedAt)}</span>
                  </li>
                );
              })}
            </ul>
          )}
          {paged && (
            <p className="band-more">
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
      )}

      <section className="band" aria-labelledby="people-h">
        <div className="band-head">
          <h2 id="people-h">People ({people.members.length})</h2>
          {manage && (
            <span className="band-actions">
              <a className="row-link" id="open-invite" href="#invite">
                Invite a person
              </a>
              <a className="row-link" id="open-design-roles" href="#design-roles">
                Change design roles
              </a>
            </span>
          )}
        </div>
        <ul className="rows people">
          {people.members.map((m) => (
            <li key={m.userId}>
              <span>{m.displayName}</span>
              <span className="meta">{label(m.role)}</span>
              <span className="meta facts">
                {m.designRoles.length
                  ? m.designRoles.map((r) => DESIGN_ROLE[r]).join(', ')
                  : 'No design role'}
              </span>
            </li>
          ))}
        </ul>
      </section>

      {manage && (
        <section
          className="band composer on-demand"
          id="invite"
          tabIndex={-1}
          aria-labelledby="invite-h"
        >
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
          <a className="cancel" href="#open-invite">
            Close
          </a>
        </section>
      )}
      {manage && (
        <section
          className="band composer on-demand"
          id="design-roles"
          tabIndex={-1}
          aria-labelledby="design-roles-h"
        >
          <h2 id="design-roles-h">Change design roles</h2>
          <p className="hint">
            Product designers and creative directors submit design concepts; creative directors (and
            owners and admins) approve designs and decide design re-reviews. Nobody approves their
            own work.
          </p>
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
          <a className="cancel" href="#open-design-roles">
            Close
          </a>
        </section>
      )}
    </>
  );
}
