import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import type { Metadata } from 'next';
import { unstable_rethrow } from 'next/navigation';
import {
  AgentList,
  ComparisonGroupList,
  ComparisonGroupPreview,
  TaskDetail,
} from '@aicos/contracts';
import { ActionForm } from '@/components/action-form';
import { Mono, PageHead, StatusBadge } from '@/components/bits';
import { when } from '@/components/chrome';
import { api } from '@/server/api';
import { must } from '@/server/data';
import { attempt } from '@/app/t/[tenantId]/c/[companyId]/cowork/work/read';
import { previewComparisonAction, startComparisonAction } from './actions';
import { GROUP_TEXT, RUN_TEXT, dollars, micros } from './model';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Compare two attempts' };

const quiet = 'm-0 text-[13px] text-muted-foreground';
const one = (v: string | string[] | undefined) => (typeof v === 'string' ? v : '');

/**
 * Cowork 18 (ADR-0246): the task's comparison groups, and starting one. The start is a preview
 * first (a GET of this page with the chosen employees and caps): it pins the brief and shows the
 * joint reservation against the remaining headroom; only then may both attempts start.
 */
export default async function Comparisons({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; taskId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { tenantId, taskId } = await params;
  const sp = await searchParams;
  const t = { tenantId };
  const d = must(await api(TaskDetail, `/v1/tasks/${encodeURIComponent(taskId)}`, t));
  const [list, agents] = await Promise.all([
    attempt(
      () =>
        api(ComparisonGroupList, `/v1/tasks/${encodeURIComponent(taskId)}/comparison-groups`, t),
      unstable_rethrow,
    ),
    attempt(
      () => api(AgentList, `/v1/companies/${encodeURIComponent(d.task.companyId)}/agents`, t),
      unstable_rethrow,
    ),
  ]);
  const base = `/t/${tenantId}/task/${taskId}/comparisons`;
  const chosen = {
    agentA: one(sp.agentA),
    agentB: one(sp.agentB),
    capA: one(sp.capA),
    capB: one(sp.capB),
  };
  const caps = [micros(chosen.capA), micros(chosen.capB)];
  const body =
    chosen.agentA && chosen.agentB && caps[0] && caps[1]
      ? [
          { agentId: chosen.agentA, capMicros: caps[0] },
          { agentId: chosen.agentB, capMicros: caps[1] },
        ]
      : null;
  const preview = body
    ? await attempt(
        () =>
          api(
            ComparisonGroupPreview,
            `/v1/tasks/${encodeURIComponent(taskId)}/comparison-groups/preview`,
            {
              ...t,
              method: 'POST',
              body: { attempts: body },
            },
          ),
        unstable_rethrow,
      )
    : null;
  const options =
    agents.kind === 'ok'
      ? agents.data.items.map((a) => ({ value: a.id, label: `${a.name} (${a.roleTitle})` }))
      : [];
  const groups = list.kind === 'ok' ? list.data.groups : [];
  const canCreate = list.kind === 'ok' && list.data.viewer.canCreate;

  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}/task/${taskId}`}>{d.task.title}</Link> ›{' '}
        <span>Compare attempts</span>
      </nav>
      <PageHead
        title="Compare two attempts"
        lede="One brief, two independent attempts, each with its own reservation and isolated workspace. Compare their evidence and cost, then select one result; only that result can be published."
      />
      {list.kind === 'denied' ? (
        <p className="notice" role="status">
          You can’t see this task’s comparisons. Your access may have changed; ask an owner.{' '}
          <Link href={`/t/${tenantId}/task/${taskId}`}>Back to the task</Link>.
        </p>
      ) : list.kind !== 'ok' ? (
        <p className="notice error" role="alert">
          The comparisons couldn’t be read just now. Nothing was changed; try again in a moment.{' '}
          <Link href={base}>Reload</Link>
        </p>
      ) : (
        <div className="grid max-w-3xl gap-6">
          <section className="grid gap-2" aria-labelledby="groups-h">
            <h2 id="groups-h" className="m-0 text-base font-medium">
              Comparisons of this task
            </h2>
            {groups.length === 0 ? (
              <p className={quiet}>No comparison has been started for this task.</p>
            ) : (
              <ul className="inbox m-0 list-none p-0">
                {groups.map((g) => (
                  <li key={g.id} className="grid gap-1 py-2">
                    <p className="m-0 flex flex-wrap items-center gap-x-3 text-sm">
                      <Link href={`${base}/${g.id}`}>Comparison {g.id.slice(0, 8)}</Link>
                      <StatusBadge
                        status={
                          g.status === 'selected'
                            ? 'accepted'
                            : g.status === 'stopped'
                              ? 'revoked'
                              : 'running'
                        }
                        text={`${GROUP_TEXT[g.status]}${g.selectedLabel ? ` · Attempt ${g.selectedLabel}` : ''}`}
                      />
                      <span className="tabular-nums text-muted-foreground">
                        {dollars(g.capMicros)} reserved · {when(g.createdAt)}
                      </span>
                    </p>
                    <p className={quiet}>
                      {g.attempts
                        .map(
                          (a) =>
                            `${a.label}: ${a.employeeName ?? 'Unknown employee'} (${RUN_TEXT[a.runState]})`,
                        )
                        .join(' · ')}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {canCreate ? (
            <section className="grid gap-3" aria-labelledby="start-h">
              <h2 id="start-h" className="m-0 text-base font-medium">
                Start a comparison
              </h2>
              <p className={quiet}>
                Ordinary tasks keep one active run. A comparison runs two attempts as separate child
                tasks; their spend counts against the same project and company limits.
              </p>
              {options.length === 0 ? (
                <p className={quiet}>
                  This company has no AI employee.{' '}
                  <Link href={`/t/${tenantId}/c/${d.task.companyId}/agents`}>Add one</Link> first.
                </p>
              ) : (
                <ActionForm
                  id="comparison-preview"
                  action={previewComparisonAction.bind(null, tenantId, taskId)}
                  fields={[
                    {
                      kind: 'select',
                      name: 'agentA',
                      label: 'Attempt A employee',
                      options,
                      defaultValue: chosen.agentA || (options[0]?.value ?? ''),
                    },
                    {
                      kind: 'text',
                      name: 'capA',
                      label: 'Attempt A reservation (USD)',
                      required: true,
                      maxLength: 14,
                      defaultValue: chosen.capA || '0.50',
                    },
                    {
                      kind: 'select',
                      name: 'agentB',
                      label: 'Attempt B employee',
                      options,
                      defaultValue: chosen.agentB || ((options[1] ?? options[0])?.value ?? ''),
                    },
                    {
                      kind: 'text',
                      name: 'capB',
                      label: 'Attempt B reservation (USD)',
                      required: true,
                      maxLength: 14,
                      defaultValue: chosen.capB || '0.50',
                    },
                  ]}
                  submit="Preview"
                  pending="Previewing…"
                  secondary
                />
              )}
              {preview?.kind === 'ok' && body && (
                <PreviewPanel
                  tenantId={tenantId}
                  taskId={taskId}
                  p={preview.data}
                  attempts={body}
                />
              )}
              {preview && preview.kind !== 'ok' && (
                <p className="notice error" role="alert">
                  The preview couldn’t be prepared. Check the employees and amounts, then preview
                  again.
                </p>
              )}
            </section>
          ) : (
            <p className={quiet}>
              Starting a comparison needs a role that starts runs. You can still read existing
              comparisons.
            </p>
          )}
        </div>
      )}
    </>
  );
}

function PreviewPanel({
  tenantId,
  taskId,
  p,
  attempts,
}: {
  tenantId: string;
  taskId: string;
  p: ComparisonGroupPreview;
  attempts: { agentId: string; capMicros: number }[];
}) {
  const h = p.headroom;
  return (
    <div className="grid gap-2 border-l-2 border-border-strong py-1 pl-4" aria-label="Preview">
      <p className="m-0 text-sm [overflow-wrap:anywhere]">
        Brief: <strong>{p.brief.title}</strong> · revision{' '}
        <span className="tabular-nums">{p.brief.revision}</span> ·{' '}
        <Mono>{p.brief.digest.slice(0, 19)}…</Mono>
      </p>
      {p.brief.criteria.length > 0 && (
        <ul className="m-0 pl-5 text-[13px]">
          {p.brief.criteria.map((c) => (
            <li key={c} className="[overflow-wrap:anywhere]">
              {c}
            </li>
          ))}
        </ul>
      )}
      <dl className="m-0 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 text-[13px]">
        {p.attempts.map((a) => (
          <div key={a.label} className="contents">
            <dt className="text-muted-foreground">Attempt {a.label}</dt>
            <dd className="m-0 [overflow-wrap:anywhere]">
              {a.agentName ?? 'Unknown employee'} · {a.modelRoutes.join(', ') || 'default route'} ·{' '}
              <span className="tabular-nums">{dollars(a.capMicros)}</span>
            </dd>
          </div>
        ))}
        <dt className="text-muted-foreground">Joint reservation</dt>
        <dd className="m-0 tabular-nums">
          {dollars(p.groupCapMicros)}
          {h.remainingMicros !== null &&
            ` of ${dollars(h.remainingMicros)} left under the ${h.bound} limit`}
        </dd>
      </dl>
      {p.refusal ? (
        <p className="notice error m-0" role="alert">
          {p.refusal.message}
        </p>
      ) : !h.sufficient ? (
        <p className="notice error m-0" role="alert">
          Not enough headroom for both reservations. Lower the amounts or raise the limit.
        </p>
      ) : (
        <ActionForm
          id="comparison-start"
          action={startComparisonAction.bind(
            null,
            tenantId,
            taskId,
            `cmp-${randomUUID()}`,
            { briefRevision: p.brief.revision, briefDigest: p.brief.digest },
            attempts,
          )}
          fields={[]}
          submit="Start both attempts"
          pending="Starting…"
        />
      )}
    </div>
  );
}
