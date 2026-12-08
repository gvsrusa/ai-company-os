import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import {
  AgentList,
  Company,
  ConversationRoutineList,
  CoworkSessionDetail,
  RoutineOccurrencePage,
  SessionMessagePage,
} from '@aicos/contracts';
import { ActionForm } from '@/components/action-form';
import { PageHead, Section, StatusBadge } from '@/components/bits';
import { api } from '@/server/api';
import { canCreateProjects, loadMe, loadTenant, must } from '@/server/data';
import {
  DISPOSITION_TEXT,
  DISPOSITION_TONE,
  RECURRING_TEXT,
  RECURRING_TONE,
  dollars,
  scheduleText,
  utc,
  wall,
} from '../../../routines/model';
import { runNowAction } from './actions';
import { DraftEditor } from './draft-editor';
import { ORIGIN_TEXT, runNowText } from './model';

export const metadata: Metadata = { title: 'Routines of a conversation' };
export const dynamic = 'force-dynamic';

const quiet = 'm-0 text-[13px] text-muted-foreground';
const enc = encodeURIComponent;

/**
 * Cowork 19c (ADR-0231 addendum 2): every routine of one conversation with its own terms, next
 * trigger, remaining bound and ledger (each occurrence labelled scheduled, catch-up or Run now);
 * Run now for one approved routine; and a new routine from a preset and, optionally, selected
 * messages. Pause, resume, revise and cancel stay on each routine's own page (19b).
 */
