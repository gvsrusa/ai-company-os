import Link from 'next/link';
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
    <Section
      id="waiting-h"
      title="Waiting for you"
      count={items.length}
      className="mb-5 border-l-[3px] border-l-warning"
    >
      <ul className="m-0 list-none divide-y p-0">
        {items.map((a) => {
          const company = companyName?.(a.companyId);
          return (
            <li
              key={`${a.kind}-${a.id}`}
              className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-1.5"
            >
              <span className="min-w-52 flex-1">
                <strong className="font-semibold">{approvalKind(a)}</strong> · {a.title}
              </span>
              <span className="text-muted-foreground">
                {company ? `${company} · ` : ''}waiting {elapsed(a.requestedAt)}
              </span>
              <Link
                data-slot="button"
                className={buttonVariants({ variant: 'outline', size: 'sm' })}
                href={approvalHref(tenantId, a)}
              >
                {a.kind === 'task_review' ? 'Review task' : 'Open approval'}
                <span className="sr-only">: {a.title}</span>
              </Link>
            </li>
          );
        })}
      </ul>
    </Section>
  );
}
