import { Inject, Injectable } from '@nestjs/common';
import type { Kysely, Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  PullRequestMergeTarget,
  RepositoryCheckPolicy,
  RepositoryCheckPolicyUpdate,
  RequiredChecksState,
} from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import {
  evaluateRequiredChecks,
  requiredCheckPolicy,
  storedCheckRead,
  verifyRequiredChecks,
  withTenantTx,
  type DB as Schema,
  type RequiredCheckRow,
  type TenantScope,
} from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
type Observed = In<typeof RepositoryCheckPolicy>['observed'][number];

/** Tracked pull requests whose last read is scanned for check names. */
const OBSERVED_PULL_REQUESTS = 100;
const MAX_OBSERVED = 200;

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const stalePrecondition = () =>
  new DomainError('precondition_failed', 'If-Match does not match the current version.');

interface Ctx {
  scope: TenantScope;
  role: string;
  correlationId: string;
}
const manager = (role: string) => role === 'owner' || role === 'admin';

/**
 * Check names (with their producing app) reported on the repository's tracked pull requests,
 * newest read first; one entry per producer/name. Provider text is shown, never interpreted.
 */
async function observedChecks(trx: Trx, repositoryId: string): Promise<Observed[]> {
  const prs = await trx
    .selectFrom('pull_requests')
    .select(['number', 'observed_at', 'checks'])
    .where('repository_id', '=', repositoryId)
    .where('checks_head_sha', 'is not', null)
    .orderBy('observed_at', 'desc')
    .orderBy('id', 'desc')
    .limit(OBSERVED_PULL_REQUESTS)
    .execute();
  const seen = new Map<string, Observed>();
  for (const pr of prs)
    for (const r of pr.checks) {
      if (!r.name) continue;
      const appId = r.app?.id ?? null;
      const k = `${appId ?? ''}|${r.name}`;
      if (seen.has(k)) continue;
      if (seen.size >= MAX_OBSERVED) break;
      seen.set(k, {
        name: r.name,
        appId,
        appSlug: r.app?.slug ?? null,
        pullRequestNumber: pr.number,
        lastSeenAt: pr.observed_at.toISOString(),
      });
    }
  return [...seen.values()].sort((a, b) =>
    a.name === b.name
      ? (a.appSlug ?? '').localeCompare(b.appSlug ?? '')
      : a.name.localeCompare(b.name),
  );
}

/**
 * Required named CI checks before merge (ADR-0079): the per-repository policy, configured from
 * check names actually observed on the repository, and the required-check state of a merge
 * approval (requirement, bound run, observed result).
 */
