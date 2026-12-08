'use client';

import Link from 'next/link';
import { useActionState, useEffect, useId, useRef, useState } from 'react';
import { COWORK_INTENT_MAX } from '@aicos/contracts';
import { Field, FormError, SelectField, Submit, useFocusInvalid } from '@/components/fields';
import { PlannerVerdict, type Verdict } from '@/app/t/[tenantId]/o/[objectiveId]/plan-draft-fields';
import { plannerPreview } from '@/app/t/[tenantId]/o/[objectiveId]/plan-preview-actions';
import { PromptSuggestions } from '../../agents/installed/suggestions';
import { composePlanAction, type ComposerState } from './actions';
import { boundsText } from './compose';

export interface ComposerProject {
  id: string;
  name: string;
  /** The objective the project serves; `open` false when it is achieved or abandoned. */
  objective: { id: string; title: string; status: string; open: boolean } | null;
}
export interface ComposerPlanner {
  id: string;
  name: string;
  label: string;
  /** ADR-0222: the employee's prompt suggestions; choosing one fills the prompt as a draft. */
  suggestions: readonly string[];
}

type State = ComposerState & { key: string };

/**
 * ADR-0217: the Cowork composer. The person writes what they want, picks the project (its linked
 * objective is shown) and the AI employee who plans, and sees where the planning call runs, its
 * routes and the most it can be charged before "Draft plan". The bounds shown are the preview's
 * signed basis, sent back with the prompt; the API refuses a basis that changed since (412). Folder
 * and model overrides are not offered: nothing enforces them end to end yet.
 */
