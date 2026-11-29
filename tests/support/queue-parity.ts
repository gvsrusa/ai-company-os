import { expect } from 'vitest';
import type { WorkQueueItem, WorkQueueKind } from '@aicos/contracts';
import type { Role } from '@aicos/domain';
import type { z } from 'zod';
import { WorkQueueService } from '../../apps/api/src/operations/work-queue.service.js';
import { CURSORS } from '../../apps/api/src/tokens.js';
import type { CursorCodec } from '../../apps/api/src/common/cursor.js';
import type { TestDatabase } from './db.js';
import type { TestApi } from './api.js';

type Item = z.infer<typeof WorkQueueItem>;
type Kind = z.infer<typeof WorkQueueKind>;

/**
 * ADR-0112: the push sender's record lookup (`WorkQueueService.item`) answers exactly as the
 * work queue does. For every active member of the tenant, every page of their whole queue is
 * read; then, for every (kind, record) any member has, the lookup for each member must return
 * that member's own item (deep-equal, link included) or null when it is not in their queue.
 * Returns how many items of each kind were compared, so a caller can assert its kind was covered.
 */
export async function expectQueueParity(
  api: TestApi,
  db: TestDatabase,
  tenantId: string,
): Promise<Partial<Record<Kind, number>>> {
  const svc = api.app.get(WorkQueueService);
  const cursors = api.app.get<CursorCodec>(CURSORS);
  const members = (
    await db.su.query<{ user_id: string; role: Role }>(
      `SELECT user_id, role FROM memberships WHERE tenant_id = $1 AND state = 'active' AND role <> 'service'`,
      [tenantId],
    )
  ).rows;
  const queues = new Map<string, Map<string, Item>>();
  for (const m of members) {
    const mine = new Map<string, Item>();
    let cursor: string | undefined;
    do {
      const page = await svc.list({ tenantId, userId: m.user_id }, m.role, cursors, {
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      for (const i of page.items) mine.set(`${i.kind}|${i.record.id}`, i);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    queues.set(m.user_id, mine);
  }
  const pairs = new Set([...queues.values()].flatMap((q) => [...q.keys()]));
  const covered: Partial<Record<Kind, number>> = {};
  for (const pair of pairs) {
    const [kind, recordId] = pair.split('|') as [Kind, string];
    for (const m of members) {
      const expected = queues.get(m.user_id)!.get(pair) ?? null;
      const got = await svc.item({ tenantId, userId: m.user_id }, m.role, kind, recordId);
      expect(got, `${kind} ${recordId} for ${m.user_id}`).toEqual(expected);
      if (expected) covered[kind] = (covered[kind] ?? 0) + 1;
    }
  }
  return covered;
}
