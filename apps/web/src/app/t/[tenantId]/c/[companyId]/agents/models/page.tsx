import Link from 'next/link';
import type { Metadata } from 'next';
import type { z } from 'zod';
import { Ban, Check, Lock } from 'lucide-react';
import {
  AgentList,
  Company,
  ExecutionPolicy,
  ModelCapabilityList,
  ModelEndpointList,
  ModelKeyGroupList,
  ModelRouteVerificationList,
  WorkerPoolList,
} from '@aicos/contracts';
import { Mono, PageHead, Section, Strip } from '@/components/bits';
import { usd, when } from '@/components/chrome';
import { FocusOnHash } from '@/components/keep-in-view';
import { ListPane, type PaneGroup } from '@/components/list-pane';
import { FormOverlay } from '@/components/overlay';
import { ActionForm } from '@/components/action-form';
import { api } from '@/server/api';
import { canManageCompanies, loadTenant, must } from '@/server/data';
import {
  disableImpact,
  lastVerified,
  OUTCOME_WORD,
  policyLabel,
  price,
  provider,
  routes as routeLists,
  routeUse,
  type Price,
  type Provider,
} from './model';
import { disableRouteAction } from './actions';
import { RouteOrder } from './route-order';
import { Outcome, VerifyRoute } from './verify-route';
import { AddEndpoint, EditEndpoint } from './endpoint-forms';
import { QualificationSection } from './qualification-section';
import { summary } from './qualification';
import { KeyGroupSection } from './key-group-section';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Models and providers' };
export const dynamic = 'force-dynamic';

const priceText = (p: Price) =>
  p.kind === 'configured'
    ? `${usd(p.prompt)} prompt, ${usd(p.completion)} completion per 1k tokens (configured)`
    : p.kind === 'zero'
      ? p.local
        ? 'No monetary cost (local model)'
        : 'Zero (configured on the endpoint)'
      : `Unknown. ${p.why}`;

function providerText(p: Provider) {
  if (p.kind === 'ollama') return `Ollama on this deployment, model ${p.model}`;
  if (p.kind === 'endpoint')
    return p.endpoint
      ? `OpenAI-compatible endpoint ${p.alias}, model ${p.model}`
      : `OpenAI-compatible endpoint ${p.alias} (not configured), model ${p.model}`;
  return `${p.provider} (no metadata check exists)`;
}

function Allowed({ allowed }: { allowed: boolean }) {
  return allowed ? (
    <span className="inline-flex items-center gap-1 text-[13px] font-medium text-success">
      <Check aria-hidden="true" className="size-3.5" />
      Allowed
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 text-[13px] font-medium text-destructive">
      <Ban aria-hidden="true" className="size-3.5" />
      Not allowed
    </span>
  );
}

/**
 * Cowork 07a: Models and providers. Each model route an employee may use, where it runs, what it
 * costs, why a fallback is denied, the endpoint and credential reference behind it and the last
 * check that still matches the current revisions. Owners and admins add or edit endpoints,
 * reorder an employee's routes, verify a route and disable it through a version-checked policy
 * change; others read. A configured endpoint by itself is not shown as healthy or capable.
 */
