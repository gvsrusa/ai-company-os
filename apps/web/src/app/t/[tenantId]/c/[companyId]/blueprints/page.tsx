import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { LayoutTemplate, Plus } from 'lucide-react';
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
import { Paged } from '@/components/paged';
import { Mono, Section } from '@/components/bits';
import { FormOverlay } from '@/components/overlay';
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { shortDigest, SectionTitle } from '@/components/catalog-bits';
import { ActionForm } from '@/components/action-form';
import { PLAN_KIND, previewedOf } from '@/components/blueprint-plan-diff';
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
const KIND = PLAN_KIND;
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
  searchParams: Promise<{ preview?: string; weaker?: string }>;
}) {
  const { tenantId, companyId } = await params;
  const { preview, weaker: weakerParam } = await searchParams;
  // ADR-0154: whether weaker policies are included is part of the preview, never of the apply.
  const weaker = weakerParam === '1';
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
          body: { versionId: chosen.id, dryRun: true, allowWeakerPolicies: weaker },
          tenantId,
        })
      : null;
  // The same dialog opens from the page head and from the empty state.
  const newBlueprint = (text: string) => (
    <FormOverlay
      trigger={
        <>
          <Plus aria-hidden="true" />
          {text}
        </>
      }
      variant="default"
      title="New blueprint"
      description={
        <>
          The blueprint belongs to this company; capture versions of it here. Any company in the
          organization can apply it. See also{' '}
          <Link href={`/t/${tenantId}/c/${companyId}/agents`}>AI employees and policies</Link>.
        </>
      }
    >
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
    </FormOverlay>
  );
  return (
    <>
      <SectionTitle
        tenantId={tenantId}
        companyId={companyId}
        companyName={company.name}
        title="Blueprints"
        lede={
          <>
            A blueprint captures a company’s departments, AI employee roles, execution and approval
            policies and project templates, never secrets, worker pools, endpoint credentials or
            integration tools. Applying one adds what is missing; it never overwrites what a company
            already decided.{' '}
            <Link href={`/t/${tenantId}/c/${companyId}/agents/gallery`}>Hire a single role</Link>
          </>
        }
        readOnly={manage ? undefined : 'Read-only: owners and admins make changes.'}
        actions={manage && details.length > 0 && newBlueprint('New blueprint')}
      />

      <div className="grid gap-5">
        <Section id="bp-h" title="Blueprints in this organization" count={details.length}>
          {details.length === 0 ? (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <LayoutTemplate aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>No blueprints yet.</EmptyTitle>
              </EmptyHeader>
              {manage && <EmptyContent>{newBlueprint('New blueprint')}</EmptyContent>}
            </Empty>
          ) : (
            <Paged
              label="blueprints"
              className="m-0 list-none divide-y p-0"
              rows={details.map(({ blueprint: b, versions: vs }) => ({
                key: b.id,
                text: `${b.name} ${b.description ?? ''}`,
                node: (
                  <li key={b.id}>
                    <div role="group" aria-labelledby={`bp-${b.id}-h`}>
                      <div className="flex flex-wrap items-start gap-x-4 gap-y-2 px-4 py-3">
                        <div className="min-w-60 flex-1">
                          <h3 id={`bp-${b.id}-h`} className="m-0 text-sm font-medium">
                            {b.name}
                          </h3>
                          {b.description && <p className="mt-1 mb-0">{b.description}</p>}
                          <p className="mt-1 mb-0 text-muted-foreground">
                            Owned by{' '}
                            {b.companyId === companyId ? 'this company' : companyName(b.companyId)},
                            created {when(b.createdAt)}.
                          </p>
                        </div>
                        {manage && b.companyId === companyId && (
                          <ActionForm
                            id={`capture-${b.id}`}
                            action={captureBlueprintAction.bind(null, tenantId, companyId, b.id)}
                            idempotencyKey={randomUUID()}
                            submit={`Capture new version of ${b.name}`}
                            secondary
                            compact
                            pending="Capturing…"
                            fields={[]}
                          />
                        )}
                      </div>
                      {vs.length === 0 ? (
                        <p className="m-0 border-t px-4 py-3 text-muted-foreground">
                          No versions captured yet.
                        </p>
                      ) : (
                        <div className="border-t">
                          <Paged
                            label={`versions of ${b.name}`}
                            head={
                              <>
                                <caption className="sr-only">Versions of {b.name}</caption>
                                <TableHeader>
                                  <TableRow>
                                    <TableHead className="pl-4">Version</TableHead>
                                    <TableHead>Digest</TableHead>
                                    <TableHead>Contents</TableHead>
                                    <TableHead className="pr-4">Captured</TableHead>
                                  </TableRow>
                                </TableHeader>
                              </>
                            }
                            rows={vs.map((v) => ({
                              key: v.id,
                              text: `${v.number} ${v.digest} ${companyName(v.capturedFromCompanyId)}`,
                              node: (
                                <TableRow key={v.id}>
                                  <TableCell className="pl-4 font-medium">
                                    <Mono>{v.number}</Mono>
                                  </TableCell>
                                  <TableCell>
                                    <span title={v.digest}>
                                      <Mono>{shortDigest(v.digest)}</Mono>
                                    </span>
                                  </TableCell>
                                  <TableCell className="max-w-96 whitespace-normal">
                                    {v.counts.departments} departments, {v.counts.agents} AI
                                    employees, {v.counts.projects} projects ({v.counts.requirements}{' '}
                                    requirements, {v.counts.tasks} tasks),{' '}
                                    {v.counts.approvalPolicies} approval policies
                                    {v.counts.executionPolicy ? ', execution policy' : ''}
                                  </TableCell>
                                  <TableCell className="pr-4">
                                    {when(v.createdAt)} from {companyName(v.capturedFromCompanyId)}
                                  </TableCell>
                                </TableRow>
                              ),
                            }))}
                          />
                        </div>
                      )}
                    </div>
                  </li>
                ),
              }))}
            />
          )}
        </Section>

        {manage && versions.length > 0 && (
          <Section id="apply-h" title={`Apply to ${company.name}`}>
            {/* Choosing a version to preview is this section's tool, so it stays inline. */}
            <form
              method="get"
              className="flex flex-wrap items-end gap-3 px-4 py-4"
              aria-label="Plan preview"
            >
              <div className="field min-w-60 flex-1 sm:max-w-md">
                <label htmlFor="preview">Blueprint version</label>
                <select id="preview" name="preview" defaultValue={chosen?.id ?? versions[0]?.id}>
                  {versions.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.blueprintName}, version {v.number}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex min-h-10 items-center gap-2">
                <input
                  type="checkbox"
                  id="weaker"
                  name="weaker"
                  value="1"
                  defaultChecked={weaker}
                  className="size-4"
                />
                <label htmlFor="weaker">Include weaker policies</label>
              </div>
              <Button type="submit" variant="outline" size="lg">
                Preview plan
              </Button>
            </form>
            {preview && !chosen && (
              <div className="px-4 pb-4">
                <p className="notice error">That version was not found.</p>
              </div>
            )}
            {plan && !plan.ok && (
              <div role="alert" className="px-4 pb-4">
                <p className="notice error">{plan.problem.detail}</p>
              </div>
            )}
            {chosen && plan?.ok && (
              <div className="border-t">
                <div className="px-4 py-3">
                  <h3 id="plan-h" className="m-0 text-sm font-medium">
                    Plan for {chosen.blueprintName}, version {chosen.number}
                  </h3>
                  <p className="mt-1 mb-0 text-muted-foreground">
                    Dry run of digest{' '}
                    <span className="break-all">
                      <Mono>{plan.data.digest}</Mono>
                    </span>
                    : nothing has been written. {plan.data.created} to create, {plan.data.present}{' '}
                    already present, {plan.data.kept} kept, {plan.data.weakens} weaker
                    {plan.data.weakens > 0
                      ? plan.data.allowWeakerPolicies
                        ? ' (included)'
                        : ' (left out)'
                      : ''}
                    , {plan.data.conflicts} conflicts.
                  </p>
                </div>
                {plan.data.items.length === 0 ? (
                  <p className="m-0 border-t px-4 py-5 text-muted-foreground">
                    This version is empty: there is nothing to apply.
                  </p>
                ) : (
                  <div className="border-t">
                    <Table aria-labelledby="plan-h">
                      <TableHeader>
                        <TableRow>
                          <TableHead className="pl-4">Item</TableHead>
                          <TableHead>Key</TableHead>
                          <TableHead>Plan</TableHead>
                          <TableHead className="pr-4">Details</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {plan.data.items.map((i) => (
                          <TableRow key={`${i.kind}:${i.key}`}>
                            <TableCell className="pl-4 font-medium">{KIND[i.kind]}</TableCell>
                            <TableCell>
                              <Mono>{i.key}</Mono>
                            </TableCell>
                            <TableCell
                              className={`max-w-96 whitespace-normal ${
                                i.action === 'conflict'
                                  ? 'font-medium text-destructive'
                                  : i.action === 'weakens'
                                    ? 'font-medium text-warning'
                                    : ''
                              }`}
                            >
                              {ACTION[i.action]}
                            </TableCell>
                            <TableCell className="max-w-80 pr-4 whitespace-normal">
                              {i.detail ?? '—'}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                )}
                {/* Applying the previewed plan is the decision this section exists for: inline. */}
                <div className="border-t px-4 py-4">
                  {plan.data.conflicts > 0 ? (
                    <p className="notice error">
                      Resolve the conflicts above (rename or remove what holds the name) before
                      applying.
                    </p>
                  ) : (
                    <>
                      {/* ADR-0154: the apply confirms exactly this preview; the policy choice
                          is made above, before previewing. */}
                      <p className="mt-0 mb-3 text-muted-foreground">
                        {plan.data.weakens > 0
                          ? plan.data.allowWeakerPolicies
                            ? `Applies exactly this plan, including ${plan.data.weakens} weaker ${plan.data.weakens === 1 ? 'policy' : 'policies'}; each weakening is recorded in the audit log.`
                            : `Applies exactly this plan. ${plan.data.weakens} weaker ${plan.data.weakens === 1 ? 'policy is' : 'policies are'} left out; to include ${plan.data.weakens === 1 ? 'it' : 'them'}, tick “Include weaker policies” and preview again.`
                          : 'Applies exactly this plan. If something it depends on changes first, nothing is applied and the refreshed plan is shown to confirm.'}
                      </p>
                      <ActionForm
                        id="apply"
                        action={applyBlueprintAction.bind(
                          null,
                          tenantId,
                          companyId,
                          chosen.id,
                          chosen.blueprintName,
                          chosen.number,
                        )}
                        idempotencyKey={randomUUID()}
                        submit="Apply this plan"
                        pending="Applying…"
                        fields={[
                          { kind: 'hidden', name: 'planDigest', value: plan.data.planDigest },
                          {
                            kind: 'hidden',
                            name: 'allowWeakerPolicies',
                            value: plan.data.allowWeakerPolicies ? 'true' : 'false',
                          },
                          {
                            kind: 'hidden',
                            name: 'previewed',
                            value: previewedOf(plan.data.items),
                          },
                        ]}
                      />
                    </>
                  )}
                </div>
              </div>
            )}
          </Section>
        )}
      </div>
    </>
  );
}
