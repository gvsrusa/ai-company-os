import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  Connection,
  ConnectionCreate,
  EvidenceItem,
  PullRequest,
  TaskEvidence,
} from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import {
  GitHubRepositoryService,
  ProviderError,
  redact,
  resolveTenantSecret,
  tenantMayUse,
  tenantSecretPrefix,
  SecretUnavailable,
  verifyGitHubSignature,
} from '@aicos/integrations';
import {
  withTenantTx,
  type ConnectionsTable,
  type DB as Schema,
  type PullRequestsTable,
  type TenantScope,
} from '@aicos/database';
import { DB, GITHUB_CLIENT } from '../tokens.js';
import { recordChange } from '../audit/record.js';
import { toRepository } from '../catalog/catalog.mappers.js';
import { DesignService } from '../design/design.service.js';
import { RuntimeService } from '../runtime/runtime.service.js';
import { KnowledgeIngestService } from '../knowledge/knowledge-ingest.service.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
export interface Ctx {
  scope: TenantScope;
  correlationId: string;
}
const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const iso = (d: Date) => d.toISOString();

const toConnection = (c: Selectable<ConnectionsTable>): In<typeof Connection> => ({
  id: c.id,
  companyId: c.company_id,
  provider: c.provider,
  displayName: c.display_name,
  credentialRef: c.credential_ref,
  webhookSecretRef: c.webhook_secret_ref,
  status: c.status,
  accountLogin: c.account_login,
  capabilities: c.capabilities,
  lastVerifiedAt: c.last_verified_at ? iso(c.last_verified_at) : null,
  lastError: c.last_error,
  version: c.version,
  createdAt: iso(c.created_at),
});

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
  checks: p.checks,
  observedAt: iso(p.observed_at),
  needsRefresh: p.needs_refresh,
});

/** Builds the GitHub adapter for a token; the API injects it so tests can point it elsewhere. */
export type GitHubClientFactory = (token: string) => GitHubRepositoryService;
export const defaultGitHubClient: GitHubClientFactory = (token) =>
  new GitHubRepositoryService(token);

/** Turns a credential problem into a stable, secret-free API error. */
export function github(
  ref: string,
  tenantId: string,
  client: GitHubClientFactory,
): { gh: GitHubRepositoryService; token: string } {
  try {
    const token = resolveTenantSecret(ref, tenantId);
    return { gh: client(token), token };
  } catch (e) {
    if (e instanceof SecretUnavailable)
      throw new DomainError(
        'conflict',
        tenantMayUse(ref, tenantId)
          ? `The connection's credential (${ref}) is not available to the API.`
          : `The connection's credential (${ref}) is not permitted for this organization.`,
      );
    throw e;
  }
}

