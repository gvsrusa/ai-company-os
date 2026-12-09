import Link from 'next/link';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import {
  CHANNEL_CREDENTIAL_ROLES,
  ChannelAdapterOverview,
  ChannelAdapterProvider,
  Company,
  ProjectPage,
} from '@aicos/contracts';
import { when } from '@/components/chrome';
import { Mono, Section, StatusBadge } from '@/components/bits';
import { SectionTitle } from '@/components/catalog-bits';
import { ActionForm } from '@/components/action-form';
import { api } from '@/server/api';
import { must } from '@/server/data';
import { credentialCheckAction, saveAccountAction } from '../actions';
import { PairingSection } from './pairing';
import {
  OPERATION_LABEL,
  PROVIDER_LABEL,
  PROVIDER_NOTE,
  ROLE_LABEL,
  evidenceText,
  providerSummary,
  qualificationLabel,
} from '../model';

export const metadata: Metadata = { title: 'Channel provider' };
export const dynamic = 'force-dynamic';

const REF = '^(vault|env):[A-Za-z0-9_.\\-]{1,128}$';

/**
 * Cowork 21: one provider's account (credential references and identity), its credential check,
 * pairing requests and connected conversations (slice 21 follow-up), and one qualification record
 * per operation. A stand-in check never qualifies anything, and no operation is enabled for live
 * use.
 */
