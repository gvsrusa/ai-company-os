import Link from 'next/link';
import type { Metadata } from 'next';
import { InvitationList } from '@aicos/contracts';
import { label, when } from '@/components/chrome';
import { ListPages, Mono, PageHead, Section } from '@/components/bits';
import { ActionForm } from '@/components/action-form';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { revokeInvitationAction } from '@/app/people-actions';
import { api } from '@/server/api';
import { loadTenant, must } from '@/server/data';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Outstanding invitations' };
export const dynamic = 'force-dynamic';

const short = (id: string) => id.slice(0, 8);

/**
 * ADR-0150 "Outstanding invitations": the organization's invitation links that still work (not
 * used, revoked or expired), newest first, each withdrawn on its own. Owners and admins only
 * (the API refuses anyone else). Links themselves are never shown again: only their hash is kept.
 */
export default async function InvitationsPage({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string }>;
  searchParams: Promise<{ cursor?: string; revoked?: string; stale?: string }>;
}) {
  const { tenantId } = await params;
  const { cursor, revoked, stale } = await searchParams;
  const q = new URLSearchParams({ status: 'open', limit: '50' });
  if (cursor) q.set('cursor', cursor);
  const [tenant, list] = await Promise.all([
    loadTenant(tenantId),
    api(InvitationList, `/v1/tenants/${encodeURIComponent(tenantId)}/invitations?${q}`).then(must),
  ]);
  const base = `/t/${tenantId}/people/invitations`;
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}`}>{tenant.name}</Link> ›{' '}
        <Link href={`/t/${tenantId}#people-h`}>People</Link> › <span>Outstanding invitations</span>
      </nav>
      <PageHead
        title="Outstanding invitations"
        lede="Invitation links that still work: not used, revoked or expired. A link was shown once when it was created and cannot be shown again; revoke it here to stop it working, then create a new one if needed."
      />
      {revoked && (
        <p className="notice ok" role="status">
          Invitation revoked. Its link no longer works.
        </p>
      )}
      {stale && (
        <p className="notice" role="status">
          That invitation was no longer open: it had been used, revoked or had expired meanwhile, so
          nothing was changed. The list below is current.
        </p>
      )}
      <Section
        id="invitations-h"
        title="Outstanding invitations"
        {...(cursor || list.nextCursor ? {} : { count: list.items.length })}
      >
        {list.items.length === 0 ? (
          <p className="m-0 px-4 py-5 text-muted-foreground">
            {cursor
              ? 'No more outstanding invitations.'
              : 'No invitation link is outstanding. Create one with Invite a person under People.'}
          </p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Role</TableHead>
                <TableHead className="max-sm:hidden">Note</TableHead>
                <TableHead className="max-sm:hidden">Created</TableHead>
                <TableHead className="max-sm:hidden">Expires</TableHead>
                <TableHead className="pr-4 text-right">
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.items.map((i) => {
                const name = `${label(i.role)} invitation ${short(i.id)}`;
                return (
                  <TableRow key={i.id}>
                    <TableCell className="pl-4 align-top whitespace-normal">
                      <span className="font-semibold">{label(i.role)}</span>{' '}
                      <Mono>{short(i.id)}</Mono>
                      <span className="block text-[13px] text-muted-foreground sm:hidden">
                        {i.note && <span className="[overflow-wrap:anywhere]">{i.note} · </span>}
                        Expires <span className="tabular-nums">{when(i.expiresAt)}</span>
                      </span>
                    </TableCell>
                    <TableCell className="align-top whitespace-normal max-sm:hidden">
                      {i.note ? (
                        <span className="[overflow-wrap:anywhere]">{i.note}</span>
                      ) : (
                        <span className="text-muted-foreground">No note</span>
                      )}
                    </TableCell>
                    <TableCell className="align-top tabular-nums text-muted-foreground max-sm:hidden">
                      {when(i.createdAt)}
                    </TableCell>
                    <TableCell className="align-top tabular-nums max-sm:hidden">
                      {when(i.expiresAt)}
                    </TableCell>
                    <TableCell className="pr-4 align-top">
                      <div className="flex justify-end">
                        <ActionForm
                          id={`revoke-${i.id}`}
                          action={revokeInvitationAction.bind(null, tenantId, i.id)}
                          fields={[]}
                          submit={
                            <>
                              Revoke<span className="sr-only"> {name}</span>
                            </>
                          }
                          pending="Revoking…"
                          secondary
                          compact
                          destructive
                          confirm={{
                            title: `Revoke this ${i.role} invitation?`,
                            description: `Its link stops working at once${i.note ? ` (note: ${i.note})` : ''}. Anyone who already joined with it keeps their membership.`,
                            action: 'Revoke',
                          }}
                        />
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
        <ListPages
          label="Outstanding invitation pages"
          base={base}
          cursor={cursor}
          nextCursor={list.nextCursor}
          anchor="invitations-h"
        />
      </Section>
    </>
  );
}
