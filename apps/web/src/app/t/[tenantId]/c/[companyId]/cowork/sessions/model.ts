import type { CoworkSession, SessionAttachmentRef, SessionReferenceKind } from '@aicos/contracts';

/**
 * Cowork 14 (ADR-0228): pure helpers for the sessions screens, kept apart from React so they are
 * unit tested.
 */

const KIND: Record<SessionReferenceKind, string> = {
  objective: 'Objective',
  task: 'Task',
  run: 'Run',
  planDraft: 'Plan draft',
};

/** How a reference reads in the history. An inaccessible one names its kind only. */
export function referenceLabel(r: SessionAttachmentRef): string {
  const kind = KIND[r.kind];
  if (r.status === 'retained' && r.title !== null)
    return `${kind}: ${r.title}${r.state ? ` (${r.state.replace(/_/g, ' ')})` : ''}`;
  if (r.status === 'expired') return `${kind}: no longer kept`;
  if (r.status === 'unavailable') return `${kind}: not available on this deployment`;
  return `${kind}: not available to you`;
}

/** The app page a retained reference opens; an inaccessible one has none. */
export function referenceHref(tenantId: string, r: SessionAttachmentRef): string | null {
  if (r.status !== 'retained') return null;
  const id = encodeURIComponent(r.id);
  if (r.kind === 'objective') return `/t/${tenantId}/o/${id}`;
  if (r.kind === 'task') return `/t/${tenantId}/task/${id}`;
  if (r.kind === 'run') return `/t/${tenantId}/run/${id}`;
  return null;
}

/** A picked reference travels in a form as `kind:id`. */
export function parseReferences(values: string[]): { kind: SessionReferenceKind; id: string }[] {
  const out: { kind: SessionReferenceKind; id: string }[] = [];
  for (const v of values) {
    const [kind, id] = v.split(':');
    if (!id || !kind || !(kind in KIND)) continue;
    if (out.some((r) => r.kind === kind && r.id === id)) continue;
    out.push({ kind: kind as SessionReferenceKind, id });
  }
  return out;
}

/** Recent sessions grouped by project, in the server's most-recent-first order. */
export function groupByProject(items: CoworkSession[]): { name: string; items: CoworkSession[] }[] {
  const groups: { name: string; items: CoworkSession[] }[] = [];
  for (const s of items) {
    const g = groups.find((x) => x.name === s.project.name);
    if (g) g.items.push(s);
    else groups.push({ name: s.project.name, items: [s] });
  }
  return groups;
}

export type AppendOutcome =
  'sent' | 'replayed' | 'stale' | 'reused' | 'invalid' | 'gone' | 'failed';

/** What an append answer means for the person and their text. */
export function appendOutcome(status: number, code?: string): AppendOutcome {
  if (status === 201) return 'sent';
  if (status === 200) return 'replayed';
  if (status === 412) return 'stale';
  if (status === 422 && code === 'idempotency_key_reuse') return 'reused';
  if (status === 400) return 'invalid';
  if (status === 401 || status === 403 || status === 404) return 'gone';
  return 'failed';
}