export default async function ModelsPage({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
  searchParams: Promise<{ route?: string }>;
}) {
  const { tenantId, companyId } = await params;
  const asked = (await searchParams).route;
  const T = { tenantId };
  const c = encodeURIComponent(companyId);
  const [
    tenant,
    company,
    agentList,
    policy,
    endpointList,
    pools,
    receiptRead,
    capabilityRead,
    keyGroupRead,
  ] = await Promise.all([
    loadTenant(tenantId),
    api(Company, `/v1/companies/${c}`, T).then(must),
    api(AgentList, `/v1/companies/${c}/agents`, T).then(must),
    api(ExecutionPolicy, `/v1/companies/${c}/execution-policy`, T).then(must),
    api(ModelEndpointList, `/v1/companies/${c}/model-endpoints`, T).then(must),
    api(WorkerPoolList, `/v1/companies/${c}/worker-pools`, T).then((r) =>
      r.ok ? r.data.items : null,
    ),
    api(ModelRouteVerificationList, `/v1/companies/${c}/model-route-verifications`, T).then((r) =>
      r.ok
        ? ({ kind: 'ok', items: r.data.items } as const)
        : ({ kind: r.status === 403 ? 'hidden' : 'error' } as const),
    ),
    // Cowork 08 (ADR-0225): capability declarations and per-operation qualification.
    api(ModelCapabilityList, `/v1/companies/${c}/model-capabilities`, T).then((r) =>
      r.ok ? r.data : null,
    ),
    // Cowork 08b (ADR-0225 addendum): provider key groups, discovery and key health.
    api(ModelKeyGroupList, `/v1/companies/${c}/model-key-groups`, T).then((r) =>
      r.ok ? r.data : null,
    ),
  ]);
  const capability = (route: string) => capabilityRead?.items.find((i) => i.route === route);
  const manage = canManageCompanies(tenant.role);
  const agents = agentList.items.filter((a) => a.status !== 'retired');
  const endpoints = endpointList.items;
  const receipts = receiptRead.kind === 'ok' ? receiptRead.items : [];
  const base = `/t/${tenantId}/c/${companyId}`;
  const here = `${base}/agents/models`;
  const href = (route?: string) =>
    route ? `${here}?route=${encodeURIComponent(route)}#route` : here;
  const lists = routeLists(policy, agents);
  const all = [...lists.allowed, ...lists.denied];
  const selected = asked !== undefined ? all.find((r) => r === asked) : undefined;
  const pool = (id: string) => pools?.find((p) => p.id === id)?.name ?? 'a private worker pool';
  const location = (a: z.infer<typeof AgentList>['items'][number]) =>
    a.workerPoolId ? `Private worker pool ${pool(a.workerPoolId)}` : 'Platform worker';
  const users = (route: string) => agents.filter((a) => a.modelRoutes.includes(route));
  const readOnly = manage
    ? undefined
    : 'Read-only: owners and admins manage endpoints, routes and the policy.';

  const crumbs = (
    <nav aria-label="Breadcrumb" className="crumbs">
      <Link href={base}>{company.name}</Link> › <Link href={`${base}/agents`}>AI employees</Link> ›{' '}
      {selected ? (
        <>
          <Link href={here}>Models</Link> › <span aria-current="page">{selected}</span>
        </>
      ) : (
        <span aria-current="page">Models</span>
      )}
    </nav>
  );
  const receiptNotice =
    receiptRead.kind === 'hidden' ? (
      <p className="notice" role="note">
        Verification results are audit records: owners, admins and auditors can see them.
      </p>
    ) : receiptRead.kind === 'error' ? (
      <p className="notice error" role="alert">
        Verification results could not be read, so no route is shown as verified.{' '}
        <Link href={selected ? href(selected) : here}>Try again</Link>
      </p>
    ) : null;
  const lede = (
    <>
      Routes {company.name}’s AI employees may use, the endpoint behind each and what a run is
      charged. Allowed by {policyLabel(policy)},{' '}
      {policy.routing === 'ordered'
        ? 'tried in each employee’s order'
        : 'ranked by observed results'}
      .
    </>
  );
  const routeLine = (route: string) => {
    const n = users(route).length;
    return `${priceText(price(provider(route, endpoints)))}; ${n === 0 ? 'no employee uses it' : `${n} employee${n === 1 ? '' : 's'}`}; ${capabilityRead ? summary(capability(route)) : 'capabilities not shown'}`;
  };

  if (!selected)
    return (
      <>
        {crumbs}
        <PageHead
          title="Models and providers"
          lede={lede}
          readOnly={readOnly}
          actions={
            manage ? (
              <>
                <AddEndpoint tenantId={tenantId} companyId={companyId} />
                <Link href={`${base}/agents?tab=policy`} className="self-center">
                  Change execution policy
                </Link>
              </>
            ) : undefined
          }
        />
        {asked !== undefined && (
          <p className="notice" role="status">
            No employee uses that route and the policy does not allow it.
          </p>
        )}
        {receiptNotice}
        <section aria-labelledby="routes-h">
          <h2 id="routes-h" className="sr-only">
            Model routes
          </h2>
          <div className="inbox">
            {(
              [
                [`Allowed by ${policyLabel(policy)}`, lists.allowed],
                ['Not allowed', lists.denied],
              ] as const
            ).map(([name, items]) =>
              items.length === 0 ? null : (
                <div key={name} className="list-group">
                  <p className="list-group-head">
                    {name} <span className="tabular-nums">{items.length}</span>
                  </p>
                  <ul>
                    {items.map((r) => (
                      <li key={r} className="inbox-row">
                        <div className="min-w-0">
                          <Link
                            className="inbox-title font-mono text-[13px] break-all"
                            href={href(r)}
                          >
                            {r}
                          </Link>
                          <span className="block text-[13px] break-words text-muted-foreground">
                            {routeLine(r)}
                          </span>
                        </div>
                        <Allowed allowed={policy.allowedModelRoutes.includes(r)} />
                      </li>
                    ))}
                  </ul>
                </div>
              ),
            )}
          </div>
        </section>
        {capabilityRead && capabilityRead.trackedFamilies.length > 0 && (
          <p className="notice" role="note">
            Not yet qualified, tracked separately (no adapter in this build):{' '}
            {capabilityRead.trackedFamilies.map((f) => f.label).join('; ')}.
          </p>
        )}
        <Section id="endpoints-h" title="Endpoints" count={endpoints.length}>
          {endpoints.length === 0 ? (
            <p className="m-0 py-3 text-muted-foreground">
              No endpoints. Employees can use Ollama on this deployment; add an OpenAI-compatible
              endpoint to route to another server.
            </p>
          ) : (
            <ul className="m-0 list-none p-0">
              {endpoints.map((e) => (
                <li
                  key={e.id}
                  className="grid gap-1 border-b py-2.5 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start"
                >
                  <div className="min-w-0 text-[13px]">
                    <Mono>{e.alias}</Mono>{' '}
                    <span className="text-muted-foreground">version {e.version}</span>
                    <span className="block font-mono text-[12.5px] break-all">{e.baseUrl}</span>
                    <span className="block text-muted-foreground">
                      Credential: {e.credentialRef ? <Mono>{e.credentialRef}</Mono> : 'none'};{' '}
                      {usd(e.pricePer1kPromptMicros)} / {usd(e.pricePer1kCompletionMicros)} per 1k
                      tokens; completions{' '}
                      {e.storeCompletions ? 'stored by the provider' : 'not stored'}
                    </span>
                  </div>
                  {manage && (
                    <EditEndpoint tenantId={tenantId} companyId={companyId} endpoint={e} />
                  )}
                </li>
              ))}
            </ul>
          )}
        </Section>
        <KeyGroupSection
          tenantId={tenantId}
          companyId={companyId}
          items={keyGroupRead?.items ?? null}
          policyVersion={keyGroupRead?.policyVersion ?? policy.version}
          manage={manage}
          routeHref={href}
        />
      </>
    );

  const route = selected;
  const p = provider(route, endpoints);
  const allowed = policy.allowedModelRoutes.includes(route);
  const routeUsers = users(route);
  const endpoint = p.kind === 'endpoint' ? p.endpoint : null;
  const impact = disableImpact(route, agents, policy);
  const groups: PaneGroup[] = [
    {
      name: `Allowed by ${policyLabel(policy)}`,
      items: lists.allowed.map((r) => ({ id: r, href: href(r), title: r, right: 'Allowed' })),
    },
    {
      name: 'Not allowed',
      items: lists.denied.map((r) => ({ id: r, href: href(r), title: r, right: 'Denied' })),
    },
  ];
  const verifiedFacts = routeUsers.map((a) => ({ a, v: lastVerified(receipts, a.id, route) }));
  const current = verifiedFacts.filter((x) => x.v.kind === 'current');

  return (
    <>
      {crumbs}
      <div className="pane-split">
        <div className="pane-record">
          <FocusOnHash key={route} id="route" />
          <div id="route" role="region" aria-label={`Model route ${route}`}>
            <PageHead
              title={route}
              meta={
                <>
                  <Allowed allowed={allowed} />
                  <span>{providerText(p)}</span>
                </>
              }
              readOnly={readOnly}
              actions={
                manage && allowed ? (
                  <FormOverlay
                    kind="dialog"
                    variant="outline"
                    trigger="Disable…"
                    title={`Disable ${route}?`}
                    description={`Removes it from the execution policy (now ${policyLabel(policy)}). Finished runs and their records are unchanged.`}
                  >
                    {impact.length === 0 ? (
                      <p className="mt-0">No active employee uses this route.</p>
                    ) : (
                      <ul className="mt-0 pl-5">
                        {impact.map((i) => (
                          <li key={i.agent.id}>
                            {i.agent.name}:{' '}
                            {i.strands
                              ? 'has no other allowed route it can reach, so it will not be able to run.'
                              : 'keeps another allowed route.'}
                          </li>
                        ))}
                      </ul>
                    )}
                    <ActionForm
                      id={`disable-${route}`}
                      action={disableRouteAction.bind(
                        null,
                        tenantId,
                        companyId,
                        route,
                        policy.version,
                      )}
                      submit="Disable route"
                      pending="Disabling…"
                      destructive
                      fields={[]}
                    />
                  </FormOverlay>
                ) : undefined
              }
            />
            {receiptNotice}
            <Strip
              label="Route facts"
              bays={[
                { label: 'Route', value: route, mono: true },
                {
                  label: 'Policy',
                  value: allowed
                    ? `Allowed by ${policyLabel(policy)}`
                    : `Not allowed by ${policyLabel(policy)}: every employee skips it, whether or not it is reachable.`,
                },
                {
                  label: 'Runs on',
                  value:
                    routeUsers.length === 0
                      ? 'No employee uses it'
                      : [...new Set(routeUsers.map(location))].join('; '),
                },
                { label: 'Price', value: priceText(price(p)) },
                {
                  label: 'Endpoint',
                  value: endpoint ? (
                    <>
                      <Mono>{endpoint.alias}</Mono>, version {endpoint.version}:{' '}
                      <span className="font-mono text-[12.5px] break-all">{endpoint.baseUrl}</span>
                    </>
                  ) : p.kind === 'ollama' ? (
                    'This deployment’s Ollama server'
                  ) : (
                    'None configured'
                  ),
                },
                {
                  label: 'Credential',
                  value: endpoint?.credentialRef ? <Mono>{endpoint.credentialRef}</Mono> : 'None',
                },
                {
                  label: 'Last verified',
                  value:
                    receiptRead.kind !== 'ok'
                      ? 'Not shown'
                      : current.length === 0
                        ? 'Not verified for the current configuration'
                        : current
                            .flatMap((x) =>
                              x.v.kind === 'current'
                                ? [
                                    `${x.a.name}: ${OUTCOME_WORD[x.v.receipt.outcome.status]}, ${when(x.v.receipt.checkedAt)}`,
                                  ]
                                : [],
                            )
                            .join('; '),
                },
              ]}
            />
            {!allowed && manage && (
              <p className="notice" role="note">
                To let employees use this route, allow it in the{' '}
                <Link href={`${base}/agents?tab=policy`}>execution policy</Link>.
              </p>
            )}
            {endpoint && manage && (
              <div className="mt-3">
                <EditEndpoint tenantId={tenantId} companyId={companyId} endpoint={endpoint} />
              </div>
            )}
          </div>

          <QualificationSection
            tenantId={tenantId}
            companyId={companyId}
            capability={capability(route)}
            manage={manage}
            state={capabilityRead ? 'ok' : 'error'}
          />

          <Section id="users-h" title="Employees using this route" count={routeUsers.length}>
            {routeUsers.length === 0 ? (
              <p className="m-0 py-3 text-muted-foreground">
                No employee has this route. Add it to an employee on the AI employees page.
              </p>
            ) : (
              <ul className="m-0 list-none p-0">
                {routeUsers.map((a) => {
                  const use = routeUse(a, route, policy);
                  if (!use) return null;
                  const v = lastVerified(receipts, a.id, route);
                  return (
                    <li key={a.id} className="grid gap-3 border-b py-4 last:border-b-0">
                      <div className="grid gap-1">
                        <p className="m-0 font-medium">
                          {a.name}{' '}
                          <span className="font-normal text-muted-foreground">
                            {a.roleTitle}, version {a.version}
                            {a.status === 'paused' ? ', paused' : ''}
                          </span>
                        </p>
                        <p className="m-0 text-[13px]">
                          {use.allowed ? null : (
                            <Lock aria-hidden="true" className="mr-1 inline size-3.5" />
                          )}
                          {use.reason} Runs on: {location(a)}.
                        </p>
                        {receiptRead.kind === 'ok' && (
                          <div className="text-[13px]">
                            {v.kind === 'none' ? (
                              <span className="text-muted-foreground">Not verified yet.</span>
                            ) : v.kind === 'current' ? (
                              <Outcome r={v.receipt} />
                            ) : (
                              <span className="text-muted-foreground">
                                An earlier check ({OUTCOME_WORD[v.receipt.outcome.status]},{' '}
                                {when(v.receipt.checkedAt)}) no longer counts:{' '}
                                {v.receipt.staleReason}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                      {manage && (
                        <VerifyRoute
                          tenantId={tenantId}
                          companyId={companyId}
                          label={`Verify for ${a.name}`}
                          reviewed={{
                            agentId: a.id,
                            agentVersion: a.version,
                            route,
                            policyVersion: policy.version,
                            endpointVersion: endpoint?.version ?? null,
                          }}
                        />
                      )}
                      <div>
                        <h3 className="m-0 mb-1 text-[13px] font-semibold">
                          {a.name}’s route order{' '}
                          <span className="font-normal text-muted-foreground">
                            {policy.routing === 'ordered'
                              ? 'tried top to bottom'
                              : 'observed routing'}
                          </span>
                        </h3>
                        <RouteOrder
                          key={a.id}
                          tenantId={tenantId}
                          companyId={companyId}
                          agentId={a.id}
                          agentName={a.name}
                          version={a.version}
                          routes={a.modelRoutes}
                          allowed={policy.allowedModelRoutes}
                          ordered={policy.routing === 'ordered'}
                          canEdit={manage}
                        />
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </Section>
        </div>
        <ListPane
          label={`Model routes of ${company.name}`}
          title="Models"
          href={here}
          count={all.length}
          groups={groups}
          currentId={route}
        />
      </div>
    </>
  );
}
