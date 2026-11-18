import { z } from 'zod';
import {
  ASSET_RELATIONS,
  ASSET_TYPES,
  LINEAGE_ASSET_TYPES,
  MAX_ASSET_GRAPH_DEPTH,
} from '@aicos/domain';
import { Timestamp, Uuid } from './common.js';
import { Environment } from './catalog.js';

/** KNW-004: catalog asset kinds and the typed relations between them ("from <relation> to"). */
export const AssetType = z.enum(ASSET_TYPES);
export const AssetRelationType = z.enum(ASSET_RELATIONS);
export const LineageAssetType = z.enum(LINEAGE_ASSET_TYPES);

/**
 * Declares data lineage: `from` derives from `to`. Other relations are implied by catalog
 * records and maintained by the platform.
 */
export const AssetRelationCreate = z
  .object({
    fromType: LineageAssetType,
    fromId: Uuid,
    relation: z.literal('derives_from'),
    toType: LineageAssetType,
    toId: Uuid,
    /** An evidence record of this company that supports the lineage. */
    evidenceId: Uuid.nullable().default(null),
  })
  .strict()
  .meta({ id: 'AssetRelationCreate' });

export const AssetRelation = z
  .object({
    id: Uuid,
    companyId: Uuid,
    fromType: AssetType,
    fromId: Uuid,
    relation: AssetRelationType,
    toType: AssetType,
    toId: Uuid,
    /** catalog: implied by a catalog record; declared: stated by a person. */
    origin: z.enum(['catalog', 'declared']),
    evidenceId: Uuid.nullable(),
    observedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'AssetRelation' });

export const AssetGraphQuery = z
  .object({
    depth: z.coerce.number().int().min(1).max(MAX_ASSET_GRAPH_DEPTH).default(2),
    /** down: follow relations from this asset; up: follow relations that point at it. */
    direction: z.enum(['up', 'down']).default('down'),
    /**
     * Only what is wired in this environment (LIF-011): a `consumes` relation counts when an
     * active dependency is declared for the environment, a `deployed_as` relation when the
     * deployment is in it. Nodes reachable only through other relations are omitted.
     */
    environment: Environment.optional(),
  })
  .strict();

export const AssetNode = z
  .object({
    type: AssetType,
    id: Uuid,
    name: z.string(),
    /** Relations between the requested asset and this one (0 for the requested asset). */
    depth: z.number().int().nonnegative(),
  })
  .strict()
  .meta({ id: 'AssetNode' });

export const AssetGraph = z
  .object({
    root: z.object({ type: AssetType, id: Uuid }).strict(),
    direction: z.enum(['up', 'down']),
    depth: z.number().int(),
    /** The environment the graph was filtered by; null when unfiltered. */
    environment: Environment.nullable(),
    nodes: z.array(AssetNode),
    edges: z.array(AssetRelation),
    /** More than 500 nodes were reachable; the nearest ones are returned. */
    truncated: z.boolean(),
  })
  .strict()
  .meta({ id: 'AssetGraph' });

/** One relation on the path from a changed interface to an indirect consumer. */
export const AssetPathStep = z
  .object({
    fromType: AssetType,
    fromId: Uuid,
    relation: AssetRelationType,
    toType: AssetType,
    toId: Uuid,
  })
  .strict();
