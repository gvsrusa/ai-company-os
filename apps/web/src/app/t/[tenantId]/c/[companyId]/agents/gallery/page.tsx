import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import type { Metadata } from 'next';
import { unstable_rethrow } from 'next/navigation';
import { LayoutTemplate, Search } from 'lucide-react';
import {
  AgentList,
  BlueprintDetail,
  BlueprintList,
  BlueprintVersion,
  Company,
  RoleHirePreview,
  RoleQualificationList,
} from '@aicos/contracts';
import { Mono, PageHead, Section, Strip } from '@/components/bits';
import { shortDigest } from '@/components/catalog-bits';
import { FocusOnHash } from '@/components/keep-in-view';
import { ListPane, type PaneGroup } from '@/components/list-pane';
import { StatusWord } from '@/components/map/status-word';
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
import { canManageCompanies, loadTenant, must } from '@/server/data';
import { hireRoleAction } from './actions';
import {
  catalogCount,
  catalogFor,
  catalogGroups,
  catalogReason,
  catalogStatus,
  changes,
  filterRoles,
  galleryHref,
  policyDenials,
  previewStatus,
  readQuery,
  roleLine,
  toolLabel,
  type CatalogRole,
  type Preview,
  type RoleRow,
} from './model';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Role gallery' };

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Instructions longer than this open behind "Show all instructions". */
const LONG = 700;

/** A read that may fail without failing the page: null when the API could not be reached. */
async function maybe<T>(read: Promise<ApiResult<T>>): Promise<ApiResult<T> | null> {
  return read.catch((err: unknown) => {
    unstable_rethrow(err);
    return null;
  });
}

/**
 * Cowork 05 role gallery (ADR-0218, Panes ADR-0213). Role templates are the roles of captured
 * blueprint versions this organization can see; choosing one (`?v=&role=`) opens its record with
 * the destination preview: its rules and digest, how its relationships resolve here, the tools and
 * routes the execution policy permits, what blocks it, and what hiring changes (one employee;
 * nothing else). "Hire employee" sends the reviewed, signed basis. A custom role is created on AI
 * employees; Blueprints applies whole templates.
 */
