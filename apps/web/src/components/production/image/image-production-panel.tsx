import type { z } from 'zod';
import type { ImageProduction } from '@aicos/contracts';
import {
  AgentList,
  ImageProductionOperations,
  ProductionJobList,
  TaskDetail,
} from '@aicos/contracts';
import { api } from '@/server/api';
import { when } from '@/components/chrome';
import {
  IMAGE_LOSS,
  ImageReaderReceiptForm,
  ProduceImages,
  RetryImageProduction,
} from './produce-images';

type Job = z.infer<typeof ImageProduction>;
type Item = Job['items'][number];

const STATE: Record<Job['state'], [string, string]> = {
  queued: ['Waiting to run', 'No attempt has started yet.'],
  producing: ['Producing', 'An attempt holds a live lease and is processing the images.'],
  worker_lost: [
    'Worker lost',
    'The attempt stopped answering before it finished. Nothing it wrote was kept.',
  ],
  validated: ['Validated', 'Every image passed every check against its own source.'],
  validation_failed: [
    'Validation failed',
    'Images were produced, but a check failed for at least one. None is offered as evidence.',
  ],
  production_failed: ['Not produced', 'No image of this batch was kept.'],
};

const ITEM: Record<Item['state'], string> = {
  pending: 'Waiting',
  validated: 'Validated',
  validation_failed: 'Validation failed',
  not_produced: 'Not produced',
};

const OP: Record<string, string> = {
  process: 'Crop, resize or convert',
  generate: 'Generate',
  edit: 'Edit with an instruction',
  recognize: 'Read text from an image',
};

/** An image through the BFF: digest-checked bytes of one identified output. */
const href = (tenantId: string, taskId: string, job: string, output: string) =>
  `/artifact-production/${tenantId}/${taskId}/${job}/image/${output}`;

