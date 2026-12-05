import Link from 'next/link';
import { ListPane } from '@/components/list-pane';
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
                  {company ? `${company}, ` : ''}waiting {elapsed(a.requestedAt)}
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
 * The approval queue beside an open record (Panes, ADR-0213): every pending decision grouped by
 * kind, the open one marked. Wide screens only; narrower, the breadcrumb leads back to the list.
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
  const kinds = [...new Set(items.map(approvalKind))];
  return (
    <ListPane
      label="Approval queue"
      title="Pending approvals"
      href={`/t/${tenantId}/approvals`}
      count={items.length}
      currentId={currentId}
      groups={kinds.map((k) => ({
        name: k,
        items: items
          .filter((a) => approvalKind(a) === k)
          .map((a) => ({
            id: a.id,
            href: approvalHref(tenantId, a),
            title: a.title,
            state: 'pending',
            right: elapsed(a.requestedAt),
          })),
      }))}
      foot={items.length === 0 ? 'Nothing is pending.' : undefined}
    />
  );
}
