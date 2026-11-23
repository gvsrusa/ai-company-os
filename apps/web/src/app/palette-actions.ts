'use server';

import { ApprovalList, CompanyPage, ProjectPage } from '@aicos/contracts';
import { approvalHref, approvalKind } from '@/components/approvals';
import { MORE_SECTIONS, SECTIONS } from '@/components/sections';
import { api } from '@/server/api';

export interface PaletteItem {
  label: string;
  /** What kind of place it is, shown next to the label ("Project · Northwind"). */
  hint: string;
  href: string;
}

/**
 * Places the command palette can jump to: the workspace pages, every company and its sections,
 * every company's projects and the decisions waiting for this person. Read when the palette
 * opens, from the same API reads the pages use; nothing is cached or invented.
 */
export async function paletteItems(tenantId: string): Promise<PaletteItem[]> {
  const t = encodeURIComponent(tenantId);
  const base = `/t/${tenantId}`;
  const [companies, approvals] = await Promise.all([
    api(CompanyPage, `/v1/tenants/${t}/companies?limit=50`),
    api(ApprovalList, `/v1/tenants/${t}/approvals`, { tenantId }),
  ]);
  const items: PaletteItem[] = [
    { label: 'Home', hint: 'Workspace', href: base },
    { label: 'Approvals', hint: 'Workspace', href: `${base}/approvals` },
    { label: 'Operations', hint: 'Workspace', href: `${base}/operations` },
  ];
  if (approvals.ok)
    for (const a of approvals.data.items.filter((x) => x.canDecide))
      items.push({
        label: a.title,
        hint: `Waiting for you · ${approvalKind(a)}`,
        href: approvalHref(tenantId, a),
      });
  if (!companies.ok) return items;
  // ponytail: one projects read per company (at most 50); add a search endpoint if this is slow.
  const projects = await Promise.all(
    companies.data.items.map((c) =>
      api(ProjectPage, `/v1/companies/${encodeURIComponent(c.id)}/projects?limit=100`, {
        tenantId,
      }),
    ),
  );
  companies.data.items.forEach((c, i) => {
    const home = `${base}/c/${c.id}`;
    items.push({ label: c.name, hint: 'Company', href: home });
    for (const [seg, text] of [...SECTIONS, ...MORE_SECTIONS])
      if (seg)
        items.push({
          label: `${c.name}: ${text}`,
          hint: 'Company section',
          href: `${home}/${seg}`,
        });
    const page = projects[i];
    if (page?.ok)
      for (const p of page.data.items)
        items.push({ label: p.name, hint: `Project · ${c.name}`, href: `${base}/p/${p.id}` });
  });
  return items;
}
