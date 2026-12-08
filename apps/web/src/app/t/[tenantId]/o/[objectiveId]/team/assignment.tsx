import Link from 'next/link';
import type { ReactNode } from 'react';
import { unstable_rethrow } from 'next/navigation';
import { TaskEvidence } from '@aicos/contracts';
import { Mono, StatusBadge, Strip } from '@/components/bits';
import { label, when } from '@/components/chrome';
import { personLabel, type People } from '@/components/person';
import { api } from '@/server/api';
import { attempt } from '@/app/t/[tenantId]/c/[companyId]/cowork/work/read';
import { eventHref, transitionHref } from '@/app/t/[tenantId]/c/[companyId]/cowork/work/model';
import {
  STAGE_TEXT,
  admissionText,
  dependencyHref,
  findingsText,
  implementerText,
  type Assignment,
  type RunAdmission,
} from './model';

const SATISFIED: Record<string, string> = {
  accepted: 'accepted',
  cancelled: 'cancelled',
  capability: 'delivered through a capability request',
};

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="grid gap-1">
      <h4 className="m-0 text-[13px] font-medium">{title}</h4>
      {children}
    </div>
  );
}

const quiet = 'm-0 text-[13px] text-muted-foreground';
const list = 'm-0 grid list-none gap-1 p-0 text-[13px]';

/**
 * The open assignment (Panes: beside the list from 1280 px; under its row when narrower). Every
 * claim links to the record it was read from: the dependency, the run and its start, each
 * independent review, each approval, the acceptance and each evidence record. Evidence is read
 * again here, so "None recorded" is said only after a successful read that found none.
 */
