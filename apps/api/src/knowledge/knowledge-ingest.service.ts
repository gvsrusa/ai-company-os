import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { z } from 'zod';
import type { Logger } from 'pino';
import type { KnowledgeIngestFailure, KnowledgeIngestFailureList } from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import {
  withTenantTx,
  type DB as Schema,
  type InterfacesTable,
  type KnowledgeIngestSubjectType,
  type TaskAcceptanceReceiptsTable,
  type TasksTable,
  type TenantScope,
} from '@aicos/database';
import { DB, LOGGER } from '../tokens.js';
import { recordChange } from '../audit/record.js';
import type { ActorCtx } from '../common/actor-tx.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
export type Ctx = ActorCtx;

/** Operations listed in an API-spec fact; the full contract stays at the source URI. */
const MAX_LISTED_OPERATIONS = 300;
/** Evidence listed in a task summary; every record is still linked. */
const MAX_LISTED_EVIDENCE = 50;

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

interface EvidenceLine {
  id: string;
  evidence_type: string;
  origin: string;
  artifact_uri: string | null;
  content_sha256: string | null;
  observed_at: Date;
}
const describeEvidence = (e: EvidenceLine) =>
  `${e.evidence_type} from ${e.origin}${e.artifact_uri ? ` (${e.artifact_uri})` : ''}${e.content_sha256 ? ` ${e.content_sha256}` : ''}, observed ${e.observed_at.toISOString()} [evidence ${e.id}]`;

/** One recorded criterion assessment (ADR-0105) with the evidence it names. */
interface Assessed {
  assessment: 'supported' | 'unassessed';
  evidenceIds: string[];
}

/**
 * ADR-0115: the accepted criteria, each beside what its reviewer recorded for it. `assessed` is
 * null when the acceptance recorded no per-criterion assessment, which is said, so a task-level
 * citation is never read as support for a particular criterion. Otherwise each criterion shows
 * `supported` with the cited evidence it names, `unassessed` (the reviewer said so), or, for a
 * position with no row, that nothing was recorded.
 */
export function criteriaLines(
  criteria: readonly string[],
  version: number,
  assessed: ReadonlyMap<number, Assessed> | null,
  evidence: ReadonlyMap<string, EvidenceLine>,
): string[] {
  if (criteria.length === 0) return [];
  if (!assessed)
    return [
      '',
      `Acceptance criteria (version ${version}; no per-criterion assessment was recorded, so the cited evidence below supports the acceptance as a whole, not a named criterion):`,
      ...criteria.map((c) => `- ${c}`),
    ];
  const all = criteria.map((_, i) => assessed.get(i));
  const supported = all.filter((a) => a?.assessment === 'supported').length;
  const unassessed = all.filter((a) => a?.assessment === 'unassessed').length;
  const missing = all.filter((a) => !a).length;
  return [
    '',
    `Acceptance criteria (version ${version}; ${supported} supported by cited evidence, ${unassessed} explicitly unassessed${missing ? `, ${missing} with no assessment recorded` : ''}):`,
    ...criteria.flatMap((c, i) => {
      const a = assessed.get(i);
      const head = `${i + 1}. ${c}`;
      if (!a) return [head, '   No assessment recorded for this criterion.'];
      if (a.assessment === 'unassessed')
        return [head, '   Unassessed: the reviewer recorded that they did not assess it.'];
      return [
        head,
        '   Supported by cited evidence:',
        ...a.evidenceIds.map((id) => {
          const e = evidence.get(id);
          return `   - ${e ? describeEvidence(e) : `[evidence ${id}]`}`;
        }),
      ];
    }),
  ];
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
   * evidence that assessment names, and a link back to the decision.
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
        const evidence = await trx
          .selectFrom('evidence_records')
          .select([
            'id',
            'evidence_type',
            'origin',
            'artifact_uri',
            'content_sha256',
            'observed_at',
          ])
          .where('company_id', '=', task.company_id)
          .where((eb) =>
            eb.or([
              eb.and([eb('subject_type', '=', 'task'), eb('subject_id', '=', task.id)]),
              eb.and([
                eb('subject_type', '=', 'run'),
                eb(
                  'subject_id',
                  'in',
                  eb.selectFrom('agent_runs').select('id').where('task_id', '=', task.id),
                ),
              ]),
              eb.and([
                eb('subject_type', '=', 'pull_request'),
                eb(
                  'subject_id',
                  'in',
                  eb.selectFrom('pull_requests').select('id').where('task_id', '=', task.id),
                ),
              ]),
            ]),
          )
          .orderBy('observed_at')
          .orderBy('id')
          .execute();
        if (evidence.length === 0) return;
        const receipt = review.receipt ?? null;
        const criteria = receipt ? receipt.acceptance_criteria : task.acceptance_criteria;
        const version = receipt ? receipt.task_version : task.version;
        const assessed = receipt ? await this.assessments(trx, receipt.transition_id) : null;
        const cited = new Set(review.citedEvidenceIds);
        const citedRows = evidence.filter((e) => cited.has(e.id));
        const uncited = evidence.filter((e) => !cited.has(e.id));
        const listedCited = citedRows.slice(0, MAX_LISTED_EVIDENCE);
        const listedUncited = uncited.slice(
          0,
          Math.max(0, MAX_LISTED_EVIDENCE - listedCited.length),
        );
        const listed = listedCited.length + listedUncited.length;
        const decision = `/t/${ctx.scope.tenantId}/task/${task.id}#receipt-h`;
        const body = [
          `Task "${task.title}" was accepted on ${new Date().toISOString()}.`,
          `Acceptance reason: ${reason}`,
          receipt
            ? `Decision: acceptance ${receipt.transition_id} of version ${receipt.task_version}, receipt at ${decision}`
            : `Decision: ${decision}`,
          ...(task.description ? ['', 'Description:', task.description] : []),
          ...criteriaLines(criteria, version, assessed, new Map(evidence.map((e) => [e.id, e]))),
          '',
          cited.size
            ? `Evidence (${evidence.length}; the reviewer cited ${cited.size}):`
            : `Evidence (${evidence.length}; the reviewer cited none):`,
          ...(listedCited.length
            ? [
                'Cited by the reviewer:',
                ...listedCited.map((e) => `- [cited] ${describeEvidence(e)}`),
              ]
            : []),
          ...(listedUncited.length
            ? [
                ...(listedCited.length ? [''] : []),
                'Linked to the task, not cited by the reviewer:',
                ...listedUncited.map((e) => `- ${describeEvidence(e)}`),
              ]
            : []),
          ...(evidence.length > listed
            ? [`- …and ${evidence.length - listed} more linked evidence records`]
            : []),
        ].join('\n');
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
        const item = await trx
          .insertInto('knowledge_items')
          .values({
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
      return {
        truncated: rows.length > limit,
        items: rows.slice(0, limit).map((r): In<typeof KnowledgeIngestFailure> => ({
          id: r.id,
          companyId: r.company_id,
          subjectType: r.subject_type,
          subjectId: r.subject_id,
          errorCode: r.error_code,
          error: r.error,
          actorId: r.actor_id,
          correlationId: r.correlation_id,
          at: r.at.toISOString(),
        })),
      };
    });
  }
}
