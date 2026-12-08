import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import type { Metadata } from 'next';
import { unstable_rethrow } from 'next/navigation';
import { Bot, Cpu, Eye, Sparkles } from 'lucide-react';
import {
  AssistantSettings,
  AssistantSettingsList,
  Company,
  ExecutionPolicy,
  ProjectPage,
  ResolvedPickerDefaults,
} from '@aicos/contracts';
import { Mono, PageHead, Section, Strip } from '@/components/bits';
import { shortDigest } from '@/components/catalog-bits';
import { FocusOnHash } from '@/components/keep-in-view';
import { ListPane } from '@/components/list-pane';
import { FormOverlay } from '@/components/overlay';
import { ActionForm, type FieldSpec } from '@/components/action-form';
import { Button, buttonVariants } from '@/components/ui/button';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import { api, type ApiResult } from '@/server/api';
import { canCreateProjects, canManageCompanies, loadTenant, must } from '@/server/data';
import { duplicateAction, saveDefaultsAction, saveSettingsAction } from './actions';
import {
  AVATAR_LABELS,
  PERMISSION_LABELS,
  REASONING_LABELS,
  choiceValue,
  copySlug,
  initials,
  installedHref,
  label,
  readQuery,
  resolvedText,
  statusLine,
  suggestionSlots,
  type Settings,
} from './model';
import { AssistantOrder } from './order';
import { AssistantProposal } from '@aicos/contracts';
import { ProposalReview } from '@/components/assistant-proposals/review';
import {
  ProposeDefaultsChange,
  ProposeSettingsChange,
} from '@/components/assistant-proposals/propose';
import { FocusField } from '@/components/assistant-proposals/focus-field';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Manage assistants' };

export const dynamic = 'force-dynamic';

/** A read that may fail without failing the page: null when the API could not be reached. */
async function maybe<T>(read: Promise<ApiResult<T>>): Promise<ApiResult<T> | null> {
  return read.catch((err: unknown) => {
    unstable_rethrow(err);
    return null;
  });
}

/** The assistant's avatar: an emoji when set (always beside the name), else the approved mark. */
function Avatar({ s, size = 'sm' }: { s: Settings; size?: 'sm' | 'lg' }) {
  const box =
    size === 'lg' ? 'size-10 text-[13px] [&_svg]:size-5' : 'size-7 text-[11px] [&_svg]:size-[15px]';
  const icon = { chip: Cpu, spark: Sparkles, eye: Eye, initials: null }[s.avatar];
  const Icon = icon;
  return (
    <span
      aria-hidden="true"
      className={`inline-grid shrink-0 place-items-center rounded-full bg-muted font-semibold text-muted-foreground ${box}`}
    >
      {s.emoji ? (
        <span className="text-[1.25em] leading-none">{s.emoji}</span>
      ) : Icon ? (
        <Icon />
      ) : (
        initials(s.name)
      )}
    </span>
  );
}

/**
 * Cowork 05b — manage installed assistants (ADR-0222, Panes ADR-0213). The list shows the
 * company's employees in picker order (owners and admins reorder it). Opening one (`?agent=`)
 * shows its shared presentation (avatar or emoji, shown in pickers, prompt suggestions), how it
 * was made (template or duplicate lineage), a duplicate action, and the reader's own remembered
 * defaults for a destination (`?project=`), resolved against the current routes and policy.
 * Nothing here changes access, budget or approvals.
 */
