import Link from 'next/link';
import { RunSkillReceipt } from '@aicos/contracts';
import { Mono, Section } from '@/components/bits';
import { shortDigest } from '@/components/catalog-bits';
import { api } from '@/server/api';
import { activationLine, skillsHref } from './model';

/**
 * ADR-0223: the skills one run was given (or not, and why), exactly as recorded when it was
 * created — version and digest — with a later revocation or task exclusion noted. Shows nothing
 * for a run given no skills.
 */
export async function RunSkills({ tenantId, runId }: { tenantId: string; runId: string }) {
  const r = await api(RunSkillReceipt, `/v1/runs/${encodeURIComponent(runId)}/skills`, {
    tenantId,
  }).catch(() => null);
  if (!r) return null;
  if (!r.ok)
    return (
      <Section id="run-skills-h" title="Skills" className="md:col-span-2">
        <p className="notice error mx-4" role="alert">
          The skills this run was given could not be read. {r.problem.detail}
        </p>
      </Section>
    );
  if (r.data.items.length === 0) return null;
  return (
    <Section id="run-skills-h" title="Skills" count={r.data.items.length} className="md:col-span-2">
      <ul className="m-0 list-none p-0">
        {r.data.items.map((i) => (
          <li key={i.key} className="inbox-row flex flex-wrap items-baseline gap-x-3">
            <Link href={skillsHref(tenantId, r.data.companyId, { skill: i.key }, 'skill')}>
              {i.name} {i.version}
            </Link>
            <Mono>{shortDigest(i.packageDigest)}</Mono>
            <span className="text-muted-foreground">{activationLine(i)}</span>
            {i.revokedSince && (
              <span className="text-destructive">Revoked since: {i.revokedSince.reason}</span>
            )}
            {i.excludedSince && <span>Excluded from the task since</span>}
          </li>
        ))}
      </ul>
    </Section>
  );
}