export default async function RoleGallery({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { tenantId, companyId } = await params;
  const sp = await searchParams;
  const query = readQuery(sp);
  const hired = typeof sp.hired === 'string' && UUID.test(sp.hired) ? sp.hired : undefined;
  const T = { tenantId };
  const c = encodeURIComponent(companyId);
  const base = `/t/${tenantId}/c/${companyId}`;
  const [tenant, company, list, installed, qualifications] = await Promise.all([
    loadTenant(tenantId),
    api(Company, `/v1/companies/${c}`, T).then(must),
    maybe(api(BlueprintList, '/v1/blueprints', T)),
    maybe(api(AgentList, `/v1/companies/${c}/agents`, T)),
    maybe(api(RoleQualificationList, `/v1/companies/${c}/role-qualifications`, T)),
  ]);
  const manage = canManageCompanies(tenant.role);
  // Cowork 23f: the canonical role catalog, qualified per revision and installable here. A failed
  // read leaves availability unknown; nothing is shown as available.
  const catalog = qualifications?.ok ? qualifications.data : null;
  const count = catalogCount(catalog, company.name);
  const chosen = query.catalog ? catalog?.items.find((x) => x.id === query.catalog) : undefined;

  // Role templates: the roles of each blueprint's latest version, and of a chosen other revision.
  const blueprints = list?.ok ? list.data.items : [];
  const details = await Promise.all(
    blueprints.map((b) =>
      maybe(api(BlueprintDetail, `/v1/blueprints/${encodeURIComponent(b.id)}`, T)),
    ),
  );
  const versionIds = new Set<string>();
  for (const d of details) if (d?.ok && d.data.versions[0]) versionIds.add(d.data.versions[0].id);
  const chosenRevision =
    query.version &&
    details.some((d) => d?.ok && d.data.versions.some((v) => v.id === query.version))
      ? query.version
      : undefined;
  if (chosenRevision) versionIds.add(chosenRevision);
  const versions = new Map(
    await Promise.all(
      [...versionIds].map(
        async (id) =>
          [
            id,
            await maybe(
              api(BlueprintVersion, `/v1/blueprint-versions/${encodeURIComponent(id)}`, T),
            ),
          ] as const,
      ),
    ),
  );
  const unavailable = [
    ...blueprints.filter((_, i) => !details[i]?.ok).map((b) => b.name),
    ...details.flatMap((d) =>
      d?.ok && d.data.versions[0] && !versions.get(d.data.versions[0].id)?.ok
        ? [d.data.blueprint.name]
        : [],
    ),
  ];
  const rowsOf = (versionId: string): RoleRow[] => {
    const v = versions.get(versionId);
    const d = details.find((x) => x?.ok && x.data.versions.some((s) => s.id === versionId));
    if (!v?.ok || !d?.ok) return [];
    return v.data.content.agents.map((role) => ({
      blueprintId: d.data.blueprint.id,
      blueprintName: d.data.blueprint.name,
      versionId,
      versionNumber: v.data.number,
      role,
    }));
  };
  const latest = details.flatMap((d) =>
    d?.ok && d.data.versions[0] ? rowsOf(d.data.versions[0].id) : [],
  );
  const shown = filterRoles(latest, query.q, query.source);
  const selected = query.role
    ? (chosenRevision ? rowsOf(chosenRevision) : latest).find(
        (r) => r.role.key === query.role && (!query.version || r.versionId === query.version),
      )
    : undefined;
  const sourceDetail = selected
    ? details.find((d) => d?.ok && d.data.blueprint.id === selected.blueprintId)
    : undefined;
  const revisions = sourceDetail?.ok ? sourceDetail.data.versions : [];
  const preview = selected
    ? await maybe(
        api(
          RoleHirePreview,
          `/v1/companies/${c}/role-hire-preview?versionId=${encodeURIComponent(selected.versionId)}&roleKey=${encodeURIComponent(selected.role.key)}`,
          T,
        ),
      )
    : null;
  const keep = { q: query.q, source: query.source };
  const roleHref = (r: RoleRow) =>
    galleryHref(tenantId, companyId, { ...keep, version: r.versionId, role: r.role.key }, 'role');
  /** A template bound to a canonical role carries that role's state; others are unqualified. */
  const templateState = (r: RoleRow) => {
    const bound = catalogFor(catalog, r.versionId, r.role.key);
    return bound ? catalogStatus(bound).word : 'Not yet qualified';
  };

  const crumbs = (
    <nav aria-label="Breadcrumb" className="crumbs">
      <Link href={base}>{company.name}</Link> › <Link href={`${base}/agents`}>AI employees</Link> ›{' '}
      {selected ? (
        <>
          <Link href={galleryHref(tenantId, companyId, keep)}>Role gallery</Link> ›{' '}
          <span aria-current="page">{selected.role.name}</span>
        </>
      ) : chosen ? (
        <>
          <Link href={galleryHref(tenantId, companyId, keep)}>Role gallery</Link> ›{' '}
          <span aria-current="page">{chosen.name}</span>
        </>
      ) : (
        <span aria-current="page">Role gallery</span>
      )}
    </nav>
  );
  const lede = `Hire one role into ${company.name} from a blueprint template, or create a custom role. Hiring adds one employee; it starts no work and changes no budget, connector, approval rule or policy.`;
  const otherWays = (
    <>
      {manage && (
        <Link href={`${base}/agents`} className={buttonVariants({ variant: 'outline' })}>
          Create a custom role
        </Link>
      )}
      <Link href={`${base}/blueprints`} className={buttonVariants({ variant: 'ghost' })}>
        Open blueprints
      </Link>
      <Link href={`${base}/agents/installed`} className={buttonVariants({ variant: 'ghost' })}>
        Manage installed assistants
      </Link>
    </>
  );

  const search = (
    <form
      method="get"
      action={`${galleryHref(tenantId, companyId)}#roles-h`}
      aria-label="Search role templates"
      className="mb-5 flex flex-wrap items-end gap-3"
    >
      <div className="field min-w-56 flex-1 sm:max-w-80">
        <label htmlFor="gallery-q">Search roles</label>
        <input
          id="gallery-q"
          name="q"
          type="search"
          maxLength={200}
          defaultValue={query.q ?? ''}
          placeholder="Name, tool or source"
        />
      </div>
      {blueprints.length > 1 && (
        <div className="field min-w-44 flex-1 sm:max-w-64">
          <label htmlFor="gallery-source">Source</label>
          <select id="gallery-source" name="source" defaultValue={query.source ?? ''}>
            <option value="">Every blueprint</option>
            {blueprints.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        </div>
      )}
      <Button type="submit" variant="outline" size="lg">
        <Search aria-hidden="true" />
        Search
      </Button>
    </form>
  );

  const sourceNotices = (
    <>
      {(!list || !list.ok) && (
        <div className="notice error" role="alert">
          <strong>Templates unavailable.</strong> The blueprints of this organization could not be
          read, so no role template is shown.{' '}
          <Link href={galleryHref(tenantId, companyId, query)}>Try again</Link>
        </div>
      )}
      {unavailable.length > 0 && (
        <div className="notice error" role="alert">
          <strong>Some templates unavailable.</strong> The roles of {unavailable.join(', ')} could
          not be read. <Link href={galleryHref(tenantId, companyId, query)}>Try again</Link>
        </div>
      )}
    </>
  );

  const roleList = (
    <Section id="roles-h" title="Role templates" count={shown.length}>
      {list?.ok && latest.length === 0 && unavailable.length === 0 ? (
        <Empty className="py-12">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <LayoutTemplate aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>
              <h3 className="m-0 text-base font-medium">No role templates yet</h3>
            </EmptyTitle>
            <EmptyDescription>
              Role templates come from captured blueprints: capture a company that has the AI
              employees you want to reuse.
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>{otherWays}</EmptyContent>
        </Empty>
      ) : shown.length === 0 && latest.length > 0 ? (
        <div className="notice" role="status">
          No role matches{query.q ? ` “${query.q}”` : ''}
          {query.source ? ' in that blueprint' : ''}.{' '}
          <Link href={galleryHref(tenantId, companyId)}>Clear search</Link>
        </div>
      ) : (
        <div className="inbox">
          {[...new Set(shown.map((r) => r.blueprintName))].map((name) => {
            const group = shown.filter((r) => r.blueprintName === name);
            return (
              <div key={name} className="list-group">
                <p className="list-group-head">
                  {name}, revision {group[0]?.versionNumber}{' '}
                  <span className="tabular-nums">{group.length}</span>
                </p>
                <ul>
                  {group.map((r) => (
                    <li key={`${r.versionId}:${r.role.key}`} className="inbox-row">
                      <div className="min-w-0">
                        <Link className="inbox-title break-words" href={roleHref(r)}>
                          {r.role.name}
                        </Link>
                        <span className="block text-[13px] break-words text-muted-foreground">
                          {roleLine(r.role)}
                        </span>
                      </div>
                      <span className="inbox-age">{templateState(r)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
        </div>
      )}
      <p className="mt-4 text-[13px] text-muted-foreground">
        A template captured from your blueprints keeps its ordinary authority: a hired employee is
        checked by the work it is given. Only a canonical role’s tested revision counts toward
        availability.
      </p>
    </Section>
  );

  const catalogUrl = (r: CatalogRole) =>
    galleryHref(tenantId, companyId, { q: query.q, catalog: r.id }, 'catalog-role');
  const groupsOfCatalog = catalog ? catalogGroups(catalog, query.q) : [];
  const catalogSection = (
    <Section
      id="catalog-h"
      title="Canonical roles"
      {...(catalog ? { count: catalog.totals.roles } : {})}
    >
      {!catalog ? (
        <div className="notice error" role="alert">
          <strong>Availability unknown.</strong> Which canonical roles are qualified and installable
          in {company.name} could not be read
          {qualifications && !qualifications.ok ? `: ${qualifications.problem.detail}` : '.'} No
          role is shown as available.{' '}
          <Link href={galleryHref(tenantId, companyId, query)}>Try again</Link>
        </div>
      ) : (
        <>
          <p className="m-0 mb-3 px-4 text-[13px]">
            <strong className="tabular-nums">{count.text}.</strong> {count.detail}
          </p>
          {groupsOfCatalog.length === 0 ? (
            <div className="notice" role="status">
              No canonical role matches “{query.q}”.
            </div>
          ) : (
            <div className="inbox">
              {groupsOfCatalog.map((g) => (
                <div key={g.family} className="list-group">
                  <p className="list-group-head">
                    {g.family} <span className="tabular-nums">{g.roles.length}</span>
                  </p>
                  <ul>
                    {g.roles.map((r) => (
                      <li key={r.id} className="inbox-row">
                        <div className="min-w-0">
                          <Link className="inbox-title break-words" href={catalogUrl(r)}>
                            {r.name}
                          </Link>
                          <span className="block text-[13px] break-words text-muted-foreground">
                            {catalogReason(r) ?? r.workload.acceptedOutput}
                          </span>
                        </div>
                        <StatusWord status={catalogStatus(r)} />
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}
          <p className="mt-4 px-4 text-[13px] text-muted-foreground">
            Reconciled against {catalog.manifest.source.repository} at{' '}
            <Mono>{catalog.manifest.source.commit.slice(0, 7)}</Mono> (
            {catalog.manifest.source.count} roles; {catalog.manifest.baseline.product}{' '}
            {catalog.manifest.baseline.release}). A role counts as available only when its exact
            revision passed its workload and {company.name} can install it now.
          </p>
        </>
      )}
    </Section>
  );

  const employees =
    installed?.ok && installed.data.items.length > 0 ? (
      <Section
        id="installed-h"
        title={`Employees of ${company.name}`}
        count={installed.data.items.length}
      >
        <ul className="m-0 list-none p-0">
          {installed.data.items.map((a) => (
            <li key={a.id} className="inbox-row">
              <div className="min-w-0">
                <Link className="inbox-title break-words" href={`${base}/agents#agent-${a.id}`}>
                  {a.name}
                </Link>
                <span className="block text-[13px] text-muted-foreground">{a.roleTitle}</span>
              </div>
              <span className="inbox-age">{a.status}</span>
            </li>
          ))}
        </ul>
      </Section>
    ) : null;

  if (!selected && chosen) return catalogRecord(chosen);
  if (!selected)
    return (
      <>
        {crumbs}
        <PageHead
          title="Role gallery"
          lede={lede}
          meta={<span className="tabular-nums">{count.text}</span>}
          readOnly={manage ? undefined : 'Read-only: owners and admins hire.'}
          actions={otherWays}
        />
        {search}
        {sourceNotices}
        {query.role && (
          <p className="notice" role="status">
            That role was not found among the templates you can see.{' '}
            <Link href={galleryHref(tenantId, companyId, keep)}>Show every role</Link>
          </p>
        )}
        {query.catalog && catalog && (
          <p className="notice" role="status">
            That canonical role is not in the catalog.{' '}
            <Link href={galleryHref(tenantId, companyId, keep)}>Show every role</Link>
          </p>
        )}
        {catalogSection}
        {roleList}
        {employees}
      </>
    );

  /** One canonical role's record: its tested revision, workload, dependencies and blockers. */
  function catalogRecord(r: CatalogRole) {
    const t = r.destination.template;
    const templateHref =
      t && galleryHref(tenantId, companyId, { version: t.versionId, role: t.roleKey }, 'role');
    const paneGroups: PaneGroup[] = (catalog ? catalogGroups(catalog, query.q) : []).map((g) => ({
      name: g.family,
      items: g.roles.map((x) => ({ id: x.id, href: catalogUrl(x), title: x.name })),
    }));
    const e = r.qualification.evidence;
    return (
      <>
        {crumbs}
        <div className="pane-split">
          <div className="pane-record">
            <FocusOnHash key={r.id} id="catalog-role" />
            <div id="catalog-role" role="region" aria-label={`${r.name}, canonical role`}>
              <PageHead
                title={r.name}
                reading={`Canonical role ${r.id}`}
                meta={
                  <>
                    <StatusWord status={catalogStatus(r)} />
                    <span>{r.family}</span>
                  </>
                }
                readOnly={manage ? undefined : 'Read-only: owners and admins hire.'}
                actions={
                  <>
                    {templateHref && r.available && r.canHire && (
                      <Link href={templateHref} className={buttonVariants({ variant: 'default' })}>
                        Preview and hire…
                      </Link>
                    )}
                    {templateHref && !(r.available && r.canHire) && (
                      <Link href={templateHref} className={buttonVariants({ variant: 'outline' })}>
                        Open its template
                      </Link>
                    )}
                    {otherWays}
                  </>
                }
              />
            </div>
            {!r.available && (
              <div className="notice" role="status">
                <p className="m-0 font-medium">
                  {r.qualification.state === 'qualified'
                    ? `Qualified, but ${company.name} cannot install it now.`
                    : 'Not qualified: it is not offered as ready anywhere.'}
                </p>
                <ul className="m-0 mt-1 pl-5">
                  {[
                    ...(r.qualification.state === 'qualified' ? [] : r.qualification.blockers),
                    ...r.destination.blockers.filter((b) => b.code !== 'no_local_template'),
                  ].map((b, i) => (
                    <li key={`${b.code}:${i}`} className="break-words">
                      {b.detail}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <Strip
              label={`Revision facts of ${r.name}`}
              bays={[
                { label: 'Canonical id', value: r.id, mono: true },
                {
                  label: 'Tested revision',
                  value: r.revision ? shortDigest(r.revision) : 'None pinned',
                  mono: Boolean(r.revision),
                },
                {
                  label: 'Local template',
                  value: r.local ? r.local.roleKey : 'None pinned',
                  mono: Boolean(r.local),
                },
                { label: 'Upstream rules', value: shortDigest(r.upstream.ruleDigest), mono: true },
                {
                  label: 'Upstream skills',
                  value: r.upstream.skills.length ? r.upstream.skills.join(', ') : 'None',
                },
              ]}
            />
            <Section id="workload-h" title="Workload">
              <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 px-4 text-[13px]">
                <dt className="text-muted-foreground">Task</dt>
                <dd className="m-0 break-words">{r.workload.task}</dd>
                <dt className="text-muted-foreground">Passes when</dt>
                <dd className="m-0 break-words">{r.workload.criterion}</dd>
                <dt className="text-muted-foreground">Accepted output</dt>
                <dd className="m-0 break-words">{r.workload.acceptedOutput}</dd>
              </dl>
            </Section>
            <Section id="evidence-h" title="Evidence">
              {!e ? (
                <p className="m-0 px-4 text-[13px] text-muted-foreground">
                  No workload exercise is recorded for {r.revision ? 'this revision' : 'this role'}.
                </p>
              ) : (
                <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 px-4 text-[13px]">
                  <dt className="text-muted-foreground">Outcome</dt>
                  <dd className="m-0">
                    {e.outcome === 'passed' ? 'Passed' : 'Failed'} on {e.recordedAt}, recorded by{' '}
                    {e.owner}
                  </dd>
                  <dt className="text-muted-foreground">Environment</dt>
                  <dd className="m-0 break-words">{e.environment}</dd>
                  <dt className="text-muted-foreground">Independent check</dt>
                  <dd className="m-0 break-words">
                    {e.reader.name} {e.reader.version}:{' '}
                    {e.reader.outcome === 'notRequired' ? 'not required' : e.reader.outcome}
                    {e.reader.observed ? ` (${e.reader.observed})` : ''}
                  </dd>
                  {e.outputDigest && (
                    <>
                      <dt className="text-muted-foreground">Output</dt>
                      <dd className="m-0">
                        <Mono>{shortDigest(e.outputDigest)}</Mono>
                      </dd>
                    </>
                  )}
                  {e.references.taskId && (
                    <>
                      <dt className="text-muted-foreground">Task</dt>
                      <dd className="m-0">
                        <Link href={`/t/${tenantId}/task/${e.references.taskId}`}>
                          Open the task
                        </Link>
                      </dd>
                    </>
                  )}
                  {e.referencesWithheld && (
                    <>
                      <dt className="text-muted-foreground">Records</dt>
                      <dd className="m-0">Kept in the company where it ran; not shown here.</dd>
                    </>
                  )}
                </dl>
              )}
            </Section>
            <Section id="operations-h" title="Required operations" count={r.operations.length}>
              <ul className="m-0 list-none p-0">
                {r.operations.map((o) => (
                  <li key={o.id} className="inbox-row">
                    <div className="min-w-0">
                      <span className="inbox-title break-words">{o.label}</span>
                      <span className="block text-[13px] break-words text-muted-foreground">
                        {o.blocker ?? `Owner slice ${o.ownerSlice}`}
                      </span>
                    </div>
                    <span className="inbox-age">
                      {o.status === 'qualified' ? 'Qualified' : 'Not qualified'}
                    </span>
                  </li>
                ))}
              </ul>
            </Section>
            <Section id="destination-h" title={`In ${company.name}`}>
              <p className="m-0 px-4 text-[13px]">
                {r.destination.state === 'installed'
                  ? `Hired here from revision ${t?.versionNumber} of ${t?.blueprintName}.`
                  : r.destination.state === 'installable'
                    ? `Can be installed from revision ${t?.versionNumber} of ${t?.blueprintName}.${r.canHire ? ' The preview signs a fresh basis; a changed policy or revision needs a new preview.' : ' Owners and admins hire.'}`
                    : r.destination.blockers.map((b) => b.detail).join(' ')}
              </p>
            </Section>
            <Section id="invalidators-h" title="Invalidated by" count={r.invalidators.length}>
              <ul className="m-0 px-4 pl-9 text-[13px]">
                {r.invalidators.map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
            </Section>
          </div>
          <ListPane
            label="Canonical roles"
            title="Canonical roles"
            href={galleryHref(tenantId, companyId, keep)}
            {...(catalog ? { count: catalog.totals.roles } : {})}
            groups={paneGroups}
            currentId={r.id}
          />
        </div>
      </>
    );
  }

  // The chosen role's record, with the role list beside it from 1280 px.
  const r = selected.role;
  const groups: PaneGroup[] = [...new Set(shown.map((x) => x.blueprintName))].map((name) => ({
    name,
    items: shown
      .filter((x) => x.blueprintName === name)
      .map((x) => ({ id: `${x.versionId}:${x.role.key}`, href: roleHref(x), title: x.role.name })),
  }));
  const p: Preview | null = preview?.ok ? preview.data : null;
  const hiredHere = hired && p?.existingAgentId === hired;
  const omitted = p?.dependencies.filter((d) => d.state === 'omitted') ?? [];
  const fields: FieldSpec[] = p?.basis
    ? [
        { kind: 'hidden', name: 'versionId', value: p.versionId },
        { kind: 'hidden', name: 'roleKey', value: p.role.key },
        { kind: 'hidden', name: 'basis', value: JSON.stringify(p.basis) },
        ...omitted.map((d): FieldSpec => ({
          kind: 'checkbox',
          name: `omit-${d.kind}`,
          label: `Hire without ${d.kind === 'department' ? 'a department' : 'a manager'} (${d.sourceName} is not in ${company.name})`,
          help: d.detail,
        })),
      ]
    : [];

  return (
    <>
      {crumbs}
      <div className="pane-split">
        <div className="pane-record">
          <FocusOnHash key={`${selected.versionId}:${r.key}`} id="role" />
          <div id="role" role="region" aria-label={`${r.name}, role template`}>
            <PageHead
              title={r.name}
              reading={`${selected.blueprintName}, revision ${selected.versionNumber}`}
              meta={
                <>
                  {p && <StatusWord status={previewStatus(p)} />}
                  <span>{r.roleTitle}</span>
                  <span>
                    {catalogFor(catalog, selected.versionId, r.key)
                      ? `Canonical role: ${templateState(selected)}`
                      : 'Not yet qualified on a workload'}
                  </span>
                </>
              }
              readOnly={manage ? undefined : 'Read-only: owners and admins hire.'}
              actions={
                <>
                  {p?.disposition === 'ready' && p.canHire && p.basis && (
                    <FormOverlay
                      kind="sheet"
                      variant="default"
                      trigger="Hire role…"
                      title={`Hire ${r.name}`}
                      description={
                        <>
                          From <Mono>{r.key}</Mono> revision {p.versionNumber} into {company.name}.
                          Hiring starts no work.
                        </>
                      }
                    >
                      <dl className="mb-4 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-[13px]">
                        {changes(p, company.name).map((row) => (
                          <div key={row.label} className="contents">
                            <dt className="text-muted-foreground">{row.label}</dt>
                            <dd className="m-0">{row.value}</dd>
                          </div>
                        ))}
                      </dl>
                      {policyDenials(p).length > 0 && (
                        <div className="notice" role="note">
                          <p className="m-0 font-medium">Before it can run</p>
                          <ul className="m-0 mt-1 pl-5">
                            {policyDenials(p).map((d) => (
                              <li key={d}>{d}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                      <ActionForm
                        id="hire"
                        action={hireRoleAction.bind(null, tenantId, companyId)}
                        idempotencyKey={randomUUID()}
                        submit="Hire employee"
                        pending="Hiring…"
                        fields={fields}
                      />
                    </FormOverlay>
                  )}
                  {p?.existingAgentId && (
                    <Link
                      href={`${base}/cowork/team?agent=${encodeURIComponent(p.existingAgentId)}#employee`}
                      className={buttonVariants({ variant: 'outline' })}
                    >
                      Open the employee
                    </Link>
                  )}
                  {otherWays}
                </>
              }
            />
          </div>
          {search}
          {sourceNotices}
          {hired && (
            <div id="receipt" className={`notice ${hiredHere ? 'ok' : ''}`} role="status">
              {hiredHere ? (
                <>
                  <strong>
                    {sp.d === 'alreadyInstalled'
                      ? `${r.name} was already an employee of ${company.name}.`
                      : `Hired: ${r.name} is now an employee of ${company.name}.`}
                  </strong>{' '}
                  It has the template’s rules and revision {p?.versionNumber}; nothing else changed.{' '}
                  <Link href={`${base}/cowork/team?agent=${encodeURIComponent(hired)}#employee`}>
                    See it on the team
                  </Link>{' '}
                  or{' '}
                  <Link href={`${base}/cowork?planner=${encodeURIComponent(hired)}`}>
                    plan work with it
                  </Link>
                  .
                </>
              ) : (
                <>
                  The hire was recorded, but this preview no longer shows it.{' '}
                  <Link href={`${base}/agents#agent-${hired}`}>Open AI employees</Link>
                </>
              )}
            </div>
          )}
          {!preview ? (
            <div className="notice error" role="alert">
              <strong>Preview unavailable.</strong> What hiring {r.name} would do here could not be
              read. <Link href={roleHref(selected)}>Try again</Link>
            </div>
          ) : !preview.ok ? (
            <div className="notice error" role="alert">
              {preview.status === 404
                ? `This revision has no role ${r.key}, or it is no longer visible to you.`
                : preview.problem.detail}{' '}
              <Link href={galleryHref(tenantId, companyId, keep)}>Show every role</Link>
            </div>
          ) : (
            p && (
              <>
                {p.disposition === 'blocked' && (
                  <div className="notice error" role="alert">
                    <p className="m-0 font-medium">
                      This role cannot be hired into {company.name}.
                    </p>
                    <ul className="m-0 mt-1 pl-5">
                      {p.conflicts.map((x) => (
                        <li key={x.code}>
                          {x.detail}{' '}
                          <Link href={`${base}/agents#agent-${x.agentId}`}>Open that employee</Link>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {p.disposition === 'alreadyInstalled' && !hiredHere && (
                  <p className="notice" role="status">
                    {company.name} already has the employee hired from this role and revision;
                    hiring again changes nothing.
                  </p>
                )}
                {p.disposition === 'ready' && !p.canHire && (
                  <p className="notice" role="status">
                    You can inspect this role. Owners and admins hire it.
                  </p>
                )}
                <Strip
                  label={`Template facts of ${r.name}`}
                  bays={[
                    { label: 'Template key', value: r.key, mono: true },
                    {
                      label: 'Revision',
                      value: `${selected.versionNumber} of ${selected.blueprintName}`,
                    },
                    { label: 'Revision digest', value: shortDigest(p.sourceDigest), mono: true },
                    { label: 'Rules digest', value: shortDigest(p.instructionsDigest), mono: true },
                  ]}
                />
                {revisions.length > 1 && (
                  <form
                    method="get"
                    action={`${galleryHref(tenantId, companyId)}#role`}
                    aria-label="Choose a revision"
                    className="mt-4 flex flex-wrap items-end gap-3"
                  >
                    {query.q && <input type="hidden" name="q" value={query.q} />}
                    {query.source && <input type="hidden" name="source" value={query.source} />}
                    <input type="hidden" name="role" value={r.key} />
                    <div className="field min-w-44 flex-1 sm:max-w-64">
                      <label htmlFor="gallery-v">Template revision</label>
                      <select id="gallery-v" name="v" defaultValue={selected.versionId}>
                        {revisions.map((v) => (
                          <option key={v.id} value={v.id}>
                            Revision {v.number}
                          </option>
                        ))}
                      </select>
                    </div>
                    <Button type="submit" variant="outline" size="lg">
                      Preview revision
                    </Button>
                  </form>
                )}
                <Section id="rules-h" title="Rules">
                  {r.instructions.length > LONG ? (
                    <details className="px-4">
                      <summary className="cursor-pointer text-[13px]">
                        {r.instructions.slice(0, 240).trimEnd()}… Show all instructions
                      </summary>
                      <p className="mt-2 whitespace-pre-wrap break-words">{r.instructions}</p>
                    </details>
                  ) : (
                    <p className="m-0 px-4 whitespace-pre-wrap break-words">{r.instructions}</p>
                  )}
                </Section>
                <Section id="tools-h" title="Requested tools" count={p.tools.requested.length}>
                  {p.tools.requested.length === 0 ? (
                    <p className="m-0 px-4 text-[13px] text-muted-foreground">
                      This role requests no tools.
                    </p>
                  ) : (
                    <ul className="m-0 list-none p-0">
                      {p.tools.requested.map((t) => (
                        <li key={t} className="inbox-row">
                          <span className="min-w-0 break-words">{toolLabel(t)}</span>
                          <span className="inbox-age">
                            {p.tools.denied.includes(t) ? 'Not allowed here' : 'Allowed here'}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </Section>
                <Section id="routes-h" title="Model routes" count={p.routes.requested.length}>
                  <ul className="m-0 list-none p-0">
                    {p.routes.requested.map((route) => (
                      <li key={route} className="inbox-row">
                        <Mono>{route}</Mono>
                        <span className="inbox-age">
                          {p.routes.denied.includes(route) ? 'Not allowed here' : 'Allowed here'}
                        </span>
                      </li>
                    ))}
                  </ul>
                  <p className="m-0 mt-2 px-4 text-[13px] text-muted-foreground">
                    Checked against {company.name}’s{' '}
                    {p.policy.isDefault
                      ? 'default execution policy'
                      : `execution policy, version ${p.policy.version}`}{' '}
                    ({p.policy.routing} routing).{' '}
                    {!p.routeAllowed &&
                      'As things stand it cannot plan or run here; Cowork will say so when you pick it.'}
                  </p>
                </Section>
                <Section id="deps-h" title="Relationships" count={p.dependencies.length}>
                  {p.dependencies.length === 0 ? (
                    <p className="m-0 px-4 text-[13px] text-muted-foreground">
                      The template declares no department or manager for this role.
                    </p>
                  ) : (
                    <ul className="m-0 list-none p-0">
                      {p.dependencies.map((d) => (
                        <li key={d.kind} className="inbox-row">
                          <div className="min-w-0">
                            <span className="inbox-title">
                              {d.kind === 'department' ? 'Department' : 'Manager'}:{' '}
                              {d.target ? d.target.name : d.sourceName}
                            </span>
                            <span className="block text-[13px] break-words text-muted-foreground">
                              {d.detail}
                            </span>
                          </div>
                          <span className="inbox-age">
                            {d.state === 'resolved' ? 'Resolved' : 'Omitted, confirm to hire'}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </Section>
                <Section id="changes-h" title={`If you hire it into ${company.name}`}>
                  <Strip
                    label="What hiring changes"
                    bays={changes(p, company.name).map((row) => ({
                      label: row.label,
                      value: row.value,
                    }))}
                  />
                  <p className="m-0 mt-2 text-[13px] text-muted-foreground">
                    Format-1 templates declare built-in tools and model routes only; no skills or
                    sample outputs are claimed for this role.
                  </p>
                </Section>
              </>
            )
          )}
          {employees}
        </div>
        <ListPane
          label="Role templates"
          title="Role gallery"
          href={galleryHref(tenantId, companyId, keep)}
          count={shown.length}
          groups={groups}
          currentId={`${selected.versionId}:${r.key}`}
        />
      </div>
    </>
  );
}
