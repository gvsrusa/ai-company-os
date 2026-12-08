import { randomUUID } from 'node:crypto';
import {
  AgentList,
  ApprovalPolicyList,
  Company,
  DepartmentList,
  ExecutionPolicy,
  ModelEndpointList,
  WorkerPoolList,
} from '@aicos/contracts';
import Link from 'next/link';
import { Bot, Plus } from 'lucide-react';
import { ago, label, usd } from '@/components/chrome';
import { Mono, PageHead, Section, StatusBadge, TabNav } from '@/components/bits';
import { FormOverlay } from '@/components/overlay';
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { ActionForm, type FieldSpec } from '@/components/action-form';
import { SLUG_HELP, SLUG_PATTERN } from '@/components/fields';
import { createAgentAction, createEndpointAction } from '@/app/runtime-actions';
import {
  saveApprovalPolicyAction,
  saveExecutionPolicyAction,
  updateAgentAction,
  updateEndpointAction,
} from '@/app/admin-actions';
import { api } from '@/server/api';
import { canManageCompanies, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';
import { Paged } from '@/components/paged';
import { TOOLS } from '@/components/tool-labels';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'AI employees' };

export const dynamic = 'force-dynamic';

const DESIGN_ROLES = [
  { value: 'none', label: 'None' },
  { value: 'product_designer', label: 'Product designer: may submit design concepts' },
  { value: 'creative_director', label: 'Creative director: may submit design concepts' },
];
const APPROVAL_ACTION: Record<string, string> = {
  'pull_request.merge': 'Merge a pull request',
  'http.write': 'Write through a REST connection',
  'mcp.call': 'Call an MCP tool',
  'data.export': 'Export data',
  'deployment.promote': 'Promote a deployment',
  'architecture.reuse': 'Reuse decision across teams',
  'contract.retire_exception': 'Retire an interface version early',
  'change.implement': 'Implement a high-risk change',
};
const APPROVER: Record<string, string> = {
  owner: 'Owners',
  admin: 'Owners and admins',
  member: 'Any member',
};
const ENDPOINT_URL_HELP =
  'https, or http on this machine (127.0.0.1, localhost), e.g. http://127.0.0.1:11434/v1.';
const CREDENTIAL_HELP =
  'Optional. vault:NAME for a secret stored on the Secrets page, or env:NAME in this organization’s namespace; never the key itself.';

const STORE_HELP =
  'Sends store: true with every call, asking the provider to keep the prompt and the completion under its own retention terms. A call whose answer arrived without usable usage can then be settled from the stored record. Leave off unless the provider supports it and you accept that it keeps this content.';
const CONSENT_LABEL =
  'I accept that the provider keeps prompts and completions under its own retention terms';
const CONSENT_HELP =
  'Needed to turn storage on, to change the base URL while it is on, and once for storage turned on before this acknowledgement was recorded.';
const TABS = ['employees', 'policy', 'approvals', 'endpoints'] as const;

