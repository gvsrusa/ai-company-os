import Link from 'next/link';
import type { z } from 'zod';
import type { ApprovalList } from '@aicos/contracts';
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

/** Each decision is made on its own record, where the evidence is. */
export function approvalHref(tenantId: string, a: Approval) {
  switch (a.kind) {
    case 'change_proposal':
      return `/t/${tenantId}/i/${a.subject.interfaceId}`;
    case 'access_grant':
      return `/t/${tenantId}/a/${a.subject.applicationId}`;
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
    <section className="waiting" aria-labelledby="waiting-h">
      <h2 id="waiting-h">Waiting for you ({items.length})</h2>
      <ul>
        {items.map((a) => {
          const company = companyName?.(a.companyId);
          return (
            <li key={`${a.kind}-${a.id}`}>
              <span>
                <strong>{approvalKind(a)}</strong> · {a.title}{' '}
                <span className="meta">
                  · {company ? `${company} · ` : ''}waiting {elapsed(a.requestedAt)}
                </span>
              </span>
              <Link className="row-link" href={approvalHref(tenantId, a)}>
                {a.kind === 'task_review' ? 'Review task' : 'Open approval'}
                <span className="sr-only">: {a.title}</span>
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
