import Link from 'next/link';
import { Section } from '@/components/bits';
import { StatusWord } from '@/components/map/status-word';
import {
  GROUPS,
  UNAVAILABLE,
  rosterGroup,
  rosterStatus,
  teamHref,
  type RosterEntry,
} from './roster';
import { readRoster, type RosterRead } from './roster-data';

/**
 * The Cowork landing's view of the team (DECISIONS.md §4 "02"): how many employees are working,
 * waiting for a person or able to start, and the first few by name, each opening the Team record.
 * `RosterSummary` reads the roster itself; `RosterSummaryView` renders a read the caller already
 * has. A failed read says "Status unavailable" and never "Idle".
 */
export async function RosterSummary(props: { tenantId: string; companyId: string; rows?: number }) {
  const read = await readRoster(props.tenantId, props.companyId);
  return <RosterSummaryView {...props} read={read} />;
}

export function RosterSummaryView({
  tenantId,
  companyId,
  read,
  rows = 6,
}: {
  tenantId: string;
  companyId: string;
  read: RosterRead;
  rows?: number;
}) {
  const team = teamHref(tenantId, companyId);
  const list: { agentId: string; name: string; entry: RosterEntry }[] =
    read.kind === 'ok'
      ? read.page.items.map((e) => ({ agentId: e.agentId, name: e.name, entry: e }))
      : read.kind === 'unavailable'
        ? (read.employees ?? []).map((e) => ({ ...e, entry: null }))
        : [];
  const counts = GROUPS.map(
    (g) => [g, list.filter((r) => rosterGroup(r.entry) === g).length] as const,
  )
    .filter(([, n]) => n > 0)
    .map(([g, n]) => `${n.toLocaleString('en')} ${g.toLowerCase()}`);
  const more = read.kind === 'ok' && read.page.nextCursor !== null;
  return (
    <Section
      id="cowork-team-h"
      title="Team"
      action={<Link href={team}>Open Team</Link>}
      {...(read.kind === 'ok' && !more ? { count: list.length } : {})}
    >
      {read.kind === 'unavailable' && (
        <p className="m-0 px-4 py-2 text-[13px]">
          <StatusWord status={UNAVAILABLE} />{' '}
          <span className="text-muted-foreground">
            The roster could not be read. <Link href={team}>Try again</Link>
          </span>
        </p>
      )}
      {read.kind === 'ok' && list.length === 0 && (
        <p className="m-0 px-4 py-2 text-[13px] text-muted-foreground">
          This company has no AI employees yet.{' '}
          <Link href={`/t/${tenantId}/c/${companyId}/agents`}>Open AI employees</Link>
        </p>
      )}
      {counts.length > 0 && (
        <p className="m-0 px-4 py-2 text-[13px] text-muted-foreground tabular-nums">
          {counts.join(' · ')}
          {more && ' (first page of the roster)'}
        </p>
      )}
      {list.length > 0 && (
        <ul className="m-0 list-none p-0">
          {list.slice(0, rows).map((r) => (
            <li key={r.agentId} className="flex items-center justify-between gap-3 px-4 py-1.5">
              <Link
                href={`${teamHref(tenantId, companyId, { agent: r.agentId })}#employee`}
                className="min-w-0 break-words"
              >
                {r.name}
              </Link>
              <StatusWord status={rosterStatus(r.entry)} />
            </li>
          ))}
        </ul>
      )}
      {list.length > rows && (
        <p className="m-0 px-4 py-2 text-[13px]">
          <Link href={team}>
            All {list.length.toLocaleString('en')}
            {more ? '+' : ''} employees
          </Link>
        </p>
      )}
    </Section>
  );
}
