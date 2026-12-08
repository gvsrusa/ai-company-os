import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrateTo } from '@aicos/database';
import { modelRegistry } from '../../apps/worker/src/models.js';
import { createTestDatabase, seedTenant, type Seeded, type TestDatabase } from '../support/db.js';

/**
 * 0206_model_capabilities (ADR-0225, ADR-0088 addendum of 2026-12-07), applied to a database that
 * already holds storing endpoints from before the consent marker existed. Storage survives only
 * where a 07a acknowledgement matches the tenant, company, endpoint and current base URL; every
 * other storing endpoint is turned off (a new version) and keeps serving calls without retention.
 * The worker-path check reads each migrated row as the run worker does and sends a real call
 * through the worker's own OpenAI-compatible adapter to a local stand-in that records the bodies:
 * an unacknowledged legacy endpoint sends no `store: true`.
 */
let db: TestDatabase;
let a: Seeded;
let b: Seeded;
let standIn: Server;
let base: string;
const bodies: Record<string, Record<string, unknown>[]> = {};
const ids: Record<string, string> = {};
const q = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  (await db.su.query<T & Record<string, unknown>>(text, values)).rows;

async function endpoint(s: Seeded, alias: string, store: boolean, url = base) {
  const [row] = await q<{ id: string }>(
    `INSERT INTO model_endpoints (tenant_id, company_id, alias, base_url, price_per_1k_prompt_micros,
       price_per_1k_completion_micros, store_completions, created_by)
     VALUES ($1,$2,$3,$4,0,0,$5,$6) RETURNING id::text`,
    [s.tenantId, s.companyId, alias, url, store, s.userId],
  );
  return row!.id;
}
async function acknowledged(s: Seeded, id: string, baseUrl: string, companyId = s.companyId) {
  await q(
    `INSERT INTO audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id,
       correlation_id, event_metadata)
     VALUES ($1,'human',$2,'model_endpoint.updated','model_endpoint',$3,$4,$5)`,
    [
      s.tenantId,
      s.userId,
      id,
      randomUUID(),
      { retentionAcknowledgement: { companyId, baseUrl, reviewedVersion: 1, actorId: s.userId } },
    ],
  );
}
const row = async (id: string) =>
  (
    await q<{ store: boolean; marker: string | null; version: number; base_url: string }>(
      `SELECT store_completions AS store, retention_ack_base_url AS marker, version, base_url
         FROM model_endpoints WHERE id = $1`,
      [id],
    )
  )[0]!;

beforeAll(async () => {
  standIn = createServer((req, res) => {
    const alias = (req.url ?? '').split('/')[1] ?? '';
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => {
      (bodies[alias] ??= []).push(JSON.parse(raw) as Record<string, unknown>);
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          id: `chatcmpl-${randomUUID()}`,
          choices: [{ message: { role: 'assistant', content: 'ready' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 1 },
        }),
      );
    });
  });
  await new Promise<void>((r) => standIn.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(standIn.address() as AddressInfo).port}`;

  db = await createTestDatabase('0203_assistant_settings');
  a = await seedTenant(db.su, `mc-a-${randomUUID().slice(0, 8)}`);
  b = await seedTenant(db.su, `mc-b-${randomUUID().slice(0, 8)}`);
  // Rows written before the marker: the guard needs a member context the seed does not have.
  await q('ALTER TABLE model_endpoints DISABLE TRIGGER model_endpoints_store_guard');
  ids.kept = await endpoint(a, 'kept', true, `${base}/kept`);
  await acknowledged(a, ids.kept, `${base}/kept`);
  ids.moved = await endpoint(a, 'moved', true, `${base}/moved`);
  await acknowledged(a, ids.moved, `${base}/earlier`);
  ids.legacy = await endpoint(a, 'legacy', true, `${base}/legacy`);
  ids.wrongco = await endpoint(a, 'wrongco', true, `${base}/wrongco`);
  await acknowledged(a, ids.wrongco, `${base}/wrongco`, b.companyId);
  ids.off = await endpoint(a, 'off', false, `${base}/off`);
  // Another tenant's acknowledgement for the same URL is not this endpoint's consent.
  ids.other = await endpoint(b, 'other', true, `${base}/other`);
  await acknowledged(a, ids.other, `${base}/other`, b.companyId);
  await q('ALTER TABLE model_endpoints ENABLE TRIGGER model_endpoints_store_guard');
  await migrateTo(db.ownerUrl, '0206_model_capabilities');
}, 120_000);

afterAll(async () => {
  await db?.drop();
  await new Promise((r) => standIn?.close(r));
});

describe('0206_model_capabilities: retention consent backfill', () => {
  it('keeps storage only where a matching acknowledgement exists, as the marker', async () => {
    expect(await row(ids.kept!)).toMatchObject({ store: true, marker: `${base}/kept`, version: 1 });
    for (const k of ['moved', 'legacy', 'wrongco', 'other'])
      expect(await row(ids[k]!), k).toMatchObject({ store: false, marker: null, version: 2 });
    expect(await row(ids.off!)).toMatchObject({ store: false, marker: null, version: 1 });
  });

  it('enforces the marker from now on and restores the owner/admin guard', async () => {
    const check = q(`UPDATE model_endpoints SET store_completions = true WHERE id = $1`, [
      ids.legacy,
    ]);
    // The superuser has no member context: the restored guard refuses first.
    await expect(check).rejects.toMatchObject({ code: '42501' });
    const [t] = await q<{ enabled: string }>(
      `SELECT tgenabled AS enabled FROM pg_trigger WHERE tgname = 'model_endpoints_store_guard'`,
    );
    expect(t!.enabled).toBe('O');
    const [c] = await q<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'model_endpoints_retention_ack'`,
    );
    expect(c!.def).toContain('retention_ack_base_url = base_url');
    const forced = await q<{ relname: string; f: boolean; r: boolean }>(
      `SELECT relname, relforcerowsecurity AS f, relrowsecurity AS r FROM pg_class
        WHERE relname IN ('model_endpoints','audit_events','model_capability_declarations',
                          'model_qualification_observations') ORDER BY relname`,
    );
    expect(forced).toHaveLength(4);
    expect(forced.every((x) => x.f && x.r)).toBe(true);
  });

  it('worker path: an unacknowledged legacy endpoint sends no store:true; an acknowledged one does', async () => {
    const registry = modelRegistry('http://127.0.0.1:9', { allowLoopbackEndpoints: true });
    for (const alias of ['kept', 'legacy', 'moved']) {
      // Read the row as the run worker does (apps/worker/src/activities.ts).
      const [e] = await q<{
        alias: string;
        base_url: string;
        credential_ref: string | null;
        price_per_1k_prompt_micros: number;
        price_per_1k_completion_micros: number;
        store_completions: boolean;
      }>(`SELECT * FROM model_endpoints WHERE id = $1`, [ids[alias]]);
      const adapter = registry(`openai-compatible:${alias}:m`, {
        tenantId: a.tenantId,
        endpoint: {
          alias: e!.alias,
          baseUrl: e!.base_url,
          credentialRef: e!.credential_ref,
          pricing: {
            promptPer1kMicros: e!.price_per_1k_prompt_micros,
            completionPer1kMicros: e!.price_per_1k_completion_micros,
          },
          storeCompletions: e!.store_completions,
        },
        credential: null,
      });
      await adapter.chat({
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        timeoutMs: 5000,
      });
    }
    expect(bodies.kept!.at(-1)!.store).toBe(true);
    expect('store' in bodies.legacy!.at(-1)!).toBe(false);
    expect('store' in bodies.moved!.at(-1)!).toBe(false);
  });
});
