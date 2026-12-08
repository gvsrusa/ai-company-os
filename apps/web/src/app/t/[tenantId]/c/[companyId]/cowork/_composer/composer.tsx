import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import { AgentList, AssistantSettingsList, ObjectiveList, ProjectPage } from '@aicos/contracts';
import { api } from '@/server/api';
import { canCreateProjects, loadTenant } from '@/server/data';
import { ComposerForm, type ComposerPlanner, type ComposerProject } from './composer-form';
import { preselect } from './compose';

/**
 * ADR-0217: "Compose a governed plan" for the Cowork landing (slice 04). The page owner mounts
 * it; `planner` is the `?planner=<agentId>` carried from Team, used only as the initial choice
 * when it names an active employee of this company (the API checks it again on preview and on
 * create). Reads are the company's projects, objectives and employees as the caller may see them.
 */
export async function CoworkComposer({
  tenantId,
  companyId,
  planner,
  initialPrompt,
  initialProjectId,
}: {
  tenantId: string;
  companyId: string;
  planner?: string | undefined;
  /** Cowork 20: a chat draft opens the composer prefilled; nothing is sent until "Draft plan". */
  initialPrompt?: string | undefined;
  initialProjectId?: string | undefined;
}) {
  const t = { tenantId };
  const c = encodeURIComponent(companyId);
  const tenant = await loadTenant(tenantId);
  if (!canCreateProjects(tenant.role))
    return (
      <p className="notice m-0" role="status">
        Read-only: you can follow this company’s work, but drafting a plan needs an owner, admin or
        member role.
      </p>
    );
  const [projects, objectives, agents, settings] = await Promise.all([
    api(ProjectPage, `/v1/companies/${c}/projects?limit=100`, t),
    api(ObjectiveList, `/v1/companies/${c}/objectives`, t),
    api(AgentList, `/v1/companies/${c}/agents`, t),
    // ADR-0222: each assistant's prompt suggestions. Optional: without them the composer works.
    api(AssistantSettingsList, `/v1/companies/${c}/assistant-settings`, t),
  ]);
  const failed = [projects, objectives, agents].find((r) => !r.ok);
  if (failed && !failed.ok)
    return (
      <div className="notice grid gap-1" role="alert">
        <p className="m-0">
          The composer could not load this company’s projects and employees: {failed.problem.detail}
        </p>
        <p className="m-0">Nothing was drafted. Reload the page to try again.</p>
      </div>
    );
  if (!projects.ok || !objectives.ok || !agents.ok) return null;
  const byId = new Map(objectives.data.items.map((o) => [o.id, o]));
  const open: ComposerProject[] = projects.data.items
    .filter((p) => p.status !== 'archived')
    .map((p) => {
      const o = p.objectiveId ? byId.get(p.objectiveId) : undefined;
      return {
        id: p.id,
        name: p.name,
        objective: o
          ? {
              id: o.id,
              title: o.title,
              status: o.status,
              open: o.status !== 'achieved' && o.status !== 'abandoned',
            }
          : null,
      };
    });
  const suggestions = new Map(
    settings.ok ? settings.data.items.map((s) => [s.agentId, s.suggestions]) : [],
  );
  // ADR-0143: a planner on a private worker pool plans there (one tool-free call).
  const planners: ComposerPlanner[] = agents.data.items
    .filter((a) => a.status === 'active')
    .map((a) => ({
      id: a.id,
      name: a.name,
      label: `${a.name} (${a.roleTitle})${a.workerPoolId ? ', private worker pool' : ''}`,
      suggestions: suggestions.get(a.id) ?? [],
    }));
  if (open.length === 0)
    return (
      <p className="notice m-0" role="status">
        No open project yet. <Link href={`/t/${tenantId}/c/${companyId}`}>Create a project</Link>{' '}
        and link it to an objective; then describe the work here and an AI employee drafts the plan.
      </p>
    );
  if (planners.length === 0)
    return (
      <p className="notice m-0" role="status">
        No active AI employee can plan.{' '}
        <Link href={`/t/${tenantId}/c/${companyId}/agents`}>Add or resume one on AI employees</Link>
        , then draft the plan here.
      </p>
    );
  const choice = preselect(planner, planners);
  return (
    <div className="grid gap-2">
      {choice.ignored && (
        <p className="notice m-0" role="status">
          The employee in this link is not an active AI employee of this company, so another planner
          is chosen. Pick the one you want below.
        </p>
      )}
      <ComposerForm
        tenantId={tenantId}
        companyId={companyId}
        projects={open}
        planners={planners}
        initialAgentId={choice.agentId}
        idempotencyKey={randomUUID()}
        initialPrompt={initialPrompt}
        initialProjectId={initialProjectId}
      />
    </div>
  );
}

/** What the page shows while the composer's reads are in flight (for a Suspense boundary). */
export function CoworkComposerLoading() {
  return (
    <p className="notice m-0 text-muted-foreground" role="status">
      Loading projects and AI employees…
    </p>
  );
}
