import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { migrateToLatest } from '@aicos/database';
import {
  asRuntime,
  createTestDatabase,
  seedTenant,
  type Seeded,
  type TestDatabase,
} from '../support/db.js';

/**
 * 0235_gateway_pairing part 1 (ADR-0241): provider-scoped transport identity. Telegram rows
 * written before the migration keep their IDs and meaning; the migration backfills an account per
 * bot, opaque external IDs, account references on challenges, bindings and attempts, and inbound
 * receipts. Old (Telegram) and new (other provider) records then live together under RLS.
 */
let db: TestDatabase;
let a: Seeded;
let b: Seeded;
let member: string;
let project: string;
const bot = randomUUID();
const challenge = randomUUID();
const binding = randomUUID();
const attempt = randomUUID();
const code = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
/** The error code of one statement, run in a savepoint so the transaction continues. */
const refused = async (c: pg.Client, sql: string, values: unknown[]) => {
  await c.query('SAVEPOINT s');
  const r = await code(c.query(sql, values));
  await c.query('ROLLBACK TO SAVEPOINT s');
  return r;
};
const as =
  (user: string, tenant = () => a.tenantId) =>
  <T>(fn: (c: pg.Client) => Promise<T>) =>
    asRuntime(db.runtimeUrl, { userId: user, tenantId: tenant() }, fn);

beforeAll(async () => {
  db = await createTestDatabase('0232_model_key_run_attempts');
  a = await seedTenant(db.su, `tid-a-${randomUUID().slice(0, 8)}`);
  b = await seedTenant(db.su, `tid-b-${randomUUID().slice(0, 8)}`);
  const u = await db.su.query<{ id: string }>(
    `INSERT INTO users (oidc_issuer, oidc_subject, display_name)
     VALUES ('http://localhost:8080/realms/aicos', $1, 'M') RETURNING id`,
    [`tid-member-${randomUUID()}`],
  );
  member = u.rows[0]!.id;
  await db.su.query(
    `INSERT INTO memberships (tenant_id, user_id, role, state) VALUES ($1, $2, 'member', 'active')`,
    [a.tenantId, member],
  );
  project = (
    await db.su.query<{ id: string }>(
      `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,'core','Core') RETURNING id`,
      [a.tenantId, a.companyId],
    )
  ).rows[0]!.id;
  // A confirmed Telegram pairing as 0217/0226 left it (arranged as the superuser; the lifecycle
  // triggers are bypassed only for this arrangement).
  await db.su.query('BEGIN');
  await db.su.query('SET LOCAL session_replication_role = replica');
  await db.su.query(
    `INSERT INTO channel_telegram_bots (id, tenant_id, company_id, token_ref, webhook_secret_ref,
       status, bot_user_id, bot_username, verified_at, created_by)
     VALUES ($1, $2, $3, 'env:TG_TOKEN', 'env:TG_SECRET', 'verified', 987654, 'aicos_test_bot',
       now(), $4)`,
    [bot, a.tenantId, a.companyId, a.userId],
  );
  await db.su.query(
    `INSERT INTO channel_binding_challenges (id, tenant_id, company_id, bot_id, project_id, user_id,
       commands, state, expires_at, external_user_id, chat_id, claimed_update_id, claimed_at,
       confirmed_at)
     VALUES ($1, $2, $3, $4, $5, $6, '{status}', 'confirmed', now() + interval '1 hour', 4242,
       4242, 10, now(), now())`,
    [challenge, a.tenantId, a.companyId, bot, project, member],
  );
  await db.su.query(
    `INSERT INTO channel_bindings (id, tenant_id, company_id, bot_id, project_id, user_id,
       challenge_id, external_user_id, chat_id, commands, membership_version)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 4242, 4242, '{status}', 1)`,
    [binding, a.tenantId, a.companyId, bot, project, member, challenge],
  );
  await db.su.query(
    `INSERT INTO channel_inbound_updates (tenant_id, company_id, bot_id, update_id, chat_id,
       external_user_id, binding_id, disposition)
     VALUES ($1, $2, $3, 11, 4242, 4242, $4, 'status')`,
    [a.tenantId, a.companyId, bot, binding],
  );
  await db.su.query(
    `INSERT INTO channel_outbound_attempts (id, tenant_id, company_id, bot_id, binding_id, chat_id,
       purpose, state, provider_message_id, finished_at)
     VALUES ($1, $2, $3, $4, $5, 4242, 'status', 'delivered', 77, now())`,
    [attempt, a.tenantId, a.companyId, bot, binding],
  );
  await db.su.query('COMMIT');
  await migrateToLatest(db.ownerUrl);
}, 180_000);

