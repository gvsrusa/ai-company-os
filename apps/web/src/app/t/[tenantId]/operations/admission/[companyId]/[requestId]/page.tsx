import Link from 'next/link';
import type { Metadata } from 'next';
import { AdmissionRequestStatus, Company, CompanyAdmissionLimits } from '@aicos/contracts';
import { PageHead } from '@/components/bits';
import { when } from '@/components/chrome';
import { ListPane, type PaneGroup } from '@/components/list-pane';
import { buttonVariants } from '@/components/ui/button';
import { api } from '@/server/api';
import { loadTenant, must } from '@/server/data';
import { RequestRecord } from '../../../request-record';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Admission request' };
export const dynamic = 'force-dynamic';

const GROUPS = [
  ['reconciliationRequired', 'Needs reconciliation'],
  ['held', 'Held'],
  ['queued', 'Queued'],
  ['expired', 'Expired'],
] as const;

/**
 * Cowork 15b: one admission request of one company, beside that company's waiting and unresolved
 * requests (Panes, ADR-0213). A read never changes the request; reloading re-reads the same
 * durable record. Another company's or tenant's request is the same "not found".
 */
export default async function AdmissionRequestPage({
  params,
}: {
  params: Promise<{ tenantId: string; companyId: string; requestId: string }>;
}) {
  const { tenantId, companyId, requestId } = await params;
  const t = { tenantId };
  const c$ = `/v1/companies/${encodeURIComponent(companyId)}`;
  const [tenant, r, company, list] = await Promise.all([
    loadTenant(tenantId),
    api(
      AdmissionRequestStatus,
      `${c$}/admission-requests/${encodeURIComponent(requestId)}`,
      t,
    ).then(must),
    api(Company, c$, t).then(must),
    // If the list cannot be read, only the pane disappears (ADR-0213).
    api(CompanyAdmissionLimits, `${c$}/admission-limits`, t),
  ]);
  const ops = `/t/${tenantId}/operations`;
  const readAt = new Date().toISOString();
  const href = (id: string) =>
    `${ops}/admission/${encodeURIComponent(companyId)}/${encodeURIComponent(id)}`;
  const requests = list.ok ? list.data.requests : [];
  const listed = requests.some((x) => x.requestId === r.requestId);
  const groups: PaneGroup[] = [
    ...(listed
      ? []
      : [
          {
            name: 'This request',
            items: [{ id: r.requestId, href: href(r.requestId), title: r.taskTitle }],
          },
        ]),
    ...GROUPS.map(([d, name]) => ({
      name,
      items: requests
        .filter((x) => x.disposition === d)
        .map((x) => ({ id: x.requestId, href: href(x.requestId), title: x.taskTitle })),
    })),
  ];
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}`}>{tenant.name}</Link> › <Link href={ops}>Operations</Link> ›{' '}
        <Link href={`${ops}#admission-h`}>{company.name}: new task runs</Link> ›{' '}
        <span aria-current="page">Admission request</span>
      </nav>
      <div className="pane-split">
        <div className="pane-record">
          <PageHead
            title={r.taskTitle}
            meta={
              <>
                <span>Admission request for {company.name}</span>
                <span>
                  Read <time dateTime={readAt}>{when(readAt)}</time>
                </span>
              </>
            }
            actions={
              <Link
                className={buttonVariants({ variant: 'outline', size: 'sm' })}
                href={href(r.requestId)}
                prefetch={false}
              >
                Refresh
              </Link>
            }
          />
          <RequestRecord tenantId={tenantId} r={r} />
        </div>
        {list.ok && (
          <ListPane
            label={`Waiting and unresolved requests of ${company.name}`}
            title="Waiting to start"
            href={`${ops}#admission-h`}
            count={requests.length}
            groups={groups}
            currentId={r.requestId}
          />
        )}
      </div>
    </>
  );
}
