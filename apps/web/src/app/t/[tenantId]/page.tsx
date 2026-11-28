import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { ApprovalList, CompanyPage } from '@aicos/contracts';
import { Building2, Plus } from 'lucide-react';
import { ago, label } from '@/components/chrome';
import { PageHead, Section, StatusBadge } from '@/components/bits';
import { FormOverlay } from '@/components/overlay';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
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
const designRoles = (roles: readonly string[]) =>
  roles.length ? roles.map((r) => DESIGN_ROLE[r]).join(', ') : 'No design role';
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export const dynamic = 'force-dynamic';

/** Organization home (docs/design/enterprise-ui.md): what waits for you, companies, people. */
export default async function TenantPage({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string }>;
  searchParams: Promise<{ cursor?: string; joined?: string }>;
}) {
  const { tenantId } = await params;
  const { cursor, joined } = await searchParams;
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
  const newCompany = (text: string) => (
    <FormOverlay
      trigger={
        <>
          <Plus aria-hidden="true" />
          {text}
        </>
      }
      variant="default"
      title={empty ? 'Create the first company' : 'New company'}
    >
      <CreateCompanyForm tenantId={tenantId} idempotencyKey={randomUUID()} />
    </FormOverlay>
  );
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <span>{tenant.name}</span>
      </nav>
      <PageHead
        title={tenant.name}
        meta={
          <>
            {!paged && (
              <span>
                {empty ? 'No companies yet' : count(page.items.length, 'company', 'companies')}
              </span>
            )}
            <span>{count(people.members.length, 'person', 'people')}</span>
          </>
        }
        readOnly={
          manage
            ? undefined
            : tenant.role === 'auditor'
              ? 'Read-only: owners and admins make changes.'
              : 'Read-only: owners and admins manage companies and people.'
        }
        actions={manage && !empty && newCompany('New company')}
      />
      {joined !== undefined && (
        <p className="notice" role="status">
          You joined {tenant.name} as {label(tenant.role)}.
        </p>
      )}

      <Waiting tenantId={tenantId} items={yours} companyName={(id) => names.get(id)} />

      <div className="grid gap-5">
        <Section
          id="companies-h"
          title="Companies"
          {...(paged ? {} : { count: page.items.length })}
        >
          {page.items.length === 0 ? (
            manage && empty ? (
              <Empty>
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <Building2 aria-hidden="true" />
                  </EmptyMedia>
                  <EmptyTitle>No companies yet</EmptyTitle>
                  <EmptyDescription>Each company owns its projects.</EmptyDescription>
                </EmptyHeader>
                <EmptyContent>{newCompany('Create the first company')}</EmptyContent>
              </Empty>
            ) : (
              <p className="m-0 px-4 py-5 text-muted-foreground">
                {cursor
                  ? 'No more companies on this page.'
                  : 'No companies yet. An owner or admin can create one.'}
              </p>
            )
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-4">Company</TableHead>
                  <TableHead className="max-sm:hidden">Waiting for you</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="pr-4 max-sm:hidden">Changed</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {page.items.map((c) => {
                  const n = waitingIn(c.id);
                  return (
                    <TableRow key={c.id}>
                      <TableCell className="pl-4 font-semibold">
                        <Link className="text-foreground" href={`/t/${tenantId}/c/${c.id}`}>
                          {c.name}
                        </Link>
                        <span className="block text-[13px] whitespace-normal font-normal text-muted-foreground sm:hidden">
                          {n > 0 ? `${count(n, 'approval', 'approvals')} waiting for you · ` : ''}
                          Changed {ago(c.updatedAt)}
                        </span>
                      </TableCell>
                      <TableCell className="text-muted-foreground max-sm:hidden">
                        {n > 0 ? `${count(n, 'approval', 'approvals')} waiting for you` : 'Nothing'}
                      </TableCell>
                      <TableCell>
                        <StatusBadge status={c.status} />
                      </TableCell>
                      <TableCell className="pr-4 text-muted-foreground max-sm:hidden">
                        {ago(c.updatedAt)}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
          {paged && (
            <p className="m-0 flex gap-4 border-t px-4 py-2">
              {cursor && <Link href={`/t/${tenantId}`}>First page</Link>}
              {page.nextCursor && (
                <Link href={`/t/${tenantId}?cursor=${encodeURIComponent(page.nextCursor)}`}>
                  Next page
                </Link>
              )}
            </p>
          )}
        </Section>

        <Section
          id="people-h"
          title="People"
          count={people.members.length}
          action={
            manage && (
              <span className="flex flex-wrap gap-2">
                <FormOverlay
                  trigger={
                    <>
                      <Plus aria-hidden="true" />
                      Invite a person
                    </>
                  }
                  size="sm"
                  title="Invite a person"
                  description="Creates a single-use link. The person signs in and joins with the role you choose. Only owners and admins can invite."
                >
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
                </FormOverlay>
                <FormOverlay
                  trigger="Change design roles"
                  size="sm"
                  title="Change design roles"
                  description="Product designers and creative directors submit design concepts; creative directors (and owners and admins) approve designs and decide design re-reviews. Nobody approves their own work."
                >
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
                </FormOverlay>
              </span>
            )
          }
        >
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Name</TableHead>
                <TableHead>Role</TableHead>
                <TableHead className="max-sm:hidden">Membership</TableHead>
                <TableHead className="pr-4 max-sm:hidden">Design roles</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {people.members.map((m) => (
                <TableRow key={m.userId}>
                  <TableCell className="pl-4 font-semibold">
                    {m.displayName}
                    <span className="block text-[13px] whitespace-normal font-normal text-muted-foreground sm:hidden">
                      {label(m.state)} · {designRoles(m.designRoles)}
                    </span>
                  </TableCell>
                  <TableCell>{label(m.role)}</TableCell>
                  <TableCell className="max-sm:hidden">
                    <StatusBadge status={m.state} />
                  </TableCell>
                  <TableCell className="pr-4 text-muted-foreground max-sm:hidden">
                    {designRoles(m.designRoles)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Section>
      </div>
    </>
  );
}
