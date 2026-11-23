import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import {
  BlueprintDetail,
  BlueprintList,
  BlueprintPlan,
  Company,
  CompanyPage,
  type BlueprintPlanItem,
} from '@aicos/contracts';
import type { z } from 'zod';
import { when } from '@/components/chrome';
import { shortDigest, SectionTitle } from '@/components/catalog-bits';
import { ActionForm } from '@/components/action-form';
import {
  applyBlueprintAction,
  captureBlueprintAction,
  createBlueprintAction,
} from '@/app/admin-actions';
import { api } from '@/server/api';
import { canManageCompanies, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Blueprints' };

export const dynamic = 'force-dynamic';

type Item = z.infer<typeof BlueprintPlanItem>;

/** What each planned action means for this company (ADR-0042). */
const ACTION: Record<Item['action'], string> = {
  create: 'Create: missing here, created by the apply',
  present: 'Present: created earlier from a blueprint with the same key',
  kept: 'Kept: this company already set its own policy, which is never overwritten',
  weakens:
    'Weakens: the blueprint’s policy is weaker than this company’s; left out unless you allow it',
  conflict: 'Conflict: something else already uses this name; nothing is applied until resolved',
};
const KIND: Record<Item['kind'], string> = {
  department: 'Department',
  agent: 'AI employee',
  execution_policy: 'Execution policy',
  approval_policy: 'Approval policy',
  project: 'Project',
  requirement: 'Requirement',
  task: 'Task',
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Company and department blueprints (ORG-006): capture this company’s setup as a versioned,
 * digest-identified template, preview exactly what applying a version would do here, then apply.
 */
export default async function Blueprints({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
  searchParams: Promise<{ preview?: string }>;
}) {
  const { tenantId, companyId } = await params;
  const { preview } = await searchParams;
  const t = { tenantId };
  const c = encodeURIComponent(companyId);
  const [tenant, company, list, companies] = await Promise.all([
    loadTenant(tenantId),
    api(Company, `/v1/companies/${c}`, t).then(must),
    api(BlueprintList, '/v1/blueprints', t).then(must),
    api(CompanyPage, `/v1/tenants/${encodeURIComponent(tenantId)}/companies?limit=100`).then(must),
  ]);
  const manage = canManageCompanies(tenant.role);
  const details = await Promise.all(
    list.items.map((b) =>
      api(BlueprintDetail, `/v1/blueprints/${encodeURIComponent(b.id)}`, t).then(must),
    ),
  );
  const companyName = (id: string) =>
    companies.items.find((x) => x.id === id)?.name ?? 'another company';
  const versions = details.flatMap((d) =>
    d.versions.map((v) => ({ ...v, blueprintName: d.blueprint.name })),
  );
  const chosen = preview && UUID.test(preview) ? versions.find((v) => v.id === preview) : undefined;
  // Dry run: the exact plan, nothing written (owner/admin only, like the apply itself).
  const plan =
    chosen && manage
      ? await api(BlueprintPlan, `/v1/companies/${c}/apply-blueprint`, {
          method: 'POST',
          body: { versionId: chosen.id, dryRun: true, allowWeakerPolicies: false },
          tenantId,
        })
      : null;
  return (
    <>
      <SectionTitle
        tenantId={tenantId}
        companyId={companyId}
        companyName={company.name}
        title="Blueprints"
      />
      <p className="hint">
        A blueprint captures a company’s departments, AI employee roles, execution and approval
        policies and project templates, never secrets, worker pools, endpoint credentials or
        integration tools. Applying one adds what is missing; it never overwrites what a company
        already decided.
      </p>

      <section className="section" aria-labelledby="bp-h">
        <h2 id="bp-h">Blueprints in this organization</h2>
        {details.length === 0 ? (
          <p className="empty">No blueprints yet.{manage ? ' Create one below.' : ''}</p>
        ) : (
          details.map(({ blueprint: b, versions: vs }) => (
            <div key={b.id} className="conn" role="group" aria-labelledby={`bp-${b.id}-h`}>
              <h3 id={`bp-${b.id}-h`}>{b.name}</h3>
              {b.description && <p>{b.description}</p>}
              <p className="help">
                Owned by {b.companyId === companyId ? 'this company' : companyName(b.companyId)},
                created {when(b.createdAt)}.
              </p>
              {vs.length === 0 ? (
                <p className="empty">No versions captured yet.</p>
              ) : (
                <div className="table-wrap">
                  <table>
                    <caption className="sr-only">Versions of {b.name}</caption>
                    <thead>
                      <tr>
                        <th scope="col">Version</th>
                        <th scope="col">Digest</th>
                        <th scope="col">Contents</th>
                        <th scope="col">Captured</th>
                      </tr>
                    </thead>
                    <tbody>
                      {vs.map((v) => (
                        <tr key={v.id}>
                          <td>{v.number}</td>
                          <td>
                            <code title={v.digest}>{shortDigest(v.digest)}</code>
                          </td>
                          <td>
                            {v.counts.departments} departments, {v.counts.agents} AI employees,{' '}
                            {v.counts.projects} projects ({v.counts.requirements} requirements,{' '}
                            {v.counts.tasks} tasks), {v.counts.approvalPolicies} approval policies
                            {v.counts.executionPolicy ? ', execution policy' : ''}
                          </td>
                          <td>
                            {when(v.createdAt)} from {companyName(v.capturedFromCompanyId)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {manage && b.companyId === companyId && (
                <ActionForm
                  id={`capture-${b.id}`}
                  action={captureBlueprintAction.bind(null, tenantId, companyId, b.id)}
                  idempotencyKey={randomUUID()}
                  submit={`Capture new version of ${b.name}`}
                  pending="Capturing…"
                  fields={[]}
                />
              )}
            </div>
          ))
        )}
      </section>

      {manage && versions.length > 0 && (
        <section className="section" aria-labelledby="apply-h">
          <h2 id="apply-h">Apply to {company.name}</h2>
          <form method="get" className="stack" aria-label="Plan preview">
            <div className="field">
              <label htmlFor="preview">Blueprint version</label>
              <select id="preview" name="preview" defaultValue={chosen?.id ?? versions[0]?.id}>
                {versions.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.blueprintName}, version {v.number}
                  </option>
                ))}
              </select>
            </div>
            <button type="submit">Preview plan</button>
          </form>
          {preview && !chosen && <p className="notice error">That version was not found.</p>}
          {plan && !plan.ok && (
            <div role="alert">
              <p className="notice error">{plan.problem.detail}</p>
            </div>
          )}
          {chosen && plan?.ok && (
            <div className="stack" style={{ marginTop: '1rem' }}>
              <h3 id="plan-h">
                Plan for {chosen.blueprintName}, version {chosen.number}
              </h3>
              <p className="help">
                Dry run of digest <code>{plan.data.digest}</code>: nothing has been written.{' '}
                {plan.data.created} to create, {plan.data.present} already present, {plan.data.kept}{' '}
                kept, {plan.data.weakens} weaker, {plan.data.conflicts} conflicts.
              </p>
              {plan.data.items.length === 0 ? (
                <p className="empty">This version is empty: there is nothing to apply.</p>
              ) : (
                <div className="table-wrap">
                  <table aria-labelledby="plan-h">
                    <thead>
                      <tr>
                        <th scope="col">Item</th>
                        <th scope="col">Key</th>
                        <th scope="col">Plan</th>
                        <th scope="col">Details</th>
                      </tr>
                    </thead>
                    <tbody>
                      {plan.data.items.map((i) => (
                        <tr key={`${i.kind}:${i.key}`}>
                          <td>{KIND[i.kind]}</td>
                          <td>
                            <code>{i.key}</code>
                          </td>
                          <td>
                            <span
                              className={`plan-action tag ${i.action === 'conflict' || i.action === 'weakens' ? 'tag-stale' : ''}`}
                            >
                              {ACTION[i.action]}
                            </span>
                          </td>
                          <td>{i.detail ?? '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {plan.data.conflicts > 0 ? (
                <p className="notice error">
                  Resolve the conflicts above (rename or remove what holds the name) before
                  applying.
                </p>
              ) : (
                <ActionForm
                  id="apply"
                  action={applyBlueprintAction.bind(null, tenantId, companyId, chosen.id)}
                  idempotencyKey={randomUUID()}
                  submit="Apply blueprint"
                  pending="Applying…"
                  fields={[
                    {
                      kind: 'checkbox',
                      name: 'allowWeakerPolicies',
                      label: 'Also apply weaker policies',
                      help:
                        plan.data.weakens > 0
                          ? `${plan.data.weakens} blueprint ${plan.data.weakens === 1 ? 'policy is' : 'policies are'} weaker than this company’s (for example fewer approvals or higher limits). Left unticked they are not applied; ticked, each weakening is applied and recorded in the audit log.`
                          : 'No policy in this plan is weaker than this company’s, so this changes nothing here.',
                    },
                  ]}
                />
              )}
            </div>
          )}
        </section>
      )}

      {manage && (
        <section className="section" aria-labelledby="new-bp-h">
          <h2 id="new-bp-h">New blueprint</h2>
          <p className="hint">
            The blueprint belongs to this company; capture versions of it here. Any company in the
            organization can apply it. See also{' '}
            <Link href={`/t/${tenantId}/c/${companyId}/agents`}>AI employees and policies</Link>.
          </p>
          <ActionForm
            id="blueprint"
            action={createBlueprintAction.bind(null, tenantId, companyId)}
            idempotencyKey={randomUUID()}
            submit="Create blueprint"
            pending="Creating…"
            fields={[
              {
                kind: 'text',
                name: 'name',
                label: 'Blueprint name',
                required: true,
                maxLength: 200,
              },
              { kind: 'textarea', name: 'description', label: 'Description', maxLength: 2000 },
            ]}
          />
        </section>
      )}
    </>
  );
}
