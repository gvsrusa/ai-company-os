import { randomUUID } from 'node:crypto';
import { AgentList, Company, ExecutionPolicy, ModelEndpointList } from '@aicos/contracts';
import { label, usd } from '@/components/chrome';
import { CompanyNav } from '@/components/catalog-bits';
import { ActionForm } from '@/components/action-form';
import { SLUG_HELP, SLUG_PATTERN } from '@/components/fields';
import { createAgentAction, createEndpointAction, savePolicyAction } from '@/app/runtime-actions';
import { api } from '@/server/api';
import { canManageCompanies, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'AI employees' };

export const dynamic = 'force-dynamic';

const TOOLS = [
  { value: 'catalog_search', label: 'Search the catalog (read-only)' },
  {
    value: 'knowledge_search',
    label: 'Search company knowledge (read-only, never restricted items)',
  },
  { value: 'task_details', label: 'Read its task (read-only)' },
  { value: 'workspace_list', label: 'List repository files (sandboxed copy)' },
  { value: 'workspace_read', label: 'Read repository files (sandboxed copy)' },
  {
    value: 'workspace_write',
    label: 'Edit repository files (sandboxed copy, published as a pull request)',
  },
  { value: 'run_tests', label: 'Run tests in the isolated sandbox' },
  { value: 'submit_design_concept', label: 'Submit design concepts for review' },
  {
    value: 'request_pull_request_merge',
    label: 'Ask people to approve a pull request merge (never merges itself)',
  },
];

export default async function Agents({
  params,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
}) {
  const { tenantId, companyId } = await params;
  const t = { tenantId };
  const [tenant, company, agents, policy, endpoints] = await Promise.all([
    loadTenant(tenantId),
    api(Company, `/v1/companies/${encodeURIComponent(companyId)}`, t).then(must),
    api(AgentList, `/v1/companies/${encodeURIComponent(companyId)}/agents`, t).then(must),
    api(ExecutionPolicy, `/v1/companies/${encodeURIComponent(companyId)}/execution-policy`, t).then(
      must,
    ),
    api(
      ModelEndpointList,
      `/v1/companies/${encodeURIComponent(companyId)}/model-endpoints`,
      t,
    ).then(must),
  ]);
  const manage = canManageCompanies(tenant.role);
  const toolLabel = new Map(TOOLS.map((x) => [x.value, x.label]));
  return (
    <>
      <h1>{company.name}</h1>
      <CompanyNav tenantId={tenantId} companyId={companyId} current="agents" />
      <p className="hint">
        AI employees are configurations, not processes. Each run is bounded by the execution policy
        below, and a tool works only if the employee is granted it and the policy allows it. A job
        title grants nothing.
      </p>

      <section className="section" aria-labelledby="agents-h">
        <h2 id="agents-h">AI employees</h2>
        {agents.items.length === 0 ? (
          <p className="empty">No AI employees yet.{manage ? ' Add one below.' : ''}</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Role</th>
                  <th scope="col">Design role</th>
                  <th scope="col">Granted tools</th>
                  <th scope="col">Model</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {agents.items.map((a) => (
                  <tr key={a.id}>
                    <td>{a.name}</td>
                    <td>{a.roleTitle}</td>
                    <td>
                      {a.designRole === 'none' ? 'None' : label(a.designRole.replace('_', ' '))}
                    </td>
                    <td>
                      {a.allowedTools.length
                        ? a.allowedTools.map((x) => toolLabel.get(x) ?? x).join('; ')
                        : 'None'}
                    </td>
                    <td>
                      <ol style={{ margin: 0, paddingLeft: '1.2rem' }}>
                        {a.modelRoutes.map((r, i) => (
                          <li key={r}>
                            <code>{r}</code>
                            {i > 0 ? ' (fallback)' : ''}
                            {policy.allowedModelRoutes.includes(r)
                              ? ''
                              : ' (not allowed by policy)'}
                          </li>
                        ))}
                      </ol>
                    </td>
                    <td>{label(a.status)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="section" aria-labelledby="policy-h">
        <h2 id="policy-h">Execution policy</h2>
        <p className="hint">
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
            . A run falls back to the next route only when the provider is unavailable and the route
            is allowed here; every fallback is shown on the run.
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
        {manage && (
          <details style={{ marginTop: '1rem' }}>
            <summary>Change policy</summary>
            <div style={{ marginTop: '1rem' }}>
              <ActionForm
                id="policy"
                action={savePolicyAction.bind(null, tenantId, companyId, policy.version)}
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
                    kind: 'number',
                    name: 'maxCostMicros',
                    label: 'Cost per run (micro-dollars)',
                    help: '1,000,000 = $1. At 0 a run stops after its first paid step.',
                    min: 0,
                    max: 1_000_000_000_000,
                    defaultValue: policy.maxCostMicros,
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
            </div>
          </details>
        )}
      </section>

      <section className="section" aria-labelledby="endpoints-h">
        <h2 id="endpoints-h">Model endpoints</h2>
        <p className="hint">
          OpenAI-compatible servers this company may route to, open-weight or commercial. Use them
          as <code>openai-compatible:&lt;alias&gt;:&lt;model&gt;</code> and allow the route in the
          policy. Prices are what runs are charged against their cost limit.
        </p>
        {endpoints.items.length === 0 ? (
          <p className="empty">No endpoints. Runs use local Ollama models only.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Alias</th>
                  <th scope="col">Base URL</th>
                  <th scope="col">Credential</th>
                  <th scope="col">Price per 1k tokens (prompt / completion)</th>
                </tr>
              </thead>
              <tbody>
                {endpoints.items.map((e) => (
                  <tr key={e.id}>
                    <td>
                      <code>{e.alias}</code>
                    </td>
                    <td>
                      <code>{e.baseUrl}</code>
                    </td>
                    <td>{e.credentialRef ? <code>{e.credentialRef}</code> : 'None'}</td>
                    <td>
                      {usd(e.pricePer1kPromptMicros)} / {usd(e.pricePer1kCompletionMicros)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {manage && (
          <details style={{ marginTop: '1rem' }}>
            <summary>Add endpoint</summary>
            <div style={{ marginTop: '1rem' }}>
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
                    help: 'https, or http on this machine (127.0.0.1, localhost), e.g. http://127.0.0.1:11434/v1.',
                    required: true,
                    maxLength: 500,
                  },
                  {
                    kind: 'text',
                    name: 'credentialRef',
                    label: 'API key reference',
                    help: 'Optional. A secret reference in this organization’s namespace, never the key itself.',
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
                ]}
              />
            </div>
          </details>
        )}
      </section>

      {manage && (
        <section className="section" aria-labelledby="new-agent-h">
          <h2 id="new-agent-h">New AI employee</h2>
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
            ]}
          />
        </section>
      )}
    </>
  );
}
