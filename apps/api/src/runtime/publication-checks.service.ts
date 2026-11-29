import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  PublicationEvidenceAttach,
  RunPublicationCheck,
  RunPublicationChecks,
  TaskPublicationEvidence,
} from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import {
  isCheckViolation,
  isUniqueViolation,
  withTenantTx,
  type DB as Schema,
  type RunPublicationChecksTable,
  type TaskPublicationEvidenceTable,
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
import { recordChange } from '../audit/record.js';

type In<T extends z.ZodType> = z.infer<T>;
type Trx = Transaction<Schema>;
type Refusal = NonNullable<In<typeof RunPublicationChecks>['refusal']>;
type Check = In<typeof RunPublicationCheck>;
type Attached = In<typeof TaskPublicationEvidence>;
type AttachedRow = Selectable<TaskPublicationEvidenceTable> & {
  owner_name: string;
  repo_name: string;
  branch: string;
  expected: unknown;
  observed: unknown;
  observed_at: Date;
};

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

/** ADR-0170: why a verified pull request was not attached (nothing was recorded). */
const unattachable = (reason: string, detail: string) =>
  new DomainError('publication_evidence_unavailable', `${detail} Nothing was attached.`, {
    reason,
  });

function toAttached(r: AttachedRow): Attached {
  const expected = r.expected as Check['expected'];
  const observed = r.observed as Check['observed'];
  return {
    id: r.id,
    evidenceId: r.evidence_id,
    taskId: r.task_id,
    runId: r.run_id,
    attemptSeq: r.authorization_seq,
    repository: `${r.owner_name}/${r.repo_name}`,
    pullRequest: { number: r.pull_request_number, url: r.pull_request_url },
    headSha: r.head_sha,
    baseSha: expected.baseSha,
    treeSha: observed.treeSha,
    branch: r.branch,
    selectedCheckId: r.selected_check_id,
    observationCheckId: r.observation_check_id,
    observedAt: iso(r.observed_at),
    attachedBy: r.attached_by,
    attachedAt: iso(r.attached_at),
  };
}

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
        attachments: (
          await this.attachments(trx, scope.tenantId)
            .where('e.run_id', '=', runId)
            .orderBy('e.attached_at', 'desc')
            .orderBy('e.id', 'desc')
            .limit(LISTED)
            .execute()
        ).map(toAttached),
      };
    });
  }

  /** Attachments with the repository and the fresh observation they were made from. */
  private attachments(trx: Trx, tenantId: string) {
    return trx
      .selectFrom('task_publication_evidence as e')
      .innerJoin('repositories as r', (j) =>
        j.onRef('r.tenant_id', '=', 'e.tenant_id').onRef('r.id', '=', 'e.repository_id'),
      )
      .innerJoin('run_publication_checks as o', (j) =>
        j.onRef('o.tenant_id', '=', 'e.tenant_id').onRef('o.id', '=', 'e.observation_check_id'),
      )
      .selectAll('e')
      .select([
        'r.owner_name',
        'r.repo_name',
        'o.branch',
        'o.expected',
        'o.observed',
        'o.checked_at as observed_at',
      ])
      .where('e.tenant_id', '=', tenantId);
  }

  /**
   * ADR-0170: "Attach verified PR to task". The selected check must be a verified observation of
   * the run's latest publication attempt at the pull request and head the person saw. GitHub is
   * compared again (outside any transaction) against the same run, attempt, base, branch, tree
   * and pull request head; only an identical verified answer is recorded, as one fresh dated
   * observation, one task evidence record and the link between them, after the local target is
   * re-checked under the task lock. A repeated or concurrent attachment returns the one record
   * (`created: false`). Nothing here records a pull request, emits a run event or changes the
   * run's outcome, tests, acceptance or merge authority.
   */
  async attach(
    ctx: { scope: TenantScope; correlationId: string },
    runId: string,
    checkId: string,
    input: In<typeof PublicationEvidenceAttach>,
  ): Promise<{ created: boolean; attached: Attached }> {
    const { scope } = ctx;
    const existing = (trx: Trx, sel: Selectable<RunPublicationChecksTable>) =>
      this.attachments(trx, scope.tenantId)
        .where('e.run_id', '=', runId)
        .where('e.authorization_seq', '=', sel.authorization_seq)
        .where('e.pull_request_number', '=', input.pullRequestNumber)
        .where('e.head_sha', '=', input.headSha)
        .executeTakeFirst();
    // 1. The selected observation and the run's target now.
    const first = await withTenantTx(this.db, scope, async (trx) => {
      const sel = await this.selected(trx, scope.tenantId, runId, checkId, input);
      const done = await existing(trx, sel);
      if (done) return { kind: 'done' as const, done };
      const t = await this.target(trx, scope.tenantId, runId);
      const target = this.sameTarget(t, sel);
      const client = await this.eng.repositoryClient(trx, scope.tenantId, target.repo);
      return { kind: 'compare' as const, sel, target, ...client };
    });
    if (first.kind === 'done') return { created: false, attached: toAttached(first.done) };
    const { sel, target, service, secret } = first;
    if (!isPublicationReader(service)) throw unattachable('no_connection', REFUSAL.no_connection);

    // 2. The provider, compared again (reads only, no transaction held).
    const { rows: clock } = await sql<{ now: Date }>`SELECT clock_timestamp() AS now`.execute(
      this.db,
    );
    const startedAt = new Date(clock[0]?.now ?? Date.now());
    const seen = await inspectPublication(service, target.repo.owner_name, target.repo.repo_name, {
      branch: target.branch,
      baseSha: target.baseSha,
      baseBranch: target.baseBranch,
      changes: target.files,
    });
    const was = toCheck(sel);
    const pr = seen.observed.pullRequest;
    if (seen.outcome !== 'verified' || !pr)
      throw unattachable(
        seen.outcome,
        `GitHub no longer shows the verified pull request (${seen.outcome.replace(/_/g, ' ')}${
          seen.detail ? `: ${redact(seen.detail, secret ? [secret] : []).slice(0, 200)}` : ''
        }).`,
      );
    if (
      pr.number !== input.pullRequestNumber ||
      pr.headSha !== input.headSha ||
      pr.url !== was.pullRequest?.url ||
      pr.baseBranch !== was.expected.baseBranch ||
      seen.expected.baseSha !== was.expected.baseSha ||
      seen.expected.treeSha !== was.expected.treeSha ||
      seen.observed.treeSha !== was.observed.treeSha
    )
      throw unattachable(
        'pull_request_changed',
        'GitHub now shows another pull request, head, base or tree than the check you selected. Check again.',
      );

    // 3. Under the task lock: the same local target, then one observation, evidence and link.
    try {
      return await withTenantTx(this.db, scope, async (trx) => {
        const run = await trx
          .selectFrom('agent_runs')
          .select(['task_id'])
          .where('tenant_id', '=', scope.tenantId)
          .where('id', '=', runId)
          .executeTakeFirst();
        if (!run) throw notFound();
        await trx
          .selectFrom('tasks')
          .select('id')
          .where('tenant_id', '=', scope.tenantId)
          .where('id', '=', run.task_id)
          .forUpdate()
          .executeTakeFirst();
        const again = await existing(trx, sel);
        if (again) return { created: false, attached: toAttached(again) };
        const now = this.sameTarget(await this.target(trx, scope.tenantId, runId), sel);
        if (now.repo.id !== target.repo.id || now.repo.connection_id !== target.repo.connection_id)
          throw unattachable(
            'target_changed',
            'The task’s repository or its connection changed during the comparison.',
          );
        const obs = await trx
          .insertInto('run_publication_checks')
          .values({
            tenant_id: scope.tenantId,
            company_id: target.companyId,
            run_id: runId,
            authorization_seq: sel.authorization_seq,
            repository_id: target.repo.id,
            branch: target.branch,
            outcome: 'verified',
            expected: JSON.stringify(seen.expected),
            observed: JSON.stringify(seen.observed),
            comparison: JSON.stringify(seen.comparison),
            detail: null,
            pull_request_number: pr.number,
            pull_request_url: pr.url.slice(0, 300),
            checked_by: scope.userId,
            started_at: startedAt,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        const repository = `${target.repo.owner_name}/${target.repo.repo_name}`;
        const ev = await trx
          .insertInto('evidence_records')
          .values({
            tenant_id: scope.tenantId,
            company_id: target.companyId,
            subject_type: 'task',
            subject_id: run.task_id,
            evidence_type: 'publication_observation',
            origin: 'github',
            artifact_uri: pr.url.slice(0, 300),
            // What was observed at a time; not a recorded publication (ADR-0170).
            summary: JSON.stringify({
              observation: 'verified_pull_request',
              repository,
              pullRequest: { number: pr.number, url: pr.url.slice(0, 300) },
              headSha: pr.headSha,
              baseSha: seen.expected.baseSha,
              treeSha: seen.observed.treeSha,
              branch: target.branch,
              baseBranch: target.baseBranch,
              runId,
              attemptSeq: sel.authorization_seq,
              selectedCheckId: sel.id,
              observationCheckId: obs.id,
            }),
            verifier_id: scope.userId,
            observed_at: obs.checked_at,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        const link = await trx
          .insertInto('task_publication_evidence')
          .values({
            tenant_id: scope.tenantId,
            company_id: target.companyId,
            task_id: run.task_id,
            run_id: runId,
            authorization_seq: sel.authorization_seq,
            selected_check_id: sel.id,
            observation_check_id: obs.id,
            evidence_id: ev.id,
            repository_id: target.repo.id,
            pull_request_number: pr.number,
            pull_request_url: pr.url.slice(0, 300),
            head_sha: pr.headSha,
            attached_by: scope.userId,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        await recordChange(trx, {
          tenantId: scope.tenantId,
          actorId: scope.userId,
          correlationId: ctx.correlationId,
          action: 'task.publication_evidence.attached',
          resourceType: 'task',
          resourceId: run.task_id,
          metadata: {
            runId,
            attemptSeq: sel.authorization_seq,
            evidenceId: ev.id,
            selectedCheckId: sel.id,
            observationCheckId: obs.id,
            repository,
            pullRequestNumber: pr.number,
            headSha: pr.headSha,
          },
          event: {
            type: 'TaskPublicationEvidenceAttached',
            version: 1,
            payload: { taskId: run.task_id, runId, evidenceId: ev.id },
          },
        });
        const row = await this.attachments(trx, scope.tenantId)
          .where('e.id', '=', link.id)
          .executeTakeFirstOrThrow();
        return { created: true, attached: toAttached(row) };
      });
    } catch (e) {
      // A concurrent attachment of the same observation committed first: return it.
      if (isUniqueViolation(e)) {
        const row = await withTenantTx(this.db, scope, (trx) => existing(trx, sel));
        if (row) return { created: false, attached: toAttached(row) };
      }
      // The database re-checks every link and a pull request the run recorded meanwhile.
      if (isCheckViolation(e))
        throw unattachable(
          'pull_request_recorded',
          'The run recorded its pull request, or the checks changed, while GitHub was compared.',
        );
      throw e;
    }
  }

  /** The verified check the person selected, as they saw it (412 when it is not that one). */
  private async selected(
    trx: Trx,
    tenantId: string,
    runId: string,
    checkId: string,
    input: In<typeof PublicationEvidenceAttach>,
  ) {
    const sel = await trx
      .selectFrom('run_publication_checks')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', runId)
      .where('id', '=', checkId)
      .executeTakeFirst();
    if (!sel) throw notFound();
    const c = toCheck(sel);
    if (c.outcome !== 'verified' || !c.pullRequest || !c.observed.pullRequest)
      throw unattachable('not_verified', 'Only a verified check can be attached to the task.');
    if (
      c.pullRequest.number !== input.pullRequestNumber ||
      c.observed.pullRequest.headSha !== input.headSha
    )
      throw new DomainError(
        'precondition_failed',
        'That check is not at the pull request and head shown. Reload the run; nothing was attached.',
      );
    return sel;
  }

  /** The run's target, held to the attempt, branch and base the selected check compared. */
  private sameTarget(
    t: Awaited<ReturnType<PublicationChecksService['target']>>,
    sel: Selectable<RunPublicationChecksTable>,
  ): Target {
    if (!t.target)
      throw unattachable(
        t.refusal ?? 'nothing_to_compare',
        REFUSAL[t.refusal ?? 'nothing_to_compare'],
      );
    const expected = sel.expected as Check['expected'];
    if (
      t.target.attempt.seq !== sel.authorization_seq ||
      t.target.branch !== sel.branch ||
      t.target.baseSha !== expected.baseSha ||
      t.target.baseBranch !== expected.baseBranch ||
      t.target.repo.id !== sel.repository_id
    )
      throw unattachable(
        'target_changed',
        'The run’s publication attempt, branch, base or repository is not the one this check compared.',
      );
    return t.target;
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
