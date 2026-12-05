import Link from 'next/link';
import { Paged } from './paged';
import type { z } from 'zod';
import type { ApprovalList } from '@aicos/contracts';
import { buttonVariants } from '@/components/ui/button';
import { Section } from './bits';
import { elapsed } from './time';

export type Approval = z.infer<typeof ApprovalList>['items'][number];

const KIND: Record<string, string> = {
  change_proposal: 'Contract change',
  access_grant: 'Access request',
  capability_decision: 'Capability request',
  capability_verification: 'Consumer verification',
  task_review: 'Work review',
  gated_action: 'Gated action',
};
export const approvalKind = (a: Approval) => {
  const words = a.kind.replace(/_/g, ' ');
  return KIND[a.kind] ?? `${words[0]?.toUpperCase() ?? ''}${words.slice(1)}`;
};

/** The item's detail line, naming the caller as "you" when they raised the request. */
export const approvalDetail = (a: Approval, meId: string) =>
  a.detail && a.requestedBy === meId
    ? a.detail.replace('requested by a person', 'requested by you')
    : a.detail;

/** Each decision is made on its own record, where the evidence is. */
export function approvalHref(tenantId: string, a: Approval) {
  switch (a.kind) {
    case 'change_proposal':
      return `/t/${tenantId}/i/${a.subject.interfaceId}?tab=proposals`;
    case 'access_grant':
      return `/t/${tenantId}/a/${a.subject.applicationId}?tab=access`;
    case 'task_review':
      return `/t/${tenantId}/task/${a.subject.taskId}`;
    case 'gated_action':
      return `/t/${tenantId}/approvals/${a.id}`;
    default:
      return `/t/${tenantId}/cr/${a.id}`;
  }
}

/**
 * "Waiting for you": decisions the signed-in person can make (docs/design/visual-refresh.md).
 * Renders nothing when there are none. `companyName` is omitted on a company's own page.
 */
export function Waiting({
  tenantId,
  items,
  companyName,
}: {
  tenantId: string;
  items: Approval[];
  companyName?: (companyId: string) => string | undefined;
}) {
  if (items.length === 0) return null;
  return (
    <Section id="waiting-h" title="Waiting for you" count={items.length} className="mb-5">
      <Paged
        label="approvals waiting for you"
        size={10}
        className="m-0 list-none divide-y p-0"
        rows={items.map((a) => {
          const company = companyName?.(a.companyId);
          return {
            key: `${a.kind}-${a.id}`,
            text: `${approvalKind(a)} ${a.title} ${company ?? ''}`,
            node: (
              <li
                key={`${a.kind}-${a.id}`}
                className="grid min-h-10 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5 px-4 py-2 sm:grid-cols-[auto_minmax(0,1fr)_auto_auto]"
              >
                {/* Strip chip: the kind of hold, edged in the clearance colour. */}
                <span className="rounded-full border-2 border-primary px-2 text-xs leading-5 font-medium">
                  {approvalKind(a)}
                </span>
                <span className="[overflow-wrap:anywhere]">{a.title}</span>
                <span className="text-[13px] text-muted-foreground max-sm:col-span-2">
                  {company ? `${company} · ` : ''}waiting {elapsed(a.requestedAt)}
                </span>
                <Link
                  data-slot="button"
                  className={`${buttonVariants({ variant: 'outline', size: 'sm' })} max-sm:col-span-2 max-sm:w-full`}
                  href={approvalHref(tenantId, a)}
                >
                  {a.kind === 'task_review' ? 'Review task' : 'Open approval'}
                  <span className="sr-only">: {a.title}</span>
                </Link>
              </li>
            ),
          };
        })}
      />
    </Section>
  );
}

/**
 * The approval queue beside an open record (ADR-0212): every pending decision, the open one
 * marked. Wide screens only; below 960px the record takes the full width and the list is one
 * link away.
 */
export function ApprovalQueue({
  tenantId,
  items,
  currentId,
}: {
  tenantId: string;
  items: Approval[];
  currentId: string;
}) {
  return (
    <nav
      aria-label="Approval queue"
      className="hidden self-start overflow-hidden rounded-lg border bg-muted min-[960px]:block"
    >
      <div className="flex items-baseline justify-between px-4 py-3">
        <h2 className="m-0 text-sm leading-5 font-medium">
          <Link href={`/t/${tenantId}/approvals`} className="text-foreground no-underline">
            Pending approvals
          </Link>
        </h2>
        <span className="font-mono text-xs text-muted-foreground tabular-nums">{items.length}</span>
      </div>
      {items.length === 0 ? (
        <p className="m-0 border-t px-4 py-3 text-sm text-muted-foreground">Nothing is pending.</p>
      ) : (
        <ul className="m-0 list-none p-0">
          {items.map((a) => {
            const here = a.id === currentId;
            return (
              <li key={a.id} className="border-t">
                <Link
                  href={approvalHref(tenantId, a)}
                  aria-current={here ? 'page' : undefined}
                  className={`grid gap-1.5 px-4 py-2.5 text-sm no-underline transition-colors hover:bg-card ${here ? 'bg-card text-foreground shadow-[inset_2px_0_0_var(--primary)]' : 'text-muted-foreground hover:text-foreground'}`}
                >
                  <span className="font-medium text-foreground [overflow-wrap:anywhere]">
                    {a.title}
                  </span>
                  <span className="flex items-center justify-between gap-2 text-xs">
                    <span
                      className={`rounded-[4px] px-1.5 py-0.5 ${a.kind === 'change_proposal' ? 'bg-info-soft text-info' : 'bg-person-soft text-person'}`}
                    >
                      {approvalKind(a)}
                    </span>
                    <span className="font-mono tabular-nums">{elapsed(a.requestedAt)}</span>
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </nav>
  );
}
