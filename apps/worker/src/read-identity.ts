import { createHash } from 'node:crypto';
import path from 'node:path';
import type { WorkspaceRead } from '@aicos/agent-runtime/policy';

const sha = (s: string) => `sha256:${createHash('sha256').update(s, 'utf8').digest('hex')}`;
const int = (v: unknown): number | null =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;

/**
 * ADR-0169: the identity of one successful `workspace_read` as the platform recorded it (the
 * hosted result, or a private worker's result after the platform re-checked it): the canonical
 * path, the requested window (cursor and page size), the returned revision and the returned page
 * (byte range, file size, digest of the content). Two reads with the same key returned the same
 * bytes of the same unchanged file for the same request. Only the digest of the content is kept.
 */
export function readIdentity(
  args: Record<string, unknown>,
  data: unknown,
): WorkspaceRead | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const d = data as Record<string, unknown>;
  if (typeof d.path !== 'string' || typeof d.content !== 'string') return undefined;
  const canonical = path.posix.normalize(d.path);
  const bytes = Buffer.byteLength(d.content, 'utf8');
  const start = int(d.start) ?? 0;
  const end = int(d.end) ?? start + bytes;
  const size = int(d.size);
  const nextCursor = typeof d.nextCursor === 'string' ? d.nextCursor : null;
  const key = sha(
    JSON.stringify([
      'workspace_read v1',
      canonical,
      typeof args.cursor === 'string' ? args.cursor : null,
      int(args.maxBytes),
      typeof d.revision === 'string' ? d.revision : null,
      start,
      end,
      size,
      nextCursor,
      sha(d.content),
    ]),
  );
  return { key, path: canonical, start, end, nextCursor };
}
