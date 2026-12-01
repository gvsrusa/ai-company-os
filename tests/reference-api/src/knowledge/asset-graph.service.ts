import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  AssetGraph,
  AssetGraphQuery,
  AssetRelation,
  AssetRelationCreate,
  IndirectConsumer,
} from '@aicos/contracts';
import {
  DomainError,
  MAX_ASSET_GRAPH_DEPTH,
  MAX_ASSET_GRAPH_NODES,
  type AssetType,
} from '@aicos/domain';
import {
  isForeignKeyViolation,
  isUniqueViolation,
  withTenantTx,
  type AssetRelationsTable,
  type AssetRelationType,
  type DB as Schema,
  type IndirectConsumerRow,
  type TenantScope,
} from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
export interface Ctx {
  scope: TenantScope;
  correlationId: string;
}

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const key = (type: string, id: string) => `${type}:${id}`;

/** Where each asset type lives and how it is named (an artifact may be a built artifact). */
const ASSET_TABLES = {
  product: [{ table: 'products', name: sql<string>`name` }],
  application: [{ table: 'applications', name: sql<string>`name` }],
  repository: [{ table: 'repositories', name: sql<string>`owner_name || '/' || repo_name` }],
  artifact: [
    { table: 'artifacts', name: sql<string>`kind || ' ' || left(sha256, 19)` },
    { table: 'artifacts_built', name: sql<string>`name || ' ' || left(digest, 19)` },
  ],
  deployment: [
    { table: 'deployments', name: sql<string>`environment || ' ' || left(revision, 12)` },
  ],
  interface: [{ table: 'interfaces', name: sql<string>`name` }],
  data_asset: [{ table: 'data_assets', name: sql<string>`name` }],
} as const;

export function toRelation(r: Selectable<AssetRelationsTable>): In<typeof AssetRelation> {
  return {
    id: r.id,
    companyId: r.company_id,
    fromType: r.from_type,
    fromId: r.from_id,
    relation: r.relation,
    toType: r.to_type,
    toId: r.to_id,
    origin: r.origin,
    evidenceId: r.evidence_id,
    observedAt: r.observed_at.toISOString(),
  };
}

/**
 * Asset relationships (KNW-004): relations implied by catalog records are written by the catalog
 * at the same time as the record; lineage (`derives_from`) is declared by a person. Traversal
 * uses recursive CTEs whose path array is the cycle guard.
 */
