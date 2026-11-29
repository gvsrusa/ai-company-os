import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type { Deployment, DeploymentVerification, StagingInvalidation } from '@aicos/contracts';
import { label, when } from '@/components/chrome';
import { Mono, Section, StatusBadge } from '@/components/bits';
import { shortDigest } from '@/components/catalog-bits';
import { buildText, rollbackTargetText } from '@/components/build-identity';
import { FormOverlay } from '@/components/overlay';
import { ActionForm } from '@/components/action-form';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  linkRemediationTaskAction,
  linkToDeploymentAction,
  recordCheckAction,
  requestPromotionAction,
  requestRollbackAction,
  withdrawLinkAction,
} from '@/app/release-actions';

type Verification = z.infer<typeof DeploymentVerification>;
type Summary = Verification['summary'];
type Check = Verification['checks'][number];

const H3 = 'm-0 border-b px-4 py-2 text-sm font-semibold';
const ROW =
  'max-sm:grid max-sm:grid-cols-[minmax(0,1fr)_auto] max-sm:gap-y-1 max-sm:py-3 max-sm:[&>td]:border-0';

/** The verification outcome as a badge: green and red only for a recorded check. */
export function VerificationBadge({ summary }: { summary: Pick<Summary, 'status'> }) {
  return summary.status === 'verified' ? (
    <StatusBadge status="verified" text="Verified" />
  ) : summary.status === 'failed' ? (
    <StatusBadge status="failed" text="Check failed" />
  ) : (
    <StatusBadge status="unknown" text="Not verified" />
  );
}

/** "2026-11-28 14:30" in UTC: what the check form accepts. */
const utcMinute = (d: Date) => d.toISOString().slice(0, 16).replace('T', ' ');

/**
 * Post-release verification of a deployment (ADR-0064): the signals and change records it is
 * meant to fix, the checks people recorded after it went live (newest observation first;
 * corrections are new rows) and, as context only, unlinked signals of the same application near
 * it. Without a check the deployment is "not verified", whatever time has passed.
 */