export function ComposerForm({
  tenantId,
  companyId,
  projects,
  planners,
  initialAgentId,
  idempotencyKey,
  initialPrompt,
  initialProjectId,
}: {
  tenantId: string;
  companyId: string;
  projects: ComposerProject[];
  planners: ComposerPlanner[];
  initialAgentId: string;
  idempotencyKey: string;
  initialPrompt?: string | undefined;
  initialProjectId?: string | undefined;
}) {
  const id = useId();
  // The submission's idempotency key is carried in the state: a refusal rotates it, a request
  // that got no answer keeps it, so submitting again cannot draft (and spend) twice.
  const [state, formAction] = useActionState(
    async (prev: State, fd: FormData): Promise<State> => {
      const next = await composePlanAction(tenantId, companyId, prev, fd);
      return { ...next, key: next.nextKey ?? prev.key };
    },
    { key: idempotencyKey },
  );
  const focusRef = useFocusInvalid(state);
  const v = state.values ?? {};
  const [projectId, setProjectId] = useState(
    v.projectId || projects.find((p) => p.id === initialProjectId)?.id || projects[0]?.id || '',
  );
  const [agentId, setAgentId] = useState(v.agentId || initialAgentId);
  const project = projects.find((p) => p.id === projectId);
  const objective = project?.objective?.open ? project.objective : null;
  const planner = planners.find((p) => p.id === agentId);

  // The verdict and bounds follow the selection, and are read again after every refusal (the
  // reviewed basis may have changed). An answer for an earlier selection is dropped.
  // `at`: the form result it was read after; a newer result makes it stale until read again.
  const [verdict, setVerdict] = useState<{ v: Verdict; at: State | null }>({
    v: { for: '', state: 'loading' },
    at: null,
  });
  const seq = useRef(0);
  const selection = `${objective?.id ?? ''}:${projectId}:${agentId}`;
  useEffect(() => {
    if (!objective || !projectId || !agentId) return;
    const n = ++seq.current;
    const key = `${objective.id}:${projectId}:${agentId}`;
    plannerPreview(tenantId, objective.id, projectId, agentId).then(
      (r) => {
        if (n !== seq.current) return;
        setVerdict({
          v: r.ok
            ? { for: key, state: 'ready', preview: r.preview }
            : { for: key, state: 'error', message: r.message },
          at: state,
        });
      },
      () => {
        if (n === seq.current)
          setVerdict({
            v: { for: key, state: 'error', message: 'the check did not answer' },
            at: state,
          });
      },
    );
  }, [tenantId, objective, projectId, agentId, state]);
  const shown: Verdict =
    verdict.v.for === selection && verdict.at === state
      ? verdict.v
      : { for: selection, state: 'loading' };
  const preview = shown.state === 'ready' ? shown.preview : null;
  const basis = preview?.eligible && preview.basis ? JSON.stringify(preview.basis) : '';
  const bounds = preview?.eligible
    ? boundsText(preview, project?.name ?? '', planner?.name ?? '')
    : [];

  return (
    <form
      ref={focusRef}
      action={formAction}
      noValidate
      aria-labelledby={`${id}-title`}
      className="stack rounded-md border p-3"
      onChange={(e) => {
        const t = e.target as unknown as HTMLSelectElement;
        if (t.name === 'projectId') setProjectId(t.value);
        if (t.name === 'agentId') setAgentId(t.value);
      }}
    >
      <h2 id={`${id}-title`} className="sr-only">
        Plan new work
      </h2>
      <FormError message={state.error} />
      <Field
        id={`${id}-prompt`}
        name="prompt"
        label="What do you want planned?"
        help={`Describe an outcome in your own words (up to ${COWORK_INTENT_MAX.toLocaleString('en-US')} characters). An AI employee drafts tasks; you review them before anything starts.`}
        multiline
        required
        maxLength={COWORK_INTENT_MAX}
        defaultValue={v.prompt ?? initialPrompt}
        error={state.fieldErrors?.prompt}
      />
      {planner && (
        <PromptSuggestions
          key={planner.id}
          assistant={planner.name}
          suggestions={planner.suggestions}
        />
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <SelectField
          id={`${id}-project`}
          name="projectId"
          label="Project"
          options={projects.map((p) => ({ value: p.id, label: p.name }))}
          defaultValue={projectId}
          error={state.fieldErrors?.projectId}
        />
        <SelectField
          id={`${id}-agent`}
          name="agentId"
          label="AI employee who plans"
          options={planners.map((p) => ({ value: p.id, label: p.label }))}
          defaultValue={agentId}
          error={state.fieldErrors?.agentId}
        />
      </div>
      <LinkedObjective tenantId={tenantId} companyId={companyId} project={project} />
      {objective && (
        <>
          <PlannerVerdict id={`${id}-verdict`} verdict={shown} />
          {bounds.length > 0 && (
            <div
              className="grid gap-1 border-t pt-2 text-sm text-muted-foreground [overflow-wrap:anywhere]"
              aria-label="Planning bounds"
              role="group"
            >
              {bounds.map((line) => (
                <p key={line} className="m-0">
                  {line}
                </p>
              ))}
            </div>
          )}
        </>
      )}
      <input type="hidden" name="objectiveId" value={objective?.id ?? ''} />
      <input type="hidden" name="basis" value={basis} />
      <input type="hidden" name="idempotencyKey" value={state.key} />
      <Submit pending="Drafting…">Draft plan</Submit>
    </form>
  );
}

/** The objective the selected project serves, or the setup steps when it has no open one. */
function LinkedObjective({
  tenantId,
  companyId,
  project,
}: {
  tenantId: string;
  companyId: string;
  project: ComposerProject | undefined;
}) {
  if (!project) return null;
  const o = project.objective;
  if (o?.open)
    return (
      <p className="m-0 [overflow-wrap:anywhere]">
        Plans for the objective <Link href={`/t/${tenantId}/o/${o.id}`}>{o.title}</Link>, which{' '}
        {project.name} serves.
      </p>
    );
  return (
    <div className="notice grid gap-1" role="status">
      <p className="m-0 [overflow-wrap:anywhere]">
        {o
          ? `${project.name} serves “${o.title}”, which is ${o.status}. A plan is drafted for an open objective.`
          : `${project.name} is not linked to an objective yet. A plan is drafted for the objective a project serves.`}
      </p>
      <p className="m-0">
        Set it up first, each step with its own confirmation:{' '}
        <Link href={`/t/${tenantId}/c/${companyId}`}>create an objective</Link>, then{' '}
        <Link href={`/t/${tenantId}/p/${project.id}?tab=plan`}>link {project.name} to it</Link>.
      </p>
    </div>
  );
}
