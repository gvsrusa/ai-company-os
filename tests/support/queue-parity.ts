import { expect } from 'vitest';
import type { WorkQueueItem, WorkQueueKind } from '@aicos/contracts';
import type { Role } from '@aicos/domain';
import type { z } from 'zod';
import { WorkQueueService } from '../reference-api/src/operations/work-queue.service.js';
import { CURSORS } from '../reference-api/src/tokens.js';
import type { CursorCodec } from '../reference-api/src/common/cursor.js';
import type { TestDatabase } from './db.js';
import { compareApiRead } from './native-api.js';
import { client, tokenFor, type TestApi, type TestUser } from './api.js';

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
  nativeUrl: string,
): Promise<Partial<Record<Kind, number>>> {
  const svc = api.app.get(WorkQueueService);
  const cursors = api.app.get<CursorCodec>(CURSORS);
  // Keycloak assigns the provider subject at realm import. Match test clients by that
  // subject so reads use the same authenticated person as the original in-process lookup.
  const users = new Map<string, TestUser>();
  for (const identity of [
    'alice@alpha.test',
    'bob@beta.test',
    'carol@alpha.test',
    'dave@alpha.test',
  ] as const) {
    const token = await tokenFor(identity);
    const payload = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString());
    users.set(payload.sub, identity);
  }
  const members = (
    await db.su.query<{ user_id: string; role: Role; oidc_subject: string }>(
      `SELECT m.user_id, m.role, u.oidc_subject FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.tenant_id = $1 AND m.state = 'active' AND m.role <> 'service'`,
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
      const identity = users.get(m.oidc_subject);
      if (identity) {
        const params = new URLSearchParams({ limit: '100' });
        if (cursor) params.set('cursor', cursor);
        const native = await client(nativeUrl, identity)
          .get(`/v1/tenants/${tenantId}/work-queue?${params}`)
          .expect(200);
        expect(native.body, `queue for ${m.role}`).toEqual(page);
      }
      for (const i of page.items) mine.set(`${i.kind}|${i.record.id}`, i);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    const identity = users.get(m.oidc_subject);
    if (identity) {
      const deliveries = await db.su.query<{ id: string; subscription_id: string }>(
        `SELECT d.id, d.subscription_id
           FROM push_deliveries d JOIN push_subscriptions s ON s.id = d.subscription_id
          WHERE d.tenant_id = $1 AND s.user_id = $2 ORDER BY d.id`,
        [tenantId, m.user_id],
      );
      const original = client(api.server, identity);
      const rust = original.at(nativeUrl);
      for (const delivery of deliveries.rows) {
        await compareApiRead(
          rust,
          original,
          `/v1/me/push-subscriptions/${delivery.subscription_id}/deliveries/${delivery.id}/action`,
          { 'X-Tenant-Id': tenantId },
        );
      }
    }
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
