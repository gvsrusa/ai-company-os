import { Inject, Injectable } from '@nestjs/common';
import { sql, type Insertable, type Kysely, type Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  KnowledgeCreate,
  KnowledgeHit,
  KnowledgeItem,
  KnowledgeSearchQuery,
  KnowledgeSearchResult,
  KnowledgeUpdate,
} from '@aicos/contracts';
import { DomainError, knowledgeAuthorityViolation, type Role } from '@aicos/domain';
import {
  isCheckViolation,
  isForeignKeyViolation,
  KNOWLEDGE_COLUMNS,
  knowledgeProvenance,
  searchKnowledge,
  withTenantTx,
  type DB as Schema,
  type KnowledgeItemsTable,
  type KnowledgeScopeType,
  type KnowledgeStatus,
  type TenantScope,
} from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
export interface Ctx {
  scope: TenantScope;
  role: Role;
  correlationId: string;
}

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const invalid = (path: string, message: string) =>
  new DomainError('validation_failed', message, { errors: [{ path, message }] });
const stale = () =>
  new DomainError(
    'precondition_failed',
    'The knowledge item changed since you loaded it. Reload and retry.',
  );
/** Restricted knowledge is for owners and admins only (also enforced by the row policy). */
export const seesRestricted = (role: Role) => role === 'owner' || role === 'admin';
/** What a search returns unless a status is asked for: superseded and invalidated items drop out. */
export const ORDINARY_STATUSES: readonly KnowledgeStatus[] = ['current', 'stale'];
/** Clock skew tolerated on a client-supplied capture time. */
const SKEW_MS = 60_000;
const EXCERPT = 300;
const TERMINAL: readonly KnowledgeStatus[] = ['invalidated', 'superseded'];
const SCOPE_TABLE = {
  project: 'projects',
  agent: 'agents',
  application: 'applications',
} as const;

type Row = Awaited<ReturnType<KnowledgeService['load']>> & object;

