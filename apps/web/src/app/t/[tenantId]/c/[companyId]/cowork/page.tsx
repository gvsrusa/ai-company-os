import type { Metadata } from 'next';
import { Suspense } from 'react';
import { Company } from '@aicos/contracts';
import { TabNav } from '@/components/bits';
import { SectionTitle } from '@/components/catalog-bits';
import { api } from '@/server/api';
import { loadPeople, must } from '@/server/data';
import { CoworkComposer, CoworkComposerLoading } from './_composer/composer';
import { ActivitySummary } from './activity/activity-feed';
import { RosterSummary } from './team/roster-summary';
import { CoworkWork } from './work/work-inbox';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Cowork' };
export const dynamic = 'force-dynamic';

/**
 * The company Cowork landing (DECISIONS §1, Direction A): the composer and the work inbox on the
 * record side, the team and the last day's activity after it. Everything here is read from
 * existing records; nothing runs until a person launches it.
 */
export default async function CoworkPage({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
  searchParams: Promise<{ view?: string; work?: string; workCursor?: string; planner?: string }>;
}) {
  const { tenantId, companyId } = await params;
  const sp = await searchParams;
  const [company, people] = await Promise.all([
    api(Company, `/v1/companies/${encodeURIComponent(companyId)}`, { tenantId }).then(must),
    loadPeople(tenantId),
  ]);
  const cowork = `/t/${tenantId}/c/${companyId}/cowork`;
  return (
    <>
      <SectionTitle
        tenantId={tenantId}
        companyId={companyId}
        companyName={company.name}
        title="Cowork"
        lede={`Plan work for ${company.name}, then follow it to evidence. Nothing runs until you launch it.`}
      />
      <TabNav
        label="Cowork"
        current="work"
        tabs={[
          { key: 'work', text: 'Work' },
          { key: 'team', text: 'Team' },
          { key: 'activity', text: 'Activity' },
          { key: 'sessions', text: 'Sessions' },
        ]}
        href={(k) => (k === 'work' ? cowork : `${cowork}/${k}`)}
      />
      <CoworkWork
        tenantId={tenantId}
        companyId={companyId}
        people={people}
        base={cowork}
        searchParams={sp}
        keep={sp.planner ? { planner: sp.planner } : {}}
      >
        <Suspense fallback={<CoworkComposerLoading />}>
          <CoworkComposer tenantId={tenantId} companyId={companyId} planner={sp.planner} />
        </Suspense>
      </CoworkWork>
      <div className="grid gap-x-8 lg:grid-cols-2">
        <RosterSummary tenantId={tenantId} companyId={companyId} />
        <ActivitySummary tenantId={tenantId} companyId={companyId} people={people} />
      </div>
    </>
  );
}
