import type { z } from 'zod';
import { AgentList, AnyArtifactProductionList, TaskDetail } from '@aicos/contracts';
import type { DeckProduction } from '@aicos/contracts';
import { api } from '@/server/api';
import { when } from '@/components/chrome';
import { ProduceDeck, RetryDeck } from './produce-deck';

type Job = z.infer<typeof DeckProduction>;

const STATE: Record<Job['state'], [string, string]> = {
  queued: ['Waiting to run', 'No attempt has started yet.'],
  producing: ['Producing', 'An attempt holds a live lease and is writing the deck.'],
  worker_lost: [
    'Worker lost',
    'The attempt stopped answering before it finished. Nothing it wrote was kept.',
  ],
  validated: [
    'Validated',
    'Every check passed against the reviewed outline and the pinned inputs.',
  ],
  validation_failed: [
    'Validation failed',
    'A deck was produced, but a check failed. It is not offered as evidence.',
  ],
  production_failed: ['Not produced', 'Nothing was produced.'],
};

const FEATURE: Record<string, string> = {
  editable_deck: 'Editable slides',
  pitch_order: 'Pitch section order',
  morph: 'Morph',
  model3d: '3D objects',
};

function Qualification({ q }: { q: Job['qualification'][number] }) {
  const reader = q.reader
    ? q.reader.status === 'not_run'
      ? q.feature === 'morph'
        ? 'playback not observed: no Morph-capable reader has recorded a receipt'
        : 'not yet opened in an independent reader'
      : `${q.reader.status === 'observed' ? 'observed' : 'failed'} in ${q.reader.reader?.name} ${q.reader.reader?.version}`
    : null;
  return (
    <li>
      {FEATURE[q.feature]}:{' '}
      {q.availability === 'unsupported'
        ? 'not supported on this platform'
        : [q.validator ? `validator ${q.validator}` : null, reader].filter(Boolean).join('; ')}
    </li>
  );
}

function Result({ tenantId, taskId, j }: { tenantId: string; taskId: string; j: Job }) {
  const [title, note] = STATE[j.state];
  const deck = j.outputs.find((o) => o.role === 'deck');
  return (
    <li className="border-l-2 border-border-strong py-1 pl-4">
      <p className="m-0 font-medium">
        {j.independentlyAccepted ? 'Independently accepted' : title}
        <span className="font-normal text-muted-foreground">
          {' '}
          · {j.deck.title} · {j.profile.replace('_', ' ')} · {j.employee.name} · attempt {j.attempt}{' '}
          · {when(j.createdAt)}
        </span>
      </p>
      <p className="m-0 mt-1 text-[13px] text-muted-foreground">
        {j.failure ? `${note} ${j.failure.detail ?? j.failure.reason}` : note}
      </p>
      {j.summary && (
        <p className="m-0 mt-1 text-[13px]">
          {j.summary.slides} slides, {j.summary.objects} editable objects, {j.summary.charts}{' '}
          charts, {j.summary.images} images, {j.summary.transitions} Morph transitions.
        </p>
      )}
      {deck && (
        <p className="m-0 mt-1 text-[13px]">
          <a href={`/artifact-production/${tenantId}/${taskId}/${j.id}/deck`} download>
            Download deck (.pptx, {deck.bytes} bytes)
          </a>{' '}
          <code className="break-all text-muted-foreground">{deck.sha256}</code>
        </p>
      )}
      {deck && (
        <ul className="m-0 mt-1 list-disc pl-5 text-[13px]" aria-label="Feature evidence">
          {j.qualification
            .filter((q) => q.requested || q.availability === 'unsupported')
            .map((q) => (
              <Qualification key={q.feature} q={q} />
            ))}
        </ul>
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
        <details className="mt-1 text-[13px]">
          <summary>Reader receipts ({j.readerReceipts.length})</summary>
          <ul className="m-0 mt-1 grid list-none gap-1 p-0">
            {j.readerReceipts.map((r) => (
              <li key={r.id} className="break-words">
                {r.reader} {r.readerVersion}, {r.operation.replace('_', ' ')}: {r.outcome}
                {r.mismatches.length > 0 && ` (${r.mismatches.join('; ')})`}
              </li>
            ))}
          </ul>
        </details>
      )}
      {(j.state === 'worker_lost' || j.state === 'queued') && (
        <RetryDeck tenantId={tenantId} taskId={taskId} jobId={j.id} />
      )}
    </li>
  );
}

/**
 * Cowork 23d (ADR-0238 addendum): decks produced for this criterion from its evidence, each
 * feature's evidence, and the request to produce one. A validated deck is offered as task evidence
 * for review; nothing here accepts the task.
 */
export async function DeckProductionPanel({
  tenantId,
  taskId,
  position,
  criterion,
  taskVersion,
  evidenceId,
  image,
}: {
  tenantId: string;
  taskId: string;
  position: number;
  criterion: string;
  taskVersion: number;
  evidenceId: string;
  image: boolean;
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
        (j): j is Job => j.format === 'pptx' && j.criterion.position === position,
      )
    : [];
  return (
    <section aria-labelledby={`produce-deck-h-${position}`} className="mt-4">
      <h4 id={`produce-deck-h-${position}`} className="m-0 text-sm font-medium">
        Deck from this evidence
      </h4>
      {!list.ok ? (
        <p role="status" className="m-0 mt-1 text-[13px] text-muted-foreground">
          {list.problem.detail ?? 'Decks for this task cannot be shown.'}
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
              No deck has been produced for this criterion.
            </p>
          )}
          {employees.length > 0 ? (
            <ProduceDeck
              tenantId={tenantId}
              taskId={taskId}
              selection={{
                position: String(position),
                criterion,
                taskVersion: String(taskVersion),
                evidenceId,
              }}
              employees={employees}
              image={image}
            />
          ) : (
            <p className="m-0 mt-1 text-[13px] text-muted-foreground">
              No active AI employee of this company runs on the platform, so no deck can be produced
              here.
            </p>
          )}
        </>
      )}
    </section>
  );
}