function providerError(e: unknown, token: string): never {
  if (e instanceof ProviderError) {
    if (e.transient)
      throw new DomainError('not_ready', 'GitHub is unavailable right now. Try again shortly.');
    throw new DomainError('conflict', redact(`GitHub refused the request: ${e.message}`, [token]));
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
    // Secret references are chosen by the tenant: only its own namespace or operator-shared refs.
    const refused = [
      ['credentialRef', input.credentialRef],
      ['webhookSecretRef', input.webhookSecretRef],
    ].filter(
      (x): x is [string, string] =>
        typeof x[1] === 'string' && !tenantMayUse(x[1], ctx.scope.tenantId),
    );
    if (refused.length)
      throw new DomainError(
        'validation_failed',
        `Secret references must be in this organization's namespace (env:${tenantSecretPrefix(ctx.scope.tenantId)}…) or shared by the operator.`,
        {
          errors: refused.map(([path]) => ({
            path,
            message: 'reference not permitted for this organization',
          })),
        },
      );
    const c = await trx
      .insertInto('connections')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: companyId,
        provider: 'github',
        display_name: input.displayName,
        credential_ref: input.credentialRef,
        webhook_secret_ref: input.webhookSecretRef,
        created_by: ctx.scope.userId,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.audit(
      trx,
      ctx,
      'connection.created',
      'connection',
      c.id,
      { provider: 'github', credentialRef: c.credential_ref },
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
    let update: Partial<{
      status: 'active' | 'failed';
      account_login: string | null;
      capabilities: string[];
      last_verified_at: Date;
      last_error: string | null;
    }>;
    try {
      const { gh, token } = github(c.credential_ref, ctx.scope.tenantId, this.githubClient);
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
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const row = await trx
        .updateTable('connections')
        .set(update)
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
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
  /** Reconciles a registered repository with GitHub: verified, unreachable — never assumed. */
  async verifyRepository(ctx: Ctx, repositoryId: string, connectionId: string) {
    const { repo, conn } = await withTenantTx(this.db, ctx.scope, async (trx) => {
      const repo = await trx
        .selectFrom('repositories')
        .selectAll()
        .where('id', '=', repositoryId)
        .executeTakeFirst();
      const conn = await trx
        .selectFrom('connections')
        .selectAll()
        .where('id', '=', connectionId)
        .executeTakeFirst();
      if (!repo || !conn || conn.company_id !== repo.company_id) throw notFound();
      if (conn.status !== 'active')
        throw new DomainError('conflict', 'Verify the connection before using it.');
      return { repo, conn };
    });
    const { gh, token } = github(conn.credential_ref, ctx.scope.tenantId, this.githubClient);
    let info: Awaited<ReturnType<typeof gh.getRepository>> | undefined;
    let status: 'verified' | 'unreachable' = 'verified';
    try {
      info = await gh.getRepository(repo.owner_name, repo.repo_name);
    } catch (e) {
      if (e instanceof ProviderError && (e.status === 404 || e.status === 403))
        status = 'unreachable';
      else providerError(e, token);
    }
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const row = await trx
        .updateTable('repositories')
        .set({
          verification_status: status,
          observed_at: new Date(),
          connection_id: connectionId,
          source_system: 'github',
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
    const { pr, repo, conn } = await withTenantTx(this.db, ctx.scope, async (trx) => {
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
      if (!conn) throw new DomainError('conflict', 'The repository has no active connection.');
      return { pr, repo, conn };
    });
    const { gh, token } = github(conn.credential_ref, ctx.scope.tenantId, this.githubClient);
    const live = await gh
      .getPullRequest(repo.owner_name, repo.repo_name, pr.number)
      .catch((e: unknown) => providerError(e, token));
    const checks = await gh
      .getChecks(repo.owner_name, repo.repo_name, live.headSha)
      .catch((e: unknown) => providerError(e, token));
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
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const row = await trx
        .updateTable('pull_requests')
        .set({
          state: live.state,
          head_sha: live.headSha,
          checks_status: checks.status,
          checks: JSON.stringify(checks.runs),
          observed_at: observedAt,
          needs_refresh: false,
        })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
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
      if (checks.status === 'success' || checks.status === 'failure') {
        const digest = `sha256:${createHash('sha256').update(JSON.stringify(checks.runs)).digest('hex')}`;
        const already = await trx
          .selectFrom('evidence_records')
          .select('id')
          .where('subject_id', '=', id)
          .where('evidence_type', '=', 'ci_check')
          .where('content_sha256', '=', digest)
          .executeTakeFirst();
        if (!already) {
          await trx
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
              summary: JSON.stringify({
                status: checks.status,
                headSha: live.headSha,
                runs: checks.runs,
              }),
              verifier_id: ctx.scope.userId,
            })
            .execute();
        }
      }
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
      secret = resolveTenantSecret(t.webhook_secret_ref, t.tenant_id);
    } catch {
      return 'rejected';
    }
    if (!verifyGitHubSignature(raw, headers.signature, secret)) return 'rejected';
    let payload: {
      action?: unknown;
      number?: unknown;
      pull_request?: { number?: unknown };
      repository?: { full_name?: unknown };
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
    const summary = {
      action: typeof payload.action === 'string' ? payload.action.slice(0, 50) : null,
      prNumber,
      repository: repoName,
    };
    const digest = `sha256:${createHash('sha256').update(raw).digest('hex')}`;
    const r = await sql<{
      inserted: boolean;
    }>`SELECT auth.record_webhook(${connectionId}::uuid, ${headers.delivery}, ${headers.event}, ${digest}, ${JSON.stringify(summary)}::jsonb, ${repoName}, ${prNumber}) AS inserted`.execute(
      this.db,
    );
    return r.rows[0]?.inserted ? 'recorded' : 'duplicate';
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
        designBrief: brief
          ? {
              id: brief.id,
              projectId: brief.project_id,
              title: brief.title,
              problem: brief.problem,
              audience: brief.audience,
              journeys: brief.journeys,
              acceptanceCriteria: brief.acceptance_criteria,
              status: brief.status,
              approvedConceptId: brief.approved_concept_id,
              version: brief.version,
              createdAt: iso(brief.created_at),
            }
          : null,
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