export default async function ChannelAdapter({
  params,
}: {
  params: Promise<{ tenantId: string; companyId: string; provider: string }>;
}) {
  const { tenantId, companyId, provider } = await params;
  const parsed = ChannelAdapterProvider.safeParse(provider);
  if (!parsed.success) notFound();
  const p = parsed.data;
  const t = { tenantId };
  const c = encodeURIComponent(companyId);
  const [company, overview, projects] = await Promise.all([
    api(Company, `/v1/companies/${c}`, t).then(must),
    api(ChannelAdapterOverview, `/v1/companies/${c}/channels/${p}`, t),
    api(ProjectPage, `/v1/companies/${c}/projects?limit=100`, t),
  ]);
  const head = (
    <SectionTitle
      tenantId={tenantId}
      companyId={companyId}
      companyName={company.name}
      title={PROVIDER_LABEL[p]}
      lede={PROVIDER_NOTE[p]}
      readOnly={
        overview.ok && !overview.data.viewer.canConfigure && p !== 'wechat'
          ? 'Read-only: setting up a provider needs an owner or admin role.'
          : undefined
      }
    />
  );
  if (!overview.ok)
    return (
      <>
        {head}
        <div className="notice grid gap-1" role="alert">
          <p className="m-0">This provider could not be loaded: {overview.problem.detail}</p>
          <p className="m-0">Nothing was changed. Reload the page to try again.</p>
        </div>
      </>
    );
  const o = overview.data;
  const a = o.account;
  const summary = providerSummary(o);
  const roles = CHANNEL_CREDENTIAL_ROLES[p];
  return (
    <>
      {head}
      <p className="m-0 py-1">
        <StatusBadge status={summary.status} text={summary.text} />
      </p>

      <Section
        id="account"
        title="Account"
        action={
          o.viewer.canConfigure && a ? (
            <ActionForm
              id="adapter-check"
              action={credentialCheckAction.bind(null, tenantId, companyId, p)}
              fields={[]}
              submit="Run credential check"
              pending="Checking…"
              secondary
              compact
            />
          ) : undefined
        }
      >
        {p === 'wechat' ? (
          <p className="m-0 py-2 text-sm">
            Personal WeChat has no permitted integration, so it cannot be set up. WeCom is a
            separate provider; connecting WeCom connects no WeChat account.
          </p>
        ) : (
          <>
            <p className="text-muted-foreground m-0 py-1 text-sm">
              {o.adapter.standInAvailable
                ? 'This deployment uses a local test stand-in; nothing reaches the provider.'
                : 'This deployment has no qualified adapter, so nothing is sent to the provider.'}
            </p>
            {a ? (
              <dl className="grid gap-x-4 gap-y-1 py-2 text-sm sm:grid-cols-[max-content_1fr]">
                <dt className="text-muted-foreground">Status</dt>
                <dd className="m-0">
                  <StatusBadge
                    status={a.status === 'verified' ? 'verified' : 'pending'}
                    text={a.status === 'verified' ? 'Verified' : 'Not verified'}
                  />
                </dd>
                <dt className="text-muted-foreground">Provider account</dt>
                <dd className="m-0 break-all">
                  {a.externalAccountId ? (
                    <>
                      <Mono>{a.externalAccountId}</Mono>
                      {a.displayName ? ` (${a.displayName})` : ''}
                    </>
                  ) : (
                    'Not read yet'
                  )}
                </dd>
                <dt className="text-muted-foreground">Updated</dt>
                <dd className="m-0">{when(a.updatedAt)}</dd>
                {a.ingressPath && (
                  <>
                    <dt className="text-muted-foreground">Callback path</dt>
                    <dd className="m-0 break-all">
                      <Mono>{a.ingressPath}</Mono>
                    </dd>
                  </>
                )}
                {a.credentials &&
                  roles.map((r) => (
                    <div key={r} className="contents">
                      <dt className="text-muted-foreground">{ROLE_LABEL[r]}</dt>
                      <dd className="m-0 break-all">
                        <Mono>{a.credentials?.[r] ?? 'Not set'}</Mono>
                      </dd>
                    </div>
                  ))}
              </dl>
            ) : (
              <p className="m-0 py-2 text-sm">
                {company.name} has no {PROVIDER_LABEL[p]} account yet.
                {o.viewer.canConfigure ? '' : ' An owner or admin sets it up first.'}
              </p>
            )}
            {o.viewer.canConfigure && (
              <ActionForm
                id="adapter-account"
                action={saveAccountAction.bind(null, tenantId, companyId, p)}
                submit={a ? 'Save references' : 'Create account'}
                pending="Saving…"
                fields={[
                  ...roles.map((r) => ({
                    kind: 'text' as const,
                    name: r,
                    label: ROLE_LABEL[r],
                    help: 'A secret-store reference such as vault:NAME or env:NAME, never the value.',
                    required: true,
                    pattern: REF,
                    maxLength: 134,
                    defaultValue: a?.credentials?.[r] ?? '',
                  })),
                  { kind: 'hidden', name: 'expectedVersion', value: String(a?.version ?? 0) },
                ]}
              />
            )}
          </>
        )}
      </Section>

      {p !== 'wechat' && (
        <PairingSection
          ids={{ tenantId, companyId, provider: p }}
          o={o}
          projects={(projects.ok ? projects.data.items : [])
            .filter((x) => x.status !== 'archived')
            .map((x) => ({ value: x.id, label: x.name }))}
        />
      )}

      <Section id="qualification" title="Qualification" count={o.qualification.length}>
        <p className="text-muted-foreground m-0 py-1 text-sm">
          Each operation is qualified separately with a real {PROVIDER_LABEL[p]} account. A stand-in
          suite run never qualifies an operation, and none is enabled for live use yet.
        </p>
        <div
          className="overflow-x-auto focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
          tabIndex={0}
          role="region"
          aria-label="Qualification records"
        >
          <table className="w-full text-sm">
            <caption className="sr-only">Qualification records</caption>
            <thead>
              <tr>
                <th scope="col" className="py-1 pr-3 text-left font-semibold">
                  Operation
                </th>
                <th scope="col" className="py-1 pr-3 text-left font-semibold">
                  Result
                </th>
                <th scope="col" className="py-1 pr-3 text-left font-semibold">
                  Why
                </th>
                <th scope="col" className="py-1 text-left font-semibold">
                  Evidence
                </th>
              </tr>
            </thead>
            <tbody>
              {o.qualification.map((q) => {
                const l = qualificationLabel(q);
                const e = evidenceText(q);
                return (
                  <tr key={q.operation} className="border-t align-top">
                    <th scope="row" className="py-1.5 pr-3 text-left font-normal">
                      {OPERATION_LABEL[q.operation]}
                    </th>
                    <td className="py-1.5 pr-3">
                      <StatusBadge status={l.status} text={l.text} />
                    </td>
                    <td className="text-muted-foreground py-1.5 pr-3">{l.detail}</td>
                    <td className="text-muted-foreground min-w-[16rem] py-1.5">
                      {e ? (
                        <ul className="m-0 grid list-none gap-0.5 p-0">
                          <li>{e.live}</li>
                          <li>{e.standIn}</li>
                          {e.invalidates && <li>{e.invalidates}</li>}
                        </ul>
                      ) : (
                        'None recorded'
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="text-muted-foreground m-0 py-1 text-[13px]">
          Adapter build <Mono>{o.adapter.build}</Mono>
        </p>
      </Section>

      <p className="text-sm">
        <Link href={`/t/${tenantId}/c/${companyId}/integrations/channels/adapters`}>
          All channel providers
        </Link>
      </p>
    </>
  );
}