@Injectable()
export class AssetGraphService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  /** Records a relation implied by a catalog record (same transaction; repeat-safe). */
  async derive(
    trx: Trx,
    ctx: Ctx,
    r: {
      companyId: string;
      fromType: AssetType;
      fromId: string;
      relation: Exclude<AssetRelationType, 'derives_from'>;
      toType: AssetType;
      toId: string;
      evidenceId?: string | null;
    },
  ): Promise<void> {
    await trx
      .insertInto('asset_relations')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: r.companyId,
        from_type: r.fromType,
        from_id: r.fromId,
        relation: r.relation,
        to_type: r.toType,
        to_id: r.toId,
        origin: 'catalog',
        evidence_id: r.evidenceId ?? null,
        created_by: ctx.scope.userId,
      })
      .onConflict((oc) =>
        oc
          .columns(['tenant_id', 'from_type', 'from_id', 'relation', 'to_type', 'to_id'])
          .doNothing(),
      )
      .execute();
  }

  /** Declared lineage: `from` derives from `to`, both assets of this company. */
  async declare(trx: Trx, ctx: Ctx, companyId: string, input: In<typeof AssetRelationCreate>) {
    if (
      !(await trx
        .selectFrom('companies')
        .select('id')
        .where('id', '=', companyId)
        .executeTakeFirst())
    )
      throw notFound();
    if (input.fromType === input.toType && input.fromId.toLowerCase() === input.toId.toLowerCase())
      throw new DomainError('validation_failed', 'An asset cannot derive from itself.', {
        errors: [{ path: 'toId', message: 'must differ from fromId' }],
      });
    if (
      input.evidenceId &&
      !(await trx
        .selectFrom('evidence_records')
        .select('id')
        .where('id', '=', input.evidenceId)
        .where('company_id', '=', companyId)
        .executeTakeFirst())
    )
      throw notFound();
    const row = await trx
      .insertInto('asset_relations')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: companyId,
        from_type: input.fromType,
        from_id: input.fromId,
        relation: 'derives_from',
        to_type: input.toType,
        to_id: input.toId,
        origin: 'declared',
        evidence_id: input.evidenceId,
        created_by: ctx.scope.userId,
      })
      .returningAll()
      .executeTakeFirstOrThrow()
      .catch((e: unknown) => {
        // The endpoint trigger reports an asset outside this company as a foreign-key violation.
        if (isForeignKeyViolation(e)) throw notFound();
        if (isUniqueViolation(e))
          throw new DomainError('conflict', 'This lineage is already recorded.');
        throw e;
      });
    await recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      correlationId: ctx.correlationId,
      action: 'asset_relation.declared',
      resourceType: 'asset_relation',
      resourceId: row.id,
      metadata: {
        companyId,
        from: key(row.from_type, row.from_id),
        relation: row.relation,
        to: key(row.to_type, row.to_id),
        evidenceId: row.evidence_id,
      },
      event: {
        type: 'AssetRelationDeclared',
        version: 1,
        payload: {
          relationId: row.id,
          companyId,
          fromType: row.from_type,
          fromId: row.from_id,
          relation: row.relation,
          toType: row.to_type,
          toId: row.to_id,
        },
      },
    });
    return toRelation(row);
  }

  /** Display names of visible assets, keyed `type:id`; an absent key means not visible. */
  async names(trx: Trx, nodes: { type: string; id: string }[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const byType = new Map<keyof typeof ASSET_TABLES, string[]>();
    for (const n of nodes) {
      if (!(n.type in ASSET_TABLES)) continue;
      const t = n.type as keyof typeof ASSET_TABLES;
      byType.set(t, [...(byType.get(t) ?? []), n.id]);
    }
    for (const [type, ids] of byType)
      for (const { table, name } of ASSET_TABLES[type]) {
        const rows = await trx
          .selectFrom(table)
          .select(['id', name.as('name')])
          .where('id', 'in', ids)
          .execute();
        for (const r of rows) out.set(key(type, r.id), r.name);
      }
    return out;
  }

  /**
   * Nodes within `depth` relations of an asset, nearest first, and the relations among them.
   * down follows relations from the asset (what it contains, produces, consumes, derives from);
   * up follows relations that point at it (what contains, consumes or derives from it).
   */
  async graph(
    scope: TenantScope,
    type: AssetType,
    id: string,
    q: In<typeof AssetGraphQuery>,
  ): Promise<In<typeof AssetGraph>> {
    return withTenantTx(this.db, scope, async (trx) => {
      const root = await this.names(trx, [{ type, id }]);
      if (!root.has(key(type, id))) throw notFound();
      const [here, there] = q.direction === 'down' ? ['from', 'to'] : ['to', 'from'];
      // LIF-011: in an environment, a relation is wired only when the environment says so.
      const wired = (r: string) =>
        q.environment === undefined
          ? sql<boolean>`true`
          : sql<boolean>`(
              (${sql.raw(r)}.relation <> 'consumes' OR EXISTS (
                SELECT 1 FROM dependency_edges e
                JOIN interface_versions v ON v.tenant_id = e.tenant_id AND v.id = e.interface_version_id
                WHERE e.tenant_id = ${sql.raw(r)}.tenant_id
                  AND e.consumer_application_id = ${sql.raw(r)}.from_id
                  AND ${sql.raw(r)}.to_type = 'interface' AND v.interface_id = ${sql.raw(r)}.to_id
                  AND e.environment = ${q.environment} AND e.retired_at IS NULL
                  AND e.provenance <> 'inferred_candidate'))
              AND (${sql.raw(r)}.relation <> 'deployed_as' OR EXISTS (
                SELECT 1 FROM deployments d
                WHERE d.tenant_id = ${sql.raw(r)}.tenant_id AND d.id = ${sql.raw(r)}.to_id
                  AND d.environment = ${q.environment})))`;
      const walked = await sql<{ node_type: AssetType; node_id: string; depth: number }>`
        WITH RECURSIVE walk(node_type, node_id, depth, path) AS (
          SELECT ${type}::text, ${id}::uuid, 0, ARRAY[${key(type, id)}::text]
          UNION ALL
          SELECT r.${sql.raw(there)}_type, r.${sql.raw(there)}_id, w.depth + 1,
                 w.path || (r.${sql.raw(there)}_type || ':' || r.${sql.raw(there)}_id)
          FROM walk w
          JOIN asset_relations r
            ON r.${sql.raw(here)}_type = w.node_type AND r.${sql.raw(here)}_id = w.node_id
          WHERE w.depth < ${q.depth}
            AND NOT ((r.${sql.raw(there)}_type || ':' || r.${sql.raw(there)}_id) = ANY (w.path))
            AND ${wired('r')}
        )
        SELECT node_type, node_id, min(depth)::int AS depth FROM walk
        GROUP BY node_type, node_id
        ORDER BY depth, node_type, node_id
        LIMIT ${MAX_ASSET_GRAPH_NODES + 1}`.execute(trx);
      const truncated = walked.rows.length > MAX_ASSET_GRAPH_NODES;
      const nodes = walked.rows.slice(0, MAX_ASSET_GRAPH_NODES);
      const names = await this.names(
        trx,
        nodes.map((n) => ({ type: n.node_type, id: n.node_id })),
      );
      // Row comparisons against the node set, so the (tenant, type, id) indexes are usable.
      const nodeSet = sql`(SELECT t, i FROM unnest(${sql.val(nodes.map((n) => n.node_type))}::text[], ${sql.val(nodes.map((n) => n.node_id))}::uuid[]) AS n(t, i))`;
      const edges = await trx
        .selectFrom('asset_relations')
        .selectAll()
        .where(sql<boolean>`(from_type, from_id) IN ${nodeSet}`)
        .where(sql<boolean>`(to_type, to_id) IN ${nodeSet}`)
        .where(wired('asset_relations'))
        .orderBy('observed_at')
        .orderBy('id')
        .execute();
      return {
        root: { type, id },
        direction: q.direction,
        depth: q.depth,
        environment: q.environment ?? null,
        nodes: nodes.map((n) => ({
          type: n.node_type,
          id: n.node_id,
          name: names.get(key(n.node_type, n.node_id)) ?? key(n.node_type, n.node_id),
          depth: n.depth,
        })),
        edges: edges.map(toRelation),
        truncated,
      };
    });
  }

  /**
   * Transitive consumers of an interface (KNW-007, LIF-011): whatever consumes or derives from
   * it, then whatever consumes or derives from what those applications produce, up to 4
   * consumes/derives_from relations away. `exclude` holds the direct consumers already listed.
   */
  async indirectConsumers(
    trx: Trx,
    companyId: string,
    interfaceId: string,
    exclude: ReadonlySet<string>,
  ): Promise<In<typeof IndirectConsumer>[]> {
    const step = (r: string) =>
      sql.raw(
        `jsonb_build_object('fromType', ${r}.from_type, 'fromId', ${r}.from_id, 'relation', ${r}.relation, 'toType', ${r}.to_type, 'toId', ${r}.to_id)`,
      );
    const walked = await sql<{
      node_type: AssetType;
      node_id: string;
      depth: number;
      steps: IndirectConsumerRow['path'];
    }>`
      WITH RECURSIVE dep(src_type, src_id, dst_type, dst_id, steps) AS (
        -- src depends on dst directly
        SELECT r.from_type, r.from_id, r.to_type, r.to_id, jsonb_build_array(${step('r')})
        FROM asset_relations r
        WHERE r.company_id = ${companyId} AND r.relation IN ('consumes','derives_from')
        UNION ALL
        -- src depends on an application through something the application produces
        SELECT r.from_type, r.from_id, p.from_type, p.from_id, jsonb_build_array(${step('p')}, ${step('r')})
        FROM asset_relations r
        JOIN asset_relations p
          ON p.tenant_id = r.tenant_id AND p.relation = 'produces'
         AND p.to_type = r.to_type AND p.to_id = r.to_id
        WHERE r.company_id = ${companyId} AND r.relation IN ('consumes','derives_from')
      ),
      walk(node_type, node_id, depth, path, steps) AS (
        SELECT 'interface'::text, ${interfaceId}::uuid, 0, ARRAY[${key('interface', interfaceId)}::text], '[]'::jsonb
        UNION ALL
        SELECT d.src_type, d.src_id, w.depth + 1, w.path || (d.src_type || ':' || d.src_id), w.steps || d.steps
        FROM walk w JOIN dep d ON d.dst_type = w.node_type AND d.dst_id = w.node_id
        WHERE w.depth < ${MAX_ASSET_GRAPH_DEPTH}
          AND NOT ((d.src_type || ':' || d.src_id) = ANY (w.path))
      )
      SELECT DISTINCT ON (node_type, node_id) node_type, node_id, depth, steps
      FROM walk WHERE depth > 0
      ORDER BY node_type, node_id, depth`.execute(trx);
    const reached = walked.rows.filter(
      (n) => !(n.node_type === 'application' && exclude.has(n.node_id)),
    );
    const names = await this.names(
      trx,
      reached.map((n) => ({ type: n.node_type, id: n.node_id })),
    );
    return reached
      .map((n) => ({
        assetType: n.node_type,
        assetId: n.node_id,
        name: names.get(key(n.node_type, n.node_id)) ?? key(n.node_type, n.node_id),
        depth: n.depth,
        path: n.steps,
      }))
      .sort((a, b) => a.depth - b.depth || a.name.localeCompare(b.name));
  }
}
