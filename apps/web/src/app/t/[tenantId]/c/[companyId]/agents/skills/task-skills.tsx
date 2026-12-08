import Link from 'next/link';
import { SkillActivation } from '@aicos/contracts';
import { ActionForm } from '@/components/action-form';
import { Section } from '@/components/bits';
import { api } from '@/server/api';
import { excludeAction } from './actions';
import { activationLine, skillsHref } from './model';

/**
 * ADR-0223: the skills a new run of this task by `agentId` would be given, with a toggle to
 * exclude one for this task. Excluding drops only its instructions; the employee keeps every
 * tool. Shows nothing when the employee has no skills assigned.
 */
export async function TaskSkills({
  tenantId,
  taskId,
  agentId,
  agentName,
  write,
}: {
  tenantId: string;
  taskId: string;
  agentId: string | undefined;
  agentName: string;
  write: boolean;
}) {
  if (!agentId) return null;
  const r = await api(
    SkillActivation,
    `/v1/agents/${encodeURIComponent(agentId)}/skill-activation?taskId=${encodeURIComponent(taskId)}`,
    { tenantId },
  ).catch(() => null);
  if (!r?.ok || r.data.items.length === 0) return null;
  return (
    <Section id="task-skills-h" title={`Skills ${agentName} would use`} count={r.data.items.length}>
      <ul className="m-0 list-none p-0">
        {r.data.items.map((i) => {
          const excluded = i.reason === 'excludedForTask';
          return (
            <li key={i.key} className="inbox-row flex flex-wrap items-center gap-x-3">
              <Link href={skillsHref(tenantId, r.data.companyId, { skill: i.key }, 'skill')}>
                {i.name} {i.version}
              </Link>
              <span className="flex-1 text-muted-foreground">{activationLine(i)}</span>
              {write && (i.state === 'active' || excluded) && (
                <ActionForm
                  id={`exclude-${i.key}`}
                  compact
                  secondary
                  action={excludeAction.bind(null, tenantId, taskId, i.key, !excluded)}
                  submit={excluded ? 'Include' : 'Exclude for this task'}
                  pending="Saving…"
                  fields={[]}
                />
              )}
            </li>
          );
        })}
      </ul>
      <p className="mt-3 px-4 text-[13px] text-muted-foreground">
        Excluding drops only the skill’s instructions from new runs of this task, and stops a
        running one at its next step. Tools stay as they are.
      </p>
    </Section>
  );
}
