import Link from 'next/link';
import type { z } from 'zod';
import type { AgentRun, EvidenceItem, ReviewQuestion, ReviewQuestionList } from '@aicos/contracts';
import { when } from '@/components/chrome';
import { Mono, Section, StatusBadge } from '@/components/bits';
import { FormOverlay } from '@/components/overlay';
import { ActionForm } from '@/components/action-form';
import { personLabel, type People } from '@/components/person';
import {
  answerReviewQuestionAction,
  askReviewQuestionAction,
  redirectReviewQuestionAction,
  returnReviewQuestionAction,
  withdrawReviewQuestionAction,
} from '@/app/review-question-actions';

type Question = z.infer<typeof ReviewQuestion>;
type Run = Pick<z.infer<typeof AgentRun>, 'id' | 'state' | 'outcome' | 'createdAt'>;
type Evidence = Pick<z.infer<typeof EvidenceItem>, 'id' | 'evidenceType' | 'origin' | 'observedAt'>;

/** ADR-0172: why a question's teammate can no longer answer it. */
const CANNOT_ANSWER: Record<NonNullable<Question['stranded']>, string> = {
  not_a_member: 'is no longer a member',
  suspended: 'is suspended',
  invited: 'has not joined yet',
  role_cannot_answer: 'is in a role that cannot answer',
};

const ENDED: Record<NonNullable<Question['endReason']>, string> = {
  withdrawn: 'Withdrawn by the reviewer.',
  review_ended: 'The review ended before an answer.',
  reviewer_changed: 'The review changed hands before an answer.',
};

function cited(tenantId: string, taskId: string, q: Question, runs: Run[], evidence: Evidence[]) {
  if (q.cited.type === 'run') {
    const id = q.cited.id;
    const r = runs.find((x) => x.id === id);
    return (
      <Link href={`/t/${tenantId}/run/${id}`}>
        run <Mono>{id.slice(0, 8)}</Mono>
        {r ? ` (${(r.outcome ?? r.state).replace(/_/g, ' ')})` : ''}
      </Link>
    );
  }
  const id = q.cited.id;
  const e = evidence.find((x) => x.id === id);
  return (
    <Link href={`/t/${tenantId}/task/${taskId}?tab=evidence#evidence-h`}>
      {(e?.evidenceType ?? q.cited.evidenceType).replace(/_/g, ' ')} evidence{' '}
      <Mono>{id.slice(0, 8)}</Mono>
    </Link>
  );
}

