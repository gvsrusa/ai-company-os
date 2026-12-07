import { COWORK_INTENT_MAX, PlanDraftPreviewBasis, type PlanDraftPreview } from '@aicos/contracts';
import type { z } from 'zod';
// Relative: the unit test project resolves no `@/` alias.
import { usd } from '../../../../../../../components/chrome';

/**
 * ADR-0217: the Cowork composer's pure parts — reading its form, choosing the preselected
 * planner and describing the planning bounds — kept apart from React and the BFF so they are
 * unit-tested.
 */
type Preview = z.infer<typeof PlanDraftPreview>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ComposerValues = Record<'prompt' | 'projectId' | 'agentId', string>;

export type ComposerRead =
  | {
      ok: true;
      objectiveId: string;
      body: {
        projectId: string;
        agentId: string;
        intent: { prompt: string };
        basis: z.infer<typeof PlanDraftPreviewBasis>;
      };
    }
  | {
      ok: false;
      error: string;
      fieldErrors: Record<string, string>;
      /** What the person entered, put back into the form (never lost on a refusal). */
      values: ComposerValues;
    };

const field = (fd: FormData, k: string) => {
  const v = fd.get(k);
  return typeof v === 'string' ? v : '';
};

/** Reads and checks the composer's submission before anything is sent. */
export function readComposer(fd: FormData): ComposerRead {
  const values: ComposerValues = {
    prompt: field(fd, 'prompt'),
    projectId: field(fd, 'projectId'),
    agentId: field(fd, 'agentId'),
  };
  const fail = (error: string, fieldErrors: Record<string, string> = {}): ComposerRead => ({
    ok: false,
    error,
    fieldErrors,
    values,
  });
  // Trimmed like CoworkPlanningIntent (Zod's trim), so the length checked is the one sent.
  const prompt = values.prompt.trim();
  if (!prompt) return fail('Describe what you want planned.', { prompt: 'Describe the outcome.' });
  if (prompt.length > COWORK_INTENT_MAX)
    return fail(`Keep the request to ${COWORK_INTENT_MAX} characters.`, {
      prompt: `At most ${COWORK_INTENT_MAX} characters (now ${prompt.length}).`,
    });
  if (!UUID.test(values.projectId))
    return fail('Choose a project.', { projectId: 'Choose a project.' });
  if (!UUID.test(values.agentId))
    return fail('Choose the AI employee who plans.', { agentId: 'Choose a planner.' });
  const objectiveId = field(fd, 'objectiveId');
  if (!UUID.test(objectiveId))
    return fail(
      'This project is not linked to an open objective yet. Link it to one first; a plan is drafted for a project’s objective.',
      { projectId: 'Link this project to an objective first.' },
    );
  let raw: unknown;
  try {
    raw = JSON.parse(field(fd, 'basis') || 'null');
  } catch {
    raw = null;
  }
  const basis = PlanDraftPreviewBasis.safeParse(raw);
  if (!basis.success)
    return fail(
      'The planning bounds for this selection have not been checked yet. Wait until they are shown, review them, then draft the plan.',
    );
  return {
    ok: true,
    objectiveId,
    body: {
      projectId: values.projectId,
      agentId: values.agentId,
      intent: { prompt },
      basis: basis.data,
    },
  };
}

/**
 * `?planner=<agentId>` from Team: kept only when it names one of the active planners the page
 * loaded. The API checks it again on preview and on create; this is only the initial choice.
 */
export function preselect(
  requested: string | undefined,
  planners: readonly { id: string }[],
): { agentId: string; ignored: boolean } {
  const first = planners[0]?.id ?? '';
  if (!requested) return { agentId: first, ignored: false };
  const hit = UUID.test(requested) && planners.some((p) => p.id === requested);
  return hit ? { agentId: requested, ignored: false } : { agentId: first, ignored: true };
}

const plural = (n: number, one: string) =>
  `${n.toLocaleString('en-US')} ${one}${n === 1 ? '' : 's'}`;

/**
 * The planning bounds shown before "Draft plan": where the call runs, its routes, the policy's
 * ceilings (the most it can be charged) and what is left of the project's hard limit. No price
 * estimate is shown: nothing the platform knows before the call supports one.
 */
export function boundsText(p: Preview, projectName: string, plannerName: string): string[] {
  const out: string[] = [];
  const where =
    p.execution === 'pool'
      ? `on the private worker pool ${p.workerPool?.name ?? ''}`.trim()
      : 'on the platform worker';
  const routes = p.routes.filter((r) => r.state !== 'skipped').map((r) => r.route);
  out.push(
    `Drafting makes one tool-free planning call ${where}${routes.length ? ` with ${routes.join(', then ')}` : ''}. ${plannerName} only proposes tasks; nothing starts until you apply and launch them.`,
  );
  if (p.limits)
    out.push(
      `Policy v${p.policyVersion ?? 0}${p.policyVersion === 0 ? ' (default)' : ''} limits the run to ${plural(p.limits.maxTotalTokens, 'token')}, ${plural(p.limits.maxDurationSeconds, 'second')} and at most ${usd(p.limits.maxCostMicros)}.`,
    );
  if (p.projectSpend)
    out.push(
      `Charged to ${projectName}: ${usd(p.projectSpend.remainingMicros)} left of its ${usd(p.projectSpend.limitMicros)} hard limit for ${p.projectSpend.month}.`,
    );
  return out;
}