function toItem(r: Row, now: Date): In<typeof KnowledgeItem> {
  return {
    id: r.id,
    companyId: r.company_id,
    scopeType: r.scope_type,
    scopeId: r.scope_id,
    kind: r.kind,
    title: r.title,
    body: r.body,
    classification: r.classification,
    authorType: r.author_type,
    authorId: r.author_id,
    ...knowledgeProvenance(r, now),
    supersededBy: r.superseded_by,
    supersedes: r.supersedes,
    invalidation:
      r.invalidation_reason && r.invalidated_by && r.invalidated_at
        ? {
            reason: r.invalidation_reason,
            by: r.invalidated_by,
            at: r.invalidated_at.toISOString(),
          }
        : null,
    origin: r.origin_task_id
      ? { type: 'task', id: r.origin_task_id }
      : r.origin_interface_version_id
        ? { type: 'interface_version', id: r.origin_interface_version_id }
        : null,
    evidenceIds: r.evidence_ids,
    version: r.version,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

/** Company knowledge with provenance, freshness and kinds (KNW-001..003, KNW-008, KNW-009). */
@Injectable()
export class KnowledgeService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  private audit(
    trx: Trx,
    ctx: Ctx,
    action: string,
    id: string,
    metadata: Record<string, unknown>,
    event: string,
    payload: Record<string, unknown>,
  ) {
    return recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      correlationId: ctx.correlationId,
      action,
      resourceType: 'knowledge_item',
      resourceId: id,
      metadata,
      event: { type: event, version: 1, payload },
    });
  }

  /** Re-reads a row this transaction just wrote; it is always visible to the writer. */
  private async reload(trx: Trx, id: string, role: Role) {
    const r = await this.load(trx, id, role);
    if (!r) throw new Error(`knowledge item ${id} vanished inside its own transaction`);
    return r;
  }

  /** One item with the id of the version it replaced; restricted rows only for owners/admins. */
  async load(trx: Trx, id: string, role: Role) {
    const r = await trx
      .selectFrom('knowledge_items as k')
      .select(KNOWLEDGE_COLUMNS)
      .select(['k.origin_task_id', 'k.origin_interface_version_id'])
      .select(
        sql<
          string | null
        >`(SELECT p.id FROM knowledge_items p WHERE p.tenant_id = k.tenant_id AND p.superseded_by = k.id)`.as(
          'supersedes',
        ),
      )
      .select(
        sql<
          string[]
        >`ARRAY(SELECT e.evidence_id FROM knowledge_evidence e WHERE e.tenant_id = k.tenant_id AND e.knowledge_item_id = k.id ORDER BY e.created_at, e.evidence_id)`.as(
          'evidence_ids',
        ),
      )
      .where('k.id', '=', id)
      .executeTakeFirst();
    if (!r || (r.classification === 'restricted' && !seesRestricted(role))) return undefined;
    return r;
  }

  private async company(trx: Trx, companyId: string) {
    if (
      !(await trx
        .selectFrom('companies')
        .select('id')
        .where('id', '=', companyId)
        .executeTakeFirst())
    )
      throw notFound();
  }

  /** The scope record must be in this company; anything else is reported as not found. */
  private async scope(trx: Trx, companyId: string, type: KnowledgeScopeType, id?: string) {
    if (type === 'company') return companyId;
    if (!id) throw invalid('scopeId', 'scopeId is required for this scope');
    const hit = await trx
      .selectFrom(SCOPE_TABLE[type])
      .select('id')
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!hit) throw notFound();
    return id;
  }

  /** Checks shared by create and edit; the author on this path is always the calling person. */
  private check(
    ctx: Ctx,
    v: {
      kind: Row['kind'];
      sourceType: Row['source_type'];
      sourceUri: string | null;
      classification: Row['classification'];
      capturedAt: Date;
      validUntil: Date | null;
    },
    now: Date,
  ) {
    if (v.classification === 'restricted' && !seesRestricted(ctx.role))
      throw new DomainError('forbidden', 'Only owners and admins can record restricted knowledge.');
    const violation = knowledgeAuthorityViolation({ ...v, authorType: 'human' });
    if (violation) throw invalid(v.kind === 'fact' ? 'sourceUri' : 'kind', violation);
    if (v.capturedAt.getTime() > now.getTime() + SKEW_MS)
      throw invalid('capturedAt', 'capturedAt cannot be in the future');
    if (v.validUntil && v.validUntil.getTime() <= v.capturedAt.getTime())
      throw invalid('validUntil', 'validUntil must be after capturedAt');
  }

  private insert(
    trx: Trx,
    ctx: Ctx,
    values: Omit<Insertable<KnowledgeItemsTable>, 'tenant_id' | 'author_type' | 'author_id'>,
    /** ADR-0186: a successor is timed when it is written (after the lock), not at BEGIN. */
    timedNow = false,
  ) {
    return trx
      .insertInto('knowledge_items')
      .values({
        ...values,
        tenant_id: ctx.scope.tenantId,
        author_type: 'human',
        author_id: ctx.scope.userId,
        // created_at is not insertable in the typed schema (it defaults to now()).
        ...(timedNow
          ? ({ created_at: sql`clock_timestamp()` } as unknown as Record<never, never>)
          : {}),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
      .catch((e: unknown) => {
        if (isForeignKeyViolation(e)) throw notFound();
        if (isCheckViolation(e))
          throw new DomainError('validation_failed', 'The item breaks the knowledge rules.');
        throw e;
      });
  }

  async create(trx: Trx, ctx: Ctx, companyId: string, input: In<typeof KnowledgeCreate>) {
    await this.company(trx, companyId);
    const now = new Date();
    const scopeId = await this.scope(trx, companyId, input.scopeType, input.scopeId);
    const capturedAt = input.capturedAt ? new Date(input.capturedAt) : now;
    const validUntil = input.validUntil ? new Date(input.validUntil) : null;
    this.check(ctx, { ...input, capturedAt, validUntil }, now);
    const { id } = await this.insert(trx, ctx, {
      company_id: companyId,
      scope_type: input.scopeType,
      scope_id: scopeId,
      kind: input.kind,
      title: input.title,
      body: input.body,
      source_type: input.sourceType,
      source_uri: input.sourceUri,
      source_revision: input.sourceRevision,
      captured_at: capturedAt,
      valid_until: validUntil,
      classification: input.classification,
    });
    await this.audit(
      trx,
      ctx,
      'knowledge.created',
      id,
      { companyId, kind: input.kind, title: input.title, classification: input.classification },
      'KnowledgeItemCreated',
      { knowledgeItemId: id, companyId, kind: input.kind },
    );
    return toItem(await this.reload(trx, id, ctx.role), now);
  }

  async get(scope: TenantScope, role: Role, id: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      const r = await this.load(trx, id, role);
      if (!r) throw notFound();
      return toItem(r, new Date());
    });
  }

  /** An edit is a new version: a new row that supersedes this one (content is immutable). */
  async update(ctx: Ctx, id: string, expected: number, input: In<typeof KnowledgeUpdate>) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      await lockForCorrection(trx, [id]);
      const cur = await this.load(trx, id, ctx.role);
      if (!cur) throw notFound();
      if (cur.version !== expected) throw stale();
      if (TERMINAL.includes(cur.status))
        throw new DomainError('conflict', `This item is ${cur.status} and can no longer change.`);
      const now = new Date();
      const sourceType = input.sourceType ?? cur.source_type;
      const sourceUri = input.sourceUri !== undefined ? input.sourceUri : cur.source_uri;
      const sourceRevision =
        input.sourceRevision !== undefined ? input.sourceRevision : cur.source_revision;
      const sourceChanged =
        sourceType !== cur.source_type ||
        sourceUri !== cur.source_uri ||
        sourceRevision !== cur.source_revision;
      const capturedAt = input.capturedAt
        ? new Date(input.capturedAt)
        : sourceChanged
          ? now
          : cur.captured_at;
      const validUntil =
        input.validUntil !== undefined
          ? input.validUntil === null
            ? null
            : new Date(input.validUntil)
          : cur.valid_until;
      const kind = input.kind ?? cur.kind;
      const classification = input.classification ?? cur.classification;
      this.check(ctx, { kind, sourceType, sourceUri, classification, capturedAt, validUntil }, now);
      const next = await this.insert(
        trx,
        ctx,
        {
          company_id: cur.company_id,
          scope_type: cur.scope_type,
          scope_id: cur.scope_id,
          kind,
          title: input.title ?? cur.title,
          body: input.body ?? cur.body,
          source_type: sourceType,
          source_uri: sourceUri,
          source_revision: sourceRevision,
          captured_at: capturedAt,
          valid_until: validUntil,
          classification,
          // A new version is still about what the old one came from.
          origin_task_id: cur.origin_task_id,
          origin_interface_version_id: cur.origin_interface_version_id,
        },
        true,
      );
      if (cur.evidence_ids.length)
        await trx
          .insertInto('knowledge_evidence')
          .values(
            cur.evidence_ids.map((e) => ({
              tenant_id: ctx.scope.tenantId,
              company_id: cur.company_id,
              knowledge_item_id: next.id,
              evidence_id: e,
            })),
          )
          .execute();
      const old = await trx
        .updateTable('knowledge_items')
        .set({ status: 'superseded', superseded_by: next.id })
        .where('id', '=', id)
        .where('version', '=', expected)
        .returning('id')
        .executeTakeFirst();
      if (!old) throw stale();
      const changed = Object.keys(input).filter(
        (k) => input[k as keyof typeof input] !== undefined,
      );
      await this.audit(
        trx,
        ctx,
        'knowledge.superseded',
        next.id,
        { supersedes: id, changed, fromVersion: expected },
        'KnowledgeItemSuperseded',
        { knowledgeItemId: next.id, supersedes: id, companyId: cur.company_id, kind },
      );
      return toItem(await this.reload(trx, next.id, ctx.role), now);
    });
  }

  async invalidate(ctx: Ctx, id: string, expected: number, reason: string) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      await lockForCorrection(trx, [id]);
      const cur = await this.load(trx, id, ctx.role);
      if (!cur) throw notFound();
      if (cur.version !== expected) throw stale();
      if (TERMINAL.includes(cur.status))
        throw new DomainError('conflict', `This item is already ${cur.status}.`);
      const now = new Date();
      const row = await trx
        .updateTable('knowledge_items')
        .set({
          status: 'invalidated',
          invalidation_reason: reason,
          invalidated_by: ctx.scope.userId,
          // ADR-0186: timed after the row lock (see lockForCorrection), not at BEGIN.
          invalidated_at: sql<Date>`clock_timestamp()`,
        })
        .where('id', '=', id)
        .where('version', '=', expected)
        .returning('version')
        .executeTakeFirst();
      if (!row) throw stale();
      await this.audit(
        trx,
        ctx,
        'knowledge.invalidated',
        id,
        { reason, fromVersion: expected, toVersion: row.version },
        'KnowledgeItemInvalidated',
        { knowledgeItemId: id, companyId: cur.company_id },
      );
      return toItem(await this.reload(trx, id, ctx.role), now);
    });
  }

  async search(
    scope: TenantScope,
    role: Role,
    companyId: string,
    q: In<typeof KnowledgeSearchQuery>,
  ): Promise<In<typeof KnowledgeSearchResult>> {
    return withTenantTx(this.db, scope, async (trx) => {
      await this.company(trx, companyId);
      const r = await searchKnowledge(trx, companyId, {
        q: q.q,
        scopeType: q.scopeType,
        scopeId: q.scopeId,
        kind: q.kind,
        statuses: q.status ? [q.status] : ORDINARY_STATUSES,
        includeRestricted: seesRestricted(role),
        limit: q.limit,
      });
      const now = new Date();
      return {
        truncated: r.truncated,
        items: r.items.map((h): In<typeof KnowledgeHit> => ({
          id: h.id,
          companyId: h.company_id,
          scopeType: h.scope_type,
          scopeId: h.scope_id,
          kind: h.kind,
          title: h.title,
          excerpt:
            h.body.length > EXCERPT
              ? `${h.body.slice(0, (h.body.codePointAt(EXCERPT - 1) ?? 0) > 0xffff ? EXCERPT - 1 : EXCERPT)}…`
              : h.body,
          classification: h.classification,
          authorType: h.author_type,
          authorId: h.author_id,
          ...knowledgeProvenance(h, now),
          rank: Number(h.rank),
          version: h.version,
          createdAt: h.created_at.toISOString(),
        })),
      };
    });
  }
}

/**
 * ADR-0186: a correction (supersession or invalidation) first takes the corrected rows' lock, and
 * only then its time (`clock_timestamp()`: the successor's `created_at`, the `invalidated_at`).
 * An acceptance that holds those rows `FOR SHARE` (review-knowledge.ts) is thereby ordered with
 * it: either the correction committed first and the acceptance sees it, or it waits for the
 * acceptance to commit and is timed after it, so "the acceptance predates the correction" (the
 * ADR-0173 cutoff) agrees with commit order.
 */
export async function lockForCorrection(trx: Trx, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await trx.selectFrom('knowledge_items').select('id').where('id', 'in', ids).forUpdate().execute();
}
