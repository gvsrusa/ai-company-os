import Link from 'next/link';

/**
 * Title of a company section page: the section is the h1 and the company is its breadcrumb
 * (the sidebar marks the same section as the current page).
 */
export function SectionTitle({
  tenantId,
  companyId,
  companyName,
  title,
}: {
  tenantId: string;
  companyId: string;
  companyName: string;
  title: string;
}) {
  return (
    <div className="page-intro">
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}/c/${companyId}`}>{companyName}</Link>
      </nav>
      <h1>{title}</h1>
    </div>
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
