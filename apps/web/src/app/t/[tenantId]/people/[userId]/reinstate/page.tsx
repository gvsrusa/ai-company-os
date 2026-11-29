import Link from 'next/link';
import { MemberReinstatementImpact } from '@aicos/contracts';
import { label, when } from '@/components/chrome';
import { PageHead, Section, StatusBadge } from '@/components/bits';
import { ActionForm } from '@/components/action-form';
import { HeldPlans } from '@/components/held-plans';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { reinstateMemberAction } from '@/app/people-actions';
import { api } from '@/server/api';
import { loadPeople, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Reinstate a member' };
export const dynamic = 'force-dynamic';

const DESIGN_ROLE: Record<string, string> = {
  creative_director: 'Creative director',
  product_designer: 'Product designer',
};
const article = (role: string) => (role === 'owner' || role === 'admin' ? 'an' : 'a');

/**
 * Reinstate a suspended teammate (ADR-0101). Owners only (the API refuses anyone else). Before the
 * owner confirms, the page shows what comes back: the retained role and design roles, and the open
 * tasks still naming them reviewer, which become theirs to decide again. A reason is required; an
 * owner or admin role must also be confirmed explicitly.
 */
export default async function ReinstateMemberPage({
  params,
}: {
  params: Promise<{ tenantId: string; userId: string }>;
}) {
  const { tenantId, userId } = await params;
  const [tenant, people, impact] = await Promise.all([
    loadTenant(tenantId),
    loadPeople(tenantId),
    api(
      MemberReinstatementImpact,
      `/v1/tenants/${encodeURIComponent(tenantId)}/members/${encodeURIComponent(userId)}/reinstatement`,
    ).then(must),
  ]);
  const m = impact.member;
  const name = (id: string) =>
    people.members.find((p) => p.userId === id)?.displayName ?? 'A former owner';
  const reviews = impact.namedReviews;
  const role = label(m.role);
  const designRoles = m.designRoles.length
    ? m.designRoles.map((r) => DESIGN_ROLE[r] ?? r).join(', ')
    : 'None';
  const reviewCount =
    reviews.length === 1
      ? 'One open task names'
      : `${reviews.length}${impact.namedReviewsTruncated ? '+' : ''} open tasks name`;
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}`}>{tenant.name}</Link> ›{' '}
        <Link href={`/t/${tenantId}#people-h`}>People</Link> › <span>{m.displayName}</span>
      </nav>
      <PageHead
        title={`Reinstate ${m.displayName}`}
        meta={
          <>
            <span>{role}</span>
            <StatusBadge status={m.state} />
          </>
        }
        lede="Reinstating restores their existing membership: the same account, role and design roles they had when suspended. Their access returns at their next request. Nothing that was reassigned while they were away comes back to them."
      />
      <div className="grid gap-6">
        <Section id="access-h" title="Access they get back">
          <dl className="m-0 grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2 px-4 py-3">
            <dt className="text-muted-foreground">Role</dt>
            <dd className="m-0">
              {role}
              {impact.elevatedRole && (
                <span className="block text-[13px] text-muted-foreground">
                  {m.role === 'owner'
                    ? 'Owners manage everything here, including suspending and reinstating members.'
                    : 'Admins manage everything here except suspending and reinstating members.'}
                </span>
              )}
            </dd>
            <dt className="text-muted-foreground">Design roles</dt>
            <dd className="m-0">{designRoles}</dd>
            {m.suspension && (
              <>
                <dt className="text-muted-foreground">Suspended</dt>
                <dd className="m-0">
                  {when(m.suspension.at)} by {name(m.suspension.by)}. Reason:{' '}
                  <span className="[overflow-wrap:anywhere]">{m.suspension.reason}</span>
                </dd>
              </>
            )}
          </dl>
        </Section>

        <Section id="reviews-h" title="Open reviews that still name them" count={reviews.length}>
          {reviews.length === 0 ? (
            <p className="m-0 px-4 py-3 text-muted-foreground">
              No open task names {m.displayName} as its reviewer.
            </p>
          ) : (
            <>
              <p className="m-0 border-b px-4 py-3 text-muted-foreground">
                {impact.roleCanReview
                  ? 'These become theirs to decide again once they are reinstated. Tasks given another reviewer during the suspension keep that reviewer and are not listed.'
                  : `As ${article(m.role)} ${role.toLowerCase()} they cannot decide reviews, so these still need another reviewer.`}
                {impact.namedReviewsTruncated && ' Only the 100 most recently updated are listed.'}
              </p>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-4">Task</TableHead>
                    <TableHead className="max-sm:hidden">Company</TableHead>
                    <TableHead className="pr-4">State</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {reviews.map((t) => (
                    <TableRow key={t.taskId}>
                      <TableCell className="pl-4 whitespace-normal">
                        <Link href={`/t/${tenantId}/task/${t.taskId}`}>{t.title}</Link>
                        <span className="block text-[13px] text-muted-foreground sm:hidden">
                          {t.companyName}
                        </span>
                      </TableCell>
                      <TableCell className="max-sm:hidden">{t.companyName}</TableCell>
                      <TableCell className="pr-4">
                        <StatusBadge status={t.state} />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </>
          )}
        </Section>

        <HeldPlans
          tenantId={tenantId}
          name={m.displayName}
          plans={impact.readyPlans}
          truncated={impact.readyPlansTruncated}
          title="Ready plans they still hold"
          intro={
            impact.roleCanApplyPlans
              ? 'These wait with owners and admins during the suspension. Once reinstated they wait for their decision again. Plans handed to someone else meanwhile stay with that person and are not listed.'
              : `As ${article(m.role)} ${role.toLowerCase()} they cannot apply plans, so these stay with owners and admins.`
          }
        />

        <Section id="reinstate-h" title="Reinstate membership">
          <div className="px-4 py-3">
            {!impact.canReinstate ? (
              <p className="m-0">{impact.blockedReason}</p>
            ) : (
              <ActionForm
                id="reinstate"
                action={reinstateMemberAction.bind(null, tenantId, m.userId, m.version, m.role)}
                submit={`Reinstate ${m.displayName}`}
                pending="Reinstating…"
                confirm={{
                  title: `Reinstate ${m.displayName} as ${article(m.role)} ${role.toLowerCase()}?`,
                  description: `They get ${role.toLowerCase()} access to ${tenant.name} back at their next request.${reviews.length > 0 && impact.roleCanReview ? ` ${reviewCount} them reviewer; those become theirs to decide again.` : ''}`,
                  action: 'Reinstate',
                }}
                fields={[
                  {
                    kind: 'textarea',
                    name: 'reason',
                    label: 'Reason',
                    help: 'Recorded with the reinstatement. Owners and admins see it in People; the person does not.',
                    required: true,
                    maxLength: 500,
                  },
                  ...(impact.elevatedRole
                    ? [
                        {
                          kind: 'checkbox' as const,
                          name: 'confirmRole',
                          label: `Restore ${role.toLowerCase()} access`,
                          help: `Required: ${m.displayName} gets back everything ${article(m.role)} ${role.toLowerCase()} can do here.`,
                        },
                      ]
                    : []),
                ]}
              />
            )}
          </div>
        </Section>
      </div>
    </>
  );
}