export default async function Agents({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
  searchParams: Promise<{ tab?: string }>;
}) {
  const { tenantId, companyId } = await params;
  const asked = (await searchParams).tab;
  const tab = TABS.find((x) => x === asked) ?? 'employees';
  const t = { tenantId };
  const [tenant, company, agents, policy, endpoints, departments, approvalPolicies, pools] =
    await Promise.all([
      loadTenant(tenantId),
      api(Company, `/v1/companies/${encodeURIComponent(companyId)}`, t).then(must),
      api(AgentList, `/v1/companies/${encodeURIComponent(companyId)}/agents`, t).then(must),
      api(
        ExecutionPolicy,
        `/v1/companies/${encodeURIComponent(companyId)}/execution-policy`,
        t,
      ).then(must),
      api(
        ModelEndpointList,
        `/v1/companies/${encodeURIComponent(companyId)}/model-endpoints`,
        t,
      ).then(must),
      api(DepartmentList, `/v1/companies/${encodeURIComponent(companyId)}/departments`, t).then(
        must,
      ),
      api(
        ApprovalPolicyList,
        `/v1/companies/${encodeURIComponent(companyId)}/approval-policies`,
        t,
      ).then(must),
      api(WorkerPoolList, `/v1/companies/${encodeURIComponent(companyId)}/worker-pools`, t).then(
        must,
      ),
    ]);
  const manage = canManageCompanies(tenant.role);
  const toolLabel = new Map(TOOLS.map((x) => [x.value, x.label]));
  const here = `/t/${tenantId}/c/${companyId}`;
  const plus = (text: string) => (
    <>
      <Plus aria-hidden="true" />
      {text}
    </>
  );
  const editLabel = (name: string) => (
    <>
      Edit<span className="sr-only"> {name}</span>
    </>
  );
  // "Runs on" (RUN-012): the platform worker or a registered, non-revoked private pool. With
  // pools disabled on the server the selector is left out (nothing is sent; the API refuses
  // pools then) and a note says why.
  const poolName = new Map(pools.items.map((x) => [x.id, x.name]));
  const poolOption = (x: (typeof pools.items)[number]) => ({
    value: x.id,
    label: `${x.name}: ${
      x.status === 'revoked' ? 'revoked' : x.online ? 'online' : 'offline'
    }, ${x.lastSeenAt ? `last seen ${ago(x.lastSeenAt)}` : 'never connected'}`,
  });
  const runsOn = (current: string | null): FieldSpec[] =>
    pools.poolsEnabled
      ? [
          {
            kind: 'select',
            name: 'workerPoolId',
            label: 'Runs on',
            defaultValue: current ?? '',
            options: [
              { value: '', label: 'Platform worker' },
              // A revoked current pool stays listed so an unchanged save keeps it.
              ...pools.items
                .filter((x) => x.status === 'active' || x.id === current)
                .map(poolOption),
            ],
          },
        ]
      : [];
  const poolsOff = (current: string | null) =>
    !pools.poolsEnabled && (
      <p className="mt-0 mb-4 text-muted-foreground">
        {current
          ? `Runs on the private worker pool ${poolName.get(current) ?? ''}, but private worker pools are disabled on this deployment, so it cannot run or be moved here.`
          : 'Runs on the platform worker. Private worker pools are disabled on this deployment.'}
      </p>
    );
  // The same sheet opens from the page head and from the empty state.
  const newAgent = (text: string) => (
    <FormOverlay kind="sheet" trigger={plus(text)} variant="default" title="New AI employee">
      {poolsOff(null)}
      <ActionForm
        id="agent"
        action={createAgentAction.bind(null, tenantId, companyId)}
        idempotencyKey={randomUUID()}
        submit="Add AI employee"
        pending="Adding…"
        fields={[
          { kind: 'text', name: 'name', label: 'Name', required: true, maxLength: 200 },
          {
            kind: 'text',
            name: 'slug',
            label: 'URL name',
            help: SLUG_HELP,
            required: true,
            pattern: SLUG_PATTERN,
            maxLength: 63,
          },
          {
            kind: 'text',
            name: 'roleTitle',
            label: 'Role',
            help: 'For people reading the org chart. It grants no permissions.',
            required: true,
            maxLength: 200,
          },
          {
            kind: 'select',
            name: 'designRole',
            label: 'Design role',
            defaultValue: 'none',
            options: [
              { value: 'none', label: 'None' },
              {
                value: 'product_designer',
                label: 'Product designer: may submit design concepts',
              },
              {
                value: 'creative_director',
                label: 'Creative director: may submit design concepts',
              },
            ],
          },
          {
            kind: 'textarea',
            name: 'instructions',
            label: 'Instructions',
            help: 'How this employee should approach its work.',
            maxLength: 20000,
          },
          {
            kind: 'checkboxes',
            name: 'allowedTools',
            label: 'Granted tools',
            options: TOOLS,
            defaultValues: [],
          },
          {
            kind: 'select',
            name: 'modelRoute',
            label: 'Model',
            options: policy.allowedModelRoutes.map((r) => ({ value: r, label: r })),
          },
          {
            kind: 'text',
            name: 'fallbackRoutes',
            label: 'Fallback routes',
            help: 'Optional, in order, separated by spaces. Used only when the provider before is unavailable and the policy allows the route.',
            maxLength: 500,
          },
          ...runsOn(null),
        ]}
      />
    </FormOverlay>
  );
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={here}>{company.name}</Link> › <span>AI employees</span>
      </nav>
      <PageHead
        title="AI employees"
        lede={
          <>
            An employee can use a tool only when it is granted the tool and the execution policy
            allows it. <Link href={`${here}/agents/gallery`}>Hire a role from a template</Link> ·{' '}
            <Link href={`${here}/agents/installed`}>Manage assistants</Link> ·{' '}
            <Link href={`${here}/agents/skills`}>Skills</Link>
          </>
        }
        readOnly={manage ? undefined : 'Read-only: owners and admins make changes.'}
        actions={
          manage && tab === 'employees' && agents.items.length > 0 && newAgent('New AI employee')
        }
      />
      <TabNav
        label="AI employee sections"
        current={tab}
        href={(k) => (k === 'employees' ? `${here}/agents` : `${here}/agents?tab=${k}`)}
        tabs={[
          { key: 'employees', text: 'Employees', count: agents.items.length },
          { key: 'policy', text: 'Execution policy' },
          { key: 'approvals', text: 'Approval policies' },
          { key: 'endpoints', text: 'Model endpoints', count: endpoints.items.length },
        ]}
      />

      {tab === 'employees' && (
        <Section
          id="agents-h"
          title={`AI employees in ${company.name}`}
          count={agents.items.length}
        >
          {agents.items.length === 0 ? (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Bot aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>No AI employees yet.</EmptyTitle>
              </EmptyHeader>
              {manage && <EmptyContent>{newAgent('New AI employee')}</EmptyContent>}
            </Empty>
          ) : (
            <Paged
              label="AI employees"
              head={
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-4">Name</TableHead>
                    <TableHead className="max-sm:hidden">Role</TableHead>
                    <TableHead className="max-sm:hidden">Design role</TableHead>
                    <TableHead className="max-sm:hidden">Granted tools</TableHead>
                    <TableHead className="max-sm:hidden">Model</TableHead>
                    <TableHead>Status</TableHead>
                    {manage && (
                      <TableHead className="pr-4">
                        <span className="sr-only">Actions</span>
                      </TableHead>
                    )}
                  </TableRow>
                </TableHeader>
              }
              rows={agents.items.map((a) => ({
                key: a.id,
                text: `${a.name} ${a.roleTitle}`,
                node: (
                  <TableRow key={a.id}>
                    <TableCell className="pl-4 font-medium max-sm:whitespace-normal">
                      {a.name}
                      <span className="block text-[13px] whitespace-normal font-normal text-muted-foreground sm:hidden">
                        {a.roleTitle}, {a.allowedTools.length}{' '}
                        {a.allowedTools.length === 1 ? 'tool' : 'tools'}
                      </span>
                    </TableCell>
                    <TableCell className="max-sm:hidden">{a.roleTitle}</TableCell>
                    <TableCell
                      className={`max-sm:hidden ${a.designRole === 'none' ? 'text-muted-foreground' : ''}`}
                    >
                      {a.designRole === 'none' ? 'None' : label(a.designRole.replace('_', ' '))}
                    </TableCell>
                    <TableCell
                      className={`max-w-64 whitespace-normal max-sm:hidden ${a.allowedTools.length ? '' : 'text-muted-foreground'}`}
                    >
                      {a.allowedTools.length
                        ? a.allowedTools.map((x) => toolLabel.get(x) ?? x).join('; ')
                        : 'None'}
                    </TableCell>
                    <TableCell className="max-sm:hidden">
                      <ol className="m-0 list-none p-0">
                        {a.modelRoutes.map((r, i) => (
                          <li key={r}>
                            <Mono>{r}</Mono>
                            {i > 0 ? ' (fallback)' : ''}
                            {policy.allowedModelRoutes.includes(r)
                              ? ''
                              : ' (not allowed by policy)'}
                          </li>
                        ))}
                      </ol>
                    </TableCell>
                    <TableCell>
                      <StatusBadge status={a.status} />
                    </TableCell>
                    {manage && (
                      <TableCell className="pr-4 text-right">
                        {a.status !== 'retired' && (
                          <FormOverlay
                            kind="sheet"
                            trigger={editLabel(a.name)}
                            size="sm"
                            title={`Edit ${a.name}`}
                            description={
                              <>
                                {a.roleTitle}, <Mono>v{a.version}</Mono>. Each change makes a new
                                version; runs already started keep the version they began with.
                              </>
                            }
                          >
                            {poolsOff(a.workerPoolId)}
                            <ActionForm
                              id={`agent-${a.id}`}
                              action={updateAgentAction.bind(
                                null,
                                tenantId,
                                companyId,
                                a.id,
                                a.version,
                              )}
                              submit={`Save ${a.name}`}
                              pending="Saving…"
                              fields={[
                                {
                                  kind: 'select',
                                  name: 'status',
                                  label: 'Status',
                                  defaultValue: a.status,
                                  options: [
                                    { value: 'active', label: 'Active: can be given runs' },
                                    { value: 'paused', label: 'Paused: no new runs' },
                                  ],
                                },
                                {
                                  kind: 'text',
                                  name: 'modelRoutes',
                                  label: 'Models, preferred first',
                                  help: 'Routes separated by spaces; later ones are fallbacks used only when the one before is unavailable and the policy allows them.',
                                  required: true,
                                  maxLength: 600,
                                  defaultValue: a.modelRoutes.join(' '),
                                },
                                {
                                  kind: 'select',
                                  name: 'departmentId',
                                  label: 'Department',
                                  defaultValue: a.departmentId ?? '',
                                  options: [
                                    { value: '', label: 'No department' },
                                    ...departments.items.map((d) => ({
                                      value: d.id,
                                      label: d.name,
                                    })),
                                  ],
                                },
                                {
                                  kind: 'select',
                                  name: 'reportsToAgentId',
                                  label: 'Reports to',
                                  defaultValue: a.reportsToAgentId ?? '',
                                  options: [
                                    { value: '', label: 'Nobody (reports to people only)' },
                                    // Retired agents are not offered as new managers, but a current
                                    // retired manager stays selectable so an unchanged save keeps it.
                                    ...agents.items
                                      .filter(
                                        (x) =>
                                          x.id !== a.id &&
                                          (x.status !== 'retired' || x.id === a.reportsToAgentId),
                                      )
                                      .map((x) => ({
                                        value: x.id,
                                        label: `${x.name}, ${x.roleTitle}${x.status === 'retired' ? ' (retired)' : ''}`,
                                      })),
                                  ],
                                },
                                {
                                  kind: 'select',
                                  name: 'designRole',
                                  label: 'Design role',
                                  defaultValue: a.designRole,
                                  options: DESIGN_ROLES,
                                },
                                ...runsOn(a.workerPoolId),
                              ]}
                            />
                            <div className="mt-6 border-t pt-4">
                              <p className="mt-0 mb-3 text-muted-foreground">
                                Retiring is permanent: a retired employee can never run or be
                                changed again.
                              </p>
                              <ActionForm
                                id={`retire-${a.id}`}
                                action={updateAgentAction.bind(
                                  null,
                                  tenantId,
                                  companyId,
                                  a.id,
                                  a.version,
                                )}
                                submit={`Retire ${a.name}…`}
                                confirmSubmit={`Retire ${a.name}`}
                                pending="Retiring…"
                                destructive
                                cancelLabel={false}
                                fields={[
                                  { kind: 'hidden', name: 'status', value: 'retired' },
                                  {
                                    kind: 'hidden',
                                    name: 'modelRoutes',
                                    value: a.modelRoutes.join(' '),
                                  },
                                  {
                                    kind: 'hidden',
                                    name: 'departmentId',
                                    value: a.departmentId ?? '',
                                  },
                                  {
                                    kind: 'hidden',
                                    name: 'reportsToAgentId',
                                    value: a.reportsToAgentId ?? '',
                                  },
                                  { kind: 'hidden', name: 'designRole', value: a.designRole },
                                ]}
                              />
                            </div>
                          </FormOverlay>
                        )}
                      </TableCell>
                    )}
                  </TableRow>
                ),
              }))}
            />
          )}
        </Section>
      )}

      {tab === 'policy' && (
        <Section
          id="policy-h"
          title="Current policy"
          action={
            manage && (
              <FormOverlay
                kind="sheet"
                trigger="Change policy"
                size="sm"
                title="Change execution policy"
              >
                <ActionForm
                  id="policy"
                  action={saveExecutionPolicyAction.bind(null, tenantId, companyId, policy.version)}
                  submit="Save policy"
                  pending="Saving…"
                  fields={[
                    {
                      kind: 'checkboxes',
                      name: 'allowedTools',
                      label: 'Allowed tools',
                      options: TOOLS,
                      defaultValues: policy.allowedTools,
                    },
                    {
                      kind: 'text',
                      name: 'allowedModelRoutes',
                      label: 'Allowed models',
                      help: 'provider:model, separated by spaces: ollama:<model> for local Ollama, or openai-compatible:<endpoint alias>:<model> for an endpoint below.',
                      defaultValue: policy.allowedModelRoutes.join(' '),
                      maxLength: 500,
                    },
                    {
                      kind: 'number',
                      name: 'maxSteps',
                      label: 'Model steps per run',
                      min: 1,
                      max: 50,
                      defaultValue: policy.maxSteps,
                    },
                    {
                      kind: 'number',
                      name: 'maxToolCalls',
                      label: 'Tool calls per run',
                      min: 0,
                      max: 100,
                      defaultValue: policy.maxToolCalls,
                    },
                    {
                      kind: 'number',
                      name: 'maxTotalTokens',
                      label: 'Tokens per run',
                      min: 1000,
                      max: 2000000,
                      defaultValue: policy.maxTotalTokens,
                    },
                    {
                      kind: 'number',
                      name: 'maxDurationSeconds',
                      label: 'Seconds per run',
                      min: 10,
                      max: 7200,
                      defaultValue: policy.maxDurationSeconds,
                    },
                    {
                      kind: 'text',
                      name: 'maxCostUsd',
                      label: 'Cost per run (US dollars)',
                      help: 'For example 0.50. Up to 6 decimals; the budget is kept in micro-dollars. At 0 a run stops after its first paid step.',
                      required: true,
                      pattern: '\\$?\\d{1,7}(\\.\\d{1,6})?',
                      maxLength: 15,
                      defaultValue: (policy.maxCostMicros / 1e6).toFixed(6).replace(/\.?0+$/, ''),
                    },
                    {
                      kind: 'select',
                      name: 'routing',
                      label: 'Routing',
                      options: [
                        { value: 'ordered', label: 'Ordered: preferred route first' },
                        {
                          value: 'observed',
                          label: 'Observed: rank by measured success, latency, cost',
                        },
                      ],
                      defaultValue: policy.routing,
                    },
                  ]}
                />
              </FormOverlay>
            )
          }
        >
          <div className="px-4 py-4">
            <p className="mt-0 text-muted-foreground">
              {policy.isDefault
                ? 'No policy saved yet; these conservative defaults apply.'
                : `Version ${policy.version}.`}{' '}
              Runs stop at the first limit they reach.
            </p>
            <dl className="kv">
              <dt>Allowed tools</dt>
              <dd>{policy.allowedTools.map((x) => toolLabel.get(x) ?? x).join('; ') || 'None'}</dd>
              <dt>Allowed models</dt>
              <dd>{policy.allowedModelRoutes.join(', ')}</dd>
              <dt>Model routing</dt>
              <dd>
                {policy.routing === 'observed'
                  ? 'Observed: allowed routes ranked by measured success, latency and cost (last 50 calls of this company; routes with fewer than 5 keep their order)'
                  : 'Ordered: preferred route first'}
                . A run falls back to the next route only when the provider is unavailable and the
                route is allowed here; every fallback is shown on the run.
              </dd>
              <dt>Limits per run</dt>
              <dd>
                {policy.maxSteps} model steps, {policy.maxToolCalls} tool calls,{' '}
                {policy.maxTotalTokens.toLocaleString('en')} tokens, {policy.maxDurationSeconds}{' '}
                seconds, {usd(policy.maxCostMicros)} model cost
              </dd>
              <dt>Sandbox network</dt>
              <dd>
                {policy.sandboxNetwork === 'none'
                  ? 'None: sandboxed tests run without network'
                  : policy.sandboxNetwork}
              </dd>
            </dl>
          </div>
        </Section>
      )}

      {tab === 'approvals' && (
        <>
          <p className="mt-0 mb-4 max-w-[68ch] text-muted-foreground">
            High-risk actions wait for people to approve them. A requester does not approve their
            own request, unless a policy allows a sole approver and nobody else holds the approver
            role.
          </p>
          <Section id="approval-h" title="Actions that need approval">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-4">Action</TableHead>
                  <TableHead>Approvals needed</TableHead>
                  <TableHead className="max-sm:hidden">Who approves</TableHead>
                  <TableHead className="max-sm:hidden">Expires after</TableHead>
                  <TableHead className="max-sm:hidden">Source</TableHead>
                  {manage && (
                    <TableHead className="pr-4">
                      <span className="sr-only">Actions</span>
                    </TableHead>
                  )}
                </TableRow>
              </TableHeader>
              <TableBody>
                {approvalPolicies.items.map((p) => (
                  <TableRow key={p.action}>
                    <TableCell className="pl-4 font-medium whitespace-normal">
                      {APPROVAL_ACTION[p.action] ?? p.action}
                      {p.gatedEnvironments ? ` (${p.gatedEnvironments.join(', ')})` : ''}
                      {p.allowSoleApprover && (
                        <span className="block font-normal text-muted-foreground">
                          Sole approver allowed
                        </span>
                      )}
                      <span className="block text-[13px] whitespace-normal font-normal text-muted-foreground sm:hidden">
                        {APPROVER[p.approverRole] ?? p.approverRole}, {p.expiresAfterHours} hours,{' '}
                        {p.isDefault ? 'Default' : `Version ${p.version}`}
                      </span>
                    </TableCell>
                    <TableCell>{p.requiredApprovals}</TableCell>
                    <TableCell className="max-sm:hidden">
                      {APPROVER[p.approverRole] ?? p.approverRole}
                    </TableCell>
                    <TableCell className="max-sm:hidden">{p.expiresAfterHours} hours</TableCell>
                    <TableCell className="text-muted-foreground max-sm:hidden">
                      {p.isDefault ? 'Default' : `Version ${p.version}`}
                    </TableCell>
                    {manage && (
                      <TableCell className="pr-4 text-right">
                        <FormOverlay
                          trigger={
                            <>
                              Change
                              <span className="sr-only">
                                : {APPROVAL_ACTION[p.action] ?? p.action}
                              </span>
                            </>
                          }
                          size="sm"
                          title={APPROVAL_ACTION[p.action] ?? p.action}
                          description="Who must approve this action, and for how long a request stays open."
                        >
                          <ActionForm
                            id={`approval-${p.action.replace(/[^a-z]/g, '-')}`}
                            action={saveApprovalPolicyAction.bind(
                              null,
                              tenantId,
                              companyId,
                              p.action,
                              p.version,
                            )}
                            submit="Save approval policy"
                            pending="Saving…"
                            fields={[
                              {
                                kind: 'number',
                                name: 'requiredApprovals',
                                label: 'Approvals needed',
                                min: 1,
                                max: 3,
                                defaultValue: p.requiredApprovals,
                              },
                              {
                                kind: 'select',
                                name: 'approverRole',
                                label: 'Who may approve',
                                defaultValue: p.approverRole,
                                options: Object.entries(APPROVER).map(([value, l]) => ({
                                  value,
                                  label: l,
                                })),
                              },
                              {
                                kind: 'number',
                                name: 'expiresAfterHours',
                                label: 'Request expires after (hours)',
                                help: '1 to 720 hours. An expired request must be asked again.',
                                min: 1,
                                max: 720,
                                defaultValue: p.expiresAfterHours,
                              },
                              ...(p.action === 'deployment.promote'
                                ? [
                                    {
                                      kind: 'checkboxes' as const,
                                      name: 'gatedEnvironments',
                                      label: 'Also gate promotion to (production is always gated)',
                                      options: [
                                        { value: 'development', label: 'Development' },
                                        { value: 'staging', label: 'Staging' },
                                      ],
                                      defaultValues: p.gatedEnvironments ?? [],
                                    },
                                  ]
                                : []),
                              {
                                kind: 'checkbox',
                                name: 'allowSoleApprover',
                                label: 'Let the requester approve when no one else can',
                                help: 'Only while nobody else in the organization holds the approver role, for example when you work alone. Each such decision is marked “sole approver” in the request and the audit trail.',
                                defaultChecked: p.allowSoleApprover,
                              },
                            ]}
                          />
                        </FormOverlay>
                      </TableCell>
                    )}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Section>
        </>
      )}

      {tab === 'endpoints' && (
        <>
          <p className="mt-0 mb-4 max-w-[68ch] text-muted-foreground">
            OpenAI-compatible servers this company may route to, open-weight or commercial. Use them
            as <Mono>openai-compatible:&lt;alias&gt;:&lt;model&gt;</Mono> and allow the route in the
            policy. Prices are what runs are charged against their cost limit.
          </p>
          <Section
            id="endpoints-h"
            title="Registered endpoints"
            count={endpoints.items.length}
            action={
              manage && (
                <FormOverlay
                  kind="sheet"
                  trigger={plus('Add endpoint')}
                  size="sm"
                  title="Add endpoint"
                >
                  <ActionForm
                    id="endpoint"
                    action={createEndpointAction.bind(null, tenantId, companyId)}
                    idempotencyKey={randomUUID()}
                    submit="Add endpoint"
                    pending="Adding…"
                    fields={[
                      {
                        kind: 'text',
                        name: 'alias',
                        label: 'Alias',
                        help: 'Lowercase letters, digits and dashes.',
                        required: true,
                        pattern: '[a-z0-9][a-z0-9\\-]{1,39}',
                        maxLength: 40,
                      },
                      {
                        kind: 'text',
                        name: 'baseUrl',
                        label: 'Base URL',
                        help: ENDPOINT_URL_HELP,
                        required: true,
                        maxLength: 500,
                      },
                      {
                        kind: 'text',
                        name: 'credentialRef',
                        label: 'API key reference',
                        help: CREDENTIAL_HELP,
                        maxLength: 70,
                      },
                      {
                        kind: 'number',
                        name: 'pricePer1kPromptMicros',
                        label: 'Prompt price per 1k tokens (micro-dollars)',
                        min: 0,
                        max: 1_000_000_000,
                        defaultValue: 0,
                      },
                      {
                        kind: 'number',
                        name: 'pricePer1kCompletionMicros',
                        label: 'Completion price per 1k tokens (micro-dollars)',
                        min: 0,
                        max: 1_000_000_000,
                        defaultValue: 0,
                      },
                      {
                        kind: 'checkbox',
                        name: 'storeCompletions',
                        label: 'Ask the provider to store completions (receipts)',
                        help: STORE_HELP,
                        defaultChecked: false,
                      },
                      {
                        kind: 'checkbox',
                        name: 'storeConsent',
                        label: CONSENT_LABEL,
                        help: CONSENT_HELP,
                      },
                    ]}
                  />
                </FormOverlay>
              )
            }
          >
            {endpoints.items.length === 0 ? (
              <p className="m-0 px-4 py-5 text-muted-foreground">
                No endpoints. Runs use local Ollama models only.
              </p>
            ) : (
              <Paged
                label="endpoints"
                head={
                  <TableHeader>
                    <TableRow>
                      <TableHead className="pl-4">Alias</TableHead>
                      <TableHead className="max-sm:hidden">Base URL</TableHead>
                      <TableHead className="max-sm:hidden">Credential</TableHead>
                      <TableHead className="max-sm:hidden">
                        Price per 1k tokens (prompt / completion)
                      </TableHead>
                      <TableHead className="max-sm:hidden">Completion receipts</TableHead>
                      {manage && (
                        <TableHead className="pr-4">
                          <span className="sr-only">Actions</span>
                        </TableHead>
                      )}
                    </TableRow>
                  </TableHeader>
                }
                rows={endpoints.items.map((e) => ({
                  key: e.id,
                  text: `${e.alias} ${e.baseUrl}`,
                  node: (
                    <TableRow key={e.id}>
                      <TableCell className="pl-4 max-sm:whitespace-normal">
                        <Mono>{e.alias}</Mono>
                        <span className="block text-[13px] whitespace-normal break-all text-muted-foreground sm:hidden">
                          {e.baseUrl}, {usd(e.pricePer1kPromptMicros)} /{' '}
                          {usd(e.pricePer1kCompletionMicros)} per 1k tokens
                          {e.storeCompletions ? ', completions stored by the provider' : ''}
                        </span>
                      </TableCell>
                      <TableCell className="max-sm:hidden">
                        <Mono>{e.baseUrl}</Mono>
                      </TableCell>
                      <TableCell className="max-sm:hidden">
                        {e.credentialRef ? <Mono>{e.credentialRef}</Mono> : 'None'}
                      </TableCell>
                      <TableCell className="max-sm:hidden">
                        {usd(e.pricePer1kPromptMicros)} / {usd(e.pricePer1kCompletionMicros)}
                      </TableCell>
                      <TableCell className="max-sm:hidden">
                        {e.storeCompletions ? 'Stored by the provider' : 'Not requested'}
                      </TableCell>
                      {manage && (
                        <TableCell className="pr-4 text-right">
                          <FormOverlay
                            kind="sheet"
                            trigger={editLabel(`endpoint ${e.alias}`)}
                            size="sm"
                            title={`Edit endpoint ${e.alias}`}
                          >
                            <ActionForm
                              id={`endpoint-${e.id}`}
                              action={updateEndpointAction.bind(
                                null,
                                tenantId,
                                companyId,
                                e.id,
                                e.version,
                              )}
                              submit={`Save ${e.alias}`}
                              pending="Saving…"
                              fields={[
                                {
                                  kind: 'text',
                                  name: 'baseUrl',
                                  label: 'Base URL',
                                  help: ENDPOINT_URL_HELP,
                                  required: true,
                                  maxLength: 500,
                                  defaultValue: e.baseUrl,
                                },
                                {
                                  kind: 'text',
                                  name: 'credentialRef',
                                  label: 'API key reference',
                                  help: CREDENTIAL_HELP,
                                  maxLength: 70,
                                  defaultValue: e.credentialRef ?? '',
                                },
                                {
                                  kind: 'number',
                                  name: 'pricePer1kPromptMicros',
                                  label: 'Prompt price per 1k tokens (micro-dollars)',
                                  help: `Now ${usd(e.pricePer1kPromptMicros)}. 1,000,000 = $1.`,
                                  min: 0,
                                  max: 1_000_000_000,
                                  defaultValue: e.pricePer1kPromptMicros,
                                },
                                {
                                  kind: 'number',
                                  name: 'pricePer1kCompletionMicros',
                                  label: 'Completion price per 1k tokens (micro-dollars)',
                                  help: `Now ${usd(e.pricePer1kCompletionMicros)}. 1,000,000 = $1.`,
                                  min: 0,
                                  max: 1_000_000_000,
                                  defaultValue: e.pricePer1kCompletionMicros,
                                },
                                {
                                  kind: 'checkbox',
                                  name: 'storeCompletions',
                                  label: 'Ask the provider to store completions (receipts)',
                                  help: `${STORE_HELP} Changing it makes a new endpoint version; calls authorized on the old version keep it.`,
                                  defaultChecked: e.storeCompletions,
                                },
                                {
                                  kind: 'checkbox',
                                  name: 'storeConsent',
                                  label: CONSENT_LABEL,
                                  help: CONSENT_HELP,
                                },
                              ]}
                            />
                          </FormOverlay>
                        </TableCell>
                      )}
                    </TableRow>
                  ),
                }))}
              />
            )}
          </Section>
        </>
      )}
    </>
  );
}
