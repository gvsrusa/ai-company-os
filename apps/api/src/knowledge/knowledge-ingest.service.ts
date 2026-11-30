import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { z } from 'zod';
import type { Logger } from 'pino';
import type {
  KnowledgeIngestFailure,
  KnowledgeIngestFailureList,
  KnowledgeSummaryRebuildResult,
  KnowledgeSummaryRecovery,
} from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import {
  withTenantTx,
  type DB as Schema,
  type InterfacesTable,
  type KnowledgeIngestFailuresTable,
  type KnowledgeIngestSubjectType,
  type TaskAcceptanceReceiptsTable,
  type TasksTable,
  type TenantScope,
} from '@aicos/database';
import { DB, LOGGER } from '../tokens.js';
import { lockForCorrection } from './knowledge.service.js';
import { recordChange } from '../audit/record.js';
import type { ActorCtx } from '../common/actor-tx.js';
import {
  acceptanceSummaryBody,
  type Assessed,
  type SummaryEvidence,
} from './acceptance-summary.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
export type Ctx = ActorCtx;

/** Operations listed in an API-spec fact; the full contract stays at the source URI. */
const MAX_LISTED_OPERATIONS = 300;

interface Operation {
  method: string;
  path: string;
  operationId: string | null;
  summary: string | null;
}

const sqlState = (e: unknown): string | null =>
  typeof e === 'object' && e !== null && 'code' in e && typeof e.code === 'string'
    ? e.code.slice(0, 20)
    : null;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

type Recovery = In<typeof KnowledgeSummaryRecovery>;
type Failure = Selectable<KnowledgeIngestFailuresTable>;

/**
 * ADR-0124: what a rebuilt summary cannot reconstruct from the acceptance's records. ADR-0131:
 * only a receipt written before 0118 lacks the description; a newer one freezes it.
 */
export const REBUILD_OMITS = [
  'the task description as it read at acceptance (the receipt does not record it).',
] as const;
const omitsFor = (receipt: Pick<Selectable<TaskAcceptanceReceiptsTable>, 'task_description'>) =>
  receipt.task_description === null ? [...REBUILD_OMITS] : [];

/** The acceptance records a rebuild reads, when they are all recorded. */
interface Reconstruction {
  recovery: Recovery;
  task?: Selectable<TasksTable>;
  receipt?: Selectable<TaskAcceptanceReceiptsTable>;
  acceptedAt?: Date;
  evidence?: SummaryEvidence[];
  cited?: Set<string>;
}

/**
 * Automatic knowledge ingestion and invalidation (KNW-005, KNW-010). Ingestion runs inside the
 * triggering request's transaction, behind a savepoint: if it fails, its writes are rolled back,
 * the failure is recorded (knowledge_ingest_failures + audit) and the triggering operation
 * commits as usual.
 *
 * Until the service principal exists, ingested items are authored by the person whose action
 * caused them (the accepter or the publisher); ADR-0032.
 */
