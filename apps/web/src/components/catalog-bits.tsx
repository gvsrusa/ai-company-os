import Link from 'next/link';

/** Company-level navigation between the record, the portfolio and catalog search. */
export function CompanyNav({
  tenantId,
  companyId,
  current,
}: {
  tenantId: string;
  companyId: string;
  current:
    | 'record'
    | 'portfolio'
    | 'catalog'
    | 'knowledge'
    | 'agents'
    | 'integrations'
    | 'requests'
    | 'design'
    | 'incidents'
    | 'workers'
    | 'secrets'
    | 'blueprints';
}) {
  const items = [
    ['record', `/t/${tenantId}/c/${companyId}`, 'Company'],
    ['portfolio', `/t/${tenantId}/c/${companyId}/portfolio`, 'Portfolio'],
    ['catalog', `/t/${tenantId}/c/${companyId}/catalog`, 'Find an API'],
    ['knowledge', `/t/${tenantId}/c/${companyId}/knowledge`, 'Knowledge'],
    ['agents', `/t/${tenantId}/c/${companyId}/agents`, 'AI employees'],
    ['integrations', `/t/${tenantId}/c/${companyId}/integrations`, 'Integrations'],
    ['requests', `/t/${tenantId}/c/${companyId}/requests`, 'Cross-team requests'],
    ['design', `/t/${tenantId}/c/${companyId}/design-systems`, 'Design systems'],
    ['incidents', `/t/${tenantId}/c/${companyId}/incidents`, 'Incidents'],
    ['workers', `/t/${tenantId}/c/${companyId}/worker-pools`, 'Worker pools'],
    ['secrets', `/t/${tenantId}/c/${companyId}/secrets`, 'Secrets'],
    ['blueprints', `/t/${tenantId}/c/${companyId}/blueprints`, 'Blueprints'],
  ] as const;
  return (
    <nav className="subnav" aria-label="Company sections">
      {items.map(([key, href, label]) => (
        <Link key={key} href={href} aria-current={current === key ? 'page' : undefined}>
          {label}
        </Link>
      ))}
    </nav>
  );
}

const VERIFICATION_TEXT: Record<string, string> = {
  unverified: 'Unverified: registered by hand, not yet checked against GitHub',
  verified: 'Verified against the source',
  stale: 'Stale: last check is out of date',
  unreachable: 'Unreachable: the source could not be read',
};

export function VerificationTag({ status }: { status: string }) {
  return <span className={`tag tag-${status}`}>{VERIFICATION_TEXT[status] ?? status}</span>;
}

const PROVENANCE_TEXT: Record<string, string> = {
  declared: 'Declared by a person',
  verified_contract: 'Verified by contract test',
  verified_code: 'Verified in code',
  observed_runtime: 'Observed at runtime',
  inferred_candidate: 'Candidate (inferred, unverified)',
};

export function ProvenanceTag({ provenance }: { provenance: string }) {
  return (
    <span
      className={`tag tag-${provenance === 'declared' || provenance === 'inferred_candidate' ? 'unverified' : 'verified'}`}
    >
      {PROVENANCE_TEXT[provenance] ?? provenance}
    </span>
  );
}

export const shortDigest = (d: string) => `${d.slice(0, 15)}…${d.slice(-6)}`;
