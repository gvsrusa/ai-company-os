import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { z } from 'zod';
import type { ConnectionCreate, EvidenceItem, PullRequest, TaskEvidence } from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import {
  GitHubRepositoryService,
  LocalGitRepositoryService,
  ProviderError,
  redact,
  SecretUnavailable,
  vaultSecretName,
  verifyGitHubSignature,
  type RepositoryInfo,
  type RepositoryService,
} from '@aicos/integrations';
import {
  isUniqueViolation,
  withServiceTx,
  withTenantTx,
  type DB as Schema,
  type PullRequestsTable,
  type RepositoriesTable,
  type TenantScope,
} from '@aicos/database';
import { DB, ENV, GITHUB_CLIENT, SECRET_STORE } from '../tokens.js';
import {
  atFor,
  credentialProblem,
  type SecretStore,
  type SecretUse,
} from '../secrets/secret-store.js';
import type { Env } from '../config/env.js';
import { toConnection, verifyIntegration, type VerifyUpdate } from '../integrations/connectors.js';
import { recordChange } from '../audit/record.js';
import { actorTx, type ActorCtx } from '../common/actor-tx.js';
import { toRepository } from '../catalog/catalog.mappers.js';
import { DesignService, toBrief } from '../design/design.service.js';
import { RuntimeService } from '../runtime/runtime.service.js';
import { KnowledgeIngestService } from '../knowledge/knowledge-ingest.service.js';
import { checksObservationSha256 } from '../common/acceptance-receipts.js';
import { lockPullRequestState, recordPullRequestState } from './pull-request-states.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
export interface Ctx extends ActorCtx {
  /** The caller's tenant role, where a rule depends on it (owner-only settings). */
  role?: string;
}
const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const iso = (d: Date) => d.toISOString();

const toPr = (p: Selectable<PullRequestsTable>): In<typeof PullRequest> => ({
  id: p.id,
  repositoryId: p.repository_id,
  taskId: p.task_id,
  runId: p.run_id,
  number: p.number,
  url: p.url,
  headBranch: p.head_branch,
  headSha: p.head_sha,
  baseBranch: p.base_branch,
  baseSha: p.base_sha,
  state: p.state,
  checksStatus: p.checks_status,
  checks: p.checks.map((c) => ({
    id: c.id ?? null,
    name: c.name,
    status: c.status,
    conclusion: c.conclusion,
    url: c.url,
    app: c.app ?? null,
    startedAt: c.startedAt ?? null,
    completedAt: c.completedAt ?? null,
  })),
  checksHeadSha: p.checks_head_sha,
  checksCompleteness: p.checks_completeness,
  checksTotal: p.checks_total,
  observedAt: iso(p.observed_at),
  needsRefresh: p.needs_refresh,
  mergeCommitSha: p.merge_commit_sha,
  continuesPullRequestId: p.continues_pull_request_id,
  checksObservationSha256: checksObservationSha256(p),
});

/** Builds the GitHub adapter for a token; the API injects it so tests can point it elsewhere. */
export type GitHubClientFactory = (token: string) => GitHubRepositoryService;
export const defaultGitHubClient: GitHubClientFactory = (token) =>
  new GitHubRepositoryService(token);

/**
 * Resolves a GitHub credential (`env:` or `vault:` of the record's company) and builds the
 * adapter; a credential problem becomes a stable, secret-free API error.
 */
export async function github(
  store: SecretStore,
  ref: string,
  use: SecretUse,
  client: GitHubClientFactory,
): Promise<{ gh: GitHubRepositoryService; token: string }> {
  let token: string;
  try {
    token = await store.resolve(ref, use);
  } catch (e) {
    throw credentialProblem(e, ref, use.tenantId, 'the API');
  }
  return { gh: client(token), token };
}

export function providerError(e: unknown, token: string, provider = 'GitHub'): never {
  if (e instanceof ProviderError) {
    if (e.transient)
      throw new DomainError(
        'not_ready',
        `${provider} is unavailable right now. Try again shortly.`,
      );
    throw new DomainError(
      'conflict',
      redact(`${provider} refused the request: ${e.message}`, [token]),
    );
  }
  throw e;
}