@Injectable()
export class KnowledgeIngestService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(LOGGER) private readonly log: Logger,
  ) {}

  /** Runs `fn` behind a savepoint; a failure is recorded, never thrown. Returns success. */
  private async guarded(
    trx: Trx,
    ctx: Ctx,
    subject: { companyId: string; type: KnowledgeIngestSubjectType; id: string },
    fn: () => Promise<void>,
  ): Promise<boolean> {
    await sql`SAVEPOINT knowledge_ingest`.execute(trx);
    try {
      await fn();
      await sql`RELEASE SAVEPOINT knowledge_ingest`.execute(trx);
      return true;
    } catch (e) {
      await sql`ROLLBACK TO SAVEPOINT knowledge_ingest`.execute(trx);
      await sql`RELEASE SAVEPOINT knowledge_ingest`.execute(trx);
      const code = sqlState(e);
      const message = clip(e instanceof Error ? e.message : String(e), 2000) || 'unknown error';
      this.log.warn(
        { subjectType: subject.type, subjectId: subject.id, code, err: message },
        'knowledge ingestion failed',
      );
      const failure = await trx
        .insertInto('knowledge_ingest_failures')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: subject.companyId,
          subject_type: subject.type,
          subject_id: subject.id,
          error_code: code,
          error: message,
          actor_id: ctx.scope.userId,
          correlation_id: ctx.correlationId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        actorType: ctx.actorType ?? 'human',
        correlationId: ctx.correlationId,
        action: 'knowledge.ingest_failed',
        resourceType: 'knowledge_ingest_failure',
        resourceId: failure.id,
        metadata: { subjectType: subject.type, subjectId: subject.id, errorCode: code },
        event: {
          type: 'KnowledgeIngestFailed',
          version: 1,
          payload: {
            failureId: failure.id,
            companyId: subject.companyId,
            subjectType: subject.type,
            subjectId: subject.id,
          },
        },
      });
      return false;
    }
  }

  private async ingested(
    trx: Trx,
    ctx: Ctx,
    id: string,
    companyId: string,
    metadata: Record<string, unknown>,
  ) {
    await recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      actorType: ctx.actorType ?? 'human',
      correlationId: ctx.correlationId,
      action: 'knowledge.ingested',
      resourceType: 'knowledge_item',
      resourceId: id,
      metadata: { companyId, ...metadata },
      event: {
        type: 'KnowledgeItemCreated',
        version: 1,
        payload: { knowledgeItemId: id, companyId, ...metadata },
      },
    });
  }

  private async link(trx: Trx, ctx: Ctx, companyId: string, itemId: string, evidence: string[]) {
    if (evidence.length === 0) return;
    await trx
      .insertInto('knowledge_evidence')
      .values(
        evidence.map((e) => ({
          tenant_id: ctx.scope.tenantId,
          company_id: companyId,
          knowledge_item_id: itemId,
          evidence_id: e,
        })),
      )
      .execute();
  }

  /**
   * A task accepted with evidence becomes a summary of what was done and what proves it, scoped
   * to the task's project. Without evidence nothing is recorded. The evidence the reviewer cited
   * on acceptance (ADR-0073) is listed first and marked as such; the rest is listed apart as
   * linked evidence that was not cited, so the summary never claims it informed the decision.
   * ADR-0115: built from the receipt written in the same acceptance transaction, when there is
   * one: its frozen criteria, each beside its recorded assessment (ADR-0105) and the cited
   * evidence that assessment names, and a link back to the decision. ADR-0120: each cited record
   * has one short reference reused beside every criterion it supports, and the body is budgeted
   * in UTF-8 bytes to the knowledge limit (acceptance-summary.ts).
   */
  async taskAccepted(
    trx: Trx,
    ctx: Ctx,
    task: Selectable<TasksTable>,
    reason: string,
    review: {
      citedEvidenceIds: string[];
      receipt?: Selectable<TaskAcceptanceReceiptsTable> | null;
    } = { citedEvidenceIds: [] },
  ) {
    return this.guarded(
      trx,
      ctx,
      { companyId: task.company_id, type: 'task', id: task.id },
      async () => {
        // Evidence about the task itself, its runs and its pull requests (typed subjects).
        const evidence = await this.linkedEvidence(trx, task.company_id, task.id, null);
        if (evidence.length === 0) return;
        const receipt = review.receipt ?? null;
        // ADR-0120: one short reference per cited record, budgeted in UTF-8 bytes to the body
        // limit so the accepted work stays searchable; every record is still linked below.
        const body = acceptanceSummaryBody({
          title: task.title,
          acceptedAt: new Date(),
          reason,
          decisionLink: `/t/${ctx.scope.tenantId}/task/${task.id}#receipt-h`,
          receipt: receipt
            ? { transitionId: receipt.transition_id, taskVersion: receipt.task_version }
            : null,
          // ADR-0131: the description the receipt froze (the same text, in this transaction).
          description: (receipt?.task_description ?? task.description) || null,
          criteria: receipt ? receipt.acceptance_criteria : task.acceptance_criteria,
          criteriaVersion: receipt ? receipt.task_version : task.version,
          assessed: receipt ? await this.assessments(trx, receipt.transition_id) : null,
          evidence,
          cited: new Set(review.citedEvidenceIds),
        });
        const item = await trx
          .insertInto('knowledge_items')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: task.company_id,
            scope_type: 'project',
            scope_id: task.project_id,
            kind: 'summary',
            title: clip(`Task accepted: ${task.title}`, 300),
            body,
            source_type: 'task_completion',
            source_uri: `/v1/tasks/${task.id}`,
            source_revision: `v${task.version}`,
            origin_task_id: task.id,
            // ADR-0124: the acceptance this summary records (one summary per acceptance).
            origin_transition_id: receipt
              ? receipt.transition_id
              : await this.acceptanceInThisTransaction(trx, task.id),
            author_type: 'human',
            author_id: ctx.scope.userId,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        await this.link(
          trx,
          ctx,
          task.company_id,
          item.id,
          evidence.map((e) => e.id),
        );
        await this.ingested(trx, ctx, item.id, task.company_id, {
          sourceType: 'task_completion',
          taskId: task.id,
          evidenceCount: evidence.length,
        });
      },
    );
  }

  /**
   * Evidence about the task itself, its runs and its pull requests (typed subjects), in listing
   * order. ADR-0124: with `upTo` (a task transition id), only records that existed when that
   * transition was recorded, so a rebuilt summary never lists evidence recorded after it.
   */
  private linkedEvidence(trx: Trx, companyId: string, taskId: string, upTo: string | null) {
    return trx
      .selectFrom('evidence_records')
      .select(['id', 'evidence_type', 'origin', 'artifact_uri', 'content_sha256', 'observed_at'])
      .where('company_id', '=', companyId)
      .where((eb) =>
        eb.or([
          eb.and([eb('subject_type', '=', 'task'), eb('subject_id', '=', taskId)]),
          eb.and([
            eb('subject_type', '=', 'run'),
            eb(
              'subject_id',
              'in',
              eb.selectFrom('agent_runs').select('id').where('task_id', '=', taskId),
            ),
          ]),
          eb.and([
            eb('subject_type', '=', 'pull_request'),
            eb(
              'subject_id',
              'in',
              eb.selectFrom('pull_requests').select('id').where('task_id', '=', taskId),
            ),
          ]),
        ]),
      )
      .$if(upTo !== null, (q) =>
        q.where(
          'created_at',
          '<=',
          trx
            .selectFrom('task_transitions as tt')
            .select('tt.created_at')
            .where('tt.id', '=', upTo ?? ''),
        ),
      )
      .orderBy('observed_at')
      .orderBy('id')
      .execute();
  }

  /** The task's acceptance recorded in the current transaction (one without a receipt). */
  private async acceptanceInThisTransaction(trx: Trx, taskId: string): Promise<string | null> {
    const row = await trx
      .selectFrom('task_transitions')
      .select('id')
      .where('task_id', '=', taskId)
      .where('to_state', '=', 'accepted')
      .where('created_at', '=', sql<Date>`now()`)
      .orderBy('id')
      .executeTakeFirst();
    return row?.id ?? null;
  }

  /**
   * The per-criterion assessments the acceptance recorded (ADR-0105), by position; null when it
   * recorded none, which is not the same as criteria marked unassessed.
   */
  private async assessments(trx: Trx, transitionId: string) {
    const rows = await trx
      .selectFrom('task_acceptance_criterion_assessments')
      .select(['position', 'assessment'])
      .where('transition_id', '=', transitionId)
      .execute();
    if (rows.length === 0) return null;
    const links = await trx
      .selectFrom('task_acceptance_criterion_evidence')
      .select(['position', 'evidence_id'])
      .where('transition_id', '=', transitionId)
      .orderBy('evidence_id')
      .execute();
    return new Map<number, Assessed>(
      rows.map((r) => [
        r.position,
        {
          assessment: r.assessment,
          evidenceIds: links.filter((l) => l.position === r.position).map((l) => l.evidence_id),
        },
      ]),
    );
  }

  /**
   * A published interface version becomes an API-spec fact (source revision = contract digest)
   * that supersedes the facts recorded for earlier versions of the same interface.
   */
  async versionPublished(
    trx: Trx,
    ctx: Ctx,
    iface: Selectable<InterfacesTable>,
    version: {
      id: string;
      semantic_version: string;
      contract_digest: string;
      environments: string[];
      required_scopes: string[];
      published_at: Date;
    },
    operations: Operation[],
    evidenceId: string,
  ) {
    return this.guarded(
      trx,
      ctx,
      { companyId: iface.company_id, type: 'interface_version', id: version.id },
      async () => {
        const listed = operations.slice(0, MAX_LISTED_OPERATIONS);
        const sourceUri = `/v1/interface-versions/${version.id}`;
        const body = [
          `${iface.name} (${iface.slug}) version ${version.semantic_version} was published on ${version.published_at.toISOString()}.`,
          `Contract digest: ${version.contract_digest}`,
          `Environments: ${version.environments.join(', ')}`,
          `Required scopes: ${version.required_scopes.length ? version.required_scopes.join(', ') : 'none'}`,
          '',
          `Operations (${operations.length}):`,
          ...listed.map(
            (o) =>
              `- ${o.method.toUpperCase()} ${o.path}${o.operationId ? ` (${o.operationId})` : ''}${o.summary ? `: ${o.summary}` : ''}`,
          ),
          ...(operations.length > listed.length
            ? [`- …and ${operations.length - listed.length} more; see the contract at ${sourceUri}`]
            : []),
        ].join('\n');
        // ADR-0186: the facts this version supersedes are locked before the successor is timed
        // (its created_at is the correction time), so an acceptance holding them is ordered with it.
        const older = trx
          .selectFrom('knowledge_items')
          .select('id')
          .where('company_id', '=', iface.company_id)
          .where('source_type', '=', 'api_spec')
          .where('status', 'in', ['current', 'stale'])
          .where(
            'origin_interface_version_id',
            'in',
            trx.selectFrom('interface_versions').select('id').where('interface_id', '=', iface.id),
          );
        await lockForCorrection(
          trx,
          (await older.execute()).map((r) => r.id),
        );
        const item = await trx
          .insertInto('knowledge_items')
          .values({
            // created_at is not insertable in the typed schema (it defaults to now()).
            ...({ created_at: sql`clock_timestamp()` } as unknown as Record<never, never>),
            tenant_id: ctx.scope.tenantId,
            company_id: iface.company_id,
            scope_type: 'application',
            scope_id: iface.application_id,
            kind: 'fact',
            title: clip(`${iface.name} ${version.semantic_version} contract`, 300),
            body,
            source_type: 'api_spec',
            source_uri: sourceUri,
            source_revision: version.contract_digest,
            captured_at: version.published_at,
            classification: iface.classification,
            origin_interface_version_id: version.id,
            author_type: 'human',
            author_id: ctx.scope.userId,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        await this.link(trx, ctx, iface.company_id, item.id, [evidenceId]);
        // KNW-010: facts about earlier versions of this interface are superseded by this one.
        const superseded = await trx
          .updateTable('knowledge_items')
          .set({ status: 'superseded', superseded_by: item.id })
          .where('company_id', '=', iface.company_id)
          .where('source_type', '=', 'api_spec')
          .where('status', 'in', ['current', 'stale'])
          .where('id', '<>', item.id)
          .where(
            'origin_interface_version_id',
            'in',
            trx.selectFrom('interface_versions').select('id').where('interface_id', '=', iface.id),
          )
          .returning('id')
          .execute();
        await this.ingested(trx, ctx, item.id, iface.company_id, {
          sourceType: 'api_spec',
          interfaceVersionId: version.id,
          supersedes: superseded.map((s) => s.id),
        });
      },
    );
  }

  /**
   * KNW-010, after a merge: current knowledge read from this repository (`source_uri` equal to
   * or under the repository URL) before `capturedBefore` (the merge time) becomes stale unless
   * its revision is the default branch head (a 7+ character revision prefixing the head is the
   * same commit). The time guard keeps an old PR's refresh from staling newer knowledge; with
   * no known head (GitHub could not say), the time guard decides alone. Runs behind a savepoint
   * like ingestion. Returns the ids marked stale.
   */
  async markRepositoryStale(
    trx: Trx,
    ctx: Ctx,
    repositoryId: string,
    observed: { capturedBefore: Date; defaultHead: string | null },
    subject: { type: KnowledgeIngestSubjectType; id: string },
  ): Promise<string[]> {
    const repo = await trx
      .selectFrom('repositories')
      .select(['id', 'company_id', 'source_uri'])
      .where('id', '=', repositoryId)
      .executeTakeFirst();
    if (!repo) throw new DomainError('not_found', 'The requested resource was not found.');
    const head = observed.defaultHead?.toLowerCase() ?? null;
    const base = repo.source_uri.toLowerCase().replace(/\/+$/, '');
    let marked: string[] = [];
    await this.guarded(trx, ctx, { companyId: repo.company_id, ...subject }, async () => {
      const rows = await trx
        .updateTable('knowledge_items')
        .set({ status: 'stale' })
        .where('company_id', '=', repo.company_id)
        .where('source_type', '=', 'repository')
        .where('status', '=', 'current')
        .where('captured_at', '<', observed.capturedBefore)
        .where(
          sql<boolean>`(lower(source_uri) = ${base} OR left(lower(source_uri), ${base.length + 1}) = ${`${base}/`})`,
        )
        .$if(head !== null, (q) =>
          q.where(
            sql<boolean>`NOT coalesce(lower(source_revision) = ${head} OR (length(source_revision) >= 7 AND left(${head}, length(source_revision)) = lower(source_revision)), false)`,
          ),
        )
        .returning('id')
        .execute();
      marked = rows.map((r) => r.id);
      if (marked.length === 0) return;
      const metadata = {
        defaultHead: head,
        capturedBefore: observed.capturedBefore.toISOString(),
        count: marked.length,
        items: marked.slice(0, 100),
      };
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        actorType: ctx.actorType ?? 'human',
        correlationId: ctx.correlationId,
        action: 'knowledge.marked_stale',
        resourceType: 'repository',
        resourceId: repo.id,
        metadata,
        event: {
          type: 'KnowledgeMarkedStale',
          version: 1,
          payload: { repositoryId: repo.id, companyId: repo.company_id, defaultHead: head },
        },
      });
    });
    return marked;
  }

  /**
   * LIF-010: the interface's contract in source no longer matches its latest published version,
   * so current API-spec facts about the interface are stale. Runs behind a savepoint like
   * ingestion. Returns the ids marked stale. (Restricted items are outside the service
   * principal's view and are not marked; ADR-0037.)
   */
  async markInterfaceStale(
    trx: Trx,
    ctx: Ctx,
    iface: { id: string; companyId: string },
    subject: { type: KnowledgeIngestSubjectType; id: string },
    reason: Record<string, unknown>,
  ): Promise<string[]> {
    let marked: string[] = [];
    await this.guarded(trx, ctx, { companyId: iface.companyId, ...subject }, async () => {
      const rows = await trx
        .updateTable('knowledge_items')
        .set({ status: 'stale' })
        .where('company_id', '=', iface.companyId)
        .where('source_type', '=', 'api_spec')
        .where('status', '=', 'current')
        .where(
          'origin_interface_version_id',
          'in',
          trx.selectFrom('interface_versions').select('id').where('interface_id', '=', iface.id),
        )
        .returning('id')
        .execute();
      marked = rows.map((r) => r.id);
      if (marked.length === 0) return;
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        actorType: ctx.actorType ?? 'human',
        correlationId: ctx.correlationId,
        action: 'knowledge.marked_stale',
        resourceType: 'interface',
        resourceId: iface.id,
        metadata: { ...reason, count: marked.length, items: marked.slice(0, 100) },
        event: {
          type: 'KnowledgeMarkedStale',
          version: 1,
          payload: { interfaceId: iface.id, companyId: iface.companyId },
        },
      });
    });
    return marked;
  }

  async failures(
    scope: TenantScope,
    companyId: string,
    limit: number,
  ): Promise<In<typeof KnowledgeIngestFailureList>> {
    return withTenantTx(this.db, scope, async (trx) => {
      if (
        !(await trx
          .selectFrom('companies')
          .select('id')
          .where('id', '=', companyId)
          .executeTakeFirst())
      )
        throw new DomainError('not_found', 'The requested resource was not found.');
      const rows = await trx
        .selectFrom('knowledge_ingest_failures')
        .selectAll()
        .where('company_id', '=', companyId)
        .orderBy('at', 'desc')
        .orderBy('id')
        .limit(limit + 1)
        .execute();
      const listed = rows.slice(0, limit);
      // ADR-0124: a task's failed summary says whether it can be rebuilt, and what is missing.
      const recoveries: (Recovery | null)[] = [];
      for (const r of listed)
        recoveries.push(
          r.subject_type === 'task' ? (await this.reconstruct(trx, r)).recovery : null,
        );
      return {
        truncated: rows.length > limit,
        items: listed.map((r, i): In<typeof KnowledgeIngestFailure> => ({
          id: r.id,
          companyId: r.company_id,
          subjectType: r.subject_type,
          subjectId: r.subject_id,
          errorCode: r.error_code,
          error: r.error,
          actorId: r.actor_id,
          correlationId: r.correlation_id,
          at: r.at.toISOString(),
          recovery: recoveries[i] ?? null,
        })),
      };
    });
  }

  /**
   * ADR-0124: what is recorded about the acceptance a task-summary failure belongs to. The exact
   * transition is the task's acceptance recorded in the failure's own transaction (same time and
   * correlation id). A rebuild needs that transition and its receipt (frozen title, criteria,
   * reason and reviewer), and at least one evidence record that existed at acceptance; the
   * per-criterion assessments and cited-evidence snapshots are read as recorded. A summary that
   * already records the transition makes it `rebuilt`.
   */
  private async reconstruct(trx: Trx, f: Failure): Promise<Reconstruction> {
    const base = { taskId: f.subject_id, summaryId: null, missing: [] as string[] };
    const transition = await trx
      .selectFrom('task_transitions')
      .select(['id', 'created_at'])
      .where('company_id', '=', f.company_id)
      .where('task_id', '=', f.subject_id)
      .where('to_state', '=', 'accepted')
      // Compared in SQL: a JS Date drops the microseconds the two timestamps share.
      .where(
        'created_at',
        '=',
        trx.selectFrom('knowledge_ingest_failures as x').select('x.at').where('x.id', '=', f.id),
      )
      .where('correlation_id', '=', f.correlation_id)
      .orderBy('id')
      .executeTakeFirst();
    if (!transition)
      return {
        recovery: {
          ...base,
          state: 'not_reconstructable',
          transitionId: null,
          acceptedAt: null,
          missing: ['The acceptance this failure belongs to is not recorded for the task.'],
        },
      };
    const known = {
      ...base,
      transitionId: transition.id,
      acceptedAt: transition.created_at.toISOString(),
    };
    const receipt = await trx
      .selectFrom('task_acceptance_receipts')
      .selectAll()
      .where('transition_id', '=', transition.id)
      .executeTakeFirst();
    const existing = await trx
      .selectFrom('knowledge_items')
      .select(['id', 'rebuilt_from_failure_id'])
      .where('origin_transition_id', '=', transition.id)
      .executeTakeFirst();
    if (existing)
      return {
        recovery: {
          ...known,
          state: 'rebuilt',
          summaryId: existing.id,
          missing: !existing.rebuilt_from_failure_id
            ? []
            : receipt
              ? omitsFor(receipt)
              : [...REBUILD_OMITS],
        },
      };
    if (!receipt)
      return {
        recovery: {
          ...known,
          state: 'not_reconstructable',
          missing: [
            'The acceptance receipt: this acceptance has none (it predates receipts), so the title, criteria, reason and cited evidence accepted were not frozen and are not reconstructed from today’s task.',
          ],
        },
      };
    const task = await trx
      .selectFrom('tasks')
      .selectAll()
      .where('id', '=', f.subject_id)
      .executeTakeFirstOrThrow();
    // The reviewer's citations as they saw them (snapshots), and every record that existed then.
    const citedRows = await trx
      .selectFrom('task_transition_evidence as te')
      .innerJoin('evidence_records as e', (j) =>
        j.onRef('e.tenant_id', '=', 'te.tenant_id').onRef('e.id', '=', 'te.evidence_id'),
      )
      .select([
        'te.evidence_id as id',
        'te.evidence_type',
        'te.origin',
        'te.artifact_uri',
        sql<string | null>`coalesce(te.content_sha256, e.content_sha256)`.as('content_sha256'),
        sql<Date>`coalesce(te.observed_at, e.observed_at)`.as('observed_at'),
      ])
      .where('te.transition_id', '=', transition.id)
      .execute();
    const linked = await this.linkedEvidence(trx, task.company_id, task.id, transition.id);
    const cited = new Set(citedRows.map((e) => e.id));
    const evidence: SummaryEvidence[] = [
      ...citedRows,
      ...linked.filter((e) => !cited.has(e.id)),
    ].sort(
      (a, b) =>
        a.observed_at.getTime() - b.observed_at.getTime() ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    if (evidence.length === 0)
      return {
        recovery: {
          ...known,
          state: 'not_reconstructable',
          missing: [
            'Evidence: no evidence was linked to the task when it was accepted, so no summary was due.',
          ],
        },
      };
    return {
      recovery: { ...known, state: 'rebuildable', missing: omitsFor(receipt) },
      task,
      receipt,
      acceptedAt: transition.created_at,
      evidence,
      cited,
    };
  }

  /**
   * ADR-0124: rebuilds the missing summary of a task acceptance from its immutable records (the
   * receipt's title, description (ADR-0131; omitted, and said so, on a pre-0118 receipt),
   * criteria and reason, the acceptance time, the recorded assessments and the
   * cited-evidence snapshots, and only evidence that existed then), never from the task as it is
   * now. One summary per acceptance: serialized per task, deduplicated by the transition (unique
   * index), so a retry or a concurrent rebuild writes nothing. The failure record is kept and no
   * task event is written; the rebuild is audited.
   */
  async rebuildSummary(
    ctx: Ctx,
    failureId: string,
  ): Promise<In<typeof KnowledgeSummaryRebuildResult>> {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const f = await trx
        .selectFrom('knowledge_ingest_failures')
        .selectAll()
        .where('id', '=', failureId)
        .executeTakeFirst();
      if (!f) throw new DomainError('not_found', 'The requested resource was not found.');
      if (f.subject_type !== 'task')
        throw new DomainError(
          'summary_not_reconstructable',
          'Only the summary of an accepted task can be rebuilt.',
          { errors: [{ path: 'failureId', message: 'not a task acceptance summary' }] },
        );
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`knowledge-summary:${f.tenant_id}:${f.subject_id}`}, 0))`.execute(
        trx,
      );
      const r = await this.reconstruct(trx, f);
      if (r.recovery.state === 'rebuilt')
        return { failureId, outcome: 'already_present', recovery: r.recovery };
      const { task, receipt, acceptedAt, evidence, cited } = r;
      if (r.recovery.state !== 'rebuildable' || !task || !receipt || !acceptedAt || !evidence)
        throw new DomainError(
          'summary_not_reconstructable',
          `This summary cannot be rebuilt: ${r.recovery.missing.join(' ')}`,
          { errors: r.recovery.missing.map((message) => ({ path: 'records', message })) },
        );
      const body = acceptanceSummaryBody({
        title: receipt.task_title,
        acceptedAt,
        reason: receipt.reason,
        decisionLink: `/t/${ctx.scope.tenantId}/task/${task.id}#receipt-h`,
        receipt: { transitionId: receipt.transition_id, taskVersion: receipt.task_version },
        // ADR-0131: the frozen wording ('' recorded: none); a pre-0118 receipt has none to use.
        description: receipt.task_description || null,
        criteria: receipt.acceptance_criteria,
        criteriaVersion: receipt.task_version,
        assessed: await this.assessments(trx, receipt.transition_id),
        evidence,
        cited: cited ?? new Set(),
        rebuilt: { failureId, rebuiltAt: new Date(), omitted: omitsFor(receipt) },
      });
      const item = await trx
        .insertInto('knowledge_items')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: task.company_id,
          scope_type: 'project',
          scope_id: task.project_id,
          kind: 'summary',
          title: clip(`Task accepted: ${receipt.task_title}`, 300),
          body,
          source_type: 'task_completion',
          source_uri: `/v1/tasks/${task.id}`,
          source_revision: `v${receipt.task_version}`,
          captured_at: acceptedAt,
          origin_task_id: task.id,
          origin_transition_id: receipt.transition_id,
          rebuilt_from_failure_id: f.id,
          author_type: 'human',
          author_id: ctx.scope.userId,
        })
        .onConflict((oc) =>
          oc
            .columns(['tenant_id', 'origin_transition_id'])
            .where('origin_transition_id', 'is not', null)
            .doNothing(),
        )
        .returning('id')
        .executeTakeFirst();
      if (!item) {
        // Another rebuild committed first (or the summary is not visible to the caller).
        const again = await this.reconstruct(trx, f);
        return {
          failureId,
          outcome: 'already_present',
          recovery: { ...again.recovery, state: 'rebuilt', missing: omitsFor(receipt) },
        };
      }
      await this.link(
        trx,
        ctx,
        task.company_id,
        item.id,
        evidence.map((e) => e.id),
      );
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        actorType: ctx.actorType ?? 'human',
        correlationId: ctx.correlationId,
        action: 'knowledge.summary_rebuilt',
        resourceType: 'knowledge_item',
        resourceId: item.id,
        metadata: {
          companyId: task.company_id,
          taskId: task.id,
          transitionId: receipt.transition_id,
          failureId: f.id,
          evidenceCount: evidence.length,
        },
        event: {
          type: 'KnowledgeItemCreated',
          version: 1,
          payload: {
            knowledgeItemId: item.id,
            companyId: task.company_id,
            sourceType: 'task_completion',
            taskId: task.id,
            transitionId: receipt.transition_id,
            rebuiltFromFailureId: f.id,
          },
        },
      });
      return {
        failureId,
        outcome: 'rebuilt',
        recovery: { ...r.recovery, state: 'rebuilt', summaryId: item.id },
      };
    });
  }
}
