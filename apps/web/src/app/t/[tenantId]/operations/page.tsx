import {
  ApprovalList,
  AuditEventPage,
  DeliveryCost,
  MonthlyUsage,
  OperationsSummary,
} from '@aicos/contracts';
import { Peek } from '@/components/peek';
import { Activity, CircleAlert, TriangleAlert } from 'lucide-react';
import Link from 'next/link';
import { label as cap, usd, when } from '@/components/chrome';
import { Mono, PageHead, Section, TabNav } from '@/components/bits';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { api } from '@/server/api';
import { personLabel } from '@/components/person';
import { canManageCompanies, loadPeople, loadTenant, must } from '@/server/data';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { FormOverlay } from '@/components/overlay';
import { ActionForm } from '@/components/action-form';
import { setSpendLimitAction, setSpendTargetAction } from './actions';
import { monthLabel, recentMonths, spendStatus, usdInput } from './spend';
import { DeliveryCostSection } from './delivery-cost';
import { AdmissionSection } from './admission';
import { MonitorSection } from './monitor';
import type { Metadata } from 'next';
import type { z } from 'zod';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Operations' };

export const dynamic = 'force-dynamic';

const label = (s: string) => cap(s.replace(/_/g, ' '));
/** "approval_request.approved" → "Approval request approved". */
const actionLabel = (s: string) => label(s.replace(/[._]/g, ' '));
const n = (v: number) => v.toLocaleString('en-US');
const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const;
const SUBJECT: Record<string, string> = {
  approval_policy: 'Approval policies',
  execution_policy: 'Agent execution policy',
  access_grants: 'Access grants',
  worker_pools: 'Private worker pools',
};
const TABS = ['health', 'usage', 'audit'] as const;
/** A duration in seconds as hours and minutes. */
const dur = (s: number) => {
  const minutes = Math.round(s / 60);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? `${h} h ${m} min` : `${m} min`;
};

