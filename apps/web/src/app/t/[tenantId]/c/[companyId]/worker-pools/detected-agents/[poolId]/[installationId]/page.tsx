import Link from 'next/link';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import {
  Company,
  InstallationAcpRegistrations,
  InstallationCliInventory,
  InstallationGateways,
  InstallationHarnessCertification,
} from '@aicos/contracts';
import { Mono, PageHead, Section, StatusBadge, Strip } from '@/components/bits';
import { when } from '@/components/chrome';
import { buttonVariants } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { api } from '@/server/api';
import { must } from '@/server/data';
import { STATE, availability, detectedHref, explain, shortSha } from '../../states';
import { CertificationSection } from '../../certification-section';
import { AcpSection } from '../../acp-section';
import { GatewaySection } from '../../gateways/section';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Detected agents' };

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Cowork 11 / ADR-0220: one installation's detected CLI agents (owners and admins). Each catalog
 * entry shows its state now (derived by the server on this read), the version and executable
 * digest it last reported, when that was received and when it expires, the last successful
 * observation kept across failed refreshes, expiry and revocation, certification and whether it
 * is eligible now. Detection is never certification, and never enables launch (ADR-0045).
 */
export default async function DetectedAgentsPage({
  params,
}: {
  params: Promise<{ tenantId: string; companyId: string; poolId: string; installationId: string }>;
}) {
  const { tenantId, companyId, poolId, installationId } = await params;
  if (!UUID.test(poolId) || !UUID.test(installationId)) notFound();
  const t = { tenantId };
  const installationPath = `/v1/worker-pools/${encodeURIComponent(poolId)}/installations/${encodeURIComponent(installationId)}`;
  const [company, read, certification, acp, gateways] = await Promise.all([
    api(Company, `/v1/companies/${encodeURIComponent(companyId)}`, t).then(must),
    api(InstallationCliInventory, `${installationPath}/cli-inventory`, t),
    // ADR-0229 (Cowork 12): the harness certification of this installation.
    api(InstallationHarnessCertification, `${installationPath}/harness-certification`, t),
    // ADR-0236 (Cowork 12b): custom ACP agents registered on this installation.
    api(InstallationAcpRegistrations, `${installationPath}/acp-registrations`, t),
    // ADR-0241 (Cowork 12c): remote OpenClaw gateway routes of this installation.
    api(InstallationGateways, `${installationPath}/gateways`, t),
  ]);
  if (!read.ok && read.status === 404) notFound();
  const base = `/t/${encodeURIComponent(tenantId)}/c/${encodeURIComponent(companyId)}`;
  const short = installationId.slice(0, 8);
  const crumbs = (
    <nav aria-label="Breadcrumb" className="crumbs">
      <Link href={base}>{company.name}</Link> ›{' '}
      <Link href={`${base}/worker-pools`}>Worker pools</Link> ›{' '}
      <Link href={`${base}/worker-pools#detected-agents-h`}>Detected agents</Link> ›{' '}
      <span aria-current="page">Installation {short}</span>
    </nav>
  );
  if (!read.ok)
    return (
      <>
        {crumbs}
        <PageHead title="Detected agents" />
        {read.status === 403 ? (
          <p className="notice" role="status">
            Read-only: detected agents are shown to owners and admins only.
          </p>
        ) : (
          <div className="notice error" role="alert">
            <p className="m-0">
              <strong>Inventory unavailable.</strong> What this installation detected could not be
              read, so nothing is shown as detected.{' '}
              <Link href={detectedHref(tenantId, companyId, poolId, installationId)}>
                Try again
              </Link>
            </p>
          </div>
        )}
      </>
    );
  const inv = read.data;
  const state = availability(inv);
  const report = inv.latestReport;
  const notice =
    inv.poolStatus === 'revoked' || inv.installationStatus === 'revoked' ? (
      <p className="notice error" role="status">
        {inv.poolStatus === 'revoked' ? 'The pool is revoked.' : 'This installation is revoked.'}{' '}
        What it reported is kept as history; nothing is detected or eligible now.
      </p>
    ) : !report ? (
      <p className="notice" role="status">
        This installation has not reported its CLI agents yet. A worker that supports CLI inventory
        reports about every ten minutes while it runs; an older worker never reports.
      </p>
    ) : !inv.online ? (
      <p className="notice error" role="status">
        <strong>Offline.</strong> The installation last sent a heartbeat{' '}
        {inv.lastSeenAt ? <span className="tabular-nums">{when(inv.lastSeenAt)}</span> : 'never'}.
        Its detected agents keep that observation and are not available now.
      </p>
    ) : !report.fresh ? (
      <p className="notice error" role="status">
        <strong>Stale.</strong> The latest report expired{' '}
        <span className="tabular-nums">{when(report.expiresAt)}</span>. Nothing is shown as detected
        until the installation reports again.
      </p>
    ) : null;
  return (
    <>
      {crumbs}
      <PageHead
        title="Detected agents"
        reading={`Installation ${short}`}
        meta={
          <span className="tabular-nums">
            <span className="text-muted-foreground">Checked</span> {when(inv.checkedAt)}
          </span>
        }
        lede="What the installation’s allowlisted probes found, as the platform judges it now. Detection only reports what is installed: an agent runs only when it is certified and eligible now, and detection alone never enables launch."
        actions={
          <Link
            href={detectedHref(tenantId, companyId, poolId, installationId)}
            className={buttonVariants({ variant: 'outline' })}
          >
            Check again
          </Link>
        }
      />
      <Strip
        label="Installation"
        bays={[
          { label: 'Inventory', value: <StatusBadge status={state.badge} text={state.text} /> },
          {
            label: 'Installation',
            value: <Mono>{installationId}</Mono>,
          },
          {
            label: 'Last heartbeat',
            value: inv.lastSeenAt ? when(inv.lastSeenAt) : 'Never',
          },
          {
            label: 'Latest report',
            value: report ? when(report.receivedAt) : 'Never',
          },
          {
            label: 'Expires',
            value: report ? when(report.expiresAt) : '—',
          },
        ]}
      />
      {notice}
      <Section id="backends-h" title="CLI agents" count={inv.backends.length}>
        <Table>
          <caption className="sr-only">
            Each supported CLI agent: state now, version, executable, certification and eligibility
          </caption>
          <TableHeader>
            <TableRow>
              <TableHead className="pl-4">Name</TableHead>
              <TableHead>State</TableHead>
              <TableHead>Version</TableHead>
              <TableHead className="max-lg:hidden">Executable</TableHead>
              <TableHead className="max-md:hidden">Certified</TableHead>
              <TableHead className="max-md:hidden">Eligible now</TableHead>
              <TableHead className="pr-4 max-lg:hidden">Last detected</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {inv.backends.map((b) => {
              const s = STATE[b.state];
              const sha = b.latest?.executableSha256 ?? b.lastDetected?.executableSha256;
              return (
                <TableRow key={b.probe} id={`backend-${b.probe}`}>
                  <TableHead scope="row" className="pl-4 font-medium text-foreground">
                    {b.name}
                  </TableHead>
                  <TableCell className="whitespace-normal">
                    <StatusBadge status={s.badge} text={s.text} />
                    <span className="block max-w-[36ch] text-[13px] text-muted-foreground">
                      {explain(b)}
                    </span>
                    <span className="block text-[13px] md:hidden">
                      {b.certified ? 'Certified' : 'Not certified'},{' '}
                      {b.eligibleNow ? 'eligible now' : 'not eligible now'}
                    </span>
                    {b.executableReplaced && (
                      <span className="block text-[13px]">
                        Executable replaced since the previous detection
                      </span>
                    )}
                  </TableCell>
                  <TableCell>
                    {b.latest?.version ? (
                      <Mono>{b.latest.version}</Mono>
                    ) : b.lastDetected ? (
                      <span className="text-muted-foreground">
                        <Mono>{b.lastDetected.version}</Mono> (last detected)
                      </span>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell className="max-lg:hidden">
                    {sha ? (
                      <span title={sha}>
                        <Mono>{shortSha(sha)}</Mono>
                      </span>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell className="max-md:hidden">
                    {b.certified ? 'Certified' : 'Not certified'}
                  </TableCell>
                  <TableCell className="max-md:hidden">
                    {b.eligibleNow ? 'Yes' : 'No'}
                    {!b.eligibleNow && b.compatibleRunner === null && (
                      <span className="block text-[13px] text-muted-foreground">
                        No compatible runner is known
                      </span>
                    )}
                  </TableCell>
                  <TableCell className="pr-4 max-lg:hidden">
                    {b.lastDetected ? (
                      <span className="tabular-nums">{when(b.lastDetected.receivedAt)}</span>
                    ) : (
                      <span className="text-muted-foreground">Never</span>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
        <p className="m-0 border-t px-4 py-3 text-[13px] text-muted-foreground">
          Running a CLI agent needs a certified harness for that version on this installation
          (ADR-0045, ADR-0229); see Harness certification below. The worker runs each probe with a
          fixed version command, a cleared environment and a time limit, and keeps only the version
          and the executable’s digest.
        </p>
      </Section>
      {certification.ok ? (
        <CertificationSection tenantId={tenantId} companyId={companyId} view={certification.data} />
      ) : (
        <div className="notice error" role="alert">
          <p className="m-0">
            <strong>Certification unavailable.</strong> The harness certification of this
            installation could not be read, so nothing is shown as certified.{' '}
            <Link href={detectedHref(tenantId, companyId, poolId, installationId)}>Try again</Link>
          </p>
        </div>
      )}
      {acp.ok ? (
        <AcpSection tenantId={tenantId} companyId={companyId} view={acp.data} />
      ) : (
        <div className="notice error" role="alert">
          <p className="m-0">
            <strong>ACP agents unavailable.</strong> The custom ACP registrations of this
            installation could not be read, so none is shown.{' '}
            <Link href={detectedHref(tenantId, companyId, poolId, installationId)}>Try again</Link>
          </p>
        </div>
      )}
      {gateways.ok ? (
        <GatewaySection tenantId={tenantId} companyId={companyId} view={gateways.data} />
      ) : (
        <div className="notice error" role="alert">
          <p className="m-0">
            <strong>Gateways unavailable.</strong> The remote gateway routes of this installation
            could not be read, so none is shown.{' '}
            <Link href={detectedHref(tenantId, companyId, poolId, installationId)}>Try again</Link>
          </p>
        </div>
      )}
    </>
  );
}
