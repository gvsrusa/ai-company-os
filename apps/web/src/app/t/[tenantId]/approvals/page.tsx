import Link from 'next/link';
import { ApprovalList, CompanyPage } from '@aicos/contracts';
import { ago } from '@/components/chrome';
import { approvalHref, approvalKind, type Approval } from '@/components/approvals';
import { api } from '@/server/api';
import { must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Approvals' };

export const dynamic = 'force-dynamic';

/** Approval center (OPS-003): every pending human decision, decided on its own record. */
export default async function Approvals({ params }: { params: Promise<{ tenantId: string }> }) {
  const { tenantId } = await params;
  const t = encodeURIComponent(tenantId);
  const [list, companies] = await Promise.all([
    api(ApprovalList, `/v1/tenants/${t}/approvals`, { tenantId }).then(must),
    api(CompanyPage, `/v1/tenants/${t}/companies?limit=50`).then(must),
  ]);
  const company = new Map(companies.items.map((c) => [c.id, c.name]));
  const yours = list.items.filter((a) => a.canDecide);
  const others = list.items.filter((a) => !a.canDecide);
  const rows = (items: Approval[]) => (
    <ul className="rows appr">
      {items.map((a) => (
        <li key={`${a.kind}-${a.id}`}>
          <Link href={approvalHref(tenantId, a)}>{a.title}</Link>
          <span className="meta facts">
            {approvalKind(a)}
            {a.detail ? ` · ${a.detail}` : ''}
          </span>
          <span className="meta">{company.get(a.companyId) ?? ''}</span>
          <span className="meta r-time">
            <span className="sr-only">Waiting since </span>
            {ago(a.requestedAt)}
          </span>
        </li>
      ))}
    </ul>
  );
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <span aria-current="page">Approvals</span>
      </nav>
      <div className="page-intro">
        <h1>Approvals</h1>
        <p className="lede">
          Decisions people and agents are waiting on. Open one to decide it on its own record.
        </p>
        <details className="how">
          <summary>How approvals work</summary>
          <p>
            You never decide something you raised yourself. High-risk actions such as merging a pull
            request run only after the approvals their policy requires.
          </p>
        </details>
      </div>
      <section className="band" aria-labelledby="yours-h">
        <h2 id="yours-h">Waiting for you ({yours.length})</h2>
        {yours.length === 0 ? (
          <p className="band-empty">Nothing is waiting for your decision.</p>
        ) : (
          rows(yours)
        )}
      </section>
      <section className="band" aria-labelledby="others-h">
        <h2 id="others-h">Waiting for someone else ({others.length})</h2>
        {others.length === 0 ? (
          <p className="band-empty">Nothing else is pending.</p>
        ) : (
          rows(others)
        )}
      </section>
    </>
  );
}
