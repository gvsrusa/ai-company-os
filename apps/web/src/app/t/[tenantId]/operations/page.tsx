import { ApprovalList, AuditEventPage, OperationsSummary } from '@aicos/contracts';
import { Peek } from '@/components/peek';
import { Activity } from 'lucide-react';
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
import { loadPeople, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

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
  searchParams: Promise<{ tab?: string; cursor?: string }>;
}) {
  const { tenantId } = await params;
  const { tab: asked, cursor } = await searchParams;
  const tab = TABS.find((x) => x === asked) ?? 'health';
  const t = { tenantId };
  const tenant = await loadTenant(tenantId);
  const canAudit = tenant.role !== 'member';
  const [ops, audit, approvals, people] = await Promise.all([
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
  ]);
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
              Last {ops.windowDays} days · Updated {when(ops.generatedAt)}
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
          <Section id="runs-h" title="Agent runs">
            {states.length === 0 ? (
              <p className="m-0 px-4 py-5 text-muted-foreground">No runs in this period.</p>
            ) : (
              <dl className="m-0 grid gap-2 p-4 [grid-template-columns:repeat(auto-fit,minmax(7rem,1fr))]">
                {states.map(([s, c]) => (
                  <div key={s} className="rounded-md bg-muted px-3 py-2">
                    <dt className="text-xs text-muted-foreground">{label(s.replace(/_/g, ' '))}</dt>
                    <dd className="m-0 text-xl font-semibold tabular-nums">{n(c)}</dd>
                  </div>
                ))}
              </dl>
            )}
            {ops.recentFailures.length > 0 && (
              <div className="border-t">
                <h3 className="m-0 px-4 pt-3 pb-1 text-sm font-semibold">Recent failures</h3>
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
                      className="pl-4 max-sm:pl-3 max-sm:pr-1 font-semibold text-foreground"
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
                      className="pl-4 max-sm:pl-3 max-sm:pr-1 font-semibold text-foreground"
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
              <h3 className="m-0 px-4 pt-3 pb-1 text-sm font-semibold">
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
                {n(ops.pendingApprovals)} pending · {n(forYou)} waiting for you
              </Link>
            </p>
          </Section>
        </div>
      )}

      {ops && tab === 'usage' && (
        <Section id="usage-h" title="Usage by project">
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
                    <TableCell className="pl-4 font-semibold">
                      <Link href={`/t/${tenantId}/p/${u.projectId}`}>{u.projectName}</Link>
                      <span className="block text-[13px] font-normal whitespace-normal text-muted-foreground tabular-nums sm:hidden">
                        {n(u.steps)} steps · {n(u.toolCalls)} tool calls · {n(u.promptTokens)}{' '}
                        prompt + {n(u.completionTokens)} completion tokens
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
                                : 'Service'}{' '}
                            · {label(e.resourceType)} · {when(e.createdAt)}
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