function ItemView({
  tenantId,
  taskId,
  job,
  it,
}: {
  tenantId: string;
  taskId: string;
  job: Job;
  it: Item;
}) {
  const o = it.output;
  const v = it.validation;
  return (
    <li className="grid gap-1 sm:grid-cols-[96px_minmax(0,1fr)] sm:gap-3">
      <div className="size-24 overflow-hidden border border-border bg-muted">
        {o ? (
          // eslint-disable-next-line @next/next/no-img-element -- digest-checked BFF bytes, not an optimizable asset
          <img
            src={href(tenantId, taskId, job.id, o.id)}
            alt={`Output of image ${it.input + 1}, ${o.width}×${o.height}`}
            className="size-full object-contain"
          />
        ) : (
          <span className="block p-2 text-[12px] text-muted-foreground">No output</span>
        )}
      </div>
      <div className="min-w-0 text-[13px]">
        <p className="m-0 font-medium">
          Image {it.input + 1}: {ITEM[it.state]}
          {it.independentlyAccepted && ' · independently accepted'}
        </p>
        <p className="m-0 text-muted-foreground">
          Source <code className="break-all">{it.sourceSha256}</code>
        </p>
        {o && (
          <>
            <p className="m-0">
              {o.mime === 'image/png' ? 'PNG' : 'JPEG'} {o.width}×{o.height}, {o.bytes} bytes,
              charged 0 ({o.lineage.steps.join(', then ')}).{' '}
              <a href={href(tenantId, taskId, job.id, o.id)} download>
                Download
              </a>
            </p>
            <p className="m-0 text-muted-foreground">
              {o.losses.length
                ? `Loses: ${o.losses.map((l) => IMAGE_LOSS[l] ?? l).join('; ')}.`
                : 'Nothing is lost against the source.'}{' '}
              <code className="break-all">{o.sha256}</code>
            </p>
          </>
        )}
        {v && (
          <details className="mt-1">
            <summary>
              Validation: {v.checks.filter((c) => c.outcome === 'passed').length} of{' '}
              {v.checks.length} checks passed ({v.validatorBuild})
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
        {it.readerReceipts.length > 0 && (
          <p className="m-0 mt-1">
            Viewer receipts:{' '}
            {it.readerReceipts
              .map(
                (r) =>
                  `${r.reader} ${r.readerVersion}: ${r.outcome}${r.mismatches.length ? ` (${r.mismatches.join('; ')})` : ''}`,
              )
              .join('; ')}
          </p>
        )}
        {o && v?.outcome === 'passed' && !it.independentlyAccepted && (
          <>
            <p className="m-0 mt-1 text-muted-foreground">
              Not yet opened in an independent image viewer. A reviewer records what it showed; the
              platform never claims it.
            </p>
            <ImageReaderReceiptForm
              tenantId={tenantId}
              taskId={taskId}
              jobId={job.id}
              outputId={o.id}
              outputSha256={o.sha256}
            />
          </>
        )}
      </div>
    </li>
  );
}

function JobView({ tenantId, taskId, j }: { tenantId: string; taskId: string; j: Job }) {
  const [title, note] = STATE[j.state];
  return (
    <li className="border-l-2 border-border-strong py-1 pl-4">
      <p className="m-0 font-medium">
        {j.independentlyAccepted ? 'Independently accepted' : title}
        <span className="font-normal text-muted-foreground">
          {' '}
          · {OP[j.operation] ?? j.operation} · {j.items.length} image
          {j.items.length === 1 ? '' : 's'} · {j.employee.name} · attempt {j.attempt} ·{' '}
          {when(j.createdAt)}
        </span>
      </p>
      <p className="m-0 mt-1 text-[13px] text-muted-foreground">
        {j.failure ? `${note} ${j.failure.detail ?? j.failure.reason}` : note} Charged 0 for the
        batch; nothing is held.
      </p>
      <ul className="m-0 mt-2 grid list-none gap-3 p-0">
        {j.items.map((it) => (
          <ItemView key={it.input} tenantId={tenantId} taskId={taskId} job={j} it={it} />
        ))}
      </ul>
      {(j.state === 'worker_lost' || j.state === 'queued') && (
        <RetryImageProduction tenantId={tenantId} taskId={taskId} jobId={j.id} />
      )}
    </li>
  );
}

/**
 * Cowork 23b (ADR-0238 addendum): images produced for this criterion from its image evidence,
 * which image operations are qualified here, and the request to process images. Validated images
 * are offered as task evidence for review; nothing here accepts the task.
 */
export async function ImageProductionPanel({
  tenantId,
  taskId,
  position,
  criterion,
  taskVersion,
  evidenceId,
  choices,
}: {
  tenantId: string;
  taskId: string;
  position: number;
  criterion: string;
  taskVersion: number;
  evidenceId: string;
  choices: { id: string; label: string }[];
}) {
  const t = { tenantId };
  const base = `/v1/tasks/${encodeURIComponent(taskId)}/artifact-productions`;
  const [list, ops, detail] = await Promise.all([
    api(ProductionJobList, base, t),
    api(ImageProductionOperations, `${base}/image-operations`, t),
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
        (j): j is Job => j.format === 'image' && j.criterion.position === position,
      )
    : [];
  const processing = ops.ok ? ops.data.operations.find((o) => o.operation === 'process') : null;
  return (
    <section aria-labelledby="produce-images-h" className="mt-4">
      <h4 id="produce-images-h" className="m-0 text-sm font-medium">
        Images from this evidence
      </h4>
      {!list.ok ? (
        <p role="status" className="m-0 mt-1 text-[13px] text-muted-foreground">
          {list.problem.detail ?? 'Images produced for this task cannot be shown.'}
        </p>
      ) : (
        <>
          {ops.ok && (
            <ul className="m-0 mt-1 grid list-none gap-1 p-0 text-[13px]" aria-label="Operations">
              {ops.data.operations.map((o) => (
                <li key={o.operation} className="break-words">
                  <span className="font-medium">{OP[o.operation] ?? o.operation}:</span>{' '}
                  {o.state === 'available' ? (
                    <>available on the platform, maximum charge 0.</>
                  ) : (
                    <span className="text-muted-foreground">unavailable. {o.reason}</span>
                  )}
                </li>
              ))}
            </ul>
          )}
          {jobs.length > 0 ? (
            <ul className="m-0 mt-2 grid list-none gap-3 p-0">
              {jobs.map((j) => (
                <JobView key={j.id} tenantId={tenantId} taskId={taskId} j={j} />
              ))}
            </ul>
          ) : (
            <p className="m-0 mt-1 text-[13px] text-muted-foreground">
              No image has been produced for this criterion.
            </p>
          )}
          {processing?.state !== 'available' ? null : employees.length > 0 ? (
            <ProduceImages
              tenantId={tenantId}
              taskId={taskId}
              selection={{
                position: String(position),
                criterion,
                taskVersion: String(taskVersion),
                evidenceId,
              }}
              employees={employees}
              choices={choices}
            />
          ) : (
            <p className="m-0 mt-1 text-[13px] text-muted-foreground">
              No active AI employee of this company runs on the platform, so no image can be
              processed here. Employees on a private worker pool are not qualified for this yet.
            </p>
          )}
        </>
      )}
    </section>
  );
}
