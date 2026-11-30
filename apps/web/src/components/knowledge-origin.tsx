import Link from 'next/link';
import { TaskKnowledgeOrigin } from '@aicos/contracts';
import { when } from '@/components/chrome';
import { Section, StatusBadge } from '@/components/bits';
import { personLabel, type People } from '@/components/person';
import { api } from '@/server/api';

/**
 * ADR-0181: on a follow-up task created from "Accepted work to revisit" (ADR-0176), the acceptance
 * it reviews and the knowledge correction behind it. Read as the viewer on every visit: someone
 * who can open the task but not the whole knowledge lineage gets nothing here, not even a hint
 * that a correction exists. Titles are plain text. Nothing here is part of the task itself.
 */
export async function KnowledgeOriginSection({
  tenantId,
  taskId,
  people,
}: {
  tenantId: string;
  taskId: string;
  people: People;
}) {
  const res = await api(
    TaskKnowledgeOrigin,
    `/v1/tasks/${encodeURIComponent(taskId)}/knowledge-origin`,
    { tenantId },
  );
  const o = res.ok ? res.data.origin : null;
  if (!o) return null;
  const entry = `/t/${tenantId}/c/${o.knowledge.companyId}/knowledge`;
  const c = o.correction;
  return (
    <Section id="origin-h" title="Why this task exists" className="md:col-span-2">
      <dl className="m-0 grid gap-x-6 gap-y-3 px-4 py-4 sm:grid-cols-2">
        <div>
          <dt className="text-xs font-medium text-muted-foreground">Accepted work reviewed</dt>
          <dd className="m-0 break-words">
            <Link href={`/t/${tenantId}/task/${o.acceptance.task.id}#receipt-h`}>
              {o.acceptance.taskTitle}
            </Link>
            <span className="block text-[13px] text-muted-foreground">
              accepted <span className="tabular-nums">{when(o.acceptance.acceptedAt)}</span>{' '}
              (version {o.acceptance.taskVersion}) · now{' '}
              <StatusBadge status={o.acceptance.task.state} />
            </span>
          </dd>
        </div>
        <div>
          <dt className="text-xs font-medium text-muted-foreground">Knowledge its run received</dt>
          <dd className="m-0 break-words">
            <Link href={`${entry}/${o.knowledge.id}#revisit-h`}>{o.knowledge.title}</Link>
            <span className="block text-[13px] text-muted-foreground">
              {c.kind === 'superseded' ? (
                <>
                  superseded by <Link href={`${entry}/${c.current.id}`}>{c.current.title}</Link>
                  {c.current.invalidated ? ', since invalidated' : ''}
                </>
              ) : (
                <>
                  invalidated
                  {c.at && (
                    <>
                      {' '}
                      <span className="tabular-nums">{when(c.at)}</span>
                    </>
                  )}
                </>
              )}
              {o.stillCurrent ? '' : ' · corrected again since this task was created'}
            </span>
          </dd>
        </div>
        <div className="sm:col-span-2">
          <dt className="text-xs font-medium text-muted-foreground">Decided</dt>
          <dd className="m-0">
            Follow-up created by {personLabel(o.decidedBy, people)},{' '}
            <span className="tabular-nums">{when(o.decidedAt)}</span>
          </dd>
        </div>
      </dl>
    </Section>
  );
}
