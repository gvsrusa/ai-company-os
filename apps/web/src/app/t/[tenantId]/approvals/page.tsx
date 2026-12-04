import { CircleCheck } from 'lucide-react';
import Link from 'next/link';
import { ApprovalList, CompanyPage } from '@aicos/contracts';
import { ago } from '@/components/chrome';
import { PageHead, Section } from '@/components/bits';
import { Paged } from '@/components/paged';
import { TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { approvalDetail, approvalHref, approvalKind, type Approval } from '@/components/approvals';
import { api } from '@/server/api';
import { loadMe, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Approvals' };

export const dynamic = 'force-dynamic';

/** Approval center (OPS-003): every pending human decision, decided on its own record. */
export default async function Approvals({ params }: { params: Promise<{ tenantId: string }> }) {
  const { tenantId } = await params;
  const t = encodeURIComponent(tenantId);
  const [tenant, list, companies, me] = await Promise.all([
    loadTenant(tenantId),
    api(ApprovalList, `/v1/tenants/${t}/approvals`, { tenantId }).then(must),
    api(CompanyPage, `/v1/tenants/${t}/companies?limit=50`).then(must),
    loadMe(),
  ]);
  const company = new Map(companies.items.map((c) => [c.id, c.name]));
  const missing = new Set(
    list.items.map((item) => item.companyId).filter((id) => !company.has(id)),
  );
  let cursor = companies.nextCursor;
  while (missing.size && cursor) {
    const page = must(
      await api(
        CompanyPage,
        `/v1/tenants/${t}/companies?limit=100&cursor=${encodeURIComponent(cursor)}`,
      ),
    );
    for (const c of page.items) {
      company.set(c.id, c.name);
      missing.delete(c.id);
    }
    cursor = page.nextCursor;
  }
  const yours = list.items.filter((a) => a.canDecide);
  const others = list.items.filter((a) => !a.canDecide);
  const rows = (items: Approval[], label: string) => (
    <Paged
      label={label}
      className="sm:table-fixed"
      head={
        <TableHeader>
          <TableRow>
            <TableHead className="pl-4 sm:w-[42%]">Request</TableHead>
            <TableHead className="hidden sm:table-cell sm:w-[33%]">Status</TableHead>
            <TableHead className="hidden sm:table-cell sm:w-[13%]">Company</TableHead>
            <TableHead className="pr-4 sm:w-[12%]">Waiting since</TableHead>
          </TableRow>
        </TableHeader>
      }
      rows={items.map((a) => ({
        key: `${a.kind}-${a.id}`,
        text: `${a.title} ${approvalKind(a)} ${company.get(a.companyId) ?? ''}`,
        node: (
          <TableRow key={`${a.kind}-${a.id}`}>
            <TableCell className="pl-4 whitespace-normal [overflow-wrap:anywhere]">
              <Link href={approvalHref(tenantId, a)}>{a.title}</Link>
              <span className="block text-xs text-muted-foreground">{approvalKind(a)}</span>
              {/* Narrow screens: status and company ride under the title. */}
              <span className="block text-[13px] whitespace-normal text-muted-foreground sm:hidden">
                {a.detail ? `${approvalDetail(a, me.id)} · ` : ''}
                {company.get(a.companyId) ?? 'Company'}
              </span>
            </TableCell>
            <TableCell className="hidden whitespace-normal sm:table-cell">
              {a.detail ? approvalDetail(a, me.id) : '—'}
            </TableCell>
            <TableCell className="hidden truncate text-muted-foreground sm:table-cell">
              <Link href={`/t/${tenantId}/c/${a.companyId}`}>
                {company.get(a.companyId) ?? 'View company'}
              </Link>
            </TableCell>
            <TableCell className="pr-4 text-muted-foreground">{ago(a.requestedAt)}</TableCell>
          </TableRow>
        ),
      }))}
    />
  );
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}`}>{tenant.name}</Link> › <span>Approvals</span>
      </nav>
      <PageHead
        icon={<CircleCheck />}
        title="Approvals"
        lede="Decisions people and agents are waiting on. Open one to decide it on its own record."
        readOnly={
          tenant.role === 'auditor'
            ? 'Read-only: auditors can see approvals but not decide them.'
            : undefined
        }
      />
      <div className="grid gap-5">
        <Section id="yours-h" title="Waiting for you" count={yours.length}>
          {yours.length === 0 ? (
            <p className="m-0 px-4 py-5 text-muted-foreground">
              Nothing is waiting for your decision.
            </p>
          ) : (
            rows(yours, 'approvals waiting for you')
          )}
        </Section>
        <Section id="others-h" title="Waiting for someone else" count={others.length}>
          {others.length === 0 ? (
            <p className="m-0 px-4 py-5 text-muted-foreground">Nothing else is pending.</p>
          ) : (
            rows(others, 'approvals waiting for someone else')
          )}
        </Section>
      </div>
      <details className="mt-5 max-w-[68ch] text-muted-foreground">
        <summary className="cursor-pointer font-medium text-foreground">How approvals work</summary>
        <p className="mt-1.5 mb-0">
          You don’t decide something you raised yourself, unless the company allows a sole approver
          and nobody else holds the approver role. High-risk actions such as merging a pull request
          run only after the approvals their policy requires.
        </p>
      </details>
    </>
  );
}