export default async function InstalledAssistants({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { tenantId, companyId } = await params;
  const sp = await searchParams;
  const query = readQuery(sp);
  // Cowork 05c (ADR-0240): `?proposal=` opens a contextual proposal on its editor.
  const proposalId = readQuery({ agent: sp.proposal }).agent;
  const T = { tenantId };
  const c = encodeURIComponent(companyId);
  const base = `/t/${tenantId}/c/${companyId}`;
  const [tenant, company, list] = await Promise.all([
    loadTenant(tenantId),
    api(Company, `/v1/companies/${c}`, T).then(must),
    maybe(api(AssistantSettingsList, `/v1/companies/${c}/assistant-settings`, T)),
  ]);
  const manage = canManageCompanies(tenant.role);
  const canPlan = canCreateProjects(tenant.role);
  const items = list?.ok ? list.data.items : [];
  const here = (q: { agent?: string; project?: string } = {}, hash?: string) =>
    installedHref(tenantId, companyId, q, hash);

  const crumbs = (selected?: Settings) => (
    <nav aria-label="Breadcrumb" className="crumbs">
      <Link href={base}>{company.name}</Link> › <Link href={`${base}/agents`}>AI employees</Link> ›{' '}
      {selected ? (
        <>
          <Link href={here()}>Manage assistants</Link> ›{' '}
          <span aria-current="page">{selected.name}</span>
        </>
      ) : (
        <span aria-current="page">Manage assistants</span>
      )}
    </nav>
  );
  const lede =
    'Choose which assistants appear in pickers and in what order, set each one’s identity and suggestions, and keep your own remembered defaults. None of this changes access, budget or approvals.';
  const otherWays = (
    <>
      <Link href={`${base}/agents/gallery`} className={buttonVariants({ variant: 'outline' })}>
        Open role gallery
      </Link>
      <Link href={`${base}/agents`} className={buttonVariants({ variant: 'ghost' })}>
        AI employees
      </Link>
    </>
  );
  const listError = (!list || !list.ok) && (
    <div className="notice error" role="alert">
      <strong>Assistants unavailable.</strong>{' '}
      {list && !list.ok ? list.problem.detail : 'The installed assistants could not be read.'}{' '}
      <Link href={here(query.agent ? { agent: query.agent } : {})}>Try again</Link>
    </div>
  );

  // The selected assistant: from the list, or read on its own (a retired employee).
  let selected: Settings | undefined = query.agent
    ? items.find((i) => i.agentId === query.agent)
    : undefined;
  let selectedError: string | undefined;
  if (query.agent && !selected) {
    const one = await maybe(
      api(AssistantSettings, `/v1/agents/${encodeURIComponent(query.agent)}/assistant-settings`, T),
    );
    if (one?.ok && one.data.companyId === companyId) selected = one.data;
    else
      selectedError =
        one && !one.ok && one.status !== 404
          ? one.problem.detail
          : 'That assistant was not found in this company, or it is no longer visible to you.';
  }

  if (!selected)
    return (
      <>
        {crumbs()}
        <PageHead
          title="Manage assistants"
          lede={lede}
          readOnly={manage ? undefined : 'Read-only: owners and admins change shared settings.'}
          actions={otherWays}
        />
        {listError}
        {selectedError && (
          <p className="notice" role="status">
            {selectedError} <Link href={here()}>Show every assistant</Link>
          </p>
        )}
        <Section id="installed-h" title={`Installed in ${company.name}`} count={items.length}>
          {list?.ok && items.length === 0 ? (
            <Empty className="py-12">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Bot aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>
                  <h3 className="m-0 text-base font-medium">No assistants installed yet</h3>
                </EmptyTitle>
                <EmptyDescription>
                  Hire a role from a template or create an AI employee; it then appears here to
                  manage.
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>{otherWays}</EmptyContent>
            </Empty>
          ) : (
            items.length > 0 && (
              <>
                <AssistantOrder
                  key={`${list?.ok ? list.data.orderRevision : 0}:${items.map((i) => i.agentId).join()}`}
                  tenantId={tenantId}
                  companyId={companyId}
                  revision={list?.ok ? list.data.orderRevision : 0}
                  canEdit={manage}
                  rows={items.map((i) => ({
                    id: i.agentId,
                    name: i.name,
                    line: i.roleTitle,
                    badge: statusLine(i),
                    href: here({ agent: i.agentId }, 'assistant'),
                  }))}
                />
                <p className="mt-3 text-[13px] text-muted-foreground">
                  Pickers offer active assistants in this order. A hidden assistant keeps the work
                  it already has.
                </p>
              </>
            )
          )}
        </Section>
      </>
    );

  // ---------------------------------------------------------------- the open assistant
  const s = selected;
  const retired = s.status === 'retired';
  const [projects, policy, defaults] = await Promise.all([
    maybe(api(ProjectPage, `/v1/companies/${c}/projects?limit=100`, T)),
    maybe(api(ExecutionPolicy, `/v1/companies/${c}/execution-policy`, T)),
    retired
      ? Promise.resolve(null)
      : maybe(
          api(
            ResolvedPickerDefaults,
            `/v1/companies/${c}/assistant-defaults?agentId=${encodeURIComponent(s.agentId)}${query.project ? `&projectId=${encodeURIComponent(query.project)}` : ''}`,
            T,
          ),
        ),
  ]);
  const allowed = policy?.ok ? policy.data.allowedModelRoutes : null;
  const openProjects = projects?.ok
    ? projects.data.items.filter((p) => p.status !== 'archived')
    : [];
  const destination = query.project
    ? (openProjects.find((p) => p.id === query.project)?.name ?? 'this project')
    : company.name;
  const d = defaults?.ok ? defaults.data : null;
  const proposal = proposalId
    ? await maybe(
        api(
          AssistantProposal,
          `/v1/companies/${c}/assistant-proposals/${encodeURIComponent(proposalId)}`,
          T,
        ),
      )
    : null;

  const settingsFields: FieldSpec[] = [
    {
      kind: 'select',
      name: 'avatar',
      label: 'Avatar',
      options: Object.entries(AVATAR_LABELS).map(([value, l]) => ({ value, label: l })),
      defaultValue: s.avatar,
    },
    {
      kind: 'text',
      name: 'emoji',
      label: 'Emoji instead (optional)',
      help: 'One emoji. It is shown with the name, never instead of it. Leave empty to use the avatar.',
      maxLength: 16,
      defaultValue: s.emoji ?? '',
    },
    {
      kind: 'checkbox',
      name: 'enabled',
      label: `Show ${s.name} in pickers`,
      help: 'Hiding it stops new selections only; work it already has continues and stays on the team.',
      defaultChecked: s.status === 'active',
    },
    ...suggestionSlots(s.suggestions).map((text, i): FieldSpec => ({
      kind: 'textarea',
      name: `suggestion-${i}`,
      label: text ? `Suggestion ${i + 1}` : 'New suggestion',
      ...(i === 0
        ? {
            help: 'Shown under the composer when this assistant is picked. A suggestion opens as text you can edit; it runs nothing. Clear a field to remove it.',
          }
        : {}),
      maxLength: 500,
      defaultValue: text,
    })),
  ];

  const defaultsFields: FieldSpec[] | null = d
    ? [
        {
          kind: 'select',
          name: 'model',
          label: 'Model',
          options: [
            { value: 'lastUsed', label: 'What I used last (else the first allowed route)' },
            ...s.modelRoutes.map((r) => ({
              value: `fixed:${r}`,
              label: `Always ${r}${allowed && !allowed.includes(r) ? ' (not allowed by the policy now)' : ''}`,
            })),
          ],
          defaultValue: choiceValue(d.model),
        },
        {
          kind: 'select',
          name: 'permission',
          label: 'Permission',
          options: [
            { value: 'fixed:ask', label: PERMISSION_LABELS.ask },
            { value: 'fixed:autoReadOnly', label: PERMISSION_LABELS.autoReadOnly },
            { value: 'lastUsed', label: 'What I used last' },
          ],
          defaultValue: choiceValue(d.permission),
        },
        {
          kind: 'select',
          name: 'reasoning',
          label: 'Thought level',
          options: [
            { value: 'lastUsed', label: 'What I used last' },
            ...Object.entries(REASONING_LABELS).map(([v, l]) => ({
              value: `fixed:${v}`,
              label: l,
            })),
          ],
          defaultValue: choiceValue(d.reasoning),
        },
      ]
    : null;
  const resolvedRows = d
    ? [
        { key: 'Model', r: resolvedText(d.resolved.model) },
        { key: 'Permission', r: resolvedText(d.resolved.permission, label(PERMISSION_LABELS)) },
        { key: 'Thought level', r: resolvedText(d.resolved.reasoning, label(REASONING_LABELS)) },
      ]
    : [];

  return (
    <>
      {crumbs(s)}
      <div className="pane-split">
        <div className="pane-record">
          <FocusOnHash key={s.agentId} id="assistant" />
          <div id="assistant" role="region" aria-label={`${s.name}, installed assistant`}>
            <PageHead
              title={s.name}
              reading={`Installed employee · ${s.roleTitle}`}
              meta={
                <>
                  <Avatar s={s} />
                  <span>{statusLine(s)}</span>
                  {s.position !== null && <span>Picker position {s.position + 1}</span>}
                  <span>Settings revision {s.revision}</span>
                </>
              }
              readOnly={manage ? undefined : 'Read-only: owners and admins change shared settings.'}
              actions={
                <>
                  {manage && !retired && (
                    <FormOverlay
                      kind="sheet"
                      trigger="Duplicate…"
                      title={`Duplicate ${s.name}`}
                      description={
                        <>
                          Copies {s.name}’s rules, routes and presentation (employee version{' '}
                          {s.agentVersion}, settings revision {s.revision}) into a separate employee
                          you can edit. {s.name} stays unchanged.
                        </>
                      }
                    >
                      <p className="notice mb-4" role="note">
                        The copy starts hidden from pickers with no tools, no worker pool and no
                        connector, folder, approval or budget authority. Grant what it needs on AI
                        employees, then show it in pickers.
                      </p>
                      <ActionForm
                        id="duplicate"
                        action={duplicateAction.bind(null, tenantId, companyId, s.agentId, {
                          sourceRevision: s.agentVersion,
                          sourceSettingsRevision: s.revision,
                        })}
                        idempotencyKey={randomUUID()}
                        submit="Duplicate"
                        pending="Duplicating…"
                        fields={[
                          {
                            kind: 'text',
                            name: 'name',
                            label: 'Name',
                            required: true,
                            maxLength: 200,
                            defaultValue: `${s.name} (copy)`,
                          },
                          {
                            kind: 'text',
                            name: 'slug',
                            label: 'Slug',
                            help: 'Unique in this company: 3–63 lowercase letters, digits and hyphens.',
                            required: true,
                            maxLength: 63,
                            defaultValue: copySlug(
                              s.slug,
                              items.map((i) => i.slug),
                            ),
                          },
                        ]}
                      />
                    </FormOverlay>
                  )}
                  {s.status === 'active' && canPlan && (
                    <Link
                      href={`${base}/cowork?planner=${encodeURIComponent(s.agentId)}`}
                      className={buttonVariants({ variant: 'outline' })}
                    >
                      Plan work with {s.name}
                    </Link>
                  )}
                  <Link
                    href={`${base}/agents#agent-${s.agentId}`}
                    className={buttonVariants({ variant: 'ghost' })}
                  >
                    Tools and routes
                  </Link>
                </>
              }
            />
          </div>
          {listError}
          <FocusField fallback="identity-h" />
          {proposal?.ok && proposal.data.target.agentId === s.agentId ? (
            <ProposalReview
              p={proposal.data}
              tenantId={tenantId}
              companyId={companyId}
              returnHref={here({
                agent: s.agentId,
                ...(proposal.data.target.projectId
                  ? { project: proposal.data.target.projectId }
                  : {}),
              })}
            />
          ) : (
            proposalId && (
              <p className="notice" role="status">
                {proposal && !proposal.ok && proposal.status !== 404
                  ? proposal.problem.detail
                  : 'That proposal was not found for this assistant, or it is not visible to you.'}
              </p>
            )
          )}
          {query.duplicated && s.lineage?.sourceAgentId === query.duplicated && (
            <div className="notice ok" role="status">
              <strong>Duplicated: {s.name} is a new employee.</strong> It is hidden from pickers and
              has no tools yet. Grant tools on{' '}
              <Link href={`${base}/agents#agent-${s.agentId}`}>AI employees</Link>, then show it in
              pickers below.
            </div>
          )}
          {retired && (
            <p className="notice" role="status">
              {s.name} is retired. Its settings are kept for the record and cannot be changed.
            </p>
          )}

          {(s.lineage || s.template) && (
            <Section id="origin-h" title="Where it came from">
              {s.lineage ? (
                <Strip
                  label={`Lineage of ${s.name}`}
                  bays={[
                    {
                      label: 'Duplicated from',
                      value: (
                        <Link href={here({ agent: s.lineage.sourceAgentId }, 'assistant')}>
                          {s.lineage.sourceName}
                        </Link>
                      ),
                    },
                    {
                      label: 'Source revision',
                      value: `Employee v${s.lineage.sourceAgentVersion}, settings r${s.lineage.sourceSettingsRevision}`,
                    },
                    {
                      label: 'Rules digest',
                      value: shortDigest(s.lineage.sourceInstructionsDigest),
                      mono: true,
                    },
                    {
                      label: 'Duplicated',
                      value: new Date(s.lineage.duplicatedAt).toLocaleDateString('en-GB', {
                        day: 'numeric',
                        month: 'short',
                        year: 'numeric',
                      }),
                    },
                  ]}
                />
              ) : (
                s.template && (
                  <p className="m-0 px-4 text-[13px]">
                    Hired from template role <Mono>{s.template.roleKey}</Mono>.{' '}
                    <Link
                      href={`${base}/agents/gallery?v=${encodeURIComponent(s.template.versionId)}&role=${encodeURIComponent(s.template.roleKey)}#role`}
                    >
                      Open it in the role gallery
                    </Link>
                  </p>
                )
              )}
            </Section>
          )}

          <Section
            id="identity-h"
            title="Identity and suggestions"
            action={
              !retired && canPlan ? (
                <ProposeSettingsChange
                  tenantId={tenantId}
                  companyId={companyId}
                  agentId={s.agentId}
                  name={s.name}
                  revision={s.revision}
                  current={{ avatar: s.avatar, emoji: s.emoji, suggestions: s.suggestions }}
                />
              ) : undefined
            }
          >
            {manage && !retired ? (
              <ActionForm
                key={`${s.agentId}:${s.revision}`}
                id="settings"
                action={saveSettingsAction.bind(null, tenantId, companyId, s.agentId, s.revision)}
                submit={`Save ${s.name}’s settings`}
                pending="Saving…"
                fields={settingsFields}
              />
            ) : (
              <div className="grid gap-2 px-4 text-[13px]">
                <p className="m-0">
                  Avatar: {AVATAR_LABELS[s.avatar]}
                  {s.emoji ? `, emoji ${s.emoji}` : ''}. {statusLine(s)}.
                </p>
                {s.suggestions.length === 0 ? (
                  <p className="m-0 text-muted-foreground">No prompt suggestions.</p>
                ) : (
                  <ul className="m-0 pl-5">
                    {s.suggestions.map((t) => (
                      <li key={t} className="break-words whitespace-pre-wrap">
                        {t}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </Section>

          {!retired && (
            <Section
              id="defaults-h"
              title="Your remembered defaults"
              action={
                d && canPlan ? (
                  <ProposeDefaultsChange
                    tenantId={tenantId}
                    companyId={companyId}
                    target={{
                      type: 'pickerDefaults',
                      agentId: s.agentId,
                      projectId: query.project ?? null,
                    }}
                    name={s.name}
                    revision={d.revision}
                    routes={s.modelRoutes}
                    current={{ model: d.model, reasoning: d.reasoning }}
                  />
                ) : undefined
              }
            >
              <p className="m-0 mb-3 px-4 text-[13px] text-muted-foreground">
                Only you see these. They are used when you pick {s.name} for {destination}, and
                checked again against its routes and the policy each time; you can change them per
                plan.
              </p>
              <form
                method="get"
                action={`${here()}#defaults-h`}
                aria-label="Choose where these defaults apply"
                className="mb-4 flex flex-wrap items-end gap-3 px-4"
              >
                <input type="hidden" name="agent" value={s.agentId} />
                <div className="field min-w-44 flex-1 sm:max-w-72">
                  <label htmlFor="defaults-project">Applies to</label>
                  <select id="defaults-project" name="project" defaultValue={query.project ?? ''}>
                    <option value="">All of {company.name}</option>
                    {openProjects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>
                <Button type="submit" variant="outline" size="lg">
                  Show defaults
                </Button>
              </form>
              {!defaults || !defaults.ok ? (
                <div className="notice error mx-4" role="alert">
                  <strong>Defaults unavailable.</strong>{' '}
                  {defaults && !defaults.ok
                    ? defaults.problem.detail
                    : 'Your remembered defaults could not be read.'}{' '}
                  <Link
                    href={here(
                      { agent: s.agentId, ...(query.project ? { project: query.project } : {}) },
                      'defaults-h',
                    )}
                  >
                    Try again
                  </Link>
                </div>
              ) : (
                d && (
                  <>
                    {!d.resolved.eligible && d.resolved.reason && (
                      <p className="notice mx-4" role="status">
                        {d.resolved.reason}
                      </p>
                    )}
                    <dl
                      className="mx-4 mb-4 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-[13px]"
                      aria-label="What would be used now"
                    >
                      {resolvedRows.map(({ key, r }) => (
                        <div key={key} className="contents">
                          <dt className="text-muted-foreground">{key}</dt>
                          <dd
                            className={`m-0 break-words ${r.attention ? 'text-destructive' : ''}`}
                          >
                            {r.attention && <span className="font-medium">Needs review: </span>}
                            {r.text}
                          </dd>
                        </div>
                      ))}
                    </dl>
                    {canPlan && defaultsFields ? (
                      <ActionForm
                        key={`${s.agentId}:${query.project ?? ''}:${d.revision}`}
                        id="defaults"
                        secondary
                        action={saveDefaultsAction.bind(null, tenantId, companyId, {
                          agentId: s.agentId,
                          projectId: query.project ?? null,
                          revision: d.revision,
                        })}
                        submit="Save my defaults"
                        pending="Saving…"
                        fields={defaultsFields}
                      />
                    ) : (
                      <p className="m-0 px-4 text-[13px] text-muted-foreground">
                        Auditors do not plan work, so no defaults are kept for you.
                      </p>
                    )}
                  </>
                )
              )}
            </Section>
          )}

          <Section id="routes-h" title="Model routes" count={s.modelRoutes.length}>
            <ul className="m-0 list-none p-0">
              {s.modelRoutes.map((r) => (
                <li key={r} className="inbox-row">
                  <Mono>{r}</Mono>
                  <span className="inbox-age">
                    {allowed === null
                      ? 'Policy unavailable'
                      : allowed.includes(r)
                        ? 'Allowed here'
                        : 'Not allowed here'}
                  </span>
                </li>
              ))}
            </ul>
          </Section>
        </div>
        <ListPane
          label="Installed assistants"
          title="Manage assistants"
          href={here()}
          count={items.length}
          groups={[
            {
              name: 'In picker order',
              items: items.map((i) => ({
                id: i.agentId,
                href: here({ agent: i.agentId }, 'assistant'),
                title: i.name,
              })),
            },
          ]}
          currentId={s.agentId}
        />
      </div>
    </>
  );
}
