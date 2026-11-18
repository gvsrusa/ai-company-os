/**
 * Task lifecycle (SAD §9.1, PRD ORG-004 — PRD's "review" is the SAD's "in_review").
 * Who may move a task is part of the rule: an agent run ("system") can never accept work
 * (WORK-005); only a human reviewer can.
 */
export const TASK_STATES = [
  'proposed',
  'ready',
  'running',
  'blocked',
  'in_review',
  'accepted',
  'failed',
  'cancelled',
] as const;
export type TaskState = (typeof TASK_STATES)[number];
export type TransitionActor = 'human' | 'system';

const RULES: Record<TaskState, Partial<Record<TaskState, readonly TransitionActor[]>>> = {
  proposed: { ready: ['human'], cancelled: ['human'] },
  ready: { running: ['system'], cancelled: ['human'], blocked: ['human'] },
  running: {
    in_review: ['system'],
    failed: ['system'],
    blocked: ['system', 'human'],
    ready: ['system'],
  },
  blocked: { ready: ['human'], cancelled: ['human'] },
  in_review: { accepted: ['human'], ready: ['human'] },
  failed: { ready: ['human'], cancelled: ['human'] },
  accepted: {},
  cancelled: {},
};

export function canTransition(from: TaskState, to: TaskState, actor: TransitionActor): boolean {
  return RULES[from]?.[to]?.includes(actor) ?? false;
}

export function allowedTransitions(from: TaskState, actor: TransitionActor): TaskState[] {
  return Object.entries(RULES[from] ?? {})
    .filter(([, actors]) => actors?.includes(actor))
    .map(([to]) => to as TaskState);
}

export const TERMINAL_TASK_STATES: readonly TaskState[] = ['accepted', 'cancelled'];

export const RUN_STATES = ['queued', 'running', 'succeeded', 'failed', 'cancelled'] as const;
export type RunState = (typeof RUN_STATES)[number];
/** Outcome of a run. `completed_unverified`: the agent finished; nothing is accepted until review. */
export const RUN_OUTCOMES = [
  'completed_unverified',
  'failed',
  'cancelled',
  'budget_exhausted',
  'dispatch_failed',
] as const;
export type RunOutcome = (typeof RUN_OUTCOMES)[number];