export async function AssignmentDetail({
  tenantId,
  objectiveId,
  draftId,
  base,
  a,
  people,
  canStart,
  admission,
}: {
  tenantId: string;
  objectiveId: string;
  draftId: string;
  base: string;
  a: Assignment;
  people: People;
  canStart: boolean;
  /** Cowork 15b: the shown run's admission; absent for a run with no admission record. */
  admission?: RunAdmission | undefined;
}) {
  const evidenceRead = await attempt(
    () => api(TaskEvidence, `/v1/tasks/${encodeURIComponent(a.taskId)}/evidence`, { tenantId }),
    unstable_rethrow,
  );
  const taskHref = `/t/${tenantId}/task/${a.taskId}`;
  const r = a.readiness;
  const launchHref = `/t/${tenantId}/o/${objectiveId}?${new URLSearchParams({ draft: draftId })}#plan-h`;
  return (
    <div className="grid gap-4 pt-2" aria-label={`Assignment: ${a.title}`} role="group">
      <p className="m-0 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-muted-foreground">
        <span>
          Plan key <Mono>{a.key}</Mono>
        </span>
        <StatusBadge status={a.state} />
        <span>{STAGE_TEXT[a.stage]}</span>
      </p>
      <Strip
        label="Assignment facts"
        bays={[
          { label: 'Implementer', value: implementerText(a) },
          {
            label: 'Reviewer',
            value: a.reviewerUserId ? personLabel(a.reviewerUserId, people) : 'Not named',
          },
          {
            label: 'Readiness',
            value: r.message ?? label(r.status),
          },
          {
            label: 'In this state',
            value: a.entered ? (
              <Link href={transitionHref(tenantId, a.taskId, a.entered.transitionId)}>
                Since {when(a.entered.at)}
              </Link>
            ) : (
              'Since it was created'
            ),
          },
          { label: 'Version', value: String(a.version), mono: true },
        ]}
      />

      <Part title="Depends on">
        {a.dependencies.length === 0 ? (
          <p className={quiet}>Nothing.</p>
        ) : (
          <ul className={list}>
            {a.dependencies.map((d) => (
              <li key={d.taskId}>
                <Link
                  href={dependencyHref(tenantId, base, draftId, d)}
                  className="[overflow-wrap:anywhere]"
                >
                  {d.title}
                </Link>{' '}
                <span
                  className={d.status === 'blocking' ? 'text-warning' : 'text-muted-foreground'}
                >
                  {d.status === 'blocking'
                    ? `blocks it (${d.state.replace(/_/g, ' ')})`
                    : `satisfied: ${SATISFIED[d.satisfiedBy ?? ''] ?? 'yes'}`}
                </span>
                {!d.key && <span className="text-muted-foreground"> · outside this plan</span>}
              </li>
            ))}
          </ul>
        )}
        {!a.dependenciesComplete && (
          <p className="m-0 text-[13px] text-warning" role="status">
            Not every dependency could be read, so this board does not say whether it can start.
          </p>
        )}
      </Part>

      <Part title="Run">
        {a.run ? (
          <p className="m-0 text-[13px]">
            <Link href={`/t/${tenantId}/run/${a.run.id}`}>{a.run.agent.name}’s run</Link>{' '}
            <span className="text-muted-foreground">
              {a.run.outcome === 'completed_unverified'
                ? 'completed, not verified'
                : a.run.state.replace(/_/g, ' ')}
              , queued {when(a.run.queuedAt)}
            </span>
            {a.run.started ? (
              <>
                {', '}
                <Link href={eventHref(tenantId, a.run.id, a.run.started.place)}>
                  started {when(a.run.started.at)}
                </Link>
              </>
            ) : (
              <span className="text-muted-foreground">, no start recorded</span>
            )}
            {a.run.pullRequest && (
              <>
                {' · '}
                <a href={a.run.pullRequest.url} rel="noreferrer">
                  Pull request #{a.run.pullRequest.number}
                </a>{' '}
                <span className="text-muted-foreground">
                  at <Mono>{a.run.pullRequest.headSha.slice(0, 12)}</Mono>
                </span>
              </>
            )}
            {admission && (
              <>
                <br />
                <span className="text-muted-foreground">
                  Admission: {admissionText(admission)}
                </span>{' '}
                <Link href={`/t/${tenantId}/run/${a.run.id}#run-admission-h`}>
                  Admission details
                </Link>
              </>
            )}
          </p>
        ) : a.launch?.outcome === 'authorized' ? (
          <p className={quiet}>
            Authorized for {a.implementer?.name ?? 'an employee'}; no run yet.
          </p>
        ) : (
          <p className={quiet}>
            No run yet.
            {canStart && (r.status === 'startable' || r.status === 'unassigned') && (
              <>
                {' '}
                <Link href={launchHref}>Authorize execution on the plan</Link>
              </>
            )}
          </p>
        )}
      </Part>

      <Part title="Independent review">
        {a.reviews.length === 0 ? (
          <p className={quiet}>
            {a.run?.state === 'succeeded'
              ? 'No independent review requested.'
              : 'Nothing to review yet.'}
          </p>
        ) : (
          <ul className={list}>
            {a.reviews.map((v) => (
              <li key={v.reviewRunId}>
                <Link href={`/t/${tenantId}/run/${v.reviewRunId}`}>{v.agent.name}’s review</Link>{' '}
                <span className="text-muted-foreground">
                  {v.state === 'succeeded' ? findingsText(v.findings) : v.state.replace(/_/g, ' ')}{' '}
                  of <Mono>{v.headSha.slice(0, 12)}</Mono>, pinned{' '}
                  <Mono>{v.bundleDigest.slice(0, 19)}</Mono>
                </span>
                {!v.current && (
                  <span className="block text-warning">
                    The pull request head moved since; these findings no longer describe the change.
                  </span>
                )}
                {v.mandateId && (
                  <span className="block text-muted-foreground">Started by a mandate handoff.</span>
                )}
              </li>
            ))}
          </ul>
        )}
      </Part>

      <Part title="Approvals">
        {a.approvals.length === 0 ? (
          <p className={quiet}>None requested by its runs.</p>
        ) : (
          <ul className={list}>
            {a.approvals.map((x) => (
              <li key={x.id}>
                <Link href={`/t/${tenantId}/approvals/${x.id}`}>{x.action}</Link>{' '}
                <StatusBadge status={x.status} />{' '}
                <span className="text-muted-foreground">{when(x.requestedAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </Part>

      <Part title="Acceptance">
        {a.acceptance ? (
          <p className="m-0 text-[13px]">
            <Link href={transitionHref(tenantId, a.taskId, a.acceptance.transitionId)}>
              Accepted {when(a.acceptance.acceptedAt)}
            </Link>{' '}
            <span className="text-muted-foreground">
              by{' '}
              {a.acceptance.actorType === 'human'
                ? personLabel(a.acceptance.acceptedBy, people)
                : 'a workflow'}
              {a.acceptance.receipt
                ? `, version ${a.acceptance.receipt.taskVersion}; ${
                    a.acceptance.receipt.criteria.assessed
                      ? `${a.acceptance.receipt.criteria.supported} of ${a.acceptance.receipt.criteria.total} criteria supported`
                      : 'criterion assessment not recorded'
                  }`
                : '; no receipt was kept'}
            </span>
          </p>
        ) : (
          <p className={quiet}>Not accepted. Findings and completed runs are not acceptance.</p>
        )}
      </Part>

      <Part title="Evidence">
        {evidenceRead.kind !== 'ok' ? (
          <p className="m-0 text-[13px] text-warning" role="status">
            {evidenceRead.kind === 'denied'
              ? 'Evidence is not available to you.'
              : 'Evidence couldn’t be read just now.'}
          </p>
        ) : a.evidence.length === 0 ? (
          <p className={quiet}>None recorded.</p>
        ) : (
          <ul className={list}>
            {a.evidence.map((e) => (
              <li key={e.evidenceId}>
                <Link href={`${taskHref}?tab=evidence#evidence-h`}>
                  {label(e.evidenceType.replace(/_/g, ' '))}
                </Link>{' '}
                <span className="text-muted-foreground">
                  from {e.origin} on the {e.subjectType}, observed {when(e.observedAt)}
                  {e.digest && (
                    <>
                      , <Mono>{e.digest.slice(0, 19)}</Mono>
                    </>
                  )}
                </span>
              </li>
            ))}
            {a.evidenceTruncated && <li className="text-muted-foreground">More on the task.</li>}
          </ul>
        )}
      </Part>

      <p className="m-0 flex flex-wrap gap-x-4 gap-y-1">
        <Link href={taskHref}>Open task</Link>
        {a.run && <Link href={`/t/${tenantId}/run/${a.run.id}`}>Open run</Link>}
      </p>
    </div>
  );
}