export default async function ConversationRoutines({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
  searchParams: Promise<{ session?: string }>;
}) {
  const { tenantId, companyId } = await params;
  const { session: sessionId } = await searchParams;
  if (!sessionId) notFound();
  const t = { tenantId };
  const s$ = `/v1/cowork-sessions/${enc(sessionId)}`;
  const [tenant, me, company, detail, list] = await Promise.all([
    loadTenant(tenantId),
    loadMe(),
    api(Company, `/v1/companies/${enc(companyId)}`, t).then(must),
    api(CoworkSessionDetail, s$, t).then(must),
    api(ConversationRoutineList, `${s$}/routines`, t),
  ]);
  const { session } = detail;
  if (session.companyId !== companyId) notFound();
  const write = canCreateProjects(tenant.role);
  const [ledgers, history, agents] = await Promise.all([
    list.ok
      ? Promise.all(
          list.data.items.map((i) =>
            api(
              RoutineOccurrencePage,
              `/v1/recurring-routines/${enc(i.routine.id)}/occurrences?limit=10`,
              t,
            ),
          ),
        )
      : Promise.resolve([]),
    write ? api(SessionMessagePage, `${s$}/messages?limit=50`, t) : Promise.resolve(null),
    write ? api(AgentList, `/v1/companies/${enc(companyId)}/agents`, t) : Promise.resolve(null),
  ]);
  const here = `/t/${tenantId}/c/${companyId}/cowork/sessions/${enc(sessionId)}`;
  const routines = `/t/${tenantId}/c/${companyId}/routines/recurring`;
  const active = agents?.ok ? agents.data.items.filter((a) => a.status === 'active') : [];

  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}/c/${companyId}`}>{company.name}</Link> ›{' '}
        <Link href={`/t/${tenantId}/c/${companyId}/cowork/sessions`}>Sessions</Link> ›{' '}
        <Link href={here}>{session.title}</Link> › <span aria-current="page">Routines</span>
      </nav>
      <PageHead
        title="Routines of this conversation"
        meta={<span>Session in {session.project.name}</span>}
        lede="Each routine has its own schedule, caps and ledger. Run now starts one extra occurrence of the approved revision; it never moves the next scheduled trigger."
        readOnly={
          write ? undefined : 'Read-only: your role can read routines but not run or create them.'
        }
      />

      <Section id="conversation-routines" title="Routines">
        {!list.ok ? (
          <p className="notice m-0" role="alert">
            The routines could not be loaded: {list.problem.detail} Reload the page to try again.
          </p>
        ) : list.data.items.length === 0 ? (
          <p className={quiet}>This conversation has no routines yet.</p>
        ) : (
          <ul className="m-0 grid list-none gap-6 p-0">
            {list.data.items.map((item, n) => {
              const r = item.routine;
              const ledger = ledgers[n];
              return (
                <li
                  key={r.id}
                  id={`routine-${r.id}`}
                  tabIndex={-1}
                  className="grid gap-3 [overflow-wrap:anywhere]"
                >
                  <h3 className="m-0 flex flex-wrap items-center gap-2 text-base font-semibold">
                    <Link href={`${routines}/${enc(r.id)}`}>{r.title}</Link>
                    <StatusBadge
                      status={RECURRING_TONE[r.authority]}
                      text={RECURRING_TEXT[r.authority]}
                    />
                    {item.expired && <StatusBadge status="archived" text="Authority ended" />}
                  </h3>
                  <dl className="m-0 grid gap-x-6 gap-y-1 text-sm sm:grid-cols-[max-content_1fr]">
                    <dt className="text-muted-foreground">Schedule</dt>
                    <dd className="m-0">
                      {item.source?.kind === 'history' ? 'From selected messages · ' : ''}
                      {scheduleText(r.terms.schedule, r.terms.timeZone)} · revision {r.revision}
                    </dd>
                    <dt className="text-muted-foreground">Next trigger</dt>
                    <dd className="m-0">{r.next ? utc(r.next.dueAt) : 'None'}</dd>
                    <dt className="text-muted-foreground">Employee</dt>
                    <dd className="m-0">{r.employee.name}</dd>
                    <dt className="text-muted-foreground">Bound left</dt>
                    <dd className="m-0">
                      {dollars(item.remainingMicros)} of {dollars(r.terms.cumulativeCapMicros)} ·{' '}
                      {dollars(item.spentMicros)} spent
                    </dd>
                  </dl>
                  {item.canRunNow && (
                    <ActionForm
                      id={`run-now-${r.id}`}
                      action={runNowAction.bind(
                        null,
                        tenantId,
                        companyId,
                        session.id,
                        r.id,
                        r.revision,
                      )}
                      idempotencyKey={randomUUID()}
                      fields={[]}
                      submit="Run now"
                      pending="Starting…"
                      secondary
                      compact
                      confirm={{
                        title: `Run “${r.title}” now?`,
                        description: runNowText(item),
                        action: 'Run now',
                      }}
                    />
                  )}
                  {!ledger || !ledger.ok ? (
                    <p className="notice m-0" role="alert">
                      The ledger could not be loaded. Reload the page to try again.
                    </p>
                  ) : ledger.data.items.length === 0 ? (
                    <p className={quiet}>No occurrence yet.</p>
                  ) : (
                    <table className="text-sm">
                      <caption className="sr-only">Latest occurrences of {r.title}</caption>
                      <thead>
                        <tr>
                          <th scope="col" className="text-left">
                            When ({r.terms.timeZone})
                          </th>
                          <th scope="col" className="text-left">
                            Origin
                          </th>
                          <th scope="col" className="text-left">
                            Outcome
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {ledger.data.items.map((o) => (
                          <tr key={o.id} id={`occurrence-${o.id}`}>
                            <td className="tabular-nums">
                              {wall(o.localTime)}
                              {o.requestedBy === me.id ? ' · by you' : ''}
                            </td>
                            <td>{ORIGIN_TEXT[o.origin]}</td>
                            <td>
                              <StatusBadge
                                status={DISPOSITION_TONE[o.disposition]}
                                text={DISPOSITION_TEXT[o.disposition]}
                              />
                              {o.reason ? ` ${o.reason}` : ''}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Section>

      {write && (
        <Section id="conversation-routine-new" title="New routine">
          {!agents?.ok || !history?.ok ? (
            <p className="notice m-0" role="alert">
              The employees or messages could not be loaded. Reload the page to try again.
            </p>
          ) : active.length === 0 ? (
            <p className={quiet}>
              A routine needs an active AI employee.{' '}
              <Link href={`/t/${tenantId}/c/${companyId}`}>Open the company overview</Link> to add
              one.
            </p>
          ) : (
            <DraftEditor
              tenantId={tenantId}
              companyId={companyId}
              sessionId={session.id}
              approvalKey={randomUUID()}
              employees={active.map((a) => ({ value: a.id, label: `${a.name} (${a.roleTitle})` }))}
              messages={history.data.items.map((m) => ({
                id: m.id,
                sequence: m.sequence,
                body: m.body,
                mine: m.authorId === me.id,
              }))}
            />
          )}
        </Section>
      )}
    </>
  );
}
