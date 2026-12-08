import type { z } from 'zod';
import type { ConversionProduction } from '@aicos/contracts';
import {
  AgentList,
  CONVERSION_PROFILE_CATALOG,
  CONVERSION_PROFILES,
  ProductionJobList,
  TaskDetail,
} from '@aicos/contracts';
import { api } from '@/server/api';
import { when } from '@/components/chrome';
import {
  CONVERSION_LOSS,
  ConversionReceiptForm,
  ConvertDocument,
  RetryConversion,
} from './convert-document';

type Job = z.infer<typeof ConversionProduction>;

const STATE: Record<Job['state'], [string, string]> = {
  queued: ['Waiting to run', 'No attempt has started yet.'],
  producing: ['Converting', 'An attempt holds a live lease and is converting the source.'],
  worker_lost: [
    'Worker lost',
    'The attempt stopped answering before it finished. Nothing it wrote was kept.',
  ],
  validated: ['Validated', 'The output passed every check against its source.'],
  validation_failed: [
    'Validation failed',
    'The output exists, but a check failed. It is not offered as evidence.',
  ],
  production_failed: ['Not converted', 'Nothing was produced.'],
};

/** A converted output through the BFF: digest-checked bytes, as an attachment. */
const href = (tenantId: string, taskId: string, job: string, role: string) =>
  `/artifact-production/${tenantId}/${taskId}/${job}/${role}`;

function JobView({ tenantId, taskId, j }: { tenantId: string; taskId: string; j: Job }) {
  const [title, note] = STATE[j.state];
  const o = j.outputs[0];
  const v = j.validation;
  return (
    <li className="border-l-2 border-border-strong py-1 pl-4 text-[13px]">
      <p className="m-0 text-sm font-medium">
        {j.independentlyAccepted ? 'Independently accepted' : title}
        <span className="font-normal text-muted-foreground">
          {' '}
          · {CONVERSION_PROFILE_CATALOG[j.conversion.profile].label} · {j.employee.name} · attempt{' '}
          {j.attempt} · {when(j.createdAt)}
        </span>
      </p>
      <p className="m-0 mt-1 text-muted-foreground">
        {j.failure ? `${note} ${j.failure.detail ?? j.failure.reason}` : note}
      </p>
      {o && (
        <>
          <p className="m-0 mt-1">
            {o.role === 'pdf' ? 'PDF' : 'Markdown'}, {o.bytes} bytes.{' '}
            <a href={href(tenantId, taskId, j.id, o.role)} download>
              Download
            </a>{' '}
            <code className="break-all text-muted-foreground">{o.sha256}</code>
          </p>
          {o.losses.length ? (
            <details className="mt-1">
              <summary>Lost: {o.losses.length}</summary>
              <ul className="m-0 mt-1 list-disc pl-5">
                {o.losses.map((l, n) => (
                  <li key={n} className="break-words">
                    {l.element}: {CONVERSION_LOSS[l.kind] ?? l.kind}. {l.detail}
                  </li>
                ))}
              </ul>
            </details>
          ) : (
            <p className="m-0 text-muted-foreground">Nothing is lost against the source.</p>
          )}
        </>
      )}
      {v && (
        <details className="mt-1">
          <summary>
            Validation: {v.checks.filter((c) => c.outcome === 'passed').length} of {v.checks.length}{' '}
            checks passed ({v.validatorBuild})
          </summary>
          <ul className="m-0 mt-1 grid list-none gap-1 p-0">
            {v.checks.map((c) => (
              <li key={c.id} className="break-words">
                <span className={c.outcome === 'passed' ? '' : 'text-destructive'}>
                  {c.outcome === 'passed' ? 'Passed' : 'Failed'}
                </span>{' '}
                {c.detail}
              </li>
            ))}
          </ul>
        </details>
      )}
      {j.readerReceipts.length > 0 && (
        <p className="m-0 mt-1 break-words">
          Reader receipts:{' '}
          {j.readerReceipts
            .map(
              (r) =>
                `${r.reader} ${r.readerVersion}: ${r.outcome}${r.mismatches.length ? ` (${r.mismatches.join('; ')})` : ''}`,
            )
            .join('; ')}
        </p>
      )}
      {o && v?.outcome === 'passed' && !j.independentlyAccepted && (
        <>
          <p className="m-0 mt-1 text-muted-foreground">
            Not yet opened in an independent reader. A reviewer records what it showed; the platform
            never claims it.
          </p>
          <ConversionReceiptForm
            tenantId={tenantId}
            taskId={taskId}
            jobId={j.id}
            outputSha256={o.sha256}
            operation={j.acceptance.operation}
          />
        </>
      )}
      {(j.state === 'worker_lost' || j.state === 'queued') && (
        <RetryConversion tenantId={tenantId} taskId={taskId} jobId={j.id} />
      )}
    </li>
  );
}

