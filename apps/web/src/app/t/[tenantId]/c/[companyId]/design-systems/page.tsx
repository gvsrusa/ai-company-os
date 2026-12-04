import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { Palette, Plus } from 'lucide-react';
import { Company, DesignSystemList } from '@aicos/contracts';
import { when } from '@/components/chrome';
import { Mono, Section } from '@/components/bits';
import { FormOverlay } from '@/components/overlay';
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ActionForm } from '@/components/action-form';
import { createDesignSystemAction } from '@/app/design-actions';
import { SectionTitle } from '@/components/catalog-bits';
import { api } from '@/server/api';
import { canCreateProjects, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';
import { Paged } from '@/components/paged';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Design systems' };

export const dynamic = 'force-dynamic';

/** DES-005: the company's design systems; versions and reuse are on each system's page. */
export default async function DesignSystemsPage({
  params,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
}) {
  const { tenantId, companyId } = await params;
  const t = { tenantId };
  const c = encodeURIComponent(companyId);
  const [tenant, company, systems] = await Promise.all([
    loadTenant(tenantId),
    api(Company, `/v1/companies/${c}`, t).then(must),
    api(DesignSystemList, `/v1/companies/${c}/design-systems`, t).then(must),
  ]);
  const write = canCreateProjects(tenant.role);
  // The same dialog opens from the page head and from the empty state.
  const newSystem = (text: string) => (
    <FormOverlay
      trigger={
        <>
          <Plus aria-hidden="true" />
          {text}
        </>
      }
      variant="default"
      title="New design system"
    >
      <ActionForm
        id="ds-new"
        action={createDesignSystemAction.bind(null, tenantId, companyId)}
        idempotencyKey={randomUUID()}
        submit="Create design system"
        pending="Creating…"
        fields={[
          {
            kind: 'text',
            name: 'name',
            label: 'Design system name',
            required: true,
            maxLength: 200,
          },
        ]}
      />
    </FormOverlay>
  );
  return (
    <>
      <SectionTitle
        tenantId={tenantId}
        companyId={companyId}
        companyName={company.name}
        title="Design systems"
        lede="Versioned design tokens and components. Projects adopt a version; their design briefs render concepts and implementation reviews with its tokens."
        readOnly={write ? undefined : 'Read-only: owners, admins and members make changes.'}
        actions={write && systems.items.length > 0 && newSystem('New design system')}
      />
      <Section id="ds-list-h" title="Design systems" count={systems.items.length}>
        {systems.items.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Palette aria-hidden="true" />
              </EmptyMedia>
              <EmptyTitle>No design systems yet.</EmptyTitle>
            </EmptyHeader>
            {write && <EmptyContent>{newSystem('Create the first design system')}</EmptyContent>}
          </Empty>
        ) : (
          <Paged
            label="design systems"
            head={
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-4">Name</TableHead>
                  <TableHead>Latest version</TableHead>
                  <TableHead className="pr-4">Created</TableHead>
                </TableRow>
              </TableHeader>
            }
            rows={systems.items.map((s) => ({
              key: s.id,
              text: s.name,
              node: (
                <TableRow key={s.id}>
                  <TableCell className="pl-4 font-semibold">
                    <Link href={`/t/${tenantId}/ds/${s.id}`}>{s.name}</Link>
                  </TableCell>
                  <TableCell className={s.latestVersion ? '' : 'text-muted-foreground'}>
                    {s.latestVersion ? <Mono>{s.latestVersion}</Mono> : 'None published'}
                  </TableCell>
                  <TableCell className="pr-4">
                    <span className="tabular-nums">{when(s.createdAt)}</span>
                  </TableCell>
                </TableRow>
              ),
            }))}
          />
        )}
      </Section>
    </>
  );
}
