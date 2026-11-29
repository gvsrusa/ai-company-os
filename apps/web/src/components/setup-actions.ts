import type { z } from 'zod';
import type { CodingSetupStep, CodingSetupSubject } from '@aicos/contracts';

type Step = z.infer<typeof CodingSetupStep>;
type Subject = z.infer<typeof CodingSetupSubject>;
type Action = NonNullable<Step['nextAction']>;

/** Where each next action is taken: the existing page and form for it. */
export function actionHref(base: string, companyId: string, a: Action) {
  const c = `${base}/c/${companyId}`;
  switch (a.kind) {
    case 'register_application':
      // ADR-0158: the registration form for the project the checklist judged, which returns
      // there; a target that names no project opens the general Portfolio form.
      return a.target.type === 'project'
        ? `${c}/portfolio/register?${new URLSearchParams({ project: a.target.id })}`
        : `${c}/portfolio`;
    case 'register_repository':
      return `${base}/a/${a.target.id}?tab=repositories#repos-h`;
    case 'verify_repository':
      // ADR-0163: the exact repository row, whose verify action fits its provider.
      return repositoryRowHref(base, a.target.applicationId ?? '', a.target.id);
    case 'connect_github':
      return `${c}/integrations#conns-h`;
    case 'configure_employee':
      return `${c}/agents#agents-h`;
    case 'edit_policy':
      return `${c}/agents#policy-h`;
    case 'prepare_task':
      // ADR-0165: with an employee named, the task page opens its run preview on them, so the
      // task and the employee stay chosen while the repository is changed there.
      return a.target.agentId ? taskHref(base, a.target) : `${base}/task/${a.target.id}`;
    case 'retry_task':
      // ADR-0133: without the in-place form (an older answer), the task page's own Retry.
      return `${base}/task/${a.target.id}#decide-h`;
    case 'start_run':
      // ADR-0098: the start form opens on the employee the preview passed for; it rechecks.
      // ADR-0114: and on the repository the checklist judged; a changed one is refused.
      return taskHref(base, a.target);
    case 'raise_spend_limit':
      return `${base}/p/${a.target.id}?tab=activity#spend-limit-h`;
    case 'create_task':
      return `${base}/p/${a.target.id}`;
    case 'inspect_run':
      return `${base}/run/${a.target.id}`;
    case 'review_task':
      return `${base}/task/${a.target.id}#decide-h`;
    case 'reassign_reviewer':
      return `${base}/task/${a.target.id}#reviewer`;
    case 'choose_task':
      // ADR-0108: the next task the resumed scan can start, or the project's tasks to choose from.
      return a.target.type === 'task'
        ? taskHref(base, a.target)
        : `${base}/p/${a.target.id}?tab=tasks#tasks-h`;
  }
}

/**
 * ADR-0163: one repository's row on its application's Repositories tab, selected (`repo`) so the
 * row opens its own verify action: local git without a connection, GitHub through an eligible one.
 */
export function repositoryRowHref(base: string, applicationId: string, repositoryId: string) {
  const q = new URLSearchParams({ tab: 'repositories', repo: repositoryId });
  return `${base}/a/${applicationId}?${q}#repo-${repositoryId}`;
}

/**
 * A task to start, with the employee and repository the checklist judged it on. ADR-0175: with
 * `startFrom`, the attempt to continue from (its run, terminal event and manifest digest), opening
 * that attempt's start form; the task page resolves it again and never substitutes another.
 */
export function taskHref(base: string, t: Subject) {
  const q = new URLSearchParams({
    ...(t.agentId ? { agent: t.agentId } : {}),
    ...(t.repositoryId ? { repo: t.repositoryId } : {}),
    ...(t.startFrom
      ? {
          from: t.startFrom.runId,
          seq: String(t.startFrom.terminalSeq),
          digest: t.startFrom.manifestDigest,
        }
      : {}),
  }).toString();
  return `${base}/task/${t.id}${q ? `?${q}` : ''}${t.startFrom ? '#start-from-files' : ''}`;
}