@Injectable()
export class RequiredChecksService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  private async repository(trx: Trx, repositoryId: string) {
    const repo = await trx
      .selectFrom('repositories')
      .select(['id', 'company_id'])
      .where('id', '=', repositoryId)
      .executeTakeFirst();
    if (!repo) throw notFound();
    return repo;
  }

  private async view(trx: Trx, repositoryId: string): Promise<In<typeof RepositoryCheckPolicy>> {
    const row = await trx
      .selectFrom('repository_check_policies')
      .selectAll()
      .where('repository_id', '=', repositoryId)
      .executeTakeFirst();
    return {
      repositoryId,
      requiredChecks: row?.required_checks ?? [],
      version: row?.version ?? 0,
      updatedBy: row?.updated_by ?? null,
      updatedAt: row ? row.updated_at.toISOString() : null,
      observed: await observedChecks(trx, repositoryId),
    };
  }

  async policy(scope: TenantScope, repositoryId: string) {
    return withTenantTx(this.db, scope, async (trx) =>
      this.view(trx, (await this.repository(trx, repositoryId)).id),
    );
  }

  /**
   * Replaces the required checks (owners and admins; If-Match "0" while none is stored). Each
   * requirement must name a check observed on the repository; a name reported by several apps
   * must name the app. An empty list removes the requirement.
   */
  async putPolicy(
    ctx: Ctx,
    repositoryId: string,
    expected: number,
    input: In<typeof RepositoryCheckPolicyUpdate>,
  ) {
    if (!manager(ctx.role))
      throw new DomainError('forbidden', 'Only an owner or admin can change required checks.');
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const repo = await this.repository(trx, repositoryId);
      const current = await this.view(trx, repo.id);
      if (current.version !== expected) throw stalePrecondition();
      const checks: RequiredCheckRow[] = [];
      const errors: { path: string; message: string }[] = [];
      input.requiredChecks.forEach((c, i) => {
        const producers = current.observed.filter((o) => o.name === c.name);
        const match = c.appId === null ? producers[0] : producers.find((o) => o.appId === c.appId);
        if (!match)
          errors.push({
            path: `requiredChecks.${i}`,
            message:
              c.appId === null
                ? 'No tracked pull request of this repository reported a check with this name. Refresh a pull request whose CI runs it.'
                : 'No tracked pull request of this repository reported this check from this app.',
          });
        else if (c.appId === null && new Set(producers.map((o) => o.appId ?? '')).size > 1)
          errors.push({
            path: `requiredChecks.${i}.appId`,
            message: `Several apps report a check named "${c.name}" (${producers.map((o) => o.appSlug ?? o.appId ?? 'unknown app').join(', ')}). Choose the app that must produce it.`,
          });
        else checks.push({ name: c.name, appId: c.appId, appSlug: match.appSlug });
      });
      if (errors.length)
        throw new DomainError('validation_failed', 'Some required checks were not observed.', {
          errors,
        });
      const json = JSON.stringify(checks);
      if (current.version === 0)
        await trx
          .insertInto('repository_check_policies')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: repo.company_id,
            repository_id: repo.id,
            required_checks: json,
            updated_by: ctx.scope.userId,
          })
          .execute();
      else {
        const r = await trx
          .updateTable('repository_check_policies')
          .set({ required_checks: json, updated_by: ctx.scope.userId, updated_at: new Date() })
          .where('repository_id', '=', repo.id)
          .where('version', '=', expected)
          .executeTakeFirst();
        if (Number(r.numUpdatedRows) !== 1) throw stalePrecondition();
      }
      const next = await this.view(trx, repo.id);
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        correlationId: ctx.correlationId,
        action: 'repository.required_checks_updated',
        resourceType: 'repository',
        resourceId: repo.id,
        metadata: {
          from: current.version,
          to: next.version,
          requiredChecks: checks.map((c) => ({ name: c.name, appId: c.appId })),
          previously: current.requiredChecks.map((c) => ({ name: c.name, appId: c.appId })),
        },
        event: {
          type: 'RepositoryRequiredChecksUpdated',
          version: 1,
          payload: { repositoryId: repo.id, version: next.version, count: checks.length },
        },
      });
      return next;
    });
  }

  /** The required checks of a merge approval, judged from the pull request's last stored read. */
  async forApproval(scope: TenantScope, requestId: string) {
    return withTenantTx(this.db, scope, async (trx): Promise<In<typeof RequiredChecksState>> => {
      const r = await trx
        .selectFrom('approval_requests')
        .select(['action', 'target'])
        .where('id', '=', requestId)
        .executeTakeFirst();
      if (!r) throw notFound();
      if (r.action !== 'pull_request.merge')
        throw new DomainError('conflict', 'Only a pull request merge requires CI checks.');
      const t = r.target as In<typeof PullRequestMergeTarget>;
      const read = await storedCheckRead(trx, t.pullRequestId);
      if (!read) throw notFound();
      const policy = await requiredCheckPolicy(trx, t.repositoryId);
      const required = !!policy && policy.checks.length > 0;
      const b = t.requiredChecks;
      // What is shown: the requirements the request is judged by (the current policy; for an
      // edited policy, still the current one, since that is what a new request would need).
      const checks = policy?.checks ?? [];
      const ev = evaluateRequiredChecks(checks, read, t.headSha);
      const verdict = await verifyRequiredChecks(trx, t, read);
      const bound = new Map((b?.runs ?? []).map((x) => [`${x.appId ?? ''}|${x.name}`, x]));
      const state: In<typeof RequiredChecksState>['state'] =
        !required && !b
          ? 'not_required'
          : verdict.ok
            ? 'met'
            : verdict.code === 'required_checks_stale'
              ? 'stale'
              : 'unmet';
      return {
        pullRequestId: t.pullRequestId,
        repositoryId: t.repositoryId,
        required,
        state,
        staleReasons: verdict.ok ? [] : verdict.reasons,
        policyVersion: policy?.version ?? 0,
        boundPolicyVersion: b?.policyVersion ?? null,
        headSha: t.headSha,
        readHeadSha: read.headSha,
        readCompleteness: read.completeness,
        checks: ev.outcomes.map((o) => ({
          name: o.requirement.name,
          appId: o.requirement.appId,
          appSlug: o.requirement.appSlug,
          result: o.result,
          checkRunId: o.run?.id ?? null,
          status: o.run?.status ?? null,
          conclusion: o.run?.conclusion ?? null,
          url: o.run?.url ?? null,
          boundCheckRunId:
            bound.get(`${o.requirement.appId ?? ''}|${o.requirement.name}`)?.checkRunId ?? null,
        })),
      };
    });
  }
}