/**
 * Cowork 23e (ADR-0238 addendum): conversions of this criterion's Markdown or PDF evidence, the
 * profiles qualified for its type, and the request to convert. A validated output is offered as
 * task evidence for review; nothing here accepts the task.
 */
export async function ConversionPanel({
  tenantId,
  taskId,
  position,
  criterion,
  taskVersion,
  evidenceId,
  sourceMime,
}: {
  tenantId: string;
  taskId: string;
  position: number;
  criterion: string;
  taskVersion: number;
  evidenceId: string;
  /** `text/markdown…` or `application/pdf`; picks which profiles apply. */
  sourceMime: string;
}) {
  const t = { tenantId };
  const base = `/v1/tasks/${encodeURIComponent(taskId)}/artifact-productions`;
  const [list, detail] = await Promise.all([
    api(ProductionJobList, base, t),
    api(TaskDetail, `/v1/tasks/${encodeURIComponent(taskId)}`, t),
  ]);
  const agents = detail.ok
    ? await api(
        AgentList,
        `/v1/companies/${encodeURIComponent(detail.data.task.companyId)}/agents`,
        t,
      )
    : null;
  const employees = agents?.ok
    ? agents.data.items
        .filter((a) => a.status === 'active' && !a.workerPoolId)
        .map((a) => ({ id: a.id, name: a.name }))
    : [];
  const jobs = list.ok
    ? list.data.items.filter(
        (j): j is Job => j.format === 'conversion' && j.criterion.position === position,
      )
    : [];
  const kind = (sourceMime.split(';')[0] ?? '').trim();
  const profiles = CONVERSION_PROFILES.map((name) => ({
    name,
    ...CONVERSION_PROFILE_CATALOG[name],
  }))
    .filter((p) => p.sourceMime.split(';')[0] === kind)
    .map((p) => ({
      name: p.name,
      label: p.label,
      available: p.status === 'available',
      note: p.note,
    }));
  return (
    <section aria-labelledby="convert-h" className="mt-4">
      <h4 id="convert-h" className="m-0 text-sm font-medium">
        Conversions of this evidence
      </h4>
      {!list.ok ? (
        <p role="status" className="m-0 mt-1 text-[13px] text-muted-foreground">
          {list.problem.detail ?? 'Conversions for this task cannot be shown.'}
        </p>
      ) : (
        <>
          {jobs.length > 0 ? (
            <ul className="m-0 mt-2 grid list-none gap-3 p-0">
              {jobs.map((j) => (
                <JobView key={j.id} tenantId={tenantId} taskId={taskId} j={j} />
              ))}
            </ul>
          ) : (
            <p className="m-0 mt-1 text-[13px] text-muted-foreground">
              Nothing has been converted for this criterion.
            </p>
          )}
          {!profiles.some((p) => p.available) ? null : employees.length > 0 ? (
            <ConvertDocument
              tenantId={tenantId}
              taskId={taskId}
              selection={{
                position: String(position),
                criterion,
                taskVersion: String(taskVersion),
                evidenceId,
              }}
              employees={employees}
              profiles={profiles}
            />
          ) : (
            <p className="m-0 mt-1 text-[13px] text-muted-foreground">
              No active AI employee of this company runs on the platform, so nothing can be
              converted here. Employees on a private worker pool are not qualified for this yet.
            </p>
          )}
        </>
      )}
    </section>
  );
}
