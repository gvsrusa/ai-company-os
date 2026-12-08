import Link from 'next/link';
import type { SessionLineage } from '@aicos/contracts';
import type { ApiResult } from '@/server/api';
import { marksFor, originLine, otherEnd } from './model';

/**
 * Cowork 14f (ADR-0244): where this conversation came from. A lineage that cannot be read only
 * hides this line; the conversation itself still works.
 */
export function LineageBanner({
  lineage,
  base,
}: {
  lineage: ApiResult<SessionLineage>;
  base: string;
}) {
  if (!lineage.ok) return null;
  const o = lineage.data.origin;
  const line = originLine(o);
  if (!o || !line) return null;
  const parent = o.kind === 'fork' ? o.parent : o.originSession;
  return (
    <p className="notice m-0" role="note">
      {line}{' '}
      {parent.readable && (
        <Link
          href={`${base}/${encodeURIComponent(parent.sessionId)}${o.kind === 'fork' ? `?message=${encodeURIComponent(o.parent.messageId)}#m-${o.parent.messageId}` : ''}`}
        >
          Open the original
        </Link>
      )}
    </p>
  );
}

/** Per message: fork and @@ share links, and where it was shared from or to. */
export function MessageLineage({
  lineage,
  messageId,
  sessionId,
  base,
  canWrite,
}: {
  lineage: SessionLineage | null;
  messageId: string;
  sessionId: string;
  base: string;
  canWrite: boolean;
}) {
  const { received, sent } = marksFor(lineage, messageId);
  const q = `session=${encodeURIComponent(sessionId)}&message=${encodeURIComponent(messageId)}`;
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-1 text-[13px] text-muted-foreground">
      {received.map((r) => (
        <span key={r.disclosureId}>Shared here from {otherEnd(r)}</span>
      ))}
      {sent.map((s) => (
        <span key={s.disclosureId}>Shared to {otherEnd(s)}</span>
      ))}
      {canWrite && (
        <>
          <Link href={`${base}/lineage/fork?${q}`}>Fork from here</Link>
          {received.length === 0 && (
            <Link href={`${base}/lineage/share?${q}`}>Share an excerpt (@@)</Link>
          )}
        </>
      )}
    </div>
  );
}