export function VerificationSection({
  tenantId,
  deployment: d,
  v,
  write,
  stagingInvalidation: inv = null,
}: {
  tenantId: string;
  deployment: z.infer<typeof Deployment>;
  v: Verification;
  write: boolean;
  /**
   * The current invalidation of this production deployment's bound staging evidence
   * (ADR-0089): offered as a check that addresses exactly it, until one does.
   */
  stagingInvalidation?: z.infer<typeof StagingInvalidation> | null;
}) {
  const live = (d.status === 'succeeded' || d.status === 'rolled_back') && !!d.finishedAt;
  const linkedSignals = new Set(
    v.links.flatMap((l) => (l.target.type === 'signal' ? [l.target.id] : [])),
  );
  const linkedChanges = new Set(
    v.links.flatMap((l) => (l.target.type === 'change_record' ? [l.target.id] : [])),
  );
  // A withdrawn link stays as history only (ADR-0068): it offers no evidence and no candidates.
  const active = v.links.filter((l) => !l.withdrawal);
  const withdrawn = v.links.filter((l) => l.withdrawal);
  const linkOptions = [
    ...v.nearbySignals.items
      .filter((s) => !linkedSignals.has(s.id))
      .map((s) => ({
        value: `signal:${s.id}`,
        label: `Signal: ${s.title.slice(0, 80)} (${s.kind}, ${s.severity})`,
      })),
    ...active.flatMap((l) =>
      l.target.type === 'signal'
        ? l.target.changeRecords
            .filter((c) => !linkedChanges.has(c.id))
            .map((c) => ({
              value: `change:${c.id}`,
              label: `Change record: ${c.summary.slice(0, 80)} (${c.status})`,
            }))
        : [],
    ),
  ];
  const evidenceOptions = active.flatMap(({ target: t }) =>
    t.type === 'change_record'
      ? t.evidenceIds.map((id, i) => ({
          value: id,
          label: `Verification evidence ${i + 1} of “${t.summary.slice(0, 60)}”`,
        }))
      : [],
  );
  const correctable = v.checks.filter((c) => !c.correctedById);
  const row = `${label(d.environment)} ${d.revision.slice(0, 12)}`;
  const linkTitle = (t: Verification['links'][number]['target']) =>
    t.type === 'signal' ? t.title : t.summary;
  /**
   * The check form; with `corrects` it records a correction of that check, with `addresses` a
   * check of production that addresses that staging invalidation (ADR-0089).
   */
  const checkForm = (id: string, corrects?: Check, addresses?: string) => (
    <ActionForm
      id={id}
      action={recordCheckAction.bind(null, tenantId, d.id)}
      fields={[
        {
          kind: 'textarea',
          name: 'checked',
          label: 'What was checked',
          help: 'For example: checkout error rate under 0.1% for 30 minutes.',
          required: true,
          maxLength: 2000,
        },
        {
          kind: 'text',
          name: 'observedAt',
          label: 'Observed at (UTC)',
          help: `YYYY-MM-DD HH:MM, not before ${d.finishedAt ? utcMinute(new Date(d.finishedAt)) : 'the finish'} when the deployment finished.`,
          required: true,
          defaultValue: utcMinute(new Date()),
        },
        {
          kind: 'select',
          name: 'outcome',
          label: 'Outcome',
          options: [
            { value: 'verified', label: 'Verified: it works as intended' },
            { value: 'failed', label: 'Failed: it does not' },
          ],
        },
        ...(evidenceOptions.length
          ? [
              {
                kind: 'checkboxes' as const,
                name: 'evidenceIds',
                label: 'Evidence of linked change records',
                options: evidenceOptions,
              },
            ]
          : []),
        {
          kind: 'textarea',
          name: 'evidenceUrls',
          label: 'Evidence links',
          help: 'Optional. One http(s) link per line (dashboards, logs), up to 10.',
          maxLength: 5100,
        },
        ...(addresses
          ? [{ kind: 'hidden' as const, name: 'addressesStagingInvalidation', value: addresses }]
          : []),
        ...(corrects
          ? [{ kind: 'hidden' as const, name: 'correctsId', value: corrects.id }]
          : correctable.length
            ? [
                {
                  kind: 'select' as const,
                  name: 'correctsId',
                  label: 'Corrects',
                  options: [
                    { value: '', label: 'Nothing: a new check' },
                    ...correctable.map((c) => ({
                      value: c.id,
                      label: `The ${c.outcome} check observed ${utcMinute(new Date(c.observedAt))} UTC`,
                    })),
                  ],
                },
              ]
            : []),
      ]}
      submit={corrects ? 'Record correction' : 'Record check'}
      pending="Recording…"
    />
  );

  return (
    <Section
      id="verification-h"
      title="Post-release verification"
      action={
        write &&
        live && (
          <FormOverlay
            trigger={
              <>
                Record a check<span className="sr-only"> of {row}</span>
              </>
            }
            size="sm"
            title="Record a post-release check"
            description={`What you observed after the deployment to ${row} went live. A check is never edited: to fix one, record a correction.`}
          >
            {checkForm('record-check')}
          </FormOverlay>
        )
      }
    >
      <div className="grid gap-1 px-4 py-3">
        <p className="m-0 flex flex-wrap items-center gap-x-2 gap-y-1">
          <VerificationBadge summary={v.summary} />
          <span>{v.summary.reason}</span>
        </p>
        {v.summary.observedAt && (
          <p className="m-0 text-muted-foreground">
            Observed <span className="tabular-nums">{when(v.summary.observedAt)}</span>.
          </p>
        )}
      </div>
      {inv && (
        <div className="grid justify-items-start gap-2 border-t px-4 py-3">
          {inv.addressedByCheckId ? (
            <p className="m-0 text-muted-foreground">
              The staging evidence this release was promoted on stopped holding after promotion:{' '}
              {inv.reason} A production check recorded since addresses it.
            </p>
          ) : (
            <>
              <p className="notice m-0">
                The staging evidence this release was promoted on stopped holding after promotion,{' '}
                <span className="tabular-nums">{when(inv.since)}</span>: {inv.reason} Review
                production and record what you observe.
              </p>
              {write && live && (
                <FormOverlay
                  trigger={
                    <>
                      Record a check addressing it<span className="sr-only"> for {row}</span>
                    </>
                  }
                  variant="outline"
                  size="sm"
                  title="Record a production check for the staging change"
                  description={`What you observe in production now that its staging evidence no longer holds: ${inv.reason}`}
                >
                  {checkForm('address-staging', undefined, inv.key)}
                </FormOverlay>
              )}
            </>
          )}
        </div>
      )}

      <h3 className={`${H3} border-t`}>What this deployment is meant to fix</h3>
      {active.length === 0 ? (
        <p className="m-0 px-4 py-3 text-muted-foreground">
          {withdrawn.length ? 'Nothing is linked now.' : 'Nothing is linked.'} Link the incident
          this deployment is meant to fix, or its change record.
        </p>
      ) : (
        <Table>
          <TableHeader className="max-sm:hidden">
            <TableRow>
              <TableHead className="pl-4">Record</TableHead>
              <TableHead className="hidden sm:table-cell">Linked</TableHead>
              <TableHead className="pr-4">Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {active.map((l) => {
              const t = l.target;
              return (
                <TableRow key={l.id} className={ROW}>
                  <TableCell className="pl-4 whitespace-normal max-sm:h-auto">
                    {t.type === 'signal' ? (
                      <>
                        <Link href={`/t/${tenantId}/s/${t.id}`}>{t.title}</Link>{' '}
                        <span className="text-muted-foreground">
                          {t.kind}, {t.severity}
                          {t.environment ? `, ${t.environment}` : ''}
                        </span>
                      </>
                    ) : (
                      <>
                        <Link href={`/t/${tenantId}/task/${t.taskId}`}>{t.summary}</Link>{' '}
                        <span className="text-muted-foreground">change record</span>
                      </>
                    )}
                    {l.note && <span className="block text-muted-foreground">{l.note}</span>}
                    <span className="block text-muted-foreground sm:hidden">
                      linked <span className="tabular-nums">{when(l.createdAt)}</span>
                    </span>
                  </TableCell>
                  <TableCell className="hidden text-muted-foreground sm:table-cell">
                    <span className="tabular-nums">{when(l.createdAt)}</span>
                  </TableCell>
                  <TableCell className="pr-4 whitespace-normal max-sm:h-auto">
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusBadge status={t.status} />
                      {write && (
                        <FormOverlay
                          trigger={
                            <>
                              Withdraw link
                              <span className="sr-only">: {linkTitle(t).slice(0, 80)}</span>
                            </>
                          }
                          variant="ghost"
                          size="sm"
                          title="Withdraw this link"
                          description="Withdraw it when this deployment was not meant to fix the record. The link stays in history as withdrawn; checks that cited its evidence are flagged for correction."
                        >
                          <ActionForm
                            id={`withdraw-${l.id}`}
                            action={withdrawLinkAction.bind(null, tenantId, d.id, l.id)}
                            fields={[
                              {
                                kind: 'textarea',
                                name: 'reason',
                                label: 'Why is the link wrong?',
                                help: 'Recorded with your name. For example: the fix shipped in the next release.',
                                required: true,
                                maxLength: 2000,
                              },
                            ]}
                            confirm={{
                              title: 'Withdraw this link?',
                              description:
                                'A withdrawal cannot be undone, and the record cannot be linked to this deployment again.',
                              action: 'Withdraw link',
                            }}
                            destructive
                            submit="Withdraw link"
                            pending="Withdrawing…"
                          />
                        </FormOverlay>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
      {withdrawn.length > 0 && (
        <div className="border-t px-4 py-3">
          <h4 className="m-0 text-[13px] font-semibold">Withdrawn links</h4>
          <ul className="m-0 grid list-none gap-1 p-0 pt-1">
            {withdrawn.map((l) => {
              const w = l.withdrawal;
              if (!w) return null;
              return (
                <li key={l.id} className="text-muted-foreground">
                  {l.target.type === 'signal' ? (
                    <Link href={`/t/${tenantId}/s/${l.target.id}`}>{l.target.title}</Link>
                  ) : (
                    <Link href={`/t/${tenantId}/task/${l.target.taskId}`}>{l.target.summary}</Link>
                  )}{' '}
                  {l.target.type === 'signal' ? 'signal' : 'change record'}, withdrawn{' '}
                  <span className="tabular-nums">{when(w.withdrawnAt)}</span>:{' '}
                  <span className="break-words">{w.reason}</span>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {write && (
        <div className="border-t px-4 py-3">
          {linkOptions.length === 0 ? (
            <p className="m-0 text-muted-foreground">
              No unlinked signal of this application was received near this deployment, and no
              linked signal has an unlinked change record.
            </p>
          ) : (
            <FormOverlay
              trigger="Link a signal or change"
              size="sm"
              title="Link to this deployment"
              description="The deployment is the one meant to fix this record. Linking changes nothing about the record itself: an incident still closes only with a verified change record."
            >
              <ActionForm
                id="link-record"
                action={linkToDeploymentAction.bind(null, tenantId, d.id)}
                fields={[
                  { kind: 'select', name: 'target', label: 'Record', options: linkOptions },
                  {
                    kind: 'text',
                    name: 'note',
                    label: 'Note',
                    help: 'Optional.',
                    maxLength: 2000,
                  },
                ]}
                submit="Link"
                pending="Linking…"
              />
            </FormOverlay>
          )}
        </div>
      )}

      <h3 className={`${H3} border-t`}>Post-release checks</h3>
      {v.checks.length === 0 ? (
        <p className="m-0 px-4 py-3 text-muted-foreground">
          {live
            ? 'No check is recorded since this deployment went live.'
            : 'This deployment did not go live, so there is nothing to check.'}
        </p>
      ) : (
        <Table>
          <TableHeader className="max-sm:hidden">
            <TableRow>
              <TableHead className="pl-4">What was checked</TableHead>
              <TableHead className="hidden sm:table-cell">Observed</TableHead>
              <TableHead className="pr-4">Outcome</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {v.checks.map((c) => (
              <TableRow key={c.id} className={ROW}>
                <TableCell className="pl-4 whitespace-normal max-sm:h-auto">
                  <span className={c.correctedById ? 'text-muted-foreground' : undefined}>
                    {c.checked}
                  </span>
                  {c.correctsId && (
                    <span className="block text-muted-foreground">Corrects an earlier check.</span>
                  )}
                  {c.addressesStagingInvalidation && (
                    <span className="block text-muted-foreground">
                      {c.addressesStagingInvalidation === inv?.key
                        ? 'Addresses the current staging evidence change.'
                        : 'Addresses an earlier staging evidence change.'}
                    </span>
                  )}
                  {c.reliesOnWithdrawnLinkIds.length > 0 && (
                    <span className="mt-1 flex flex-wrap items-center gap-2">
                      <StatusBadge
                        status={c.correctedById ? 'none' : 'pending'}
                        text="Relied on a withdrawn link"
                      />
                      {write && live && !c.correctedById && (
                        <FormOverlay
                          trigger={
                            <>
                              Record a correction
                              <span className="sr-only">
                                {' '}
                                of the check observed {when(c.observedAt)}
                              </span>
                            </>
                          }
                          variant="link"
                          size="sm"
                          title="Correct this check"
                          description="It cited evidence of a change record whose link to this deployment was withdrawn. Record what you now observe; the check itself stays as history."
                        >
                          {checkForm(`correct-${c.id}`, c)}
                        </FormOverlay>
                      )}
                    </span>
                  )}
                  {(c.evidenceUrls.length > 0 || c.evidenceIds.length > 0) && (
                    <ul className="m-0 list-none p-0 text-[13px]">
                      {c.evidenceUrls.map((u) => (
                        <li key={u} className="break-all">
                          <a href={u} rel="noreferrer noopener">
                            {u}
                          </a>
                        </li>
                      ))}
                      {c.evidenceIds.map((id) => (
                        <li key={id} className="text-muted-foreground">
                          Change record evidence <Mono>{id.slice(0, 8)}</Mono>
                        </li>
                      ))}
                    </ul>
                  )}
                  <span className="block text-muted-foreground sm:hidden">
                    observed <span className="tabular-nums">{when(c.observedAt)}</span>
                  </span>
                </TableCell>
                <TableCell className="hidden text-muted-foreground sm:table-cell">
                  <span className="tabular-nums">{when(c.observedAt)}</span>
                </TableCell>
                <TableCell className="pr-4 whitespace-normal max-sm:h-auto">
                  {c.correctedById ? (
                    <StatusBadge status="none" text={`Corrected (was ${c.outcome})`} />
                  ) : (
                    <VerificationBadge summary={{ status: c.outcome }} />
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}

      <Recovery tenantId={tenantId} deployment={d} v={v} write={write} />

      <h3 className={`${H3} border-t`}>Nearby signals (context only)</h3>
      <p className="m-0 px-4 pt-3 text-muted-foreground">
        Unlinked signals of this application from {d.environment} (or with no reported environment),
        received between <span className="tabular-nums">{when(v.nearbySignals.from)}</span> and{' '}
        <span className="tabular-nums">{when(v.nearbySignals.to)}</span>. They are not linked and
        say nothing about whether this deployment caused or fixed them.
      </p>
      {v.nearbySignals.items.length === 0 ? (
        <p className="m-0 px-4 py-3 text-muted-foreground">None.</p>
      ) : (
        <ul className="m-0 grid list-none gap-1 px-4 py-3">
          {v.nearbySignals.items.map((s) => (
            <li key={s.id}>
              <Link href={`/t/${tenantId}/s/${s.id}`}>{s.title}</Link>{' '}
              <span className="text-muted-foreground">
                {s.kind}, {s.severity}, {s.status}
                {s.environment ? `, ${s.environment}` : ''},{' '}
                <span className="tabular-nums">{when(s.receivedAt)}</span>
              </span>
            </li>
          ))}
          {v.nearbySignals.truncated && (
            <li className="text-muted-foreground">More signals matched; the latest are listed.</li>
          )}
        </ul>
      )}
    </Section>
  );
}

type Response = Check['responses'][number];

const RECOVERY_BADGE: Record<NonNullable<Verification['recovery']>['state'], [string, string]> = {
  needed: ['pending', 'Recovery needed'],
  rollback_unapproved: ['pending', 'Rollback not yet approved'],
  in_hand: ['none', 'Recovery in hand'],
};

/**
 * Recovery from a failed check (ADR-0076): what answers the deciding failed check (a remediation
 * task, a requested rollback and its promotion approval) and, while the deployment is live, the
 * two actions — link a task, or request a rollback to an earlier release at its exact revision
 * and artifact. A rollback request never promotes anything: its approval is asked for and
 * decided like any other promotion.
 */
function Recovery({
  tenantId,
  deployment: d,
  v,
  write,
}: {
  tenantId: string;
  deployment: z.infer<typeof Deployment>;
  v: Verification;
  write: boolean;
}) {
  const r = v.recovery;
  const responses = v.checks.flatMap((c) => c.responses);
  if (!r && responses.length === 0) return null;
  const decidingResponses = r ? (v.checks.find((c) => c.id === r.checkId)?.responses ?? []) : [];
  const earlier = responses.filter((x) => !decidingResponses.includes(x));
  const item = (x: Response) => (
    <li key={x.id} className={x.active ? undefined : 'text-muted-foreground'}>
      {x.task ? (
        <>
          Remediation task <Link href={`/t/${tenantId}/task/${x.task.id}`}>{x.task.title}</Link>{' '}
          <StatusBadge status={x.task.state} />
        </>
      ) : x.rollback ? (
        <>
          <Link href={`/t/${tenantId}/d/${x.rollback.deploymentId}`}>
            Rollback to <Mono>{x.rollback.revision.slice(0, 12)}</Mono>
          </Link>{' '}
          <span className="text-muted-foreground">
            (<Mono>{shortDigest(x.rollback.artifactDigest)}</Mono>)
          </span>{' '}
          <StatusBadge
            status={x.rollback.status}
            text={label(x.rollback.status.replace('_', ' '))}
          />
          {x.rollback.approvalRequestId && (
            <>
              {' '}
              <Link href={`/t/${tenantId}/approvals/${x.rollback.approvalRequestId}`}>
                Promotion approval
              </Link>
            </>
          )}
        </>
      ) : null}
      <span className="block text-muted-foreground">
        {x.active ? 'Recorded' : 'No longer answers the check; recorded'}{' '}
        <span className="tabular-nums">{when(x.createdAt)}</span>
        {x.note ? `: ${x.note}` : '.'}
      </span>
      {write &&
        x.active &&
        x.rollback?.status === 'requested' &&
        !x.rollback.approvalRequestId &&
        d.requiresApproval && (
          <span className="mt-1 block">
            <FormOverlay
              trigger={
                <>
                  Request promotion approval
                  <span className="sr-only">
                    {' '}
                    for the rollback to {x.rollback.revision.slice(0, 12)}
                  </span>
                </>
              }
              size="sm"
              title="Request approval for the rollback"
              description={`Promoting the rollback to ${label(d.environment)} needs an approved request, decided by someone else.`}
            >
              <ActionForm
                id={`ask-rollback-${x.id}`}
                action={requestPromotionAction.bind(
                  null,
                  tenantId,
                  d.companyId,
                  x.rollback.deploymentId,
                )}
                idempotencyKey={randomUUID()}
                fields={[
                  {
                    kind: 'text',
                    name: 'reason',
                    label: 'Why roll back',
                    defaultValue: 'The post-release check of the live release failed.',
                    required: true,
                    maxLength: 2000,
                  },
                ]}
                submit="Request approval"
                pending="Requesting…"
              />
            </FormOverlay>
          </span>
        )}
    </li>
  );
  return (
    <>
      <h3 id="recovery-h" className={`${H3} border-t`}>
        Recovery
      </h3>
      {r && (
        <div className="grid gap-2 px-4 py-3">
          <p className="m-0 flex flex-wrap items-center gap-x-2 gap-y-1">
            <StatusBadge status={RECOVERY_BADGE[r.state][0]} text={RECOVERY_BADGE[r.state][1]} />
            <span>{r.reason}</span>
          </p>
          {decidingResponses.length > 0 && (
            <ul className="m-0 grid list-none gap-2 p-0">{decidingResponses.map(item)}</ul>
          )}
          {write && (
            <div className="flex flex-wrap items-center gap-2">
              {r.taskCandidates.length > 0 ? (
                <FormOverlay
                  trigger="Link a remediation task"
                  size="sm"
                  title="Link a remediation task"
                  description="The task that will fix what the failed check found. The check stays as recorded; its follow-up ends while the task is open."
                >
                  <ActionForm
                    id="link-remediation"
                    action={linkRemediationTaskAction.bind(null, tenantId, d.id, r.checkId)}
                    fields={[
                      {
                        kind: 'select',
                        name: 'taskId',
                        label: 'Task',
                        options: r.taskCandidates.map((t) => ({
                          value: t.id,
                          label: `${t.title.slice(0, 80)} (${t.state.replace('_', ' ')})`,
                        })),
                      },
                      {
                        kind: 'text',
                        name: 'note',
                        label: 'Note',
                        help: 'Optional.',
                        maxLength: 2000,
                      },
                    ]}
                    submit="Link task"
                    pending="Linking…"
                  />
                </FormOverlay>
              ) : (
                <span className="text-muted-foreground">
                  No open task of this application’s project to link; create one first.
                </span>
              )}
              {r.rollbackTargets.length > 0 && (
                <FormOverlay
                  trigger="Request a rollback"
                  variant="outline"
                  size="sm"
                  title="Request a rollback"
                  description={`Return ${label(d.environment)} to an earlier release of this application, at its exact revision and artifact. Live now: ${d.revision.slice(0, 12)}, ${shortDigest(d.artifactDigest)}, ${buildText(r.liveBuild)}.`}
                >
                  <ActionForm
                    id="request-rollback"
                    action={requestRollbackAction.bind(null, tenantId, d.id, r.checkId)}
                    fields={[
                      {
                        kind: 'select',
                        name: 'targetDeploymentId',
                        label: 'Release to return to',
                        options: r.rollbackTargets.map((t) => ({
                          value: t.deploymentId,
                          label: rollbackTargetText(t),
                        })),
                      },
                      {
                        kind: 'text',
                        name: 'note',
                        label: 'Note',
                        help: 'Optional.',
                        maxLength: 2000,
                      },
                    ]}
                    confirm={{
                      title: 'Request this rollback?',
                      description: d.requiresApproval
                        ? `This records a requested deployment only. Promoting it to ${label(d.environment)} still needs an approved request.`
                        : 'This records a requested deployment only; promote it when ready.',
                      action: 'Request rollback',
                    }}
                    submit="Request rollback"
                    pending="Requesting…"
                  />
                </FormOverlay>
              )}
            </div>
          )}
          {r.rollbackUnavailable && (
            <p className="m-0 text-muted-foreground">{r.rollbackUnavailable}</p>
          )}
        </div>
      )}
      {earlier.length > 0 && (
        <div className="grid gap-1 px-4 py-3">
          <h4 className="m-0 text-[13px] font-semibold">Earlier recovery actions</h4>
          <ul className="m-0 grid list-none gap-2 p-0">{earlier.map(item)}</ul>
        </div>
      )}
    </>
  );
}
