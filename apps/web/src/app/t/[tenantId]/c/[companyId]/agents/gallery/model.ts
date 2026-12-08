import type { z } from 'zod';
import type { BlueprintAgent, RoleHirePreview, RoleQualificationList } from '@aicos/contracts';
import { TOOLS } from '../../../../../../../components/tool-labels';
import type { Status } from '@/components/map/layout';

/**
 * Cowork 05 role gallery (ADR-0218): what the page derives from the blueprint reads and the
 * destination preview. Pure, so the states are unit-tested.
 */
export type Role = z.infer<typeof BlueprintAgent>;
export type Preview = z.infer<typeof RoleHirePreview>;
export type Catalog = z.infer<typeof RoleQualificationList>;
export type CatalogRole = Catalog['items'][number];

/** One role template: a role of one immutable blueprint version. */
export type RoleRow = {
  blueprintId: string;
  blueprintName: string;
  versionId: string;
  versionNumber: number;
  role: Role;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = /^[a-z_]+:[A-Za-z0-9._:/-]{1,280}$/;
const ROLE_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

export type Query = {
  q: string | undefined;
  source: string | undefined;
  version: string | undefined;
  role: string | undefined;
  /** A canonical catalog role (`?catalog=`, Cowork 23f). */
  catalog?: string | undefined;
};

/** The page's search parameters, each dropped when malformed. */
export function readQuery(sp: Record<string, string | string[] | undefined>): Query {
  const one = (k: string) => {
    const v = sp[k];
    return typeof v === 'string' ? v : undefined;
  };
  const q = one('q')?.trim();
  const source = one('source');
  const version = one('v');
  const role = one('role');
  const catalog = one('catalog');
  return {
    q: q && q.length <= 200 ? q : undefined,
    source: source && UUID.test(source) ? source : undefined,
    version: version && UUID.test(version) ? version : undefined,
    role: role && KEY.test(role) ? role : undefined,
    catalog: catalog && ROLE_ID.test(catalog) ? catalog : undefined,
  };
}

export function galleryHref(
  tenantId: string,
  companyId: string,
  q: Partial<Query> = {},
  hash?: string,
) {
  const p = new URLSearchParams();
  if (q.q) p.set('q', q.q);
  if (q.source) p.set('source', q.source);
  if (q.version) p.set('v', q.version);
  if (q.role) p.set('role', q.role);
  if (q.catalog) p.set('catalog', q.catalog);
  const s = p.toString();
  return `/t/${tenantId}/c/${companyId}/agents/gallery${s ? `?${s}` : ''}${hash ? `#${hash}` : ''}`;
}

export const toolLabel = (tool: string) => TOOLS.find((t) => t.value === tool)?.label ?? tool;

/** Search by name, title, slug, tool or source; filter by source blueprint. */
export function filterRoles(rows: RoleRow[], q: string | undefined, source: string | undefined) {
  const words = (q ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter((r) => {
    if (source && r.blueprintId !== source) return false;
    if (!words.length) return true;
    const text = [
      r.role.name,
      r.role.roleTitle,
      r.role.slug,
      r.blueprintName,
      ...r.role.allowedTools,
      ...r.role.allowedTools.map(toolLabel),
      ...r.role.modelRoutes,
    ]
      .join(' ')
      .toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

/** The line under a role in the list: its title and what it may use. */
export function roleLine(r: Role) {
  const tools = r.allowedTools.length;
  return `${r.roleTitle}, ${tools === 0 ? 'no tools' : tools === 1 ? '1 tool' : `${tools} tools`}`;
}

/** The preview's verdict as a word with a glyph. */
export function previewStatus(p: Preview): Status {
  if (p.disposition === 'alreadyInstalled') return { tone: 'ok', word: 'Already hired here' };
  if (p.disposition === 'blocked') return { tone: 'fail', word: 'Can’t hire' };
  return { tone: 'idle', word: 'Can be hired' };
}

/** What hiring changes in the destination, row by row. Only `Employees` changes. */
export function changes(p: Preview, companyName: string) {
  const omitted = p.dependencies.filter((d) => d.state === 'omitted');
  const resolved = p.dependencies.filter((d) => d.state === 'resolved');
  return [
    {
      label: 'Employees',
      value:
        p.disposition === 'ready'
          ? `Adds 1 from revision ${p.versionNumber}`
          : p.disposition === 'alreadyInstalled'
            ? 'No change: already hired'
            : 'No change',
    },
    {
      label: 'Relationships',
      value:
        p.dependencies.length === 0
          ? 'None declared'
          : [
              ...resolved.map(
                (d) => `${d.kind === 'department' ? 'Joins' : 'Reports to'} ${d.target?.name}`,
              ),
              ...omitted.map((d) => `Without its ${d.kind} (${d.sourceName})`),
            ].join('; '),
    },
    { label: 'Budget', value: `No change to ${companyName}’s limits` },
    { label: 'Connectors', value: 'No change; no integration is granted' },
    { label: 'Approvals', value: 'No change' },
    {
      label: 'Execution policy',
      value: `No change (${p.policy.isDefault ? 'the default policy' : `version ${p.policy.version}`})`,
    },
  ];
}

/** Why the role could not run as hired, in words; empty when the policy allows it. */
export function policyDenials(p: Preview): string[] {
  const out: string[] = [];
  if (!p.routeAllowed)
    out.push(
      p.policy.routing === 'ordered'
        ? `Its first model route, ${p.role.modelRoutes[0]}, is not allowed by the execution policy (ordered routing), so it cannot plan or run until the policy or its routes change.`
        : 'None of its model routes is allowed by the execution policy, so it cannot plan or run until the policy or its routes change.',
    );
  for (const t of p.tools.denied)
    out.push(`${toolLabel(t)}: requested, but not allowed by the execution policy.`);
  return out;
}

/** The omitted relationships a person confirmed in the hire form. */
export function confirmedOmissions(fd: FormData): ('department' | 'manager')[] {
  return (['department', 'manager'] as const).filter((k) => fd.get(`omit-${k}`) === 'true');
}

/**
 * Cowork 23f: the gallery's headline count over the canonical role catalog. Unknown when the
 * qualification read failed or was refused: a count is never guessed.
 */
export function catalogCount(c: Catalog | null, companyName: string) {
  if (!c) return { known: false as const, text: 'Availability unknown', detail: null };
  const { roles, qualified, available } = c.totals;
  return {
    known: true as const,
    text: `${available} of ${roles} available in ${companyName}`,
    detail:
      qualified === 0
        ? `None of the ${roles} canonical roles has passed its workload yet, so none is offered as ready.`
        : `${qualified} of ${roles} canonical roles passed their workload; ${available} can be installed here now.`,
  };
}

/** A catalog role's state as a word with a glyph. Not qualified is idle, never "ready". */
export function catalogStatus(r: CatalogRole): Status {
  if (r.available)
    return {
      tone: 'ok',
      word: r.destination.state === 'installed' ? 'Available, hired here' : 'Available here',
    };
  if (r.qualification.state === 'qualified')
    return { tone: 'fail', word: 'Qualified, can’t install here' };
  return { tone: 'idle', word: 'Not qualified' };
}

/**
 * The precise reason a role is not available: a qualified role's first destination blocker,
 * otherwise its first qualification blocker other than the missing template (which every
 * unbound role shares), falling back to that one.
 */
export function catalogReason(r: CatalogRole): string | null {
  if (r.available) return null;
  const b =
    r.qualification.state === 'qualified'
      ? r.destination.blockers[0]
      : (r.qualification.blockers.find((x) => x.code !== 'no_local_template') ??
        r.qualification.blockers[0]);
  return b?.detail ?? null;
}

/** The catalog role bound to a blueprint template, when one is. */
export function catalogFor(c: Catalog | null, versionId: string, roleKey: string) {
  return c?.items.find(
    (r) =>
      r.destination.template?.versionId === versionId && r.destination.template.roleKey === roleKey,
  );
}

/** Catalog roles grouped by family in manifest order; search by name, id, family or workload. */
export function catalogGroups(c: Catalog, q: string | undefined) {
  const words = (q ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const shown = c.items.filter((r) => {
    if (!words.length) return true;
    const text = [r.name, r.auditName, r.id, r.family, r.workload.task, ...r.upstream.skills]
      .join(' ')
      .toLowerCase();
    return words.every((w) => text.includes(w));
  });
  return [...new Set(shown.map((r) => r.family))].map((family) => ({
    family,
    roles: shown.filter((r) => r.family === family),
  }));
}