type ContinueFrom = NonNullable<NonNullable<Step['recovery']>['continueFrom']>;
const TEST_TEXT: Record<string, string> = {
  passed: 'passed',
  failed: 'failed',
  no_tests: 'no tests ran',
  all_skipped: 'all tests skipped',
  unreadable_report: 'report unreadable',
  missing_dependencies: 'dependencies missing',
  timed_out: 'timed out',
  unsupported_runner: 'runner not available',
};
/**
 * ADR-0175: the failed attempt's final test and what can be kept, in one line ("Final test:
 * failed, exit 1 · 2 files to keep (1 deleted)"), or why its files cannot be used.
 */
export function continueSummary(c: ContinueFrom): string {
  const t = c.lastTest;
  const test = t
    ? `${t.source === 'pre_publish' ? 'Final test' : 'Last test'}: ${
        t.outcome ? (TEST_TEXT[t.outcome] ?? t.outcome.replace(/_/g, ' ')) : 'no result'
      }${t.exitCode !== null ? `, exit ${t.exitCode}` : ''}`
    : 'No test recorded';
  const files = `${c.files} ${c.files === 1 ? 'file' : 'files'}${c.deletions ? ` (${c.deletions} deleted)` : ''}`;
  return c.pin
    ? `${c.withheld ? 'Publication withheld · ' : ''}${test} · ${files} to keep`
    : `${test} · Files cannot be used: ${c.refusal?.message ?? 'not usable.'}`;
}

/** The record a step was judged on. */
export function subjectHref(base: string, companyId: string, s: Subject): string | null {
  switch (s.type) {
    case 'application':
      return `${base}/a/${s.id}`;
    case 'repository':
      return s.applicationId ? `${base}/a/${s.applicationId}?tab=repositories` : null;
    case 'connection':
      return `${base}/c/${companyId}/integrations`;
    case 'agent':
      return `${base}/c/${companyId}/agents`;
    case 'company':
      return `${base}/c/${companyId}/agents#policy-h`;
    case 'task':
      return `${base}/task/${s.id}`;
    case 'run':
      return `${base}/run/${s.id}`;
    case 'task_evidence':
      return `${base}/task/${s.id}?tab=evidence#evidence-h`;
    case 'pull_request':
      return s.taskId ? `${base}/task/${s.taskId}?tab=evidence#pr-${s.id}` : null;
    case 'project':
      return null;
  }
}

/** Whether the checklist takes this action with its own in-place form (not another page's). */
export function actionInChecklist(step: Step): boolean {
  const a = step.nextAction;
  if (!a) return true;
  return (
    a.kind === 'create_task' || (a.kind === 'retry_task' && step.recovery?.kind === 'move_to_ready')
  );
}

export type SetupLink =
  /** The reader may act: the page and form where the action is taken. */
  | { kind: 'act'; href: string; label: string }
  /** The action's form lives in the project checklist (or nothing can be done yet). */
  | { kind: 'checklist'; href: string }
  /** Someone else must act: `who` says who, `evidence` is the record to look at, if any. */
  | { kind: 'other'; href: string; who: string; evidence: string | null };

/**
 * ADR-0144: where Home's "Continue first deliverable" leads, from the checklist's own next step and
 * permission result. A concrete destination when the reader may act there; the project checklist
 * when the step's form lives in it, the step only waits, or someone else must act (then with who
 * and the evidence). Only links: following one starts, checks or decides nothing, and the
 * destination rechecks authority and versions when a person submits.
 */
export function setupLink(
  base: string,
  companyId: string,
  projectId: string,
  step: Step | null,
): SetupLink {
  const checklist = `${base}/p/${projectId}?tab=tasks#setup-h`;
  const a = step?.nextAction;
  // A waiting step has nothing to do yet; a done step may still offer its action (Start).
  if (!step || !a || step.state === 'waiting' || step.state === 'not_applicable')
    return { kind: 'checklist', href: checklist };
  if (!a.permitted) {
    return {
      kind: 'other',
      href: checklist,
      who: a.label,
      evidence:
        (step.subject && subjectHref(base, companyId, step.subject)) ??
        subjectHref(base, companyId, a.target),
    };
  }
  if (actionInChecklist(step)) return { kind: 'checklist', href: checklist };
  return { kind: 'act', href: actionHref(base, companyId, a), label: a.label };
}