/** One question, its cited record, and its answer or how it closed. */
function QuestionItem({
  tenantId,
  taskId,
  q,
  people,
  runs,
  evidence,
  act,
  all,
  reviewTransitionId,
  anchor = true,
}: {
  anchor?: boolean;
  tenantId: string;
  taskId: string;
  q: Question;
  people: People;
  runs: Run[];
  evidence: Evidence[];
  /** Offer the answer form (to its teammate) and the withdrawal (to its reviewer). */
  act: boolean;
  /** Every question of the task, to name who a question was asked again of (ADR-0172). */
  all: Question[];
  /** The review the task is in now, which "Ask someone else" is bound to. */
  reviewTransitionId: string | null;
}) {
  const me = people.me.id;
  const successor = q.replacedByQuestionId
    ? all.find((x) => x.id === q.replacedByQuestionId)
    : undefined;
  const predecessor = q.replacesQuestionId
    ? all.find((x) => x.id === q.replacesQuestionId)
    : undefined;
  // ADR-0178: the teammate returned it; the reviewer may ask someone else, as when stranded.
  const askAgain = q.stranded !== null || q.returned !== null;
  // ADR-0172: someone else to ask: an active writer other than the reviewer and the stranded one.
  const others = people.members.filter(
    (m) =>
      m.state === 'active' &&
      m.role !== 'auditor' &&
      m.userId !== me &&
      m.userId !== q.assigneeUserId,
  );
  return (
    <li id={anchor ? `review-question-${q.id}` : undefined} className="scroll-mt-20 px-4 py-3">
      <p className="m-0 flex flex-wrap items-center gap-x-2 gap-y-1">
        <StatusBadge
          status={q.status === 'open' ? 'pending' : q.status}
          {...(q.status === 'open'
            ? {
                text: q.returned
                  ? 'Returned to reviewer'
                  : q.stranded
                    ? 'Needs another teammate'
                    : 'Waiting for an answer',
              }
            : {})}
        />
        <span>
          {personLabel(q.reviewerUserId, people)} asked {personLabel(q.assigneeUserId, people)}{' '}
          about {cited(tenantId, taskId, q, runs, evidence)}
        </span>
        <span className="text-muted-foreground tabular-nums">{when(q.createdAt)}</span>
      </p>
      <p className="mt-1 mb-0 whitespace-pre-wrap">{q.question}</p>
      {predecessor && (
        <p className="mt-1 mb-0 text-muted-foreground">
          Asked again in place of the question to {personLabel(predecessor.assigneeUserId, people)}.
        </p>
      )}
      {q.stranded && (
        <p className="mt-1 mb-0 text-muted-foreground">
          {personLabel(q.assigneeUserId, people)} {CANNOT_ANSWER[q.stranded]}, so this question
          cannot be answered. Ask someone else; the question, its record and this history stay.
        </p>
      )}
      {q.returned && (
        <div className="mt-1 text-muted-foreground">
          <p className="m-0">
            {personLabel(q.assigneeUserId, people)} returned it to the reviewer
            <span className="tabular-nums">, {when(q.returned.returnedAt)}</span>
            {q.status === 'open' ? ', so it cannot be answered here. Ask someone else.' : '.'}
          </p>
          <p className="mt-1 mb-0 whitespace-pre-wrap">Reason: {q.returned.reason}</p>
        </div>
      )}
      {q.status === 'answered' && q.answer !== null && (
        <div className="mt-2 border-l-2 pl-3">
          <p className="m-0 text-muted-foreground">
            Answer from {personLabel(q.assigneeUserId, people)}
            {q.answeredAt && <span className="tabular-nums">, {when(q.answeredAt)}</span>}. It
            informs the review; it does not decide it.
          </p>
          <p className="mt-1 mb-0 whitespace-pre-wrap">{q.answer}</p>
        </div>
      )}
      {q.endReason && (
        <p className="mt-1 mb-0 text-muted-foreground">
          {successor
            ? `Withdrawn and asked again of ${personLabel(successor.assigneeUserId, people)}.`
            : ENDED[q.endReason]}
        </p>
      )}
      {act &&
        q.status === 'open' &&
        askAgain &&
        q.reviewerUserId === me &&
        reviewTransitionId !== null &&
        (others.length === 0 ? (
          <p className="mt-2 mb-0 text-muted-foreground">
            No other active teammate can be asked. Withdraw the question, or ask an owner to
            reinstate or invite someone.
          </p>
        ) : (
          <div className="mt-2">
            <FormOverlay
              trigger="Ask someone else"
              size="sm"
              title="Ask someone else"
              description={
                q.returned
                  ? 'The same question about the same record goes to the teammate you choose. The returned question is withdrawn and stays in the history with its reason.'
                  : 'The same question about the same record goes to the teammate you choose. The question to the unavailable teammate is withdrawn and stays in the history.'
              }
            >
              <ActionForm
                id={`redirect-${q.id}`}
                action={redirectReviewQuestionAction.bind(
                  null,
                  tenantId,
                  taskId,
                  q.id,
                  reviewTransitionId,
                )}
                submit="Ask this teammate"
                pending="Sending…"
                fields={[
                  {
                    kind: 'select',
                    name: 'assigneeUserId',
                    label: 'Teammate',
                    options: others.map((m) => ({
                      value: m.userId,
                      label: `${m.displayName}, ${m.role}`,
                    })),
                  },
                ]}
              />
            </FormOverlay>
          </div>
        ))}
      {act && q.status === 'open' && !q.returned && q.assigneeUserId === me && (
        <div className="mt-2 max-w-xl">
          <ActionForm
            id={`answer-${q.id}`}
            action={answerReviewQuestionAction.bind(null, tenantId, taskId, q.id)}
            submit="Send answer"
            pending="Sending…"
            fields={[
              {
                kind: 'textarea',
                name: 'answer',
                label: 'Your answer',
                help: 'Shown to the reviewer beside this evidence. You can answer once; the decision stays theirs.',
                required: true,
                maxLength: 4000,
              },
            ]}
          />
        </div>
      )}
      {act &&
        q.status === 'open' &&
        !q.returned &&
        q.assigneeUserId === me &&
        reviewTransitionId !== null && (
          <div className="mt-2">
            <FormOverlay
              trigger="Return to reviewer"
              size="sm"
              title="Return to reviewer"
              description="Say why someone else should answer. The reviewer can send this question and its record to another teammate; your reason stays on this page."
            >
              <ActionForm
                id={`return-${q.id}`}
                action={returnReviewQuestionAction.bind(
                  null,
                  tenantId,
                  taskId,
                  q.id,
                  reviewTransitionId,
                )}
                submit="Return question"
                pending="Returning…"
                fields={[
                  {
                    kind: 'textarea',
                    name: 'reason',
                    label: 'Reason',
                    help: 'Plain text, up to 500 characters. Only people in this organization see it.',
                    required: true,
                    maxLength: 500,
                  },
                ]}
              />
            </FormOverlay>
          </div>
        )}
      {act && q.status === 'open' && q.reviewerUserId === me && (
        <div className="mt-2">
          <ActionForm
            id={`withdraw-${q.id}`}
            action={withdrawReviewQuestionAction.bind(null, tenantId, taskId, q.id)}
            submit="Withdraw question"
            pending="Withdrawing…"
            secondary
            compact
            fields={[]}
          />
        </div>
      )}
    </li>
  );
}

