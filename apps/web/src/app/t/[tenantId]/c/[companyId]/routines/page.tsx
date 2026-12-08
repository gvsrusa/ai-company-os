import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import type { Metadata } from 'next';
import { AgentList, OneShotRoutineList, ProjectPage, RecurringRoutineList } from '@aicos/contracts';
import { PageHead, Section, StatusBadge } from '@/components/bits';
import { api } from '@/server/api';
import { canCreateProjects, loadTenant, must } from '@/server/data';
import { RoutineEditor } from './editor';
import {
  AUTHORITY_TEXT,
  AUTHORITY_TONE,
  DISPOSITION_TEXT,
  DISPOSITION_TONE,
  RECURRING_TEXT,
  RECURRING_TONE,
  dollars,
  scheduleText,
  utc,
  wall,
} from './model';

export const metadata: Metadata = { title: 'Routines' };
export const dynamic = 'force-dynamic';

const quiet = 'm-0 text-[13px] text-muted-foreground';

/**
 * Cowork 19a (ADR-0231): one-shot routines of this company. Each row keeps the routine's
 * authority (enabled, consumed…) apart from what its occurrence did (queued, skipped…). People
 * who may start work preview and approve a new one below; auditors read only.
 */
export default async function Routines({
  params,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
}) {
  const { tenantId, companyId } = await params;
  const t = { tenantId };
  const c = encodeURIComponent(companyId);
  const [tenant, list, recurring] = await Promise.all([
    loadTenant(tenantId),
    api(OneShotRoutineList, `/v1/companies/${c}/routines`, t).then(must),
    api(RecurringRoutineList, `/v1/companies/${c}/recurring-routines`, t).then(must),
  ]);
  const write = canCreateProjects(tenant.role);
  const [projects, agents] = write
    ? await Promise.all([
        api(ProjectPage, `/v1/companies/${c}/projects?limit=100`, t),
        api(AgentList, `/v1/companies/${c}/agents`, t),
      ])
    : [null, null];
  const base = `/t/${tenantId}/c/${companyId}/routines`;
  return (
    <>
      <PageHead
        title="Routines"
        lede="Scheduled work, approved with its times, employee and maximum spend. A one-shot fires at most once; a recurring schedule starts at most one task per approved instant."
        readOnly={
          write ? undefined : 'Read-only: approving a routine needs an owner, admin or member role.'
        }
      />
      <Section id="routines-list" title="Routines" count={list.items.length}>
        {list.items.length === 0 ? (
          <p className={quiet}>No routine yet. Nothing is scheduled for this company.</p>
        ) : (
          <ul className="m-0 grid list-none gap-0 p-0">
            {list.items.map((r) => (
              <li key={r.id} className="inbox-row">
                <div className="grid min-w-0 gap-1">
                  <Link href={`${base}/${r.id}`} className="font-medium [overflow-wrap:anywhere]">
                    {r.title}
                  </Link>
                  <p className={quiet}>
                    {wall(r.schedule.localTime)} {r.schedule.timeZone} ·{' '}
                    <span className="tabular-nums">{utc(r.schedule.dueAt)}</span> ·{' '}
                    {r.employee.name} · max {dollars(r.spendLimitMicros)}
                  </p>
                </div>
                <div className="grid justify-items-end gap-1">
                  <StatusBadge
                    status={AUTHORITY_TONE[r.authority]}
                    text={AUTHORITY_TEXT[r.authority]}
                  />
                  <StatusBadge
                    status={DISPOSITION_TONE[r.disposition]}
                    text={DISPOSITION_TEXT[r.disposition]}
                  />
                </div>
              </li>
            ))}
          </ul>
        )}
      </Section>
      <Section id="recurring-list" title="Recurring schedules" count={recurring.items.length}>
        {recurring.items.length === 0 ? (
          <p className={quiet}>No recurring schedule yet.</p>
        ) : (
          <ul className="m-0 grid list-none gap-0 p-0">
            {recurring.items.map((r) => (
              <li key={r.id} className="inbox-row">
                <div className="grid min-w-0 gap-1">
                  <Link
                    href={`${base}/recurring/${r.id}`}
                    className="font-medium [overflow-wrap:anywhere]"
                  >
                    {r.title}
                  </Link>
                  <p className={quiet}>
                    {scheduleText(r.terms.schedule, r.terms.timeZone)} · {r.employee.name} ·{' '}
                    {r.next ? (
                      <span className="tabular-nums">next {utc(r.next.dueAt)}</span>
                    ) : (
                      'nothing waiting'
                    )}
                    {r.origin.kind === 'agent' ? ' · proposed by an AI employee' : ''}
                  </p>
                </div>
                <div className="grid justify-items-end gap-1">
                  <StatusBadge
                    status={RECURRING_TONE[r.authority]}
                    text={RECURRING_TEXT[r.authority]}
                  />
                  {r.lastOccurrence && (
                    <StatusBadge
                      status={DISPOSITION_TONE[r.lastOccurrence.disposition]}
                      text={`Last: ${DISPOSITION_TEXT[r.lastOccurrence.disposition]}`}
                    />
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Section>
      {write && (
        <p className="m-0">
          <Link href={`${base}/recurring/new`}>Schedule recurring work</Link>
        </p>
      )}
      {write && (
        <Section id="routines-new" title="Schedule one occurrence">
          {!projects?.ok || !agents?.ok ? (
            <p className="notice m-0" role="alert">
              The projects and employees of this company could not be loaded:{' '}
              {(!projects?.ok ? projects?.problem.detail : undefined) ??
                (!agents?.ok ? agents?.problem.detail : undefined)}{' '}
              Reload the page to try again.
            </p>
          ) : (
            (() => {
              const open = projects.data.items.filter((p) => p.status !== 'archived');
              const active = agents.data.items.filter((a) => a.status === 'active');
              if (open.length === 0 || active.length === 0)
                return (
                  <p className={quiet}>
                    A routine needs an open project and an active AI employee.{' '}
                    <Link href={`/t/${tenantId}/c/${companyId}`}>Open the company overview</Link> to
                    add them.
                  </p>
                );
              return (
                <RoutineEditor
                  tenantId={tenantId}
                  companyId={companyId}
                  approvalKey={randomUUID()}
                  projects={open.map((p) => ({ value: p.id, label: p.name }))}
                  employees={active.map((a) => ({
                    value: a.id,
                    label: `${a.name} (${a.roleTitle})`,
                  }))}
                />
              );
            })()
          )}
        </Section>
      )}
    </>
  );
}
