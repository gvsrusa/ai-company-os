/**
 * Asset relationships (PRD KNW-004, LIF-011). Relations read "from <relation> to": a product
 * contains an application, an application produces an interface, an application consumes an
 * interface, a data asset derives from another asset. Mirrored by CHECK constraints on
 * asset_relations.
 */
export const ASSET_TYPES = [
  'product',
  'application',
  'repository',
  'artifact',
  'deployment',
  'interface',
  'data_asset',
] as const;
export type AssetType = (typeof ASSET_TYPES)[number];

export const ASSET_RELATIONS = [
  'contains',
  'built_from',
  'produces',
  'deployed_as',
  'consumes',
  'derives_from',
] as const;
export type AssetRelation = (typeof ASSET_RELATIONS)[number];

/** Assets that carry data and can take part in declared lineage (`derives_from`). */
export const LINEAGE_ASSET_TYPES = ['data_asset', 'interface', 'artifact'] as const;
export type LineageAssetType = (typeof LINEAGE_ASSET_TYPES)[number];

/** Deepest traversal the graph endpoint and impact analysis perform. */
export const MAX_ASSET_GRAPH_DEPTH = 4;
/** Most nodes one graph response carries; larger graphs are reported as truncated. */
export const MAX_ASSET_GRAPH_NODES = 500;
