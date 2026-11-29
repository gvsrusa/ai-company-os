import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { z } from 'zod';
import type { RunPublicationCheck, RunPublicationChecks } from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import {
  withTenantTx,
  type DB as Schema,
  type RunPublicationChecksTable,
  type TenantScope,
} from '@aicos/database';
import {
  inspectPublication,
  isPublicationReader,
  redact,
  type PublicationInspection,
} from '@aicos/integrations';
import { DB } from '../tokens.js';
import { EngineeringService } from '../engineering/engineering.service.js';

type In<T extends z.ZodType> = z.infer<T>;
type Trx = Transaction<Schema>;
type Refusal = NonNullable<In<typeof RunPublicationChecks>['refusal']>;
type Check = In<typeof RunPublicationCheck>;

/** Most observations kept per run (each check is a person's deliberate read). */
export const PUBLICATION_CHECKS_PER_RUN_MAX = 100;
const LISTED = 20;

const REFUSAL: Record<Refusal['code'], string> = {
  not_terminal: 'The run has not ended; its publication may still be in progress.',
  no_publication: 'This run never started a publication, so nothing could have reached GitHub.',
  pull_request_recorded:
    'The run recorded its pull request; its evidence already shows what was published.',
  nothing_to_compare: 'The run recorded no prepared workspace or no files to compare with GitHub.',
  artifact_unverified:
    'A recorded file of this run is missing or does not hold its digest, so the expected code is unknown.',
  no_connection: 'The task has no GitHub repository with an active connection to read.',
};

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const iso = (d: Date | string) => new Date(d).toISOString();
const sha256 = (b: Buffer) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
const MISMATCH = new Set([
  'branch_other_parent',
  'branch_other_tree',
  'pull_request_head_moved',
  'pull_request_retargeted',
  'pull_request_closed',
  'pull_request_other_repository',
]);

interface Target {
  runId: string;
  companyId: string;
  attempt: { seq: number; authorizedAt: Date };
  repo: Selectable<Schema['repositories']>;
  branch: string;
  baseSha: string;
  baseBranch: string;
  files: { path: string; content: string | null }[];
}

function toCheck(r: Selectable<RunPublicationChecksTable>): Check {
  const observed = r.observed as Check['observed'];
  return {
    id: r.id,
    outcome: r.outcome,
    effect:
      r.outcome === 'verified' ? 'verified' : MISMATCH.has(r.outcome) ? 'mismatch' : 'unresolved',
    attemptSeq: r.authorization_seq,
    branch: r.branch,
    expected: r.expected as Check['expected'],
    observed,
    comparison: r.comparison as Check['comparison'],
    detail: r.detail,
    pullRequest:
      r.outcome === 'verified' && r.pull_request_number !== null && r.pull_request_url !== null
        ? { number: r.pull_request_number, url: r.pull_request_url }
        : null,
    checkedBy: r.checked_by,
    startedAt: iso(r.started_at),
    checkedAt: iso(r.checked_at),
  };
}

/**
 * ADR-0167: "Check publication on GitHub" for a terminal run whose publication was authorized
 * but recorded no pull request. The check only reads the provider (branch, pull requests, the
 * pinned base's tree) and compares them, with verified publication's rules, against the run's
 * pinned base and verified final files. Each check is stored as a dated observation of the run's
 * latest publication attempt. Nothing here records a pull request, emits a run event, moves the
 * task or changes the run: a verified match only links the founder to the exact pull request.
 */