@Injectable()
export class EngineeringService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(DesignService) private readonly design: DesignService,
    @Inject(RuntimeService) private readonly runtime: RuntimeService,
    @Inject(KnowledgeIngestService) private readonly ingest: KnowledgeIngestService,
    @Inject(GITHUB_CLIENT) private readonly githubClient: GitHubClientFactory,
    @Inject(ENV) private readonly env: Env,
    @Inject(SECRET_STORE) private readonly secrets: SecretStore,
  ) {}

  private audit(
    trx: Trx,
    ctx: Ctx,
    action: string,
    type: string,
    id: string,
    metadata: Record<string, unknown>,
    event: string,
  ) {
    return recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      actorType: ctx.actorType ?? 'human',
      correlationId: ctx.correlationId,
      action,
      resourceType: type,
      resourceId: id,
      metadata,
      event: { type: event, version: 1, payload: { id, ...metadata } },
    });
  }

  // ------------------------------------------------------------------ connections (INT-001)
  async createConnection(
    trx: Trx,
    ctx: Ctx,
    companyId: string,
    input: In<typeof ConnectionCreate>,
  ) {
    if (
      !(await trx
        .selectFrom('companies')
        .select('id')
        .where('id', '=', companyId)
        .executeTakeFirst())
    )
      throw notFound();
    // Secret references are chosen by the tenant: its own env namespace, operator-shared refs,
    // or active vault: secrets of this company (ADR-0028, ADR-0047).
    await this.secrets.assertUsable(trx, ctx.scope.tenantId, companyId, [
      ['credentialRef', input.credentialRef],
      ['webhookSecretRef', input.webhookSecretRef],
    ]);
    if (input.allowPrivateNetwork) {
      // Reaching the platform's own network is an owner decision, and a deployment decision.
      if (ctx.role !== 'owner')
        throw new DomainError(
          'forbidden',
          'Only an owner can allow a connection to reach private networks.',
        );
      if (!this.env.LOOPBACK_INTEGRATIONS)
        throw new DomainError(
          'conflict',
          'Private and loopback integration targets are disabled on this deployment (ALLOW_LOOPBACK_INTEGRATION_TARGETS).',
        );
    }
    const target =
      input.provider === 'http'
        ? String(input.config.baseUrl)
        : input.provider === 'mcp'
          ? String(input.config.endpointUrl)
          : null;
    if (target && !target.startsWith('https://') && !input.allowPrivateNetwork)
      throw new DomainError('validation_failed', 'Use https, or allow a private network target.', {
        errors: [{ path: 'config', message: 'must be https unless allowPrivateNetwork is set' }],
      });
    let c;
    try {
      c = await trx
        .insertInto('connections')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: companyId,
          provider: input.provider,
          display_name: input.displayName,
          alias: input.alias ?? null,
          credential_ref: input.credentialRef ?? null,
          webhook_secret_ref: input.webhookSecretRef,
          config: JSON.stringify(input.config),
          allow_private_network: input.allowPrivateNetwork,
          created_by: ctx.scope.userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (e) {
      if (isUniqueViolation(e))
        throw new DomainError(
          'conflict',
          `This company already has a connection named ${input.alias}.`,
        );
      throw e;
    }
    await this.audit(
      trx,
      ctx,
      'connection.created',
      'connection',
      c.id,
      {
        provider: c.provider,
        alias: c.alias,
        credentialRef: c.credential_ref,
        allowPrivateNetwork: c.allow_private_network,
      },
      'ConnectionCreated',
    );
    return toConnection(c);
  }

  async listConnections(scope: TenantScope, companyId: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      if (
        !(await trx
          .selectFrom('companies')
          .select('id')
          .where('id', '=', companyId)
          .executeTakeFirst())
      )
        throw notFound();
      return {
        items: (
          await trx
            .selectFrom('connections')
            .selectAll()
            .where('company_id', '=', companyId)
            .orderBy('created_at')
            .execute()
        ).map(toConnection),
      };
    });
  }

  /** Calls GitHub with the referenced credential and records who it authenticates as. */
  async verifyConnection(ctx: Ctx, id: string) {
    const c = await withTenantTx(this.db, ctx.scope, (trx) =>
      trx.selectFrom('connections').selectAll().where('id', '=', id).executeTakeFirst(),
    );
    if (!c) throw notFound();
    if (c.status === 'revoked') throw new DomainError('conflict', 'This connection is revoked.');
    if (c.provider !== 'github') {
      const result = await verifyIntegration(
        this.secrets,
        c,
        atFor(ctx),
        this.env.LOOPBACK_INTEGRATIONS,
      );
      return this.recordVerification(ctx, id, result);
    }
    if (!c.credential_ref) throw new DomainError('conflict', 'The connection has no credential.');
    const credentialRef = c.credential_ref;
    let update: Partial<{
      status: 'active' | 'failed';
      account_login: string | null;
      capabilities: string[];
      last_verified_at: Date;
      last_error: string | null;
    }>;
    try {
      const { gh, token } = await github(
        this.secrets,
        credentialRef,
        { tenantId: ctx.scope.tenantId, companyId: c.company_id, at: atFor(ctx) },
        this.githubClient,
      );
      try {
        const me = await gh.whoAmI();
        update = {
          status: 'active',
          account_login: me.login,
          capabilities: gh.capabilities(),
          last_verified_at: new Date(),
          last_error: null,
        };
      } catch (e) {
        if (e instanceof ProviderError && e.transient)
          throw new DomainError('not_ready', 'GitHub is unavailable right now. Try again shortly.');
        update = {
          status: 'failed',
          last_error: redact(e instanceof Error ? e.message : 'verification failed', [token]).slice(
            0,
            500,
          ),
        };
      }
    } catch (e) {
      if (e instanceof DomainError && e.code === 'conflict')
        update = { status: 'failed', last_error: e.detail.slice(0, 500) };
      else throw e;
    }
    return this.recordVerification(ctx, id, update);
  }

  private recordVerification(ctx: Ctx, id: string, update: VerifyUpdate) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const row = await trx
        .updateTable('connections')
        .set(update)
        .where('id', '=', id)
        .where('status', '<>', 'revoked')
        .returningAll()
        .executeTakeFirst();
      if (!row) throw new DomainError('conflict', 'This connection was revoked meanwhile.');
      await this.audit(
        trx,
        ctx,
        'connection.verified',
        'connection',
        id,
        { status: row.status, accountLogin: row.account_login },
        'ConnectionVerified',
      );
      return toConnection(row);
    });
  }

  // ------------------------------------------------------------------ repositories (LIF-002)
  /** The local git adapter (ADR-0037), only where the deployment allows local repositories. */
  localGit(): LocalGitRepositoryService {
    if (!this.env.LOCAL_GIT_ALLOWED || !this.env.LOCAL_GIT_ROOT)
      throw new DomainError(
        'conflict',
        'Local git repositories are disabled on this deployment (ALLOW_LOCAL_GIT_REPOSITORIES, LOCAL_GIT_ROOT).',
      );
    this.localGitService ??= new LocalGitRepositoryService(this.env.LOCAL_GIT_ROOT);
    return this.localGitService;
  }
  private localGitService: LocalGitRepositoryService | undefined;

  /**
   * The adapter that reads a registered repository (INT-003): the local git adapter for
   * `local_git` repositories, otherwise GitHub through the repository's active connection.
   * Returns the secret to redact from provider messages (none for local git).
   */
  async repositoryClient(
    trx: Trx,
    tenantId: string,
    repo: Selectable<RepositoriesTable>,
  ): Promise<{ service: RepositoryService; secret: string | null }> {
    if (repo.provider === 'local_git') return { service: this.localGit(), secret: null };
    const conn = repo.connection_id
      ? await trx
          .selectFrom('connections')
          .selectAll()
          .where('id', '=', repo.connection_id)
          .executeTakeFirst()
      : undefined;
    if (!conn?.credential_ref || conn.provider !== 'github' || conn.status !== 'active')
      throw new DomainError('conflict', 'The repository has no active connection.');
    const { gh, token } = await github(
      this.secrets,
      conn.credential_ref,
      { tenantId, companyId: conn.company_id, at: trx },
      this.githubClient,
    );
    return { service: gh, secret: token };
  }

  /**
   * Reconciles a registered repository with its provider: verified, unreachable — never assumed.
   * GitHub repositories are read through `connectionId`; local git repositories need none.
   */
  async verifyRepository(ctx: Ctx, repositoryId: string, connectionId: string | undefined) {
    const { repo, credentialRef } = await actorTx(this.db, ctx, async (trx) => {
      const repo = await trx
        .selectFrom('repositories')
        .selectAll()
        .where('id', '=', repositoryId)
        .executeTakeFirst();
      if (!repo) throw notFound();
      if (repo.provider === 'local_git') {
        if (connectionId)
          throw new DomainError(
            'validation_failed',
            'Local git repositories are verified without a connection.',
            { errors: [{ path: 'connectionId', message: 'not used for local git repositories' }] },
          );
        return { repo, credentialRef: null };
      }
      if (!connectionId)
        throw new DomainError('validation_failed', 'GitHub repositories need a connection.', {
          errors: [{ path: 'connectionId', message: 'required' }],
        });
      const conn = await trx
        .selectFrom('connections')
        .selectAll()
        .where('id', '=', connectionId)
        .executeTakeFirst();
      if (!conn || conn.company_id !== repo.company_id) throw notFound();
      if (conn.status !== 'active')
        throw new DomainError('conflict', 'Verify the connection before using it.');
      if (conn.provider !== 'github' || !conn.credential_ref)
        throw new DomainError('conflict', 'Repositories are verified through a GitHub connection.');
      return { repo, credentialRef: conn.credential_ref };
    });
    let service: RepositoryService;
    let secret: string | null = null;
    if (credentialRef === null) service = this.localGit();
    else {
      const c = await github(
        this.secrets,
        credentialRef,
        { tenantId: ctx.scope.tenantId, companyId: repo.company_id, at: atFor(ctx) },
        this.githubClient,
      );
      service = c.gh;
      secret = c.token;
    }
    let info: RepositoryInfo | undefined;
    let status: 'verified' | 'unreachable' = 'verified';
    try {
      info = await service.getRepository(repo.owner_name, repo.repo_name);
    } catch (e) {
      if (e instanceof ProviderError && (e.status === 404 || e.status === 403))
        status = 'unreachable';
      else providerError(e, secret ?? '', secret === null ? 'The local git repository' : 'GitHub');
    }
    return actorTx(this.db, ctx, async (trx) => {
      const row = await trx
        .updateTable('repositories')
        .set({
          verification_status: status,
          observed_at: new Date(),
          ...(repo.provider === 'local_git'
            ? { source_system: 'local_git' as const }
            : { connection_id: connectionId ?? null, source_system: 'github' as const }),
          ...(info
            ? {
                provider_repo_id: info.providerRepoId,
                default_branch: info.defaultBranch,
                visibility: info.visibility,
              }
            : {}),
        })
        .where('id', '=', repositoryId)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit(
        trx,
        ctx,
        'repository.verified',
        'repository',
        repositoryId,
        { status, providerRepoId: row.provider_repo_id },
        'RepositoryVerified',
      );
      return toRepository(row);
    });
  }

  // ------------------------------------------------------------------ pull requests (INT-002)
  /** Re-reads authoritative PR and check state from GitHub (SAD §12.2 step 5). */
  async refreshPullRequest(ctx: Ctx, id: string) {
    const { pr, repo, credentialRef } = await actorTx(this.db, ctx, async (trx) => {
      const pr = await trx
        .selectFrom('pull_requests')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!pr) throw notFound();
      const repo = await trx
        .selectFrom('repositories')
        .selectAll()
        .where('id', '=', pr.repository_id)
        .executeTakeFirstOrThrow();
      const conn = repo.connection_id
        ? await trx
            .selectFrom('connections')
            .selectAll()
            .where('id', '=', repo.connection_id)
            .executeTakeFirst()
        : undefined;
      if (!conn?.credential_ref || conn.provider !== 'github')
        throw new DomainError('conflict', 'The repository has no active connection.');
      return { pr, repo, credentialRef: conn.credential_ref };
    });
    const { gh, token } = await github(
      this.secrets,
      credentialRef,
      { tenantId: ctx.scope.tenantId, companyId: repo.company_id, at: atFor(ctx) },
      this.githubClient,
    );
    // ADR-0071: reads are ordered by when they started; an older read never overwrites a newer.
    const readStartedAt = new Date();
    let live = await gh
      .getPullRequest(repo.owner_name, repo.repo_name, pr.number)
      .catch((e: unknown) => providerError(e, token));
    let checks = await gh
      .getChecks(repo.owner_name, repo.repo_name, live.headSha)
      .catch((e: unknown) => providerError(e, token));
    // The head may move (a push or force-push) while checks are paged. Checks are attributed
    // only to the head they were read for: re-read the pull request, and if it moved, read the
    // new head's checks once more; if it keeps moving, nothing is attributed to any head.
    for (let attempt = 1; ; attempt += 1) {
      const after = await gh
        .getPullRequest(repo.owner_name, repo.repo_name, pr.number)
        .catch((e: unknown) => providerError(e, token));
      live = after;
      if (after.headSha === checks.headSha) break;
      if (attempt >= 2) {
        checks = {
          status: 'incomplete',
          runs: [],
          headSha: after.headSha,
          completeness: 'unavailable',
          reportedTotal: null,
        };
        break;
      }
      checks = await gh
        .getChecks(repo.owner_name, repo.repo_name, after.headSha)
        .catch((e: unknown) => providerError(e, token));
    }
    // KNW-010: after a merge the default branch head is the revision current knowledge should
    // cite. A squash or rebase merge leaves it at a commit other than the PR head, so read it.
    // If GitHub cannot say, the time guard alone decides (nothing captured after the merge).
    const defaultHead =
      live.state === 'merged'
        ? await gh
            .getRepository(repo.owner_name, repo.repo_name)
            .then((r) => r.headSha)
            .catch((e: unknown) => {
              if (e instanceof ProviderError) return null;
              throw e;
            })
        : null;
    const observedAt = new Date();
    return actorTx(this.db, ctx, async (trx) => {
      // ADR-0116: the stored row as it stands before this write, held until commit, so a racing
      // refresh waits and the state change below compares with what was actually replaced.
      const previous = await lockPullRequestState(trx, id);
      if (!previous) throw notFound();
      const row = await trx
        .updateTable('pull_requests')
        .set({
          state: live.state,
          head_sha: live.headSha,
          // The trace from a deployed revision follows merge commits too (LIF-009).
          ...(live.mergeCommitSha ? { merge_commit_sha: live.mergeCommitSha } : {}),
          checks_status: checks.status,
          checks: JSON.stringify(checks.runs),
          checks_head_sha: checks.headSha,
          checks_completeness: checks.completeness,
          checks_total: checks.reportedTotal,
          observed_at: readStartedAt,
          needs_refresh: false,
        })
        .where('id', '=', id)
        .where('observed_at', '<=', readStartedAt)
        .returningAll()
        .executeTakeFirst();
      // A refresh that started later already recorded a newer read: keep it, attribute nothing.
      if (!row)
        return toPr(
          await trx
            .selectFrom('pull_requests')
            .selectAll()
            .where('id', '=', id)
            .executeTakeFirstOrThrow(),
        );
      // ADR-0116: a winning read that changed the stored state is an observed state change.
      await recordPullRequestState(trx, ctx, previous, live, readStartedAt, 'refresh');
      // KNW-010: knowledge read from this repository before the merge, at a revision other than
      // the default branch head, may be outdated. (Webhooks only flag the pull request for
      // refresh; this runs in the refreshing member's context.)
      if (live.state === 'merged')
        await this.ingest.markRepositoryStale(
          trx,
          ctx,
          pr.repository_id,
          {
            capturedBefore: live.mergedAt ? new Date(live.mergedAt) : observedAt,
            defaultHead,
          },
          { type: 'pull_request', id },
        );
      // ADR-0071: evidence of a pull request's checks names the head it was read for and how
      // much of it was read; the digest covers both, so identical runs on different heads (or
      // with different coverage) are separate evidence. Only complete reads can be green.
      if (checks.status === 'success' || checks.status === 'failure') {
        const observed = {
          status: checks.status,
          headSha: checks.headSha,
          completeness: checks.completeness,
          observedRuns: checks.runs.length,
          reportedTotal: checks.reportedTotal,
          runs: checks.runs,
        };
        const digest = `sha256:${createHash('sha256').update(JSON.stringify(observed)).digest('hex')}`;
        const already = await trx
          .selectFrom('evidence_records')
          .select('id')
          .where('subject_id', '=', id)
          .where('evidence_type', '=', 'ci_check')
          .where('content_sha256', '=', digest)
          .executeTakeFirst();
        if (!already) {
          const ev = await trx
            .insertInto('evidence_records')
            .values({
              tenant_id: ctx.scope.tenantId,
              company_id: row.company_id,
              subject_type: 'pull_request',
              subject_id: id,
              evidence_type: 'ci_check',
              origin: 'github:check-runs',
              artifact_uri: live.url,
              content_sha256: digest,
              summary: JSON.stringify(observed),
              verifier_id: ctx.scope.userId,
            })
            .returning('id')
            .executeTakeFirstOrThrow();
          await trx
            .insertInto('ci_check_observations')
            .values({
              tenant_id: ctx.scope.tenantId,
              company_id: row.company_id,
              evidence_id: ev.id,
              pull_request_id: id,
              head_sha: checks.headSha,
              status: checks.status,
              completeness: checks.completeness,
              observed_runs: checks.runs.length,
              reported_total: checks.reportedTotal,
              check_run_ids: checks.runs.flatMap((r) => (r.id === null ? [] : [r.id])),
              content_sha256: digest,
            })
            .execute();
        }
      }
      return toPr(row);
    });
  }

  /** One pull request as last read from GitHub (ADR-0071: with its check coverage). */
  async pullRequest(scope: TenantScope, id: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      const row = await trx
        .selectFrom('pull_requests')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!row) throw notFound();
      return toPr(row);
    });
  }

  // ------------------------------------------------------------------ webhooks (INT-011)
  /**
   * Unauthenticated entry point: verifies the HMAC signature with the connection's webhook secret
   * before anything is stored, records the delivery once (duplicates are no-ops), and marks
   * matching pull requests for refresh. Returns false for anything that is not a valid delivery.
   */
  async receiveGitHubWebhook(
    connectionId: string,
    raw: Buffer,
    headers: {
      signature: string | undefined;
      delivery: string | undefined;
      event: string | undefined;
    },
  ): Promise<'recorded' | 'duplicate' | 'rejected'> {
    if (
      !headers.delivery ||
      !headers.event ||
      headers.delivery.length > 100 ||
      headers.event.length > 100
    )
      return 'rejected';
    const target = await sql<{
      tenant_id: string;
      webhook_secret_ref: string | null;
      status: string;
    }>`SELECT * FROM auth.webhook_target(${connectionId}::uuid)`.execute(this.db);
    const t = target.rows[0];
    if (!t?.webhook_secret_ref || t.status !== 'active') return 'rejected';
    let secret: string;
    try {
      const ref = t.webhook_secret_ref;
      // A vault: secret belongs to the connection's company, read as the tenant's service principal.
      const companyId =
        vaultSecretName(ref) === null
          ? null
          : ((
              await withServiceTx(this.db, t.tenant_id, (trx) =>
                trx
                  .selectFrom('connections')
                  .select('company_id')
                  .where('id', '=', connectionId)
                  .executeTakeFirst(),
              )
            )?.company_id ?? null);
      secret = await this.secrets.resolve(ref, {
        tenantId: t.tenant_id,
        companyId,
        at: { serviceTenantId: t.tenant_id },
      });
    } catch (e) {
      if (!(e instanceof SecretUnavailable)) throw e;
      return 'rejected';
    }
    if (!verifyGitHubSignature(raw, headers.signature, secret)) return 'rejected';
    let payload: {
      action?: unknown;
      number?: unknown;
      pull_request?: { number?: unknown; merged?: unknown; updated_at?: unknown };
      issue?: { number?: unknown };
      repository?: { full_name?: unknown; id?: unknown };
      sender?: { login?: unknown };
      deployment?: { id?: unknown };
    };
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      return 'rejected';
    }
    const prNumber =
      typeof payload.number === 'number'
        ? payload.number
        : typeof payload.pull_request?.number === 'number'
          ? payload.pull_request.number
          : null;
    const repoName =
      typeof payload.repository?.full_name === 'string'
        ? payload.repository.full_name.slice(0, 200)
        : null;
    // WORK-003: an `issues` delivery flags the linked tasks for sync (never syncs here).
    const issueNumber =
      headers.event === 'issues' &&
      typeof payload.issue?.number === 'number' &&
      Number.isInteger(payload.issue.number) &&
      payload.issue.number > 0 &&
      payload.issue.number <= 2_147_483_647
        ? payload.issue.number
        : null;
    // ADR-0089: a `deployment_status` delivery prompts a read of that GitHub deployment (never
    // trusted for its state, never creates or finishes anything here).
    const deploymentId =
      headers.event === 'deployment_status' &&
      typeof payload.deployment?.id === 'number' &&
      Number.isSafeInteger(payload.deployment.id) &&
      payload.deployment.id > 0
        ? String(payload.deployment.id)
        : null;
    const summary = {
      action: typeof payload.action === 'string' ? payload.action.slice(0, 50) : null,
      prNumber,
      repository: repoName,
      ...(issueNumber !== null ? { issueNumber } : {}),
      ...(deploymentId !== null ? { deploymentId } : {}),
    };
    // ADR-0121: a close or reopen of a pull request is kept as a report (never as its state).
    const report =
      headers.event === 'pull_request' &&
      (summary.action === 'closed' || summary.action === 'reopened') &&
      prNumber !== null &&
      Number.isInteger(prNumber) &&
      prNumber > 0 &&
      prNumber <= 2_147_483_647 &&
      repoName
        ? pullRequestReport(payload, summary.action)
        : null;
    const digest = `sha256:${createHash('sha256').update(raw).digest('hex')}`;
    // Recording the delivery and flagging linked issues commit together, so a retried delivery
    // (a duplicate) never leaves a recorded issue change unflagged.
    return this.db.transaction().execute(async (trx) => {
      const r = await sql<{
        inserted: boolean;
      }>`SELECT auth.record_webhook(${connectionId}::uuid, ${headers.delivery}, ${headers.event}, ${digest}, ${JSON.stringify(summary)}::jsonb, ${repoName}, ${prNumber}) AS inserted`.execute(
        trx,
      );
      if (!r.rows[0]?.inserted) return 'duplicate' as const;
      if (issueNumber !== null && repoName)
        await sql`SELECT auth.flag_tracker_links(${connectionId}::uuid, ${headers.delivery}, ${repoName}, ${issueNumber}::integer)`.execute(
          trx,
        );
      if (report && repoName && prNumber !== null)
        await sql`SELECT auth.record_pull_request_event(${connectionId}::uuid, ${headers.delivery}, ${repoName}, ${report.repoId}, ${prNumber}::integer, ${report.action}, ${report.merged}::boolean, ${report.sender}, ${report.reportedAt}::timestamptz)`.execute(
          trx,
        );
      if (deploymentId !== null && repoName)
        await sql`SELECT auth.flag_deployment_status(${connectionId}::uuid, ${headers.delivery}, ${repoName}, ${deploymentId})`.execute(
          trx,
        );
      return 'recorded' as const;
    });
  }

  // ------------------------------------------------------------------ artifacts
  async artifact(scope: TenantScope, id: string) {
    const a = await withTenantTx(this.db, scope, (trx) =>
      trx
        .selectFrom('artifacts')
        .select(['content_type', 'bytes', 'sha256', 'kind'])
        .where('id', '=', id)
        .executeTakeFirst(),
    );
    if (!a) throw notFound();
    return a;
  }

  // ------------------------------------------------------------------ evidence (WORK-004)
  async taskEvidence(scope: TenantScope, taskId: string): Promise<In<typeof TaskEvidence>> {
    const detail = await this.runtime.getTask(scope, taskId);
    return withTenantTx(this.db, scope, async (trx) => {
      const t = detail.task;
      const repo = t.repositoryId
        ? await trx
            .selectFrom('repositories')
            .selectAll()
            .where('id', '=', t.repositoryId)
            .executeTakeFirst()
        : undefined;
      const brief = t.designBriefId
        ? await trx
            .selectFrom('design_briefs')
            .selectAll()
            .where('id', '=', t.designBriefId)
            .executeTakeFirst()
        : undefined;
      const concepts = brief ? await this.design.loadConcepts(trx, brief.id) : [];
      const prs = await trx
        .selectFrom('pull_requests')
        .selectAll()
        .where('task_id', '=', taskId)
        .orderBy('created_at')
        .execute();
      const subjects = [
        taskId,
        ...prs.map((p) => p.id),
        ...detail.runs.map((r) => r.id),
        ...(brief?.approved_concept_id ? [brief.approved_concept_id] : []),
      ];
      const ev = await trx
        .selectFrom('evidence_records')
        .selectAll()
        .where('subject_id', 'in', subjects)
        .orderBy('observed_at')
        .execute();
      return {
        task: t,
        repository: repo ? toRepository(repo) : null,
        designBrief: brief ? toBrief(brief) : null,
        approvedConcept: concepts.find((c) => c.id === brief?.approved_concept_id) ?? null,
        runs: detail.runs,
        pullRequests: prs.map(toPr),
        evidence: ev.map((e): In<typeof EvidenceItem> => ({
          id: e.id,
          subjectType: e.subject_type,
          subjectId: e.subject_id,
          evidenceType: e.evidence_type,
          origin: e.origin,
          artifactUri: e.artifact_uri,
          contentSha256: e.content_sha256,
          summary: e.summary as Record<string, unknown>,
          observedAt: iso(e.observed_at),
        })),
      };
    });
  }
}

