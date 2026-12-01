import { expect } from 'vitest';
import { WorkQueuePage, type WorkQueueItem, type WorkQueueKind } from '@aicos/contracts';
import type { z } from 'zod';
import type { Server } from 'node:http';
import type { TestDatabase } from './db.js';
import { compareApiRead } from './native-api.js';
import { client, tokenFor, type ApiClient, type TestUser } from './api.js';

type Item = z.infer<typeof WorkQueueItem>;
type Kind = z.infer<typeof WorkQueueKind>;

export async function readQueue(who: ApiClient, tenant: string, kind?: Kind) {
  const items: Item[] = [];
  const params = new URLSearchParams({ limit: '100' });
  if (kind) params.set('kind', kind);
  const cursors = new Set<string>();
  for (;;) {
    const response = await who.get(`/v1/tenants/${tenant}/work-queue?${params}`).expect(200);
    const page = WorkQueuePage.parse(response.body);
    items.push(...page.items);
    if (!page.nextCursor) break;
    expect(cursors.has(page.nextCursor)).toBe(false);
    cursors.add(page.nextCursor);
    params.set('cursor', page.nextCursor);
  }
  return items;
}

export async function queueItem(who: ApiClient, tenant: string, kind: Kind, id: string) {
  return (await readQueue(who, tenant, kind)).find((item) => item.record.id === id) ?? null;
}

/** Compare every authenticated member's queue with kind-filtered pagination and compare recorded
 * notification actions across independent application listeners. */
export async function expectQueueParity(
  api: { server: Server | string },
  db: TestDatabase,
  tenantId: string,
  nativeUrl: string,
): Promise<Partial<Record<Kind, number>>> {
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
    await db.su.query<{ user_id: string; oidc_subject: string }>(
      `SELECT m.user_id, u.oidc_subject FROM memberships m JOIN users u ON u.id=m.user_id
        WHERE m.tenant_id = $1 AND m.state = 'active' AND m.role <> 'service'`,
      [tenantId],
    )
  ).rows;
  const covered: Partial<Record<Kind, number>> = {};
  for (const member of members) {
    const identity = users.get(member.oidc_subject);
    if (!identity) continue;
    const rust = client(nativeUrl, identity);
    const original = client(api.server, identity);
    const items = await readQueue(rust, tenantId);
    expect(await readQueue(original, tenantId)).toEqual(items);
    const keys = items.map((item) => item.kind + '|' + item.record.id);
    expect(new Set(keys).size).toBe(keys.length);
    for (const kind of new Set(items.map((item) => item.kind))) {
      const expected = items.filter((item) => item.kind === kind);
      expect(await readQueue(rust, tenantId, kind)).toEqual(expected);
      covered[kind] = (covered[kind] ?? 0) + expected.length;
    }
    const deliveries = await db.su.query<{ id: string; subscription_id: string }>(
      `SELECT d.id, d.subscription_id
         FROM push_deliveries d JOIN push_subscriptions s ON s.id = d.subscription_id
        WHERE d.tenant_id = $1 AND s.user_id = $2 ORDER BY d.id`,
      [tenantId, member.user_id],
    );
    for (const delivery of deliveries.rows) {
      await compareApiRead(
        rust,
        original,
        `/v1/me/push-subscriptions/${delivery.subscription_id}/deliveries/${delivery.id}/action`,
        { 'X-Tenant-Id': tenantId },
      );
    }
  }
  return covered;
}