/**
 * ADR-0163: "Ask about this evidence" on a task in review. The named reviewer asks one teammate
 * about one run or evidence record and keeps the decision; the teammate answers once, here; the
 * answer shows beside the cited record. Only the review the task is in now is shown here; every
 * exchange stays in the History tab (`ReviewQuestionHistory`).
 */
export function ReviewQuestions({
  tenantId,
  taskId,
  list,
  people,
  runs,
  evidence,
}: {
  tenantId: string;
  taskId: string;
  list: z.infer<typeof ReviewQuestionList>;
  people: People;
  runs: Run[];
  evidence: Evidence[];
}) {
  const current = list.items.filter((q) => q.current);
  if (!list.mayAsk && current.length === 0) return null;
  const teammates = people.members.filter(
    (m) => m.state === 'active' && m.role !== 'auditor' && m.userId !== people.me.id,
  );
  const records = [
    ...runs.map((r) => ({
      value: `run:${r.id}`,
      label: `Run ${r.id.slice(0, 8)}, ${(r.outcome ?? r.state).replace(/_/g, ' ')}, ${when(r.createdAt)}`,
    })),
    ...evidence.map((e) => ({
      value: `evidence:${e.id}`,
      label: `${e.evidenceType.replace(/_/g, ' ')} evidence ${e.id.slice(0, 8)} (${e.origin}), ${when(e.observedAt)}`,
    })),
  ];
  const reviewTransitionId = list.reviewTransitionId;
  const ask =
    list.mayAsk &&
    reviewTransitionId !== null &&
    (teammates.length === 0 || records.length === 0 ? (
      <p className="m-0 text-muted-foreground">
        {teammates.length === 0
          ? 'No active teammate can be asked.'
          : 'No run or evidence recorded yet.'}
      </p>
    ) : (
      <FormOverlay
        trigger="Ask about this evidence"
        size="sm"
        title="Ask about this evidence"
        description="A teammate looks at one run or evidence record and answers here. You keep the decision; their answer grants them no authority over this review."
      >
        <ActionForm
          id="ask-review-question"
          action={askReviewQuestionAction.bind(null, tenantId, taskId, reviewTransitionId)}
          submit="Send question"
          pending="Sending…"
          fields={[
            {
              kind: 'select',
              name: 'assigneeUserId',
              label: 'Teammate',
              options: teammates.map((m) => ({
                value: m.userId,
                label: `${m.displayName}, ${m.role}`,
              })),
            },
            { kind: 'select', name: 'cited', label: 'Run or evidence', options: records },
            {
              kind: 'textarea',
              name: 'question',
              label: 'Question',
              help: 'Plain text. Only people in this organization see it.',
              required: true,
              maxLength: 2000,
            },
          ]}
        />
      </FormOverlay>
    ));
  return (
    <Section
      id="review-questions-h"
      title="Questions about the evidence"
      count={current.length}
      className="mb-5"
      action={ask}
    >
      {current.length === 0 ? (
        <p className="m-0 px-4 py-4 text-muted-foreground">
          No questions in this review. Ask a teammate about a run or a failed check while you keep
          the decision.
        </p>
      ) : (
        <ul className="m-0 list-none divide-y p-0">
          {current.map((q) => (
            <QuestionItem
              key={q.id}
              tenantId={tenantId}
              taskId={taskId}
              q={q}
              people={people}
              runs={runs}
              evidence={evidence}
              act
              all={list.items}
              reviewTransitionId={list.reviewTransitionId}
            />
          ))}
        </ul>
      )}
    </Section>
  );
}

/** ADR-0163: every question asked on the task, newest first, as part of its history. */
export function ReviewQuestionHistory({
  tenantId,
  taskId,
  list,
  people,
  runs,
  evidence,
}: {
  tenantId: string;
  taskId: string;
  list: z.infer<typeof ReviewQuestionList>;
  people: People;
  runs: Run[];
  evidence: Evidence[];
}) {
  if (list.items.length === 0) return null;
  return (
    <Section id="review-question-history-h" title="Review questions" count={list.items.length}>
      <ul className="m-0 list-none divide-y p-0">
        {list.items.map((q) => (
          <QuestionItem
            key={q.id}
            tenantId={tenantId}
            taskId={taskId}
            q={q}
            people={people}
            runs={runs}
            evidence={evidence}
            act={false}
            all={list.items}
            reviewTransitionId={list.reviewTransitionId}
            // The current review's questions carry their anchor in the section above the tabs.
            anchor={!q.current}
          />
        ))}
      </ul>
    </Section>
  );
}
