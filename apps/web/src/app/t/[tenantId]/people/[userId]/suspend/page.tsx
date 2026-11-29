import Link from 'next/link';
import { MemberSuspensionImpact } from '@aicos/contracts';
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
import { suspendMemberAction } from '@/app/people-actions';
import { api } from '@/server/api';
import { loadPeople, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Suspend a member' };
export const dynamic = 'force-dynamic';

/**
 * Suspend a teammate (ADR-0096). Owners only (the API refuses anyone else). Before the owner
 * confirms, the open tasks that name the person reviewer are listed: they need another reviewer,
 * which an owner or admin assigns on each task. ADR-0145: the ready plans waiting for them are
 * listed too; those fall to owners and admins. Nothing is reassigned or deleted here.
 */
export default async function SuspendMemberPage({
  params,
}: {
  params: Promise<{ tenantId: string; userId: string }>;
}) {
  const { tenantId, userId } = await params;
  const [tenant, people, impact] = await Promise.all([
    loadTenant(tenantId),
    loadPeople(tenantId),
    api(
      MemberSuspensionImpact,
      `/v1/tenants/${encodeURIComponent(tenantId)}/members/${encodeURIComponent(userId)}/suspension`,
    ).then(must),
  ]);
  const m = impact.member;
  const name = (id: string) =>
    people.members.find((p) => p.userId === id)?.displayName ?? 'A former owner';
  const reviews = impact.namedReviews;
  const plans = impact.readyPlans;
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}`}>{tenant.name}</Link> ›{' '}
        <Link href={`/t/${tenantId}#people-h`}>People</Link> › <span>{m.displayName}</span>
      </nav>
      <PageHead
        title={`Suspend ${m.displayName}`}
        meta={
          <>
            <span>{label(m.role)}</span>
            <StatusBadge status={m.state} />
          </>
        }
        lede="Suspending ends their access to this organization at their next request, even if they are signed in. Their tasks, reviews, approvals and audit history stay as they are and keep their name. Their other organizations are not affected."
      />
      <div className="grid gap-6">
        <Section id="reviews-h" title="Open reviews that name them" count={reviews.length}>
          {reviews.length === 0 ? (
            <p className="m-0 px-4 py-3 text-muted-foreground">
              No open task names {m.displayName} as its reviewer.
            </p>
          ) : (
            <>
              <p className="m-0 border-b px-4 py-3 text-muted-foreground">
                Only the named reviewer can accept these tasks. After the suspension an owner or
                admin assigns another reviewer on each task (Change reviewer).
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
          title="Ready plans that wait for them"
          intro="These plans wait for their decision. Once they are suspended, each falls to owners and admins, who see it in Needs attention and can apply it or hand its review to a teammate. Owners and admins who turned on plan alerts are notified."
        />

        <Section id="suspend-h" title="Suspend membership">
          <div className="px-4 py-3">
            {m.state === 'suspended' && m.suspension ? (
              <p className="m-0">
                Suspended {when(m.suspension.at)} by {name(m.suspension.by)}. Reason:{' '}
                <span className="[overflow-wrap:anywhere]">{m.suspension.reason}</span>
              </p>
            ) : !impact.canSuspend ? (
              <p className="m-0">{impact.blockedReason}</p>
            ) : (
              <ActionForm
                id="suspend"
                action={suspendMemberAction.bind(null, tenantId, m.userId, m.version)}
                submit={`Suspend ${m.displayName}`}
                pending="Suspending…"
                destructive
                confirm={{
                  title: `Suspend ${m.displayName}?`,
                  description: `They lose access to ${tenant.name} at their next request.${
                    reviews.length > 0
                      ? ` ${reviews.length === 1 ? 'One open task names' : `${reviews.length}${impact.namedReviewsTruncated ? '+' : ''} open tasks name`} them reviewer and will need another reviewer.`
                      : ''
                  }${
                    plans.length > 0
                      ? ` ${plans.length === 1 ? 'One ready plan falls' : `${plans.length}${impact.readyPlansTruncated ? '+' : ''} ready plans fall`} to owners and admins.`
                      : ''
                  }`,
                  action: 'Suspend',
                }}
                fields={[
                  {
                    kind: 'textarea',
                    name: 'reason',
                    label: 'Reason',
                    help: 'Recorded with the suspension. Owners and admins see it in People; the person does not.',
                    required: true,
                    maxLength: 500,
                  },
                ]}
              />
            )}
          </div>
        </Section>
      </div>
    </>
  );
}
