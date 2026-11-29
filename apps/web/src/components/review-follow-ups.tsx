import Link from 'next/link';
import type { z } from 'zod';
import type { WorkQueueItem } from '@aicos/contracts';
import { ActionForm } from '@/components/action-form';
import { personLabel, type People } from '@/components/person';
import { ago } from '@/components/time';
import { markReviewAnswerSeenAction } from '@/app/review-question-actions';

type Item = z.infer<typeof WorkQueueItem>;

/** ADR-0172: why a question's teammate can no longer answer it, in the row's words. */
const CANNOT_ANSWER = {
  not_a_member: 'is no longer a member',
  suspended: 'is suspended',
  invited: 'has not joined yet',
  role_cannot_answer: 'is in a role that cannot answer',
  // ADR-0178: the reason stays on the task page.
  returned: 'returned it to you as the wrong person to ask',
} as const;

/**
 * ADR-0172: on a task review's one My Work row, the review questions that need its reviewer:
 * each answer ready (a link to that exact answer on the task page, and a per-reader "Mark seen")
 * and each question whose teammate can no longer answer (a link to ask someone else). The answer
 * text stays on the task page. Reading this row marks nothing.
 */
export function ReviewFollowUps({
  tenantId,
  item,
  people,
}: {
  tenantId: string;
  item: Item;
  people: People;
}) {
  const f = item.reviewQuestions;
  if (!f) return null;
  const at = (questionId: string) =>
    `/t/${tenantId}/task/${item.record.id}#review-question-${questionId}`;
  return (
    <ul className="m-0 mt-1.5 list-none space-y-1.5 p-0 text-[13px]">
      {f.answers.map((a) => (
        <li key={a.questionId} className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="font-semibold">Answer ready</span>
          <Link href={at(a.questionId)}>
            {personLabel(a.assigneeUserId, people)} answered your question about{' '}
            {a.cited === 'run' ? 'a run' : 'evidence'}
            <span className="sr-only"> on {item.record.title}</span>
          </Link>
          <span className="text-muted-foreground tabular-nums">{ago(a.answeredAt)}</span>
          <ActionForm
            id={`seen-${a.questionId}`}
            action={markReviewAnswerSeenAction.bind(null, tenantId, a.questionId)}
            fields={[]}
            submit={
              <>
                Mark seen
                <span className="sr-only">
                  : the answer from {personLabel(a.assigneeUserId, people)} on {item.record.title}
                </span>
              </>
            }
            pending="Marking…"
            secondary
            compact
          />
        </li>
      ))}
      {f.needsAnotherTeammate.map((s) => (
        <li key={s.questionId} className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="font-semibold">Needs another teammate</span>
          <span className="text-muted-foreground">
            {personLabel(s.assigneeUserId, people)} {CANNOT_ANSWER[s.reason]}.
          </span>
          <Link href={at(s.questionId)}>
            Ask someone else
            <span className="sr-only"> about the question on {item.record.title}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
