import type { z } from 'zod';
import type { AssetGraph as Graph } from '@aicos/contracts';
import { Badge } from '@/components/ui/badge';
import { buttonVariants } from '@/components/ui/button';
import { Section } from './bits';

type G = z.infer<typeof Graph>;
type Node = G['nodes'][number];

const TYPE: Record<string, string> = {
  product: 'Product',
  application: 'Application',
  repository: 'Repository',
  artifact: 'Build artifact',
  deployment: 'Deployment',
  interface: 'Interface',
  data_asset: 'Data asset',
};
/** "from <relation> to", read from the parent's side in each direction. */
const DOWN: Record<string, string> = {
  contains: 'contains',
  built_from: 'is built from',
  produces: 'produces',
  deployed_as: 'is deployed as',
  consumes: 'consumes',
  derives_from: 'derives from',
};
const UP: Record<string, string> = {
  contains: 'is contained in',
  built_from: 'is the source of',
  produces: 'is produced by',
  deployed_as: 'is the deployment of',
  consumes: 'is consumed by',
  derives_from: 'is the source of data for',
};

interface TreeNode {
  node: Node;
  relation: string | null;
  origin: string | null;
  children: TreeNode[];
}

/** Breadth-first spanning tree from the root: each asset appears once, at its nearest depth. */
function toTree(g: G): TreeNode | null {
  const key = (type: string, id: string) => `${type}:${id}`;
  const nodes = new Map(g.nodes.map((n) => [key(n.type, n.id), n]));
  const root = nodes.get(key(g.root.type, g.root.id));
  if (!root) return null;
  const top: TreeNode = { node: root, relation: null, origin: null, children: [] };
  const seen = new Set([key(root.type, root.id)]);
  let frontier = [top];
  while (frontier.length > 0) {
    const next: TreeNode[] = [];
    for (const parent of frontier) {
      const pk = key(parent.node.type, parent.node.id);
      for (const e of g.edges) {
        const [from, to] =
          g.direction === 'down'
            ? [key(e.fromType, e.fromId), key(e.toType, e.toId)]
            : [key(e.toType, e.toId), key(e.fromType, e.fromId)];
        if (from !== pk || seen.has(to)) continue;
        const child = nodes.get(to);
        if (!child) continue;
        seen.add(to);
        const t: TreeNode = { node: child, relation: e.relation, origin: e.origin, children: [] };
        parent.children.push(t);
        next.push(t);
      }
    }
    frontier = next;
  }
  return top;
}

function Branch({ t, direction }: { t: TreeNode; direction: 'up' | 'down' }) {
  const rel = t.relation ? (direction === 'down' ? DOWN : UP)[t.relation] : null;
  return (
    <li>
      {rel && <span className="text-muted-foreground">{rel} </span>}
      <strong>{t.node.name}</strong>{' '}
      <Badge variant="outline" className="rounded-md px-1.5 text-muted-foreground">
        {TYPE[t.node.type] ?? t.node.type}
      </Badge>
      {t.origin === 'declared' && (
        <span className="text-muted-foreground"> (declared by a person)</span>
      )}
      {t.children.length > 0 && (
        <ul>
          {t.children.map((c) => (
            <Branch key={`${c.node.type}:${c.node.id}`} t={c} direction={direction} />
          ))}
        </ul>
      )}
    </li>
  );
}

/**
 * The asset graph around one asset as a nested list (KNW-004, LIF-011): readable by screen
 * readers and keyboard without a canvas. Filters are a plain GET form.
 */
export function AssetGraphView({
  graph,
  error,
  depth,
  direction,
  environment,
  tab,
}: {
  graph: G | null;
  error: string | null;
  depth: number;
  direction: 'up' | 'down';
  environment: string;
  /** The page tab this graph sits on, kept in the URL when the filters are submitted. */
  tab?: string;
}) {
  const tree = graph ? toTree(graph) : null;
  return (
    <Section id="graph-h" title="Asset graph">
      <div className="grid gap-3 px-4 py-3">
        <p className="m-0 text-muted-foreground">
          What this application is made of and what it reaches, from catalog records (repositories,
          builds, deployments, interfaces, data) and lineage people declared.
        </p>
        <form
          method="get"
          aria-label="Asset graph filters"
          className="flex flex-wrap items-end gap-3"
        >
          {tab && <input type="hidden" name="tab" value={tab} />}
          <div className="field">
            <label htmlFor="graph-direction">Direction</label>
            <select id="graph-direction" name="direction" defaultValue={direction}>
              <option value="down">Down: what it contains, uses and produces</option>
              <option value="up">Up: what contains or depends on it</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="graph-depth">Depth</label>
            <select id="graph-depth" name="depth" defaultValue={String(depth)}>
              {[1, 2, 3, 4].map((d) => (
                <option key={d} value={d}>
                  {d} {d === 1 ? 'relation' : 'relations'}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="graph-env">Environment</label>
            <select id="graph-env" name="environment" defaultValue={environment}>
              <option value="">All environments</option>
              <option value="development">Development</option>
              <option value="staging">Staging</option>
              <option value="production">Production</option>
            </select>
          </div>
          <button
            type="submit"
            data-slot="button"
            className={buttonVariants({ variant: 'outline', size: 'lg' })}
          >
            Show graph
          </button>
        </form>
        {error ? (
          <p className="notice error">{error}</p>
        ) : !tree || !graph ? (
          <p className="m-0 text-muted-foreground">The graph could not be built.</p>
        ) : (
          <>
            <p className="m-0 text-muted-foreground">
              {graph.nodes.length - 1} related {graph.nodes.length === 2 ? 'asset' : 'assets'}
              {graph.environment ? ` wired in ${graph.environment}` : ''}, up to {graph.depth}{' '}
              {graph.depth === 1 ? 'relation' : 'relations'} away.
              {graph.truncated
                ? ' More than 500 assets were reachable; the nearest are shown.'
                : ''}
            </p>
            {tree.children.length === 0 ? (
              <p className="m-0 text-muted-foreground">No related assets in this direction.</p>
            ) : (
              <ul className="tree" aria-label={`Assets related to ${tree.node.name}`}>
                <Branch t={tree} direction={direction} />
              </ul>
            )}
          </>
        )}
      </div>
    </Section>
  );
}
