import Link from 'next/link';
import type { Metadata } from 'next';
import { ChannelAdapterOverview, ChannelAdapterProvider, Company } from '@aicos/contracts';
import { StatusBadge, Section } from '@/components/bits';
import { SectionTitle } from '@/components/catalog-bits';
import { api } from '@/server/api';
import { must } from '@/server/data';
import { PROVIDER_LABEL, PROVIDER_NOTE, providerSummary } from './model';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Channel providers' };
export const dynamic = 'force-dynamic';

/**
 * Cowork 21: the six further channel providers. Each is qualified on its own, per operation,
 * with a real account; none is qualified yet, so none is available to members.
 */
export default async function ChannelAdapters({
  params,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
}) {
  const { tenantId, companyId } = await params;
  const t = { tenantId };
  const c = encodeURIComponent(companyId);
  const here = `/t/${tenantId}/c/${companyId}/integrations/channels/adapters`;
  const [company, ...overviews] = await Promise.all([
    api(Company, `/v1/companies/${c}`, t).then(must),
    ...ChannelAdapterProvider.options.map((p) =>
      api(ChannelAdapterOverview, `/v1/companies/${c}/channels/${p}`, t),
    ),
  ]);
  return (
    <>
      <SectionTitle
        tenantId={tenantId}
        companyId={companyId}
        companyName={company.name}
        title="Channel providers"
        lede="Each provider is qualified on its own with a real test account before people can bind to it. Telegram has its own page."
      />
      <Section id="providers" title="Providers" count={ChannelAdapterProvider.options.length}>
        <ul className="grid">
          {overviews.map((o, i) => {
            const p = ChannelAdapterProvider.options[i] ?? 'wechat';
            const summary = o.ok ? providerSummary(o.data) : null;
            return (
              <li
                key={p}
                className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b py-2 last:border-b-0"
              >
                <Link href={`${here}/${p}`} className="font-medium">
                  {PROVIDER_LABEL[p]}
                </Link>
                <span className="text-muted-foreground text-[13px]">{PROVIDER_NOTE[p]}</span>
                <span className="ml-auto">
                  {summary ? (
                    <StatusBadge status={summary.status} text={summary.text} />
                  ) : (
                    <span className="text-[13px]" role="alert">
                      Could not be loaded
                      {o.ok ? '' : `: ${o.problem.detail}`}
                    </span>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      </Section>
      <p className="text-muted-foreground text-sm">
        <Link href={`/t/${tenantId}/c/${companyId}/integrations/channels`}>Telegram channel</Link>
      </p>
    </>
  );
}