@Injectable()
export class PublicationChecksService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(EngineeringService) private readonly eng: EngineeringService,
  ) {}

  /** Why the run cannot be checked, or what to compare (from the run's own records). */
  private async target(
    trx: Trx,
    tenantId: string,
    runId: string,
  ): Promise<{
    refusal: Refusal['code'] | null;
    target: Target | null;
    attempt: Target['attempt'] | null;
  }> {
    const run = await trx
      .selectFrom('agent_runs as r')
      .innerJoin('tasks as t', (j) =>
        j.onRef('t.tenant_id', '=', 'r.tenant_id').onRef('t.id', '=', 'r.task_id'),
      )
      .select(['r.id', 'r.company_id', 'r.state', 't.repository_id'])
      .where('r.tenant_id', '=', tenantId)
      .where('r.id', '=', runId)
      .executeTakeFirst();
    if (!run) throw notFound();
    const auth = await trx
      .selectFrom('run_effect_authorizations')
      .select(['seq', 'authorized_at'])
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', runId)
      .where('kind', '=', 'publication')
      .orderBy('seq', 'desc')
      .limit(1)
      .executeTakeFirst();
    const attempt = auth ? { seq: auth.seq, authorizedAt: auth.authorized_at } : null;
    const refuse = (code: Refusal['code']) => ({ refusal: code, target: null, attempt });
    if (!['succeeded', 'failed', 'cancelled'].includes(run.state)) return refuse('not_terminal');
    if (!attempt) return refuse('no_publication');
    const pr = await trx
      .selectFrom('pull_requests')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', runId)
      .executeTakeFirst();
    const opened = await trx
      .selectFrom('run_events')
      .select('seq')
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', runId)
      .where('type', '=', 'PR_OPENED')
      .executeTakeFirst();
    if (pr || opened) return refuse('pull_request_recorded');
    const prepared = await trx
      .selectFrom('run_events')
      .select('payload')
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', runId)
      .where('type', '=', 'WORKSPACE_PREPARED')
      .orderBy('seq')
      .limit(1)
      .executeTakeFirst();
    const p = (prepared?.payload ?? null) as {
      baseSha?: unknown;
      defaultBranch?: unknown;
      branch?: unknown;
    } | null;
    if (
      !p ||
      typeof p.baseSha !== 'string' ||
      !/^[0-9a-f]{40}$/.test(p.baseSha) ||
      typeof p.defaultBranch !== 'string' ||
      !p.defaultBranch
    )
      return refuse('nothing_to_compare');
    // The run's final files as publication builds them (ADR-0127): inherited files first, then
    // its own successful writes; the last operation on a path wins. Each written file must hold
    // its digest; ADR-0164 deletions (inherited or its own) remove the path.
    const { rows } = await sql<{
      path: string | null;
      deleted: boolean;
      digest: string | null;
      bytes: Buffer | null;
      stored: string | null;
    }>`
      SELECT f.path, coalesce(to_jsonb(f)->>'deleted', 'false') = 'true' AS deleted,
             f.sha256 AS digest, a.bytes, a.sha256 AS stored, f.ordinal AS o, -1 AS seq
        FROM run_file_start_files f
        LEFT JOIN artifacts a ON a.tenant_id = f.tenant_id AND a.id = f.artifact_id AND a.run_id = f.run_id
       WHERE f.tenant_id = ${tenantId}::uuid AND f.run_id = ${runId}::uuid
      UNION ALL
      SELECT e.payload->>'path', e.payload->>'tool' = 'workspace_delete', e.payload->>'sha256',
             a.bytes, a.sha256, 0, e.seq
        FROM run_events e
        LEFT JOIN artifacts a ON a.tenant_id = e.tenant_id AND a.run_id = e.run_id
              AND a.id::text = e.payload->>'artifactId'
       WHERE e.tenant_id = ${tenantId}::uuid AND e.run_id = ${runId}::uuid
         AND e.type = 'TOOL_SUCCEEDED'
         AND e.payload->>'tool' IN ('workspace_write', 'workspace_edit', 'workspace_delete')
       ORDER BY seq, o`.execute(trx);
    const files = new Map<string, string | null>();
    for (const r of rows) {
      if (typeof r.path !== 'string' || !r.path) return refuse('artifact_unverified');
      if (r.deleted) {
        files.set(r.path, null);
        continue;
      }
      if (!r.digest || !r.bytes) return refuse('artifact_unverified');
      const bytes = Buffer.from(r.bytes);
      const content = bytes.toString('utf8');
      if (
        sha256(bytes) !== r.digest ||
        r.stored !== r.digest ||
        sha256(Buffer.from(content, 'utf8')) !== r.digest
      )
        return refuse('artifact_unverified');
      files.set(r.path, content);
    }
    if (files.size === 0) return refuse('nothing_to_compare');
    const repo = run.repository_id
      ? await trx
          .selectFrom('repositories')
          .selectAll()
          .where('tenant_id', '=', tenantId)
          .where('id', '=', run.repository_id)
          .executeTakeFirst()
      : undefined;
    if (!repo || repo.provider !== 'github' || !repo.connection_id) return refuse('no_connection');
    const conn = await trx
      .selectFrom('connections')
      .select(['status', 'provider'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', repo.connection_id)
      .executeTakeFirst();
    if (conn?.status !== 'active' || conn.provider !== 'github') return refuse('no_connection');
    // ADR-0122: the branch recorded when the workspace was prepared, else the legacy rule.
    const full = `aicos/run-${runId}`;
    return {
      refusal: null,
      attempt,
      target: {
        runId,
        companyId: run.company_id,
        attempt,
        repo,
        branch: p.branch === full ? full : `aicos/run-${runId.slice(0, 8)}`,
        baseSha: p.baseSha,
        baseBranch: p.defaultBranch,
        files: [...files].map(([path, content]) => ({ path, content })),
      },
    };
  }

  async list(scope: TenantScope, runId: string): Promise<In<typeof RunPublicationChecks>> {
    return withTenantTx(this.db, scope, async (trx) => {
      const { refusal, attempt } = await this.target(trx, scope.tenantId, runId);
      const rows = await trx
        .selectFrom('run_publication_checks')
        .selectAll()
        .where('tenant_id', '=', scope.tenantId)
        .where('run_id', '=', runId)
        .orderBy('checked_at', 'desc')
        .orderBy('id', 'desc')
        .limit(LISTED)
        .execute();
      const count = await trx
        .selectFrom('run_publication_checks')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('tenant_id', '=', scope.tenantId)
        .where('run_id', '=', runId)
        .executeTakeFirst();
      // A run with a recorded pull request keeps its earlier observations visible.
      return {
        runId,
        checkable: refusal === null,
        refusal: refusal ? { code: refusal, message: REFUSAL[refusal] } : null,
        attempt: attempt ? { seq: attempt.seq, authorizedAt: iso(attempt.authorizedAt) } : null,
        checks: rows.map(toCheck),
        checkCount: Number(count?.n ?? 0),
      };
    });
  }

  async check(scope: TenantScope, runId: string): Promise<Check> {
    // 1. What to compare, and a reader for the repository (credentials resolved under RLS).
    const { target, service, secret } = await withTenantTx(this.db, scope, async (trx) => {
      const t = await this.target(trx, scope.tenantId, runId);
      if (!t.target)
        throw new DomainError(
          'publication_check_unavailable',
          REFUSAL[t.refusal ?? 'nothing_to_compare'],
          { reason: t.refusal },
        );
      const n = await trx
        .selectFrom('run_publication_checks')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('tenant_id', '=', scope.tenantId)
        .where('run_id', '=', runId)
        .executeTakeFirst();
      if (Number(n?.n ?? 0) >= PUBLICATION_CHECKS_PER_RUN_MAX)
        throw new DomainError(
          'publication_check_unavailable',
          `This run already has ${PUBLICATION_CHECKS_PER_RUN_MAX} publication checks.`,
          { reason: 'too_many_checks' },
        );
      const client = await this.eng.repositoryClient(trx, scope.tenantId, t.target.repo);
      return { target: t.target, ...client };
    });
    if (!isPublicationReader(service))
      throw new DomainError('publication_check_unavailable', REFUSAL.no_connection, {
        reason: 'no_connection',
      });

    // 2. The provider reads, outside any transaction (no write of any kind).
    const { rows: clock } = await sql<{ now: Date }>`SELECT clock_timestamp() AS now`.execute(
      this.db,
    );
    const startedAt = new Date(clock[0]?.now ?? Date.now());
    const seen: PublicationInspection = await inspectPublication(
      service,
      target.repo.owner_name,
      target.repo.repo_name,
      {
        branch: target.branch,
        baseSha: target.baseSha,
        baseBranch: target.baseBranch,
        changes: target.files,
      },
    );
    const detail = seen.detail ? redact(seen.detail, secret ? [secret] : []).slice(0, 500) : null;
    const pr = seen.outcome === 'verified' ? seen.observed.pullRequest : null;

    // 3. The dated observation of this run's latest publication attempt.
    return withTenantTx(this.db, scope, async (trx) => {
      const row = await trx
        .insertInto('run_publication_checks')
        .values({
          tenant_id: scope.tenantId,
          company_id: target.companyId,
          run_id: target.runId,
          authorization_seq: target.attempt.seq,
          repository_id: target.repo.id,
          branch: target.branch,
          outcome: seen.outcome,
          expected: JSON.stringify(seen.expected),
          observed: JSON.stringify(seen.observed),
          comparison: JSON.stringify(seen.comparison),
          detail,
          pull_request_number: pr?.number ?? null,
          pull_request_url: pr?.url.slice(0, 300) ?? null,
          checked_by: scope.userId,
          started_at: startedAt,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      return toCheck(row);
    });
  }
}
