import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { Search } from 'lucide-react';
import type { z } from 'zod';
import { SkillRegistryIntake, SkillRegistryPackage, SkillRegistrySearch } from '@aicos/contracts';
import { Mono, Section } from '@/components/bits';
import { shortDigest } from '@/components/catalog-bits';
import { ActionForm } from '@/components/action-form';
import { Button } from '@/components/ui/button';
import { api } from '@/server/api';
import { bytesLabel } from './intake-model';
import { importRegistryAction } from './registry-actions';
import {
  importable,
  observationLine,
  provenanceRemedy,
  registryHref,
  registryProblem,
  reputationLine,
} from './registry-model';

/**
 * Cowork 25 (ADR-0234, Panes ADR-0213): search an operator-approved public skill registry, choose
 * a version with its provenance and reputation, and **Review import**: the bytes are downloaded,
 * verified against the listed digest and opened in the existing 06b file tree and manifest review.
 * Nothing is installed until a person selects the reviewed local digest there.
 */
const read = <T,>(p: Promise<T>) => p.catch(() => null);

function Unavailable({ detail, code }: { detail: string; code: string | undefined }) {
  return (
    <p className="notice error mx-4" role="alert">
      {registryProblem(code, detail)}
    </p>
  );
}

/** The registry section of the skills catalog: search form, results and one package's versions. */
export async function RegistryPanel({
  tenantId,
  companyId,
  rq,
  rpkg,
}: {
  tenantId: string;
  companyId: string;
  rq: string | undefined;
  rpkg: string | undefined;
}) {
  const c = encodeURIComponent(companyId);
  const [found, pkg] = await Promise.all([
    rq
      ? read(
          api(
            SkillRegistrySearch,
            `/v1/companies/${c}/skill-registry/search?q=${encodeURIComponent(rq)}`,
            {
              tenantId,
            },
          ),
        )
      : null,
    rpkg
      ? read(
          api(
            SkillRegistryPackage,
            `/v1/companies/${c}/skill-registry/versions?package=${encodeURIComponent(rpkg)}`,
            { tenantId },
          ),
        )
      : null,
  ]);
  return (
    <Section id="registry" title="Public registry">
      <p className="m-0 max-w-[80ch] px-4 pt-3 text-[13px] text-muted-foreground">
        Only the words you search for and the version you choose are sent to the registry. Its
        publisher names and reputation are claims; importing opens a local review and installs
        nothing.
      </p>
      <form
        role="search"
        method="get"
        className="flex max-w-2xl flex-wrap items-end gap-3 px-4 py-3"
        aria-label="Search the public skill registry"
      >
        <div className="field min-w-60 flex-1">
          <label htmlFor="rq">Search public skills</label>
          <input
            id="rq"
            name="rq"
            type="search"
            defaultValue={rq}
            minLength={2}
            maxLength={100}
            required
          />
        </div>
        <Button type="submit" variant="outline">
          <Search aria-hidden="true" />
          Search
        </Button>
      </form>

      {rq && found === null && (
        <Unavailable code={undefined} detail="The registry search could not be read." />
      )}
      {found && !found.ok && (
        <Unavailable code={found.problem.code} detail={found.problem.detail} />
      )}
      {found?.ok && (
        <div aria-live="polite">
          <h3 className="m-0 px-4 text-base font-medium">
            {found.data.results.length} result{found.data.results.length === 1 ? '' : 's'} for “
            {found.data.query}”
          </h3>
          {found.data.omitted > 0 && (
            <p className="m-0 px-4 text-[13px] text-muted-foreground">
              {found.data.omitted} listing{found.data.omitted === 1 ? ' was' : 's were'} not a
              well-formed skill package and {found.data.omitted === 1 ? 'is' : 'are'} not shown.
            </p>
          )}
          {found.data.results.length === 0 ? (
            <p className="m-0 px-4 py-3 text-muted-foreground">
              No skill package matches. Try other words, or upload a package instead.
            </p>
          ) : (
            <ul className="m-0 list-none p-0">
              {found.data.results.map((r) => (
                <li key={r.package} className="inbox-row grid gap-0.5">
                  <span className="flex flex-wrap items-baseline gap-x-3">
                    <Link
                      href={registryHref(tenantId, companyId, { rq, rpkg: r.package })}
                      className="font-medium"
                      aria-current={rpkg === r.package ? 'true' : undefined}
                    >
                      {r.name}
                    </Link>
                    <Mono>{r.package}</Mono>
                    <span className="text-muted-foreground">latest {r.latestVersion}</span>
                  </span>
                  <span className="text-[13px] text-muted-foreground">
                    Publisher (claimed): {r.publisherClaim}
                    {r.description ? ` · ${r.description}` : ''}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {rpkg && pkg === null && (
        <Unavailable code={undefined} detail="The package could not be read." />
      )}
      {pkg && !pkg.ok && (
        <Unavailable
          code={pkg.problem.code}
          detail={pkg.status === 404 ? `The registry does not list ${rpkg}.` : pkg.problem.detail}
        />
      )}
      {pkg?.ok && <PackageVersions tenantId={tenantId} companyId={companyId} p={pkg.data} />}
    </Section>
  );
}

function PackageVersions({
  tenantId,
  companyId,
  p,
}: {
  tenantId: string;
  companyId: string;
  p: z.infer<typeof SkillRegistryPackage>;
}) {
  return (
    <div id="registry-package" className="grid gap-3 border-t px-4 py-3 text-[13px]">
      <h3 className="m-0 text-base font-medium">
        {p.name} <Mono>{p.package}</Mono>
      </h3>
      <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
        <dt className="text-muted-foreground">Registry</dt>
        <dd className="m-0">
          <Mono>{p.registry.id}</Mono> · {p.registry.origin} · local stand-in (not yet qualified)
        </dd>
        <dt className="text-muted-foreground">Publisher</dt>
        <dd className="m-0">{p.publisherClaim} (claimed by the registry, not verified)</dd>
        <dt className="text-muted-foreground">Reputation</dt>
        <dd className="m-0">{reputationLine(p.reputation)}</dd>
        <dt className="text-muted-foreground">Listed</dt>
        <dd className="m-0">observed {p.observedAt.replace('T', ' ').slice(0, 16)} UTC</dd>
      </dl>
      {p.description && <p className="m-0 max-w-[80ch]">{p.description}</p>}
      {p.omittedVersions > 0 && (
        <p className="m-0 text-muted-foreground">
          {p.omittedVersions} malformed version listing{p.omittedVersions === 1 ? ' is' : 's are'}{' '}
          not shown.
        </p>
      )}
      {p.versions.length === 0 ? (
        <p className="m-0 text-muted-foreground">The registry lists no usable version.</p>
      ) : (
        <div className="table-wrap">
          <table>
            <caption className="sr-only">Versions of {p.name}</caption>
            <thead>
              <tr>
                <th scope="col">Version</th>
                <th scope="col">Listed digest</th>
                <th scope="col" className="max-sm:hidden">
                  Size
                </th>
                <th scope="col">Here</th>
                <th scope="col">
                  <span className="sr-only">Action</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {p.versions.map((v) => {
                const ok = importable(v);
                return (
                  <tr key={v.version}>
                    <td>
                      {v.version}
                      {v.publishedAt && (
                        <span className="block text-muted-foreground">
                          {v.publishedAt.slice(0, 10)}
                        </span>
                      )}
                    </td>
                    <td>
                      <Mono>{shortDigest(v.upstreamDigest)}</Mono>
                      <span className="block text-muted-foreground">registry claim</span>
                    </td>
                    <td className="max-sm:hidden">{bytesLabel(v.bytes)}</td>
                    <td
                      className={
                        v.localObservation?.upstreamChanged ? 'text-destructive' : undefined
                      }
                    >
                      {observationLine(v)}
                    </td>
                    <td>
                      {ok.ok ? (
                        <ActionForm
                          id={`registry-import-${v.version}`}
                          compact
                          action={importRegistryAction.bind(null, tenantId, companyId, {
                            package: p.package,
                            version: v.version,
                            downloadDigest: v.upstreamDigest,
                          })}
                          idempotencyKey={randomUUID()}
                          submit={`Review import of ${v.version}`}
                          pending="Downloading and checking…"
                          fields={[]}
                        />
                      ) : (
                        <span className="text-muted-foreground">{ok.why}</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {p.imports.length > 0 && (
        <div>
          <h4 className="m-0 text-[13px] font-medium">Earlier imports you can see</h4>
          <ul className="m-0 grid list-disc gap-0.5 pl-5">
            {p.imports.map((i) => (
              <li key={i.intakeId}>
                <Link
                  href={`/t/${tenantId}/c/${companyId}/agents/skills?intake=${i.intakeId}#intake`}
                >
                  {i.version} · <Mono>{shortDigest(i.downloadDigest)}</Mono>
                </Link>{' '}
                <span className="text-muted-foreground">
                  {i.createdBy.you ? 'yours' : 'a teammate’s'}, {i.observedAt.slice(0, 10)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** A registry intake's provenance (null when the read failed). */
export const readRegistryIntake = (tenantId: string, companyId: string, intakeId: string) =>
  read(
    api(
      SkillRegistryIntake,
      `/v1/companies/${encodeURIComponent(companyId)}/skill-registry/intakes/${encodeURIComponent(intakeId)}`,
      { tenantId },
    ),
  );

/** The provenance of a registry intake and, when it no longer stands, the remedy. */
export function RegistryProvenance({
  tenantId,
  companyId,
  r,
}: {
  tenantId: string;
  companyId: string;
  r: Awaited<ReturnType<typeof readRegistryIntake>>;
}) {
  if (!r?.ok)
    return (
      <p className="notice error" role="alert">
        The registry provenance of this upload could not be read.{' '}
        {r && !r.ok ? r.problem.detail : ''}
      </p>
    );
  const { provenance: p, upstream } = r.data;
  const remedy = provenanceRemedy(upstream, r.data.intake.items[0]?.disposed ?? false);
  return (
    <Section id="registry-provenance" title="Where it came from">
      {remedy && (
        <p className="notice error mx-4 mt-3" role="alert">
          {remedy.text}{' '}
          <Link href={registryHref(tenantId, companyId, { rpkg: p.package })}>
            Open {p.package} in the registry
          </Link>
        </p>
      )}
      <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 px-4 py-3 text-[13px]">
        <dt className="text-muted-foreground">Registry</dt>
        <dd className="m-0">
          <Mono>{p.registry.id}</Mono> · {p.registry.origin}
        </dd>
        <dt className="text-muted-foreground">Package</dt>
        <dd className="m-0">
          <Mono>
            {p.package}@{p.version}
          </Mono>
          {p.publishedAt && ` · published ${p.publishedAt.slice(0, 10)}`}
        </dd>
        <dt className="text-muted-foreground">Publisher</dt>
        <dd className="m-0">{p.publisherClaim} (claimed by the registry, not verified)</dd>
        <dt className="text-muted-foreground">Listed digest</dt>
        <dd className="m-0 break-all font-mono text-[12.5px]">
          {p.upstreamDigest} (registry claim)
        </dd>
        <dt className="text-muted-foreground">Downloaded</dt>
        <dd className="m-0 break-all font-mono text-[12.5px]">
          {p.downloadDigest} ({bytesLabel(p.downloadBytes)}, computed here)
        </dd>
        <dt className="text-muted-foreground">Package digest</dt>
        <dd className="m-0 break-all font-mono text-[12.5px]">
          {p.packageDigest ?? 'none: the package was rejected'}
        </dd>
        <dt className="text-muted-foreground">Reputation</dt>
        <dd className="m-0">{reputationLine(p.reputation)}</dd>
        <dt className="text-muted-foreground">Observed</dt>
        <dd className="m-0">{p.observedAt.replace('T', ' ').slice(0, 16)} UTC</dd>
      </dl>
    </Section>
  );
}
