import type { z } from 'zod';
import { AgentList, ArtifactProductionList, TaskDetail } from '@aicos/contracts';
import type { WordProduction } from '@aicos/contracts';
import { api } from '@/server/api';
import { when } from '@/components/chrome';
import { ProduceWord, RetryWord, WORD_LOSS } from '@/components/production/word/produce-word';

type Job = z.infer<typeof WordProduction>;

const STATE: Record<Job['state'], [string, string]> = {
  queued: ['Waiting to run', 'No attempt has started yet.'],
  producing: ['Producing', 'An attempt holds a live lease and is writing the document.'],
  worker_lost: [
    'Worker lost',
    'The attempt stopped answering before it finished. Nothing it wrote was kept.',
  ],
  validated: ['Validated', 'Every check passed when an independent reader opened the package.'],
  validation_failed: [
    'Validation failed',
    'A document was produced, but a check failed. It is not offered as evidence.',
  ],
  production_failed: ['Not produced', 'Nothing was produced.'],
};

/** A download through the BFF: digest-checked bytes, as an attachment. */
const href = (tenantId: string, taskId: string, job: string, role: string) =>
  `/word-production/${tenantId}/${taskId}/${job}/${role}`;

function Result({ tenantId, taskId, j }: { tenantId: string; taskId: string; j: Job }) {
  const [title, note] = STATE[j.state];
  const out = j.outputs[0];
  const noun = j.word.kind === 'form' ? 'form' : 'document';
  const delivered = new Set(j.inventory?.fields.map((f) => f.id) ?? []);
  const missing = j.inventory ? j.word.fields.filter((f) => !delivered.has(f.id)) : [];
  const forOutput = j.readerReceipts.filter((r) => r.outputSha256 === out?.sha256);
  return (
    <li className="border-l-2 border-border-strong py-1 pl-4">
      <p className="m-0 font-medium">
        {j.independentlyAccepted ? 'Independently accepted' : title}
        <span className="font-normal text-muted-foreground">
          {' '}
          · {j.word.title} · {j.employee.name} · attempt {j.attempt} · {when(j.createdAt)}
        </span>
      </p>
      <p className="m-0 mt-1 text-[13px] text-muted-foreground">
        {j.failure ? `${note} ${j.failure.detail ?? j.failure.reason.replaceAll('_', ' ')}` : note}
      </p>
      {j.inventory && (
        <p className="m-0 mt-1 text-[13px]">
          {j.inventory.sections} sections, {j.inventory.paragraphs} paragraphs, {j.inventory.tables}{' '}
          tables
          {j.inventory.role === 'form' ? `, ${j.inventory.fields.length} fields` : ''}.
        </p>
      )}
      {missing.length > 0 && (
        <p className="m-0 mt-1 text-[13px] text-destructive">
          Missing fields: {missing.map((f) => f.label).join(', ')}.
        </p>
      )}
      {out && (
        <p className="m-0 mt-1 text-[13px]">
          <a href={href(tenantId, taskId, j.id, out.role)} download>
            Download {noun} (.docx, {out.bytes} bytes)
          </a>{' '}
          <code className="break-all text-muted-foreground">{out.sha256}</code>
        </p>
      )}
      {out && out.losses.length > 0 && (
        <p className="m-0 mt-1 text-[13px] text-muted-foreground">
          Does not keep: {out.losses.map((l) => WORD_LOSS[l] ?? l).join('; ')}.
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
      {forOutput.length > 0 && (
        <details className="mt-1 text-[13px]">
          <summary>
            Independent reader evidence: {forOutput.filter((r) => r.outcome === 'passed').length} of{' '}
            {forOutput.length} receipts passed for the delivered {noun}
          </summary>
          <ul className="m-0 mt-1 grid list-none gap-2 p-0">
            {forOutput.map((r) => (
              <li key={r.id}>
                <span className={r.outcome === 'passed' ? '' : 'text-destructive'}>
                  {r.outcome === 'passed' ? 'Passed' : 'Failed'}
                </span>{' '}
                {r.reader} {r.readerVersion}, {r.operation === 'fill_form' ? 'filled' : 'edited'},
                saved and reopened · {when(r.recordedAt)}. After reopening:{' '}
                {r.observation.afterReopen.headings.length} headings,{' '}
                {r.observation.afterReopen.tables} tables, edited paragraph “
                {r.observation.afterReopen.paragraph}”
                {r.mismatches.length > 0 && (
                  <span className="block text-destructive">{r.mismatches.join(' ')}</span>
                )}
                {r.losses.length > 0 && (
                  <span className="block text-muted-foreground">
                    Reader did not keep: {r.losses.join('; ')}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
      {out && !j.independentlyAccepted && j.state === 'validated' && (
        <p className="m-0 mt-1 text-[13px] text-muted-foreground">
          Not yet opened, {j.word.kind === 'form' ? 'filled' : 'edited'} and reopened in an
          independent reader. A reviewer records what the reader showed; the platform never claims
          it.
        </p>
      )}
      {(j.state === 'worker_lost' || j.state === 'queued') && (
        <RetryWord tenantId={tenantId} taskId={taskId} jobId={j.id} />
      )}
    </li>
  );
}

/**
 * Cowork 23c (ADR-0238 addendum): Word documents and forms produced for this criterion from its
 * text evidence, and the request to produce one. A validated document is offered as task evidence
 * for review; nothing here accepts the task.
 */
export async function WordProductionPanel({
  tenantId,
  taskId,
  position,
  criterion,
  taskVersion,
  evidenceId,
  text,
}: {
  tenantId: string;
  taskId: string;
  position: number;
  criterion: string;
  taskVersion: number;
  evidenceId: string;
  text: string;
}) {
  const t = { tenantId };
  const [list, detail] = await Promise.all([
    api(ArtifactProductionList, `/v1/tasks/${encodeURIComponent(taskId)}/artifact-productions`, t),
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
        (j): j is Job => j.format === 'docx' && j.criterion.position === position,
      )
    : [];
  // ponytail: same Markdown heading rule the producer applies; the API remains the authority.
  const headings = text
    .split(/\r?\n/)
    .map((l) => /^#{1,6}\s+(.+?)(?:\s+#+)?\s*$/.exec(l)?.[1]?.trim())
    .filter((h): h is string => !!h)
    .slice(0, 30);
  return (
    <section aria-labelledby="produce-word-h" className="mt-4">
      <h4 id="produce-word-h" className="m-0 text-sm font-medium">
        Word document or form from this evidence
      </h4>
      {!list.ok ? (
        <p role="status" className="m-0 mt-1 text-[13px] text-muted-foreground">
          {list.problem.detail ?? 'Word documents for this task cannot be shown.'}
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
              No Word document or form has been produced for this criterion.
            </p>
          )}
          {employees.length > 0 ? (
            <ProduceWord
              tenantId={tenantId}
              taskId={taskId}
              selection={{
                position: String(position),
                criterion,
                taskVersion: String(taskVersion),
                evidenceId,
              }}
              employees={employees}
              headings={headings}
            />
          ) : (
            <p className="m-0 mt-1 text-[13px] text-muted-foreground">
              No active AI employee of this company runs on the platform, so no document can be
              produced here. Employees on a private worker pool are not qualified for this yet.
            </p>
          )}
        </>
      )}
    </section>
  );
}
