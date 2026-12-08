import { TabNav } from '@/components/bits';

/**
 * The objective's tabs (Cowork DECISIONS §1, direction C): Overview stays the default; Team opens
 * an applied plan as a board. Each tab is its own URL and carries the `draft` selection.
 */
export function ObjectiveTabs({
  tenantId,
  objectiveId,
  current,
  draftId,
}: {
  tenantId: string;
  objectiveId: string;
  current: 'overview' | 'team';
  draftId?: string | undefined;
}) {
  const base = `/t/${tenantId}/o/${objectiveId}`;
  const q = draftId ? `?${new URLSearchParams({ draft: draftId })}` : '';
  return (
    <TabNav
      label="Objective"
      current={current}
      tabs={[
        { key: 'overview', text: 'Overview' },
        { key: 'team', text: 'Team' },
      ]}
      href={(k) => (k === 'team' ? `${base}/team${q}` : `${base}${q}`)}
    />
  );
}
