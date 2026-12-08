import type { z } from 'zod';
import { AgentList, AnyArtifactProductionList, TaskDetail } from '@aicos/contracts';
import type { ArtifactProduction } from '@aicos/contracts';
import { api } from '@/server/api';
import { when } from '@/components/chrome';
import { ProduceSpreadsheet, RetryProduction } from '@/components/produce-spreadsheet';

type Job = z.infer<typeof ArtifactProduction>;

const STATE: Record<Job['state'], [string, string]> = {
  queued: ['Waiting to run', 'No attempt has started yet.'],
  producing: ['Producing', 'An attempt holds a live lease and is writing the workbook.'],
  worker_lost: [
    'Worker lost',
    'The attempt stopped answering before it finished. Nothing it wrote was kept.',
  ],
  validated: ['Validated', 'Every check passed against values recomputed from the input.'],
  validation_failed: [
    'Validation failed',
    'A workbook was produced, but a check failed. It is not offered as evidence.',
  ],
  production_failed: ['Not produced', 'Nothing was produced.'],
};

/** A download through the BFF: digest-checked bytes, as an attachment. */
const href = (tenantId: string, taskId: string, job: string, role: 'workbook' | 'csv') =>
  `/artifact-production/${tenantId}/${taskId}/${job}/${role}`;

function Result({ tenantId, taskId, j }: { tenantId: string; taskId: string; j: Job }) {
  const [title, note] = STATE[j.state];
  const wb = j.outputs.find((o) => o.role === 'workbook');
  const csv = j.outputs.find((o) => o.role === 'csv');
  const passed = j.readerReceipts.filter(
    (r) => r.outcome === 'passed' && r.outputSha256 === wb?.sha256,
  );
  return (
    <li className="border-l-2 border-border-strong py-1 pl-4">
      <p className="m-0 font-medium">
        {j.independentlyAccepted ? 'Independently accepted' : title}
        <span className="font-normal text-muted-foreground">
          {' '}
          · {j.employee.name} · attempt {j.attempt} · {when(j.createdAt)}
        </span>
      </p>
      <p className="m-0 mt-1 text-[13px] text-muted-foreground">
        {j.failure ? `${note} ${j.failure.detail ?? j.failure.reason}` : note}
      </p>
      {j.summary && (
        <p className="m-0 mt-1 text-[13px]">
          {j.summary.rowsIn} rows in, {j.summary.duplicatesRemoved} duplicates removed,{' '}
          {j.summary.rowsOut} rows in {j.summary.groups} groups, total {j.summary.total}.
        </p>
      )}
      {wb && (
        <p className="m-0 mt-1 text-[13px]">
          <a href={href(tenantId, taskId, j.id, 'workbook')} download>
            Download workbook (.xlsx, {wb.bytes} bytes)
          </a>{' '}
          <code className="break-all text-muted-foreground">{wb.sha256}</code>
        </p>
      )}
      {csv && (
        <p className="m-0 mt-1 text-[13px]">
          <a href={href(tenantId, taskId, j.id, 'csv')} download>
            Download summary CSV
          </a>{' '}
          <span className="text-muted-foreground">
            (does not meet the workbook gate; loses{' '}
            {csv.conversionLoss.join(', ').replaceAll('_', ' ')})
          </span>
        </p>
      )}
      {j.validation && (
        <details className="mt-1 text-[13px]">
          <summary>
            Validation report: {j.validation.checks.filter((c) => c.outcome === 'passed').length} of{' '}
            {j.validation.checks.length} checks passed ({j.validation.validatorBuild})
          </summary>
          <ul className="m-0 mt-1 grid list-none gap-1 p-0">
            {j.validation.checks.map((c) => (
              <li key={c.id}>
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
        <p className="m-0 mt-1 text-[13px]">
          Reader receipts:{' '}
          {j.readerReceipts.map((r) => `${r.reader} ${r.readerVersion}: ${r.outcome}`).join('; ')}
          {passed.length === 0 && ' (none passed for the delivered workbook)'}
        </p>
      )}
      {wb && !j.independentlyAccepted && j.state === 'validated' && (
        <p className="m-0 mt-1 text-[13px] text-muted-foreground">
          Not yet opened in an independent spreadsheet reader. A reviewer records what the reader
          showed; the platform never claims it.
        </p>
      )}
      {(j.state === 'worker_lost' || j.state === 'queued') && (
        <RetryProduction tenantId={tenantId} taskId={taskId} jobId={j.id} />
      )}
    </li>
  );
}

/**
 * Cowork 23a (ADR-0238): workbooks produced for this criterion from its evidence, and the request
 * to produce one. A validated workbook is offered as task evidence for review; nothing here
 * accepts the task.
 */
export async function ArtifactProductionPanel({
  tenantId,
  taskId,
  position,
  criterion,
  taskVersion,
  evidenceId,
  headers,
}: {
  tenantId: string;
  taskId: string;
  position: number;
  criterion: string;
  taskVersion: number;
  evidenceId: string;
  headers: string[];
}) {
  const t = { tenantId };
  const [list, detail] = await Promise.all([
    api(
      AnyArtifactProductionList,
      `/v1/tasks/${encodeURIComponent(taskId)}/artifact-productions`,
      t,
    ),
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
        (j): j is Job => j.format === 'xlsx' && j.criterion.position === position,
      )
    : [];
  return (
    <section aria-labelledby="produce-spreadsheet-h" className="mt-4">
      <h4 id="produce-spreadsheet-h" className="m-0 text-sm font-medium">
        Spreadsheet from this evidence
      </h4>
      {!list.ok ? (
        <p role="status" className="m-0 mt-1 text-[13px] text-muted-foreground">
          {list.problem.detail ?? 'Workbooks for this task cannot be shown.'}
        </p>
      ) : (
        <>
          {jobs.length > 0 ? (
            <ul className="m-0 mt-2 grid list-none gap-3 p-0">
              {jobs.map((j) => (
                <Result key={j.id} tenantId={tenantId} taskId={taskId} j={j} />
              ))}
            </ul>
          ) : (
            <p className="m-0 mt-1 text-[13px] text-muted-foreground">
              No workbook has been produced for this criterion.
            </p>
          )}
          {employees.length > 0 ? (
            <ProduceSpreadsheet
              tenantId={tenantId}
              taskId={taskId}
              selection={{
                position: String(position),
                criterion,
                taskVersion: String(taskVersion),
                evidenceId,
              }}
              employees={employees}
              headers={headers}
            />
          ) : (
            <p className="m-0 mt-1 text-[13px] text-muted-foreground">
              No active AI employee of this company runs on the platform, so no workbook can be
              produced here. Employees on a private worker pool are not qualified for this yet.
            </p>
          )}
        </>
      )}
    </section>
  );
}
