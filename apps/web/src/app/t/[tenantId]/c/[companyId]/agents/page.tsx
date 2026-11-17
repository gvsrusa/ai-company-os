import { randomUUID } from 'node:crypto';
import { AgentList, Company, ExecutionPolicy } from '@aicos/contracts';
import { label } from '@/components/chrome';
import { CompanyNav } from '@/components/catalog-bits';
import { ActionForm } from '@/components/action-form';
import { SLUG_HELP, SLUG_PATTERN } from '@/components/fields';
import { createAgentAction, savePolicyAction } from '@/app/runtime-actions';
import { api } from '@/server/api';
import { canManageCompanies, loadTenant, must } from '@/server/data';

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
  const [tenant, company, agents, policy] = await Promise.all([
    loadTenant(tenantId),
    api(Company, `/v1/companies/${encodeURIComponent(companyId)}`, t).then(must),
    api(AgentList, `/v1/companies/${encodeURIComponent(companyId)}/agents`, t).then(must),
    api(ExecutionPolicy, `/v1/companies/${encodeURIComponent(companyId)}/execution-policy`, t).then(
      must,
    ),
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
                      {a.allowedTools.length
                        ? a.allowedTools.map((x) => toolLabel.get(x) ?? x).join('; ')
                        : 'None'}
                    </td>
                    <td>
                      <code>{a.modelRoute}</code>
                      {policy.allowedModelRoutes.includes(a.modelRoute)
                        ? ''
                        : ' (not allowed by policy)'}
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
          <dt>Limits per run</dt>
          <dd>
            {policy.maxSteps} model steps, {policy.maxToolCalls} tool calls,{' '}
            {policy.maxTotalTokens.toLocaleString('en')} tokens, {policy.maxDurationSeconds} seconds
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
                    help: 'provider:model, separated by spaces. Only local Ollama models are served in this release.',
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
            ]}
          />
        </section>
      )}
    </>
  );
}
