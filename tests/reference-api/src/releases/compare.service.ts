import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { z } from 'zod';
import type { DeploymentComparison } from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import { ProviderError, redact, type CommitComparison } from '@aicos/integrations';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB } from '../tokens.js';
import { EngineeringService } from '../engineering/engineering.service.js';
import type { DeploymentRow } from './promotion.js';

type In<T extends z.ZodType> = z.infer<T>;
type Comparison = In<typeof DeploymentComparison>;

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');

export const COMPARE_NOTE =
  'Pull requests are listed when their recorded head or merge commit is exactly one of the commits the repository provider lists for base..head. Pull requests not tracked by the platform, and commits beyond the listed range, are not covered.';

const side = (d: DeploymentRow) => ({
  deploymentId: d.id,
  environment: d.environment,
  status: d.status,
  revision: d.revision,
  repositoryId: d.repository_id,
  finishedAt: d.finished_at ? d.finished_at.toISOString() : null,
});

/**
 * "What's in this release": the commit range between a deployment and its base (by default the
 * live deployment of the same environment), computed by the repository provider and bounded,
 * with the tracked pull requests and tasks whose commits are exactly in that range. Every gap
 * (no base, different repositories, provider unavailable, truncated, divergent) is an explicit
 * flag; an unknown range is never reported as an empty one.
 */
@Injectable()
export class ReleaseCompareService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(EngineeringService) private readonly eng: EngineeringService,
  ) {}

  async compare(
    scope: TenantScope,
    deploymentId: string,
    baseDeploymentId: string | undefined,
  ): Promise<Comparison> {
    const coverage = {
      divergentHistory: false,
      truncated: false,
      providerUnavailable: false,
      noBase: false,
      differentRepositories: false,
    };
    const unknown = (reason: string) => ({ status: 'unknown' as const, reason });

    // 1. Head, base and the repository adapter (resolved in the transaction, used outside it).
    const plan = await withTenantTx(this.db, scope, async (trx) => {
      const head = await trx
        .selectFrom('deployments')
        .selectAll()
        .where('id', '=', deploymentId)
        .executeTakeFirst();
      if (!head) throw notFound();
      let base: DeploymentRow | undefined;
      if (baseDeploymentId) {
        base = await trx
          .selectFrom('deployments')
          .selectAll()
          .where('id', '=', baseDeploymentId)
          .executeTakeFirst();
        if (!base) throw notFound();
        if (base.application_id !== head.application_id)
          throw new DomainError(
            'not_comparable',
            'Deployments of different applications cannot be compared.',
          );
      } else {
        base = await trx
          .selectFrom('deployments')
          .selectAll()
          .where('application_id', '=', head.application_id)
          .where('environment', '=', head.environment)
          .where('status', '=', 'succeeded')
          .where('id', '!=', head.id)
          .orderBy(sql`finished_at DESC NULLS LAST`)
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .executeTakeFirst();
      }
      if (!base || base.repository_id !== head.repository_id) return { head, base, client: null };
      const repo = await trx
        .selectFrom('repositories')
        .selectAll()
        .where('id', '=', head.repository_id)
        .executeTakeFirstOrThrow();
      try {
        return {
          head,
          base,
          repo,
          client: await this.eng.repositoryClient(trx, scope.tenantId, repo),
        };
      } catch (e) {
        if (e instanceof DomainError) return { head, base, repo, client: e };
        throw e;
      }
    });
    const { head, base } = plan;
    const result = (
      range: Comparison['range'],
      pullRequests: Comparison['pullRequests'],
    ): Comparison => ({
      head: side(head),
      base: base ? side(base) : null,
      baseSelection: baseDeploymentId ? 'explicit' : 'environment_live',
      range,
      pullRequests,
      coverage,
      note: COMPARE_NOTE,
    });
    if (!base) {
      coverage.noBase = true;
      const r = unknown(
        `No succeeded ${head.environment} deployment of this application is recorded to compare with.`,
      );
      return result(r, r);
    }
    if (base.repository_id !== head.repository_id) {
      coverage.differentRepositories = true;
      const r = unknown(
        'The two deployments were built from different repositories, so no commit range connects them.',
      );
      return result(r, r);
    }
    if (!plan.client || plan.client instanceof DomainError || !('repo' in plan) || !plan.repo) {
      coverage.providerUnavailable = true;
      const r = unknown(
        plan.client instanceof DomainError
          ? `The repository cannot be read: ${plan.client.detail}`
          : 'The repository cannot be read.',
      );
      return result(r, r);
    }
    const { service, secret } = plan.client;
    const repo = plan.repo;
    if (!service.capabilities().includes('compare')) {
      coverage.providerUnavailable = true;
      const r = unknown('The repository provider does not compare commits.');
      return result(r, r);
    }

    // 2. The range, from the provider (bounded); failures are flagged, never read as "no commits".
    let cmp: CommitComparison;
    try {
      cmp = await service.compareCommits(
        repo.owner_name,
        repo.repo_name,
        base.revision,
        head.revision,
      );
    } catch (e) {
      if (!(e instanceof ProviderError)) throw e;
      const who = repo.provider === 'local_git' ? 'The local git repository' : 'GitHub';
      if (e.transient || e.status >= 500) {
        coverage.providerUnavailable = true;
        const r = unknown(`${who} is unavailable right now, so the commit range is unknown.`);
        return result(r, r);
      }
      const r = unknown(
        e.status === 404
          ? `${who} does not know one of the two revisions, so the commit range is unknown.`
          : redact(`${who} refused the comparison: ${e.message}`, secret ? [secret] : []),
      );
      return result(r, r);
    }
    coverage.truncated = cmp.truncated;
    coverage.divergentHistory = cmp.behindBy > 0;
    const commits = cmp.commits.map((c) => c.sha);

    // 3. Tracked pull requests whose head or merge commit is exactly one of the listed commits.
    const prs = commits.length
      ? await withTenantTx(this.db, scope, (trx) =>
          trx
            .selectFrom('pull_requests as p')
            .innerJoin('tasks as t', 't.id', 'p.task_id')
            .selectAll('p')
            .select([
              't.id as task_id_',
              't.project_id as task_project_id',
              't.title as task_title',
              't.state as task_state',
            ])
            .where('p.repository_id', '=', repo.id)
            .where((eb) =>
              eb.or([eb('p.merge_commit_sha', 'in', commits), eb('p.head_sha', 'in', commits)]),
            )
            .orderBy('p.number')
            .execute(),
        )
      : [];
    const inRange = new Set(commits);
    return result(
      {
        status: 'known',
        value: {
          status: cmp.status,
          aheadBy: cmp.aheadBy,
          behindBy: cmp.behindBy,
          mergeBaseSha: cmp.mergeBaseSha,
          commits,
        },
      },
      {
        status: 'known',
        value: prs.map((p) => ({
          id: p.id,
          number: p.number,
          url: p.url,
          state: p.state,
          headSha: p.head_sha,
          mergeCommitSha: p.merge_commit_sha,
          matchedBy:
            p.merge_commit_sha && inRange.has(p.merge_commit_sha)
              ? ('merge_commit_sha' as const)
              : ('head_sha' as const),
          checksStatus: p.checks_status,
          checksCompleteness: p.checks_completeness,
          checks: p.checks.map((c) => ({
            id: c.id ?? null,
            name: c.name,
            status: c.status,
            conclusion: c.conclusion,
            url: c.url,
          })),
          observedAt: p.observed_at.toISOString(),
          task: {
            id: p.task_id_,
            projectId: p.task_project_id,
            title: p.task_title,
            state: p.task_state,
          },
        })),
      },
    );
  }
}
