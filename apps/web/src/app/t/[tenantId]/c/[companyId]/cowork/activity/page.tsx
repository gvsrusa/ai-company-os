import type { Metadata } from 'next';
import { Company } from '@aicos/contracts';
import { TabNav } from '@/components/bits';
import { SectionTitle } from '@/components/catalog-bits';
import { Button } from '@/components/ui/button';
import { api } from '@/server/api';
import { loadPeople, must } from '@/server/data';
import { ACTIVITY_WINDOWS, ActivityLog, windowStart } from './activity-feed';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Cowork activity' };
export const dynamic = 'force-dynamic';

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Cowork activity (DECISIONS §4, 03): what people and AI employees did across the company, each
 * line opening the exact record it was read from (a run event on the timeline page that holds it,
 * a task's recorded transition). Read from Changes; nothing is stored for it.
 */
export default async function CoworkActivity({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
  searchParams: Promise<{ window?: string; since?: string; cursor?: string }>;
}) {
  const { tenantId, companyId } = await params;
  const sp = await searchParams;
  const preset = ACTIVITY_WINDOWS.find((w) => w.value === sp.window) ?? ACTIVITY_WINDOWS[0];
  // A paging session keeps its `since` in the URL so later pages read the same window.
  const since =
    sp.cursor && sp.since && ISO.test(sp.since)
      ? sp.since
      : windowStart(preset.ms);
  const [company, people] = await Promise.all([
    api(Company, `/v1/companies/${encodeURIComponent(companyId)}`, { tenantId }).then(must),
    loadPeople(tenantId),
  ]);
  const cowork = `/t/${tenantId}/c/${companyId}/cowork`;
  const here = (cursor?: string) =>
    `${cowork}/activity?${new URLSearchParams({
      window: preset.value,
      ...(cursor ? { since, cursor } : {}),
    })}#activity-h`;
  return (
    <>
      <SectionTitle
        tenantId={tenantId}
        companyId={companyId}
        companyName={company.name}
        title="Cowork activity"
        lede="What people and AI employees did across this company, oldest first. Each line opens the record it was read from."
      />
      <TabNav
        label="Cowork"
        current="activity"
        tabs={[
          { key: 'work', text: 'Work' },
          { key: 'team', text: 'Team' },
          { key: 'activity', text: 'Activity' },
        ]}
        href={(k) => (k === 'work' ? cowork : `${cowork}/${k}`)}
      />
      <form
        method="get"
        action={`${cowork}/activity#activity-h`}
        aria-label="Choose the window"
        className="mb-5 flex flex-wrap items-end gap-3"
      >
        <div className="field min-w-44 sm:max-w-56">
          <label htmlFor="activity-window">Since</label>
          <select id="activity-window" name="window" defaultValue={preset.value}>
            {ACTIVITY_WINDOWS.map((w) => (
              <option key={w.value} value={w.value}>
                {w.text}
              </option>
            ))}
          </select>
        </div>
        <Button type="submit" variant="outline" size="lg">
          Show activity
        </Button>
      </form>
      <ActivityLog
        tenantId={tenantId}
        companyId={companyId}
        people={people}
        since={since}
        cursor={sp.cursor}
        here={here}
      />
    </>
  );
}