/** Operations (OPS-001/002): run health, attributed usage, integration freshness and the audit trail. */
export default async function Operations({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string }>;
  searchParams: Promise<{ tab?: string; cursor?: string; month?: string; project?: string }>;
}) {
  const { tenantId } = await params;
  const { tab: asked, cursor, month: askedMonth, project: askedProject } = await searchParams;
  const months = recentMonths(12);
  // Any valid month can be asked for by URL; the picker offers the last twelve.
  const month =
    askedMonth && /^[0-9]{4}-(0[1-9]|1[0-2])$/.test(askedMonth) ? askedMonth : undefined;
  const tab = TABS.find((x) => x === asked) ?? 'health';
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const drillProject = askedProject && UUID.test(askedProject) ? askedProject : undefined;
  const t = { tenantId };
  const tenant = await loadTenant(tenantId);
  const canAudit = tenant.role !== 'member';
  const [ops, audit, approvals, people, monthly, delivery] = await Promise.all([
    // Read on every tab so the page head (window, last update) stays put when switching tabs.
    api(OperationsSummary, `/v1/tenants/${encodeURIComponent(tenantId)}/operations`, t).then(must),
    canAudit && tab === 'audit'
      ? api(
          AuditEventPage,
          `/v1/tenants/${encodeURIComponent(tenantId)}/audit-events?limit=25${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
          t,
        ).then(must)
      : Promise.resolve(null),
    tab === 'health'
      ? api(ApprovalList, `/v1/tenants/${encodeURIComponent(tenantId)}/approvals`, t).then(must)
      : null,
    canAudit && tab === 'audit' ? loadPeople(tenantId) : null,
    tab === 'usage'
      ? api(
          MonthlyUsage,
          `/v1/tenants/${encodeURIComponent(tenantId)}/usage${month ? `?month=${month}` : ''}`,
          t,
        ).then(must)
      : null,
    tab === 'usage'
      ? api(
          DeliveryCost,
          `/v1/tenants/${encodeURIComponent(tenantId)}/delivery-cost?${new URLSearchParams({
            ...(month ? { month } : {}),
            ...(drillProject ? { projectId: drillProject } : {}),
          })}`,
          t,
        ).then(must)
      : null,
  ]);
  const manage = canManageCompanies(tenant.role);
  const forYou = approvals?.items.filter((a) => a.canDecide).length ?? 0;
  const states = Object.entries(ops?.runsByState ?? {});
  const here = `/t/${tenantId}/operations`;
  const num = 'text-right tabular-nums';
  // Below 640px the last severity (info) moves under the table so the rest fit without scrolling.
  const sev = (i: number) =>
    `${num} max-sm:px-1 ${i === SEVERITIES.length - 1 ? 'pr-4 max-sm:hidden' : i === SEVERITIES.length - 2 ? 'max-sm:pr-3' : ''}`;
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}`}>{tenant.name}</Link> › <span>Operations</span>
      </nav>
      <PageHead
        title="Operations"
        icon={<Activity />}
        meta={
          ops && (
            <>
              <span>Last {ops.windowDays} days</span>
              <span>Updated {when(ops.generatedAt)}</span>
            </>
          )
        }
      />
      <TabNav
        label="Operations sections"
        current={tab}
        href={(k) => (k === 'health' ? here : `${here}?tab=${k}`)}
        tabs={[
          { key: 'health', text: 'Health' },
          { key: 'usage', text: 'Usage' },
          { key: 'audit', text: 'Audit trail' },
        ]}
      />

      {ops && tab === 'health' && (
        <div className="grid items-start gap-5 md:grid-cols-2">
          <AdmissionSection tenantId={tenantId} />
          <MonitorSection tenantId={tenantId} />
          <Section id="runs-h" title="Agent runs">
            {states.length === 0 ? (
              <p className="m-0 px-4 py-5 text-muted-foreground">No runs in this period.</p>
            ) : (
              <dl className="m-0 grid gap-2 p-4 [grid-template-columns:repeat(auto-fit,minmax(7rem,1fr))]">
                {states.map(([s, c]) => (
                  <div key={s} className="border-l border-border py-0.5 pl-3">
                    <dt className="text-xs text-muted-foreground">{label(s.replace(/_/g, ' '))}</dt>
                    <dd className="m-0 text-xl font-medium tabular-nums">{n(c)}</dd>
                  </div>
                ))}
              </dl>
            )}
            {ops.recentFailures.length > 0 && (
              <div className="border-t">
                <h3 className="m-0 px-4 pt-3 pb-1 text-sm font-medium">Recent failures</h3>
                <ul className="m-0 list-none divide-y p-0">
                  {ops.recentFailures.map((f) => (
                    <li key={f.runId} className="flex flex-wrap gap-x-3 gap-y-1 px-4 py-2">
                      <Link className="min-w-40 flex-1" href={`/t/${tenantId}/run/${f.runId}`}>
                        {f.reason ?? 'No reason recorded'}
                      </Link>
                      {f.endedAt && (
                        <span className="text-muted-foreground">
                          <span className="tabular-nums">{when(f.endedAt)}</span>
                        </span>
                      )}
                      <Peek
                        tenantId={tenantId}
                        kind="run"
                        id={f.runId}
                        name={`run: ${f.reason ?? 'no reason recorded'}`}
                      />
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </Section>
          <Section id="int-h" title="Integration freshness">
            <dl className="kv px-4 pt-3">
              <dt>Pull requests needing a refresh</dt>
              <dd>{n(ops.integrations.pullRequestsNeedingRefresh)}</dd>
              <dt>Oldest open pull request observation</dt>
              <dd>
                {ops.integrations.openPullRequestsOldestObservation ? (
                  <span className="tabular-nums">
                    {when(ops.integrations.openPullRequestsOldestObservation)}
                  </span>
                ) : (
                  'No open pull requests'
                )}
              </dd>
              <dt>Unverified repositories</dt>
              <dd>{n(ops.integrations.repositoriesUnverified)}</dd>
              <dt>Unreachable repositories</dt>
              <dd>{n(ops.integrations.repositoriesUnreachable)}</dd>
              <dt>Webhook deliveries, last 24 hours</dt>
              <dd>{n(ops.integrations.webhookDeliveriesLastDay)}</dd>
              <dt>Open drift findings</dt>
              <dd>{n(ops.integrations.openDriftFindings)}</dd>
            </dl>
            <p className="m-0 px-4 py-3 text-muted-foreground">
              Refresh stale records from each company’s Integrations page.
            </p>
          </Section>
          <Section id="rel-h" title="Reliability" className="md:col-span-2">
            <p className="m-0 max-w-[68ch] px-4 py-3 text-muted-foreground">
              Computed from recorded signals and change records over the last{' '}
              {ops.reliability.windowDays} days. A rate without any records shows n/a.
            </p>
            <div className="border-y">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-4 max-sm:pl-3 max-sm:pr-1">Open</TableHead>
                    {SEVERITIES.map((s, i) => (
                      <TableHead key={s} className={sev(i)}>
                        {label(s)}
                      </TableHead>
                    ))}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  <TableRow>
                    <TableHead
                      scope="row"
                      className="pl-4 max-sm:pl-3 max-sm:pr-1 font-medium text-foreground"
                    >
                      Incidents
                    </TableHead>
                    {SEVERITIES.map((s, i) => (
                      <TableCell key={s} className={sev(i)}>
                        {n(ops.reliability.openIncidentsBySeverity[s] ?? 0)}
                      </TableCell>
                    ))}
                  </TableRow>
                  <TableRow>
                    <TableHead
                      scope="row"
                      className="pl-4 max-sm:pl-3 max-sm:pr-1 font-medium text-foreground"
                    >
                      Vulnerabilities
                    </TableHead>
                    {SEVERITIES.map((s, i) => (
                      <TableCell key={s} className={sev(i)}>
                        {n(ops.reliability.openVulnerabilitiesBySeverity[s] ?? 0)}
                      </TableCell>
                    ))}
                  </TableRow>
                </TableBody>
              </Table>
              <p className="m-0 border-t px-4 py-2 text-[13px] text-muted-foreground tabular-nums sm:hidden">
                Info: {n(ops.reliability.openIncidentsBySeverity.info ?? 0)} incidents,{' '}
                {n(ops.reliability.openVulnerabilitiesBySeverity.info ?? 0)} vulnerabilities
              </p>
            </div>
            <dl className="kv px-4 py-3">
              <dt>Mean time to restore</dt>
              <dd>
                {ops.reliability.mttrSeconds === null
                  ? 'n/a'
                  : `${dur(ops.reliability.mttrSeconds)} over ${n(ops.reliability.incidentsClosed)} closed incident(s)`}
              </dd>
              <dt>Change-failure rate</dt>
              <dd>
                {ops.reliability.changeFailureRate === null
                  ? 'n/a'
                  : `${Math.round(ops.reliability.changeFailureRate * 100)}% (${n(ops.reliability.changesRolledBack)} rolled back of ${n(ops.reliability.changesImplemented)} implemented)`}
              </dd>
              <dt>Signals waiting for triage</dt>
              <dd>{n(ops.reliability.untriagedSignals)}</dd>
            </dl>
            <div className="border-t">
              <h3 className="m-0 px-4 pt-3 pb-1 text-sm font-medium">
                Overdue policy attestations
              </h3>
              {ops.reliability.overdueAttestations.length === 0 ? (
                <p className="m-0 px-4 pt-1 pb-3 text-muted-foreground">
                  Every policy has a current attestation.
                </p>
              ) : (
                <ul className="m-0 list-none divide-y p-0">
                  {ops.reliability.overdueAttestations.map((o) => (
                    <li key={`${o.companyId}-${o.subject}`} className="px-4 py-2">
                      <Link
                        className="font-medium text-foreground no-underline hover:underline focus-visible:underline"
                        href={`/t/${tenantId}/c/${o.companyId}/incidents?tab=attestations`}
                      >
                        {o.companyName}
                      </Link>
                      : {SUBJECT[o.subject]}{' '}
                      {o.lastExpiredAt ? `(expired ${when(o.lastExpiredAt)})` : '(never attested)'}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </Section>
          <Section id="pending-h" title="Pending approvals" className="md:col-span-2">
            <p className="m-0 px-4 py-3">
              <Link href={`/t/${tenantId}/approvals`}>
                {n(ops.pendingApprovals)} pending, {n(forYou)} waiting for you
              </Link>
            </p>
          </Section>
        </div>
      )}

      {monthly && tab === 'usage' && (
        <MonthlySpend
          tenantId={tenantId}
          usage={monthly}
          months={month && !months.includes(month) ? [month, ...months] : months}
          manage={manage}
        />
      )}

      {delivery && tab === 'usage' && <DeliveryCostSection tenantId={tenantId} cost={delivery} />}

      {ops && tab === 'usage' && (
        <Section id="usage-h" title={`Usage by project, last ${ops.windowDays} days`}>
          <p className="m-0 border-b px-4 py-3 text-muted-foreground">
            Token counts come from model responses. Local models have no monetary cost.
          </p>
          {ops.usageByProject.length === 0 ? (
            <p className="m-0 px-4 py-5 text-muted-foreground">No usage in this period.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-4">Project</TableHead>
                  <TableHead className={num}>Runs</TableHead>
                  <TableHead className={`${num} max-sm:hidden`}>Steps</TableHead>
                  <TableHead className={`${num} max-sm:hidden`}>Tool calls</TableHead>
                  <TableHead className={`${num} max-sm:hidden`}>Prompt tokens</TableHead>
                  <TableHead className={`${num} max-sm:hidden`}>Completion tokens</TableHead>
                  <TableHead className={`${num} pr-4`}>Model cost</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {ops.usageByProject.map((u) => (
                  <TableRow key={u.projectId}>
                    <TableCell className="pl-4 font-medium">
                      <Link href={`/t/${tenantId}/p/${u.projectId}`}>{u.projectName}</Link>
                      <span className="block text-[13px] font-normal whitespace-normal text-muted-foreground tabular-nums sm:hidden">
                        {n(u.steps)} steps, {n(u.toolCalls)} tool calls, {n(u.promptTokens)} prompt
                        + {n(u.completionTokens)} completion tokens
                      </span>
                    </TableCell>
                    <TableCell className={num}>{n(u.runs)}</TableCell>
                    <TableCell className={`${num} max-sm:hidden`}>{n(u.steps)}</TableCell>
                    <TableCell className={`${num} max-sm:hidden`}>{n(u.toolCalls)}</TableCell>
                    <TableCell className={`${num} max-sm:hidden`}>{n(u.promptTokens)}</TableCell>
                    <TableCell className={`${num} max-sm:hidden`}>
                      {n(u.completionTokens)}
                    </TableCell>
                    <TableCell className={`${num} pr-4`}>{usd(u.costMicros)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </Section>
      )}

      {tab === 'audit' && (
        <Section id="audit-h" title="Latest events">
          {!audit ? (
            <p className="m-0 px-4 py-5 text-muted-foreground">
              Your role (member) cannot read the audit trail. Owners, admins and auditors can.
            </p>
          ) : (
            <>
              {audit.items.length === 0 ? (
                <p className="m-0 px-4 py-5 text-muted-foreground">No events.</p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="pl-4 max-sm:hidden">When</TableHead>
                      <TableHead className="max-sm:pl-4">Action</TableHead>
                      <TableHead className="max-sm:hidden">Resource</TableHead>
                      <TableHead className="max-sm:hidden">Actor</TableHead>
                      <TableHead className="pr-4 max-sm:hidden">Correlation</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {audit.items.map((e) => (
                      <TableRow key={e.id}>
                        <TableCell className="pl-4 max-sm:hidden">
                          <span className="tabular-nums">{when(e.createdAt)}</span>
                        </TableCell>
                        <TableCell
                          title={e.action}
                          className="max-sm:pl-4 max-sm:whitespace-normal"
                        >
                          {actionLabel(e.action)}
                          <span className="block text-[13px] whitespace-normal text-muted-foreground sm:hidden">
                            {e.actorType === 'human' && people
                              ? cap(personLabel(e.actorId, people))
                              : e.actorType === 'agent'
                                ? 'AI employee'
                                : 'Service'}
                            {', '}
                            {label(e.resourceType)}, {when(e.createdAt)}
                          </span>
                        </TableCell>
                        <TableCell className="max-sm:hidden">{label(e.resourceType)}</TableCell>
                        <TableCell className="max-sm:hidden">
                          {e.actorType === 'human' && people ? (
                            cap(personLabel(e.actorId, people))
                          ) : (
                            <>
                              {e.actorType === 'agent' ? 'AI employee' : 'Service'}{' '}
                              <Mono>{e.actorId.slice(0, 8)}</Mono>
                            </>
                          )}
                        </TableCell>
                        <TableCell className="pr-4 max-sm:hidden">
                          <span title={e.correlationId}>
                            <Mono>{e.correlationId.slice(0, 8)}</Mono>
                          </span>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
              {(cursor || audit.nextCursor) && (
                <p className="m-0 flex gap-4 border-t px-4 py-2">
                  {cursor && <Link href={`${here}?tab=audit`}>Newest</Link>}
                  {audit.nextCursor && (
                    <Link href={`${here}?tab=audit&cursor=${encodeURIComponent(audit.nextCursor)}`}>
                      Older events
                    </Link>
                  )}
                </p>
              )}
            </>
          )}
        </Section>
      )}
    </>
  );
}

/** Spend against an advisory target, in words and colour (neutral, amber from 80 %, red from 100 %). */
function SpendLevel({ spent, target }: { spent: number; target: number | null }) {
  const s = spendStatus(spent, target);
  if (s.level === 'none') return <span className="text-muted-foreground">No target</span>;
  const pct = s.percent === null ? 'Over' : `${s.percent}%`;
  const base = 'rounded-md border-transparent px-1.5 tabular-nums';
  if (s.level === 'over')
    return (
      <Badge variant="outline" className={`${base} bg-destructive/10 text-destructive`}>
        <CircleAlert aria-hidden="true" />
        {pct}, over target
      </Badge>
    );
  if (s.level === 'near')
    return (
      <Badge variant="outline" className={`${base} bg-warning/10 text-warning`}>
        <TriangleAlert aria-hidden="true" />
        {pct}, near target
      </Badge>
    );
  return <span className="tabular-nums">{pct}</span>;
}

/** Operations → Usage: recorded spend of a UTC calendar month by project (ADR-0051). */
function MonthlySpend({
  tenantId,
  usage,
  months,
  manage,
}: {
  tenantId: string;
  usage: z.infer<typeof MonthlyUsage>;
  months: string[];
  manage: boolean;
}) {
  const num = 'text-right tabular-nums';
  return (
    <Section id="spend-h" title={`Spend by project, ${monthLabel(usage.month)}`} className="mb-5">
      <form
        method="get"
        aria-label="Choose a month"
        className="flex flex-wrap items-end gap-3 border-b px-4 py-3"
      >
        <input type="hidden" name="tab" value="usage" />
        <div className="field min-w-44 sm:max-w-56">
          <label htmlFor="spend-month">Month (UTC)</label>
          <select id="spend-month" name="month" defaultValue={usage.month}>
            {months.map((m) => (
              <option key={m} value={m}>
                {monthLabel(m)}
              </option>
            ))}
          </select>
        </div>
        <Button type="submit" variant="outline" size="lg">
          Show month
        </Button>
      </form>
      <div className="border-b px-4 py-3">
        <p className="m-0 max-w-[80ch] text-muted-foreground">
          {usage.inProgress ? 'Month to date. ' : ''}Recorded model cost of execution runs and
          planning runs (task plans drafted from objectives) started in this UTC calendar month.
          Targets are advisory and compared with the total: nothing stops or slows runs when a
          project goes over. A hard limit is enforced: every paid model call reserves its upper
          bound first and is refused if the month’s settled and held amounts leave too little. Hard
          limits count each call in the UTC month it was authorized.
          {usage.totals.runsWithoutCost === 1 &&
            ' 1 run recorded no cost; it is not counted as spend.'}
          {usage.totals.runsWithoutCost > 1 &&
            ` ${n(usage.totals.runsWithoutCost)} runs recorded no cost; they are not counted as spend.`}
          {usage.totals.planningRunsWithoutCost === 1 &&
            ' 1 planning run has unknown usage; it is not counted as spend.'}
          {usage.totals.planningRunsWithoutCost > 1 &&
            ` ${n(usage.totals.planningRunsWithoutCost)} planning runs have unknown usage; they are not counted as spend.`}
        </p>
      </div>
      {usage.items.length === 0 ? (
        <p className="m-0 px-4 py-5 text-muted-foreground">No projects yet.</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="pl-4">Project</TableHead>
              <TableHead className={`${num} max-sm:hidden`}>Execution</TableHead>
              <TableHead className={`${num} max-sm:hidden`}>Planning</TableHead>
              <TableHead className={num}>Total</TableHead>
              <TableHead className={`${num} max-sm:hidden`}>Target</TableHead>
              <TableHead className="max-sm:hidden">Used</TableHead>
              <TableHead className={`${num} max-sm:hidden`}>Hard limit</TableHead>
              <TableHead className={`${num} max-sm:hidden`}>Runs</TableHead>
              <TableHead className={`${num} max-sm:hidden`}>Without cost</TableHead>
              {manage && (
                <TableHead className="pr-4">
                  <span className="sr-only">Actions</span>
                </TableHead>
              )}
            </TableRow>
          </TableHeader>
          <TableBody>
            {usage.items.map((u) => (
              <TableRow key={u.projectId}>
                <TableCell className="pl-4 whitespace-normal">
                  <Link
                    className="font-medium text-foreground"
                    href={`/t/${tenantId}/p/${u.projectId}`}
                  >
                    {u.projectName}
                  </Link>
                  <span className="block text-[13px] text-muted-foreground">{u.companyName}</span>
                  <span className="mt-1 block text-[13px] text-muted-foreground tabular-nums sm:hidden">
                    Execution {usd(u.costMicros)}, Planning {usd(u.planningCostMicros)}
                  </span>
                  <span className="block text-[13px] text-muted-foreground tabular-nums sm:hidden">
                    {u.monthlyTargetMicros === null
                      ? 'No target'
                      : `Target ${usd(u.monthlyTargetMicros)}`}
                    {', '}
                    {u.hardLimitMicros === null
                      ? u.pendingHardLimit
                        ? `hard limit ${usd(u.pendingHardLimit.limitMicros)} from ${monthLabel(u.pendingHardLimit.effectiveMonth)}`
                        : 'no hard limit'
                      : `hard limit ${usd(u.hardLimitMicros)}, ${usd(Math.max(0, u.hardLimitMicros - u.ledgerSettledMicros - u.ledgerHeldMicros))} left`}
                    {', '}
                    {n(u.runs)} runs, {n(u.planningRuns)} plans
                    {u.runsWithoutCost + u.planningRunsWithoutCost > 0
                      ? ` (${n(u.runsWithoutCost + u.planningRunsWithoutCost)} without cost)`
                      : ''}
                  </span>
                  {u.monthlyTargetMicros !== null && (
                    <span className="mt-1 block sm:hidden">
                      <SpendLevel spent={u.totalCostMicros} target={u.monthlyTargetMicros} />
                    </span>
                  )}
                </TableCell>
                <TableCell className={`${num} max-sm:hidden`}>{usd(u.costMicros)}</TableCell>
                <TableCell className={`${num} max-sm:hidden`}>
                  {usd(u.planningCostMicros)}
                </TableCell>
                <TableCell className={num}>{usd(u.totalCostMicros)}</TableCell>
                <TableCell className={`${num} max-sm:hidden`}>
                  {u.monthlyTargetMicros === null ? (
                    <span className="text-muted-foreground">None</span>
                  ) : (
                    usd(u.monthlyTargetMicros)
                  )}
                </TableCell>
                <TableCell className="max-sm:hidden">
                  <SpendLevel spent={u.totalCostMicros} target={u.monthlyTargetMicros} />
                </TableCell>
                <TableCell className={`${num} max-sm:hidden`}>
                  {u.hardLimitMicros !== null ? (
                    <>
                      {usd(u.hardLimitMicros)}
                      <span className="block text-[13px] text-muted-foreground">
                        {usd(
                          Math.max(
                            0,
                            u.hardLimitMicros - u.ledgerSettledMicros - u.ledgerHeldMicros,
                          ),
                        )}{' '}
                        left
                        {u.ledgerHeldMicros > 0 ? `, ${usd(u.ledgerHeldMicros)} held` : ''}
                      </span>
                    </>
                  ) : u.pendingHardLimit ? (
                    <>
                      {usd(u.pendingHardLimit.limitMicros)}
                      <span className="block text-[13px] text-muted-foreground">
                        from {monthLabel(u.pendingHardLimit.effectiveMonth)}
                      </span>
                    </>
                  ) : (
                    <span className="text-muted-foreground">None</span>
                  )}
                </TableCell>
                <TableCell className={`${num} max-sm:hidden`}>
                  {n(u.runs)}
                  <span className="block text-[13px] text-muted-foreground">
                    {n(u.planningRuns)} {u.planningRuns === 1 ? 'plan' : 'plans'}
                  </span>
                </TableCell>
                <TableCell className={`${num} max-sm:hidden`}>
                  {n(u.runsWithoutCost + u.planningRunsWithoutCost)}
                </TableCell>
                {manage && (
                  <TableCell className="pr-4 text-right">
                    <span className="inline-flex flex-wrap justify-end gap-x-3 gap-y-1">
                      <FormOverlay
                        trigger={
                          <>
                            {u.monthlyTargetMicros === null ? 'Set target' : 'Edit target'}
                            <span className="sr-only">: {u.projectName}</span>
                          </>
                        }
                        size="sm"
                        title={`Monthly target for ${u.projectName}`}
                        description="Advisory: the Usage tab marks the project near target from 80% and over target from 100% of it. Nothing blocks runs. Months are UTC calendar months."
                      >
                        <ActionForm
                          id={`target-${u.projectId}`}
                          action={setSpendTargetAction.bind(
                            null,
                            tenantId,
                            u.projectId,
                            u.projectName,
                            u.targetVersion,
                          )}
                          submit="Save target"
                          pending="Saving…"
                          fields={[
                            {
                              kind: 'text',
                              name: 'monthlyTarget',
                              label: 'Monthly target (US dollars)',
                              help: 'For example 250 or 99.50. Leave empty to remove the target.',
                              maxLength: 16,
                              defaultValue: usdInput(u.monthlyTargetMicros),
                            },
                          ]}
                        />
                      </FormOverlay>
                      <FormOverlay
                        trigger={
                          <>
                            {u.hardLimitVersion === 0 ? 'Set limit' : 'Edit limit'}
                            <span className="sr-only">: {u.projectName}</span>
                          </>
                        }
                        size="sm"
                        title={`Hard monthly limit for ${u.projectName}`}
                        description="Enforced: a paid model call that does not fit what is left this UTC month is refused before it is sent, for task runs and planning. A new limit applies now only when this month’s spend is fully accounted for; otherwise from next month. It cannot be set below what this month already settled and holds."
                      >
                        <ActionForm
                          id={`limit-${u.projectId}`}
                          action={setSpendLimitAction.bind(
                            null,
                            tenantId,
                            u.projectId,
                            u.projectName,
                            u.hardLimitVersion,
                          )}
                          submit="Save limit"
                          pending="Saving…"
                          fields={[
                            {
                              kind: 'text',
                              name: 'hardLimit',
                              label: 'Hard monthly limit (US dollars)',
                              help: 'For example 50 or 12.50; 0 allows only free local models. Leave empty to remove the limit.',
                              maxLength: 16,
                              defaultValue: usdInput(
                                u.hardLimitMicros ?? u.pendingHardLimit?.limitMicros ?? null,
                              ),
                            },
                          ]}
                        />
                      </FormOverlay>
                    </span>
                  </TableCell>
                )}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {usage.items.length > 0 && (
        <p className="m-0 border-t px-4 py-2 text-muted-foreground tabular-nums">
          Total {usd(usage.totals.totalCostMicros)}: execution {usd(usage.totals.costMicros)} over{' '}
          {n(usage.totals.runs)} runs, planning {usd(usage.totals.planningCostMicros)} over{' '}
          {n(usage.totals.planningRuns)} planning runs
        </p>
      )}
    </Section>
  );
}
