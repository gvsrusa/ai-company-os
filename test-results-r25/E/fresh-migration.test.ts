import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { browser } from '../../tests/support/push-receiver.js';
import { createTestDatabase, seedTenant, type TestDatabase } from '../../tests/support/db.js';
import { up } from '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/astra/E/0151_review_question_push.js';

// Stream E draft check: 0151 applies on a fresh database after every registered migration, and
// on existing push rows; the widened constraints accept the new kinds and refuse bad episodes.
let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 180_000);
afterAll(async () => db?.drop());

it('applies on existing rows and accepts only well-formed review question deliveries', async () => {
  const s = await seedTenant(db.su, 'mig151');
  const b = browser();
  const sub = await db.su.query<{ id: string }>(
    `INSERT INTO push_subscriptions (tenant_id, user_id, endpoint, p256dh, auth, kinds)
     VALUES ($1,$2,'https://push.example.test/x',$3,$4,ARRAY['approval','tracker_conflict']) RETURNING id`,
    [s.tenantId, s.userId, b.keys.p256dh, b.keys.auth],
  );
  const k = new Kysely<unknown>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: db.ownerUrl, max: 1 }) }),
  });
  try {
    await k.transaction().execute((trx) => up(trx));
  } finally {
    await k.destroy();
  }
  const id = sub.rows[0]?.id as string;
  await db.su.query(
    `UPDATE push_subscriptions SET kinds = ARRAY['review_question','review_answer'] WHERE id = $1`,
    [id],
  );
  const q = '11111111-1111-4111-8111-111111111111';
  const ins = (kind: string, rt: string, ep: string) =>
    db.su.query(
      `INSERT INTO push_deliveries (tenant_id, subscription_id, company_id, kind, record_type, record_id, episode, event_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,gen_random_uuid())`,
      [s.tenantId, id, s.companyId, kind, rt, q, ep],
    );
  await ins('review_question', 'review_question', `review_question:${q}`);
  await ins('review_answer', 'review_question', `review_answer:${q}`);
  await expect(ins('review_answer', 'review_question', `review_question:${q}`)).rejects.toThrow(
    /record_kind/,
  );
  await expect(ins('review_answer', 'task', `review_answer:${q}`)).rejects.toThrow(/record_kind/);
  await expect(ins('task_review', 'review_question', `x`)).rejects.toThrow(/record_kind/);
});
