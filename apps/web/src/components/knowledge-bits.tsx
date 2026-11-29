import type { KnowledgeHit } from '@aicos/contracts';
import type { z } from 'zod';
import { when } from '@/components/chrome';
import { Mono, StatusBadge } from '@/components/bits';
import { Badge } from '@/components/ui/badge';

/** Knowledge vocabulary shared by the Knowledge list and the read-only item page (KNW-008). */
export type Hit = z.infer<typeof KnowledgeHit>;

/** KNW-008: each kind says what it is, not only how it looks. */
export const KIND: Record<Hit['kind'], { name: string; meaning: string }> = {
  fact: { name: 'Fact', meaning: 'Authoritative, from a cited source' },
  decision: { name: 'Decision', meaning: 'Made and recorded by a person' },
  summary: { name: 'Summary', meaning: 'Derived from other records' },
  inference: { name: 'Inference', meaning: 'A conclusion, not verified' },
};
export const SOURCE: Record<string, string> = {
  human: 'A person',
  document: 'Document',
  repository: 'Repository',
  api_spec: 'API specification',
  run_output: 'Agent run output',
  task_completion: 'Accepted task',
};
export const STATUS: Record<string, string> = {
  current: 'Current',
  stale: 'Stale: needs re-checking against its source',
  invalidated: 'Invalidated',
  superseded: 'Superseded by a newer version',
};
export const AUTHOR: Record<string, string> = {
  human: 'Recorded by a person',
  agent: 'Written by an AI employee',
  service: 'Written by a service',
};

/** Border style tells the kinds apart alongside the word: solid, strong, dashed, dotted. */
const KIND_BORDER: Record<Hit['kind'], string> = {
  fact: 'border-border',
  decision: 'border-foreground',
  summary: 'border-dashed border-muted-foreground',
  inference: 'border-dotted border-muted-foreground italic',
};

export function KindBadge({ kind }: { kind: Hit['kind'] }) {
  return (
    <Badge
      variant="outline"
      data-kind={kind}
      className={`rounded-md px-1.5 ${KIND_BORDER[kind]}`}
      title={KIND[kind].meaning}
    >
      {KIND[kind].name}
    </Badge>
  );
}

export function Freshness({ f }: { f: Hit['freshness'] }) {
  const age =
    f.ageDays === 0
      ? 'captured today'
      : `captured ${f.ageDays} day${f.ageDays === 1 ? '' : 's'} ago`;
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
      <StatusBadge status={f.status} text={STATUS[f.status] ?? f.status} />
      {f.isExpired && f.validUntil && (
        <Badge variant="outline">
          Expired <span className="tabular-nums">{when(f.validUntil)}</span>
        </Badge>
      )}
      {!f.isExpired && f.validUntil && (
        <Badge variant="outline">
          Valid until <span className="tabular-nums">{when(f.validUntil)}</span>
        </Badge>
      )}
      <span className="text-muted-foreground">{age}</span>
    </span>
  );
}

/** Where an item came from: source type, link or platform path, revision and capture time. */
export function Provenance({ p }: { p: Hit['provenance'] }) {
  return (
    <>
      {SOURCE[p.sourceType]}
      {p.sourceUri && (
        <>
          {': '}
          {/^https?:\/\//.test(p.sourceUri) ? (
            <a className="break-all" href={p.sourceUri} rel="noreferrer noopener" target="_blank">
              {p.sourceUri}
            </a>
          ) : (
            // Platform records (an API path such as /v1/interface-versions/…).
            <span className="break-all">
              <Mono>{p.sourceUri}</Mono>
            </span>
          )}
        </>
      )}
      {p.sourceRevision && (
        <>
          {' at '}
          <span className="break-all">
            <Mono>{p.sourceRevision}</Mono>
          </span>
        </>
      )}
      {', captured '}
      <span className="tabular-nums">{when(p.capturedAt)}</span>
    </>
  );
}