afterAll(async () => {
  await db?.drop();
});

describe('0235 shared transport identity', () => {
  it('backfills a Telegram account, opaque IDs and references without changing old rows', async () => {
    const acc = await db.su.query(
      `SELECT id, provider, telegram_bot_id, external_account_id, display_name, status
         FROM channel_accounts WHERE tenant_id = $1`,
      [a.tenantId],
    );
    expect(acc.rows).toEqual([
      {
        id: bot,
        provider: 'telegram',
        telegram_bot_id: bot,
        external_account_id: '987654',
        display_name: 'aicos_test_bot',
        status: 'verified',
      },
    ]);
    const ext = await db.su.query<{ id: string; kind: string; external_id: string }>(
      `SELECT id, kind, external_id FROM channel_external_ids WHERE account_id = $1 ORDER BY kind`,
      [bot],
    );
    expect(ext.rows.map((r) => [r.kind, r.external_id])).toEqual([
      ['actor', '4242'],
      ['conversation', '4242'],
    ]);
    const ref = Object.fromEntries(ext.rows.map((r) => [r.kind, r.id]));
    const bnd = await db.su.query(
      `SELECT bot_id, provider, account_id, actor_ref_id, conversation_ref_id, external_user_id::int,
              chat_id::int FROM channel_bindings WHERE id = $1`,
      [binding],
    );
    expect(bnd.rows[0]).toEqual({
      bot_id: bot,
      provider: 'telegram',
      account_id: bot,
      actor_ref_id: ref.actor,
      conversation_ref_id: ref.conversation,
      external_user_id: 4242,
      chat_id: 4242,
    });
    const ch = await db.su.query(
      `SELECT provider, account_id, claimed_actor_ref_id, claimed_conversation_ref_id
         FROM channel_binding_challenges WHERE id = $1`,
      [challenge],
    );
    expect(ch.rows[0]).toEqual({
      provider: 'telegram',
      account_id: bot,
      claimed_actor_ref_id: ref.actor,
      claimed_conversation_ref_id: ref.conversation,
    });
    const at = await db.su.query(
      `SELECT account_id, conversation_ref_id, provider_message_id::int, provider_message_ref
         FROM channel_outbound_attempts WHERE id = $1`,
      [attempt],
    );
    expect(at.rows[0]).toEqual({
      account_id: bot,
      conversation_ref_id: ref.conversation,
      provider_message_id: 77,
      provider_message_ref: '77',
    });
    const rc = await db.su.query(
      `SELECT external_event_id, binding_id, disposition FROM channel_inbound_receipts
        WHERE account_id = $1`,
      [bot],
    );
    expect(rc.rows).toEqual([
      { external_event_id: '11', binding_id: binding, disposition: 'status' },
    ]);
  });

  it('keeps old and new providers together under RLS, and Telegram rows in step', async () => {
    // An owner adds another provider's account by reference; Telegram accounts stay the bot's.
    const slack = await as(a.userId)(async (c) => {
      const r = await c.query<{ id: string }>(
        `INSERT INTO channel_accounts (tenant_id, company_id, provider, display_name,
           credential_refs, created_by)
         VALUES ($1, $2, 'slack', 'Acme Slack', '["vault:slack-bot"]', $3) RETURNING id`,
        [a.tenantId, a.companyId, a.userId],
      );
      const id = r.rows[0]!.id;
      await c.query('SELECT public.channel_external_ref($1, $2, $3, $4)', [
        a.companyId,
        id,
        'conversation',
        'C024BE91L',
      ]);
      expect(
        await refused(
          c,
          `INSERT INTO channel_accounts (tenant_id, company_id, provider, created_by)
             VALUES ($1, $2, 'telegram', $3)`,
          [a.tenantId, a.companyId, a.userId],
        ),
      ).toBe('42501');
      expect(
        await refused(
          c,
          `INSERT INTO channel_accounts (tenant_id, company_id, provider, credential_refs, created_by)
             VALUES ($1, $2, 'discord', '["raw-token"]', $3)`,
          [a.tenantId, a.companyId, a.userId],
        ),
      ).toBe('23514');
      const seen = await c.query<{ provider: string }>(
        'SELECT provider FROM channel_accounts ORDER BY provider',
      );
      expect(seen.rows.map((x) => x.provider)).toEqual(['slack', 'telegram']);
      const ids = await c.query('SELECT 1 FROM channel_external_ids');
      expect(ids.rowCount).toBe(3);
      await c.query('COMMIT');
      return id;
    });
    // A member sees the accounts and only the identities of their own binding.
    await as(member)(async (c) => {
      const accts = await c.query('SELECT 1 FROM channel_accounts');
      expect(accts.rowCount).toBe(2);
      const ids = await c.query<{ account_id: string }>(
        'SELECT account_id FROM channel_external_ids',
      );
      expect(new Set(ids.rows.map((r) => r.account_id))).toEqual(new Set([bot]));
      expect((await c.query('SELECT 1 FROM channel_inbound_receipts')).rowCount).toBe(0);
      expect(
        await refused(
          c,
          `INSERT INTO channel_accounts (tenant_id, company_id, provider, created_by)
             VALUES ($1, $2, 'discord', $3)`,
          [a.tenantId, a.companyId, member],
        ),
      ).toBe('42501');
    });
    // Another tenant and a non-member see nothing.
    for (const [user, tenant] of [
      [b.userId, a.tenantId],
      [b.userId, b.tenantId],
    ] as const)
      await as(
        user,
        () => tenant,
      )(async (c) => {
        for (const t of ['channel_accounts', 'channel_external_ids', 'channel_inbound_receipts'])
          expect((await c.query(`SELECT 1 FROM ${t}`)).rowCount, t).toBe(0);
      });
    // External IDs are immutable to every role (the API holds no UPDATE; the owner's trigger
    // refuses), and a new Telegram bot gets its account by trigger.
    await as(a.userId)(async (c) =>
      expect(
        await refused(
          c,
          `UPDATE channel_external_ids SET external_id = 'x' WHERE account_id = $1`,
          [slack],
        ),
      ).toBe('42501'),
    );
    await db.su.query('BEGIN');
    await db.su.query(`SELECT set_config('app.definer', 'channel-identity', true)`);
    expect(
      await code(
        db.su.query(`UPDATE channel_external_ids SET external_id = 'x' WHERE account_id = $1`, [
          slack,
        ]),
      ),
    ).toBe('42501');
    await db.su.query('ROLLBACK');
    const bot2 = randomUUID();
    await db.su.query(
      `INSERT INTO channel_telegram_bots (id, tenant_id, company_id, token_ref, webhook_secret_ref,
         status, verification_note, created_by)
       VALUES ($1, $2, $3, 'env:TG2', 'env:TG2S', 'unverified', 'adapter_not_qualified', $4)`,
      [bot2, b.tenantId, b.companyId, b.userId],
    );
    const mirrored = await db.su.query(
      `SELECT provider, telegram_bot_id, status FROM channel_accounts WHERE id = $1`,
      [bot2],
    );
    expect(mirrored.rows).toEqual([
      { provider: 'telegram', telegram_bot_id: bot2, status: 'unverified' },
    ]);
  });
});
