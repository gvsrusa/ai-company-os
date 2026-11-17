import Link from 'next/link';
import type { z } from 'zod';
import { ApprovalList } from '@aicos/contracts';
import { label as cap, when } from '@/components/chrome';
import { api } from '@/server/api';
import { must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Approvals' };

export const dynamic = 'force-dynamic';

const label = (s: string) => cap(s.replace(/_/g, ' '));
const KIND: Record<string, string> = {
  change_proposal: 'Contract change',
  access_grant: 'Access request',
  capability_decision: 'Capability request',
  capability_verification: 'Consumer verification',
  task_review: 'Work review',
  gated_action: 'Gated action',
};

function href(tenantId: string, a: z.infer<typeof ApprovalList>['items'][number]) {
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

/** Approval center (OPS-003): every pending human decision, decided on its own record. */
export default async function Approvals({ params }: { params: Promise<{ tenantId: string }> }) {
  const { tenantId } = await params;
  const list = must(
    await api(ApprovalList, `/v1/tenants/${encodeURIComponent(tenantId)}/approvals`, { tenantId }),
  );
  const yours = list.items.filter((a) => a.canDecide);
  const others = list.items.filter((a) => !a.canDecide);
  const table = (items: typeof list.items, caption: string) => (
    <table className="table">
      <caption className="sr-only">{caption}</caption>
      <thead>
        <tr>
          <th scope="col">Decision</th>
          <th scope="col">Type</th>
          <th scope="col">Details</th>
          <th scope="col">Waiting since</th>
        </tr>
      </thead>
      <tbody>
        {items.map((a) => (
          <tr key={`${a.kind}-${a.id}`}>
            <td>
              <Link href={href(tenantId, a)}>{a.title}</Link>
            </td>
            <td>{KIND[a.kind] ?? label(a.kind)}</td>
            <td>{a.detail}</td>
            <td>{when(a.requestedAt)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
  return (
    <>
      <h1>Approvals</h1>
      <p className="hint">
        Decisions people and agents are waiting on. Open one to decide it on its own record, where
        the evidence is. You never decide something you raised yourself. High-risk actions such as
        merging a pull request run only after the approvals their policy requires.
      </p>
      <section className="section" aria-labelledby="yours-h">
        <h2 id="yours-h">Waiting for you</h2>
        {yours.length === 0 ? (
          <p className="empty">Nothing is waiting for your decision.</p>
        ) : (
          table(yours, 'Decisions you can make')
        )}
      </section>
      <section className="section" aria-labelledby="others-h">
        <h2 id="others-h">Waiting for someone else</h2>
        {others.length === 0 ? (
          <p className="empty">Nothing else is pending.</p>
        ) : (
          table(others, 'Decisions others must make')
        )}
      </section>
    </>
  );
}