/** GitHub's login grammar (and its `[bot]` accounts); anything else is not kept. */
const GITHUB_LOGIN = /^[A-Za-z0-9-]{1,39}(\[bot\])?$/;
/**
 * ADR-0121: what a verified `pull_request` close or reopen delivery reports, bounded: the
 * sender's login when it is one, for a close whether the payload said merged, the pull
 * request's `updated_at`, and the repository id to bind it with. Provider text, never state.
 */
function pullRequestReport(
  payload: {
    pull_request?: { merged?: unknown; updated_at?: unknown };
    repository?: { id?: unknown };
    sender?: { login?: unknown };
  },
  action: 'closed' | 'reopened',
) {
  const login = payload.sender?.login;
  const updated = payload.pull_request?.updated_at;
  const at =
    typeof updated === 'string' && updated.length <= 40 && !Number.isNaN(Date.parse(updated))
      ? new Date(updated).toISOString()
      : null;
  const repoId = payload.repository?.id;
  return {
    action,
    merged:
      action === 'closed' && typeof payload.pull_request?.merged === 'boolean'
        ? payload.pull_request.merged
        : null,
    sender: typeof login === 'string' && GITHUB_LOGIN.test(login) ? login : null,
    reportedAt: at,
    repoId: typeof repoId === 'number' && Number.isSafeInteger(repoId) ? String(repoId) : null,
  };
}
