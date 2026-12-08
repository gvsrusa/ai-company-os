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
 * 0244_channel_endpoint_and_pairing_decisions (ADR-0241 amendment, slice 21 follow-up): upgrade a
 * populated 0242 database. Telegram pending, claimed, approved, rejected (before and after a
 * claim) and removed pairings written through the 0217/0226/0235 triggers keep their receipts,
 * IDs and meaning; receipts gain provider, account and opaque identity references; the migrated
 * endpoint resolver serves only the exact non-Telegram provider; and both Telegram and other
 * providers then record approve and remove receipts through the same trigger.
 */
let db: TestDatabase;
let a: Seeded;
let b: Seeded;
let member: string;
let project: string;
const bot = randomUUID();
const ids = {
  approved: randomUUID(),
  removed: randomUUID(),
  rejectedClaimed: randomUUID(),
  rejectedPending: randomUUID(),
  claimed: randomUUID(),
};
type Decision = {
  id: string;
  challenge_id: string;
  bot_id: string | null;
  binding_id: string | null;
  decision: string;
  external_user_id: string | null;
  chat_id: string | null;
  binding_revision: number | null;
  decided_by: string;
  decided_at: Date;
};
let before: Decision[] = [];

const code = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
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
const DECISIONS = `SELECT id, challenge_id, bot_id, binding_id, decision, external_user_id::text,
  chat_id::text, binding_revision, decided_by, decided_at FROM channel_pairing_decisions
  ORDER BY decided_at, id`;

/** As the superuser acting for `user` (the lifecycle triggers read the acting person). */
async function actingAs<T>(user: string, fn: () => Promise<T>): Promise<T> {
  await db.su.query('BEGIN');
  try {
    await db.su.query(`SELECT set_config('app.user_id', $1, true)`, [user]);
    await db.su.query(`SELECT set_config('app.tenant_id', $1, true)`, [a.tenantId]);
    const r = await fn();
    await db.su.query('COMMIT');
    return r;
  } catch (e) {
    await db.su.query('ROLLBACK');
    throw e;
  }
}

async function challenge(id: string, n: number | null, state: 'pending' | 'claimed') {
  await db.su.query(
    `INSERT INTO channel_binding_challenges (id, tenant_id, company_id, bot_id, project_id, user_id,
       commands, code_hash, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,'{status}', $7, now() + interval '1 hour')`,
    [id, a.tenantId, a.companyId, bot, project, member, randomUUID().replace(/-/g, '').repeat(2)],
  );
  if (state === 'claimed')
    await db.su.query(
      `UPDATE channel_binding_challenges SET state='claimed', code_hash=NULL, external_user_id=$2,
         chat_id=$2, external_display='@tg', claimed_update_id=$2, claimed_at=now() WHERE id=$1`,
      [id, n],
    );
}

async function bind(challengeId: string, n: number): Promise<string> {
  const r = await db.su.query<{ id: string }>(
    `INSERT INTO channel_bindings (tenant_id, company_id, bot_id, project_id, user_id, challenge_id,
       external_user_id, chat_id, commands, membership_version)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$7,'{status}',
       (SELECT version FROM memberships WHERE tenant_id=$1 AND user_id=$5)) RETURNING id`,
    [a.tenantId, a.companyId, bot, project, member, challengeId, n],
  );
  await db.su.query(
    `UPDATE channel_binding_challenges SET state='confirmed', confirmed_at=now() WHERE id=$1`,
    [challengeId],
  );
  return r.rows[0]!.id;
}

beforeAll(async () => {
  db = await createTestDatabase('0242_routine_presets');
  a = await seedTenant(db.su, `pd-a-${randomUUID().slice(0, 8)}`);
  b = await seedTenant(db.su, `pd-b-${randomUUID().slice(0, 8)}`);
  const u = await db.su.query<{ id: string }>(
    `INSERT INTO users (oidc_issuer, oidc_subject, display_name)
     VALUES ('http://localhost:8080/realms/aicos', $1, 'M') RETURNING id`,
    [`pd-member-${randomUUID()}`],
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
  // A Telegram history as the pre-0244 triggers record it, one transaction per step so each
  // receipt has its own decision time.
  await actingAs(member, async () => {
    await db.su.query(
      `INSERT INTO channel_telegram_bots (id, tenant_id, company_id, token_ref, webhook_secret_ref,
         status, bot_user_id, bot_username, verified_at, created_by)
       VALUES ($1, $2, $3, 'env:TG_TOKEN', 'env:TG_SECRET', 'verified', 987654, 'aicos_test_bot',
         now(), $4)`,
      [bot, a.tenantId, a.companyId, a.userId],
    );
    await challenge(ids.removed, 5151, 'claimed');
  });
  const removed = await actingAs(member, () => bind(ids.removed, 5151));
  await actingAs(member, () =>
    db.su.query(
      `UPDATE channel_bindings SET status='disconnected', revision=revision+1,
         disconnected_at=now(), disconnected_by=$2 WHERE id=$1`,
      [removed, member],
    ),
  );
  await actingAs(member, async () => {
    await challenge(ids.rejectedClaimed, 6161, 'claimed');
    await challenge(ids.rejectedPending, null, 'pending');
    await challenge(ids.approved, 4242, 'claimed');
    await challenge(ids.claimed, 7171, 'claimed');
  });
  await actingAs(member, () =>
    db.su.query(`UPDATE channel_binding_challenges SET state='rejected' WHERE id=$1`, [
      ids.rejectedClaimed,
    ]),
  );
  await actingAs(member, () =>
    db.su.query(
      `UPDATE channel_binding_challenges SET state='rejected', code_hash=NULL WHERE id=$1`,
      [ids.rejectedPending],
    ),
  );
  await actingAs(member, () => bind(ids.approved, 4242));
  before = (await db.su.query<Decision>(DECISIONS)).rows;
  await migrateToLatest(db.ownerUrl);
}, 240_000);

afterAll(async () => {
  await db?.drop();
});

describe('0244 upgrade of Telegram pairing receipts', () => {
  it('had one receipt per decision before the upgrade', () => {
    expect(before.map((d) => [d.challenge_id, d.decision])).toEqual([
      [ids.removed, 'approved'],
      [ids.removed, 'removed'],
      [ids.rejectedClaimed, 'rejected'],
      [ids.rejectedPending, 'rejected'],
      [ids.approved, 'approved'],
    ]);
  });

  it('keeps every receipt’s ID, bot, numeric IDs, decision, decider, time and revision', async () => {
    const after = (await db.su.query<Decision>(DECISIONS)).rows;
    expect(after).toEqual(before);
  });

  it('backfills provider, account and the opaque identity of each decision', async () => {
    const rows = (
      await db.su.query<{
        challenge_id: string;
        decision: string;
        provider: string;
        account_id: string;
        actor: string | null;
        conversation: string | null;
      }>(
        `SELECT d.challenge_id, d.decision, d.provider, d.account_id,
                xa.external_id AS actor, xc.external_id AS conversation
           FROM channel_pairing_decisions d
           LEFT JOIN channel_external_ids xa ON xa.id = d.actor_ref_id AND xa.kind = 'actor'
           LEFT JOIN channel_external_ids xc ON xc.id = d.conversation_ref_id AND xc.kind = 'conversation'
          ORDER BY d.decided_at, d.id`,
      )
    ).rows;
    expect(rows).toEqual([
      {
        challenge_id: ids.removed,
        decision: 'approved',
        provider: 'telegram',
        account_id: bot,
        actor: '5151',
        conversation: '5151',
      },
      {
        challenge_id: ids.removed,
        decision: 'removed',
        provider: 'telegram',
        account_id: bot,
        actor: '5151',
        conversation: '5151',
      },
      {
        challenge_id: ids.rejectedClaimed,
        decision: 'rejected',
        provider: 'telegram',
        account_id: bot,
        actor: '6161',
        conversation: '6161',
      },
      // Rejected before any claim: no actor or conversation.
      {
        challenge_id: ids.rejectedPending,
        decision: 'rejected',
        provider: 'telegram',
        account_id: bot,
        actor: null,
        conversation: null,
      },
      {
        challenge_id: ids.approved,
        decision: 'approved',
        provider: 'telegram',
        account_id: bot,
        actor: '4242',
        conversation: '4242',
      },
    ]);
    const [binding] = (
      await db.su.query<{ same: boolean }>(
        `SELECT d.actor_ref_id = b.actor_ref_id AND d.conversation_ref_id = b.conversation_ref_id AS same
           FROM channel_pairing_decisions d JOIN channel_bindings b ON b.id = d.binding_id
          WHERE d.challenge_id = $1 AND d.decision = 'approved'`,
        [ids.approved],
      )
    ).rows;
    expect(binding?.same).toBe(true);
  });

  it('keeps receipts immutable and refuses inconsistent ones', async () => {
    expect(
      await code(db.su.query(`UPDATE channel_pairing_decisions SET decision='approved'`)),
    ).toBeDefined();
    const [d] = (
      await db.su.query<{ id: string; actor_ref_id: string; conversation_ref_id: string }>(
        `SELECT id, actor_ref_id, conversation_ref_id FROM channel_pairing_decisions
          WHERE challenge_id=$1 AND decision='rejected'`,
        [ids.rejectedClaimed],
      )
    ).rows;
    await db.su.query('BEGIN');
    try {
      // Actor and conversation swapped: the wrong kind of reference.
      expect(
        await refused(
          db.su,
          `INSERT INTO channel_pairing_decisions (tenant_id, company_id, provider, account_id,
             bot_id, challenge_id, decision, actor_ref_id, conversation_ref_id, decided_by)
           VALUES ($1,$2,'telegram',$3,$3,$4,'rejected',$5,$6,$7)`,
          [
            a.tenantId,
            a.companyId,
            bot,
            ids.claimed,
            d!.conversation_ref_id,
            d!.actor_ref_id,
            member,
          ],
        ),
      ).toBe('23514');
      // Another provider than the challenge's.
      expect(
        await refused(
          db.su,
          `INSERT INTO channel_pairing_decisions (tenant_id, company_id, provider, account_id,
             bot_id, challenge_id, decision, decided_by)
           VALUES ($1,$2,'slack',$3,NULL,$4,'rejected',$5)`,
          [a.tenantId, a.companyId, bot, ids.claimed, member],
        ),
      ).toBe('23514');
      // An approval must name the bound identity.
      expect(
        await refused(
          db.su,
          `INSERT INTO channel_pairing_decisions (tenant_id, company_id, provider, account_id,
             bot_id, challenge_id, binding_id, decision, decided_by)
           SELECT $1,$2,'telegram',$3,$3,challenge_id,id,'approved',$4 FROM channel_bindings
            WHERE challenge_id=$5`,
          [a.tenantId, a.companyId, bot, member, ids.approved],
        ),
      ).toBe('23514');
    } finally {
      await db.su.query('ROLLBACK');
    }
  });
});

describe('0244 endpoint resolver', () => {
  it('serves only the exact non-Telegram provider, with references only', async () => {
    const slack = await as(a.userId)(async (c) => {
      const r = await c.query<{ id: string }>(
        `INSERT INTO channel_accounts (tenant_id, company_id, provider, credential_refs, created_by)
         VALUES ($1, $2, 'slack', '["env:SLACK_BOT","env:SLACK_SIGNING"]', $3) RETURNING id`,
        [a.tenantId, a.companyId, a.userId],
      );
      await c.query('COMMIT');
      return r.rows[0]!.id;
    });
    // No tenant context at all: the ingress path before authentication.
    const resolve = (provider: string, account: string) =>
      asRuntime(
        db.runtimeUrl,
        {},
        async (c) =>
          (
            await c.query(
              `SELECT tenant_id, company_id, account_id, external_account_id, credential_refs, status
               FROM auth.channel_account_endpoint_target($1, $2)`,
              [provider, account],
            )
          ).rows,
      );
    expect(await resolve('slack', slack)).toEqual([
      {
        tenant_id: a.tenantId,
        company_id: a.companyId,
        account_id: slack,
        external_account_id: null,
        credential_refs: ['env:SLACK_BOT', 'env:SLACK_SIGNING'],
        status: 'unverified',
      },
    ]);
    // A valid UUID under the wrong provider, and a Telegram account through the generic resolver.
    expect(await resolve('discord', slack)).toEqual([]);
    expect(await resolve('telegram', bot)).toEqual([]);
    expect(await resolve('slack', bot)).toEqual([]);
    // The scoped definer setting does not leak into the caller's transaction.
    const leaked = await asRuntime(db.runtimeUrl, {}, async (c) => {
      await c.query(`SELECT * FROM auth.channel_account_endpoint_target('slack', $1)`, [slack]);
      return (await c.query<{ s: string }>(`SELECT current_setting('app.definer', true) AS s`))
        .rows[0]!.s;
    });
    expect(leaked ?? '').toBe('');
  });
});

describe('0244 receipts after the upgrade', () => {
  it('records Telegram approve and remove receipts with provider and identity', async () => {
    const binding = await as(member)(async (c) => {
      // One active Telegram binding per person: the pre-upgrade one goes first.
      await c.query(
        `UPDATE channel_bindings SET status='disconnected', revision=revision+1,
           disconnected_at=now(), disconnected_by=$2 WHERE challenge_id=$1`,
        [ids.approved, member],
      );
      const r = await c.query<{ id: string }>(
        `INSERT INTO channel_bindings (tenant_id, company_id, bot_id, project_id, user_id,
           challenge_id, external_user_id, chat_id, commands, membership_version)
         VALUES ($1,$2,$3,$4,$5,$6,7171,7171,'{status}',
           (SELECT version FROM memberships WHERE tenant_id=$1 AND user_id=$5)) RETURNING id`,
        [a.tenantId, a.companyId, bot, project, member, ids.claimed],
      );
      await c.query(
        `UPDATE channel_binding_challenges SET state='confirmed', confirmed_at=now() WHERE id=$1`,
        [ids.claimed],
      );
      await c.query(
        `UPDATE channel_bindings SET status='disconnected', revision=revision+1,
           disconnected_at=now(), disconnected_by=$2 WHERE id=$1`,
        [r.rows[0]!.id, member],
      );
      await c.query('COMMIT');
      return r.rows[0]!.id;
    });
    const rows = (
      await db.su.query(
        `SELECT d.decision, d.provider, d.account_id, d.bot_id, d.binding_revision, d.decided_by,
                xa.external_id AS actor, xc.external_id AS conversation
           FROM channel_pairing_decisions d
           JOIN channel_external_ids xa ON xa.id = d.actor_ref_id
           JOIN channel_external_ids xc ON xc.id = d.conversation_ref_id
          WHERE d.binding_id = $1 ORDER BY d.binding_revision`,
        [binding],
      )
    ).rows;
    expect(rows).toEqual([
      {
        decision: 'approved',
        provider: 'telegram',
        account_id: bot,
        bot_id: bot,
        binding_revision: 1,
        decided_by: member,
        actor: '7171',
        conversation: '7171',
      },
      {
        decision: 'removed',
        provider: 'telegram',
        account_id: bot,
        bot_id: bot,
        binding_revision: 2,
        decided_by: member,
        actor: '7171',
        conversation: '7171',
      },
    ]);
  });

  it('records a non-Telegram approval, rejection and removal, and hides them from other tenants', async () => {
    const account = (
      await db.su.query<{ id: string }>(
        `SELECT id FROM channel_accounts WHERE tenant_id=$1 AND provider='slack'`,
        [a.tenantId],
      )
    ).rows[0]!.id;
    await db.su.query(
      `UPDATE channel_accounts SET status='verified', external_account_id='T0' WHERE id=$1`,
      [account],
    );
    const pair = async (actor: string, conversation: string) =>
      as(member)(async (c) => {
        const ch = await c.query<{ id: string }>(
          `INSERT INTO channel_binding_challenges (tenant_id, company_id, provider, account_id,
             project_id, user_id, commands, code_hash, expires_at)
           VALUES ($1,$2,'slack',$3,$4,$5,'{status}',$6, now() + interval '1 hour') RETURNING id`,
          [
            a.tenantId,
            a.companyId,
            account,
            project,
            member,
            randomUUID().replace(/-/g, '').repeat(2),
          ],
        );
        const ref = async (kind: string, v: string) =>
          (
            await c.query<{ r: string }>(`SELECT public.channel_external_ref($1,$2,$3,$4) AS r`, [
              a.companyId,
              account,
              kind,
              v,
            ])
          ).rows[0]!.r;
        const refs = {
          actor: await ref('actor', actor),
          conversation: await ref('conversation', conversation),
        };
        await c.query('COMMIT');
        return { id: ch.rows[0]!.id, ...refs };
      });
    // The claim is the service's step; arranged here as the superuser.
    const claim = (p: { id: string; actor: string; conversation: string }) =>
      db.su.query(
        `UPDATE channel_binding_challenges SET state='claimed', code_hash=NULL, claimed_at=now(),
           claimed_actor_ref_id=$2, claimed_conversation_ref_id=$3 WHERE id=$1`,
        [p.id, p.actor, p.conversation],
      );
    const one = await pair('U1', 'D1');
    await claim(one);
    const binding = await as(member)(async (c) => {
      const r = await c.query<{ id: string }>(
        `INSERT INTO channel_bindings (tenant_id, company_id, provider, account_id, project_id,
           user_id, challenge_id, actor_ref_id, conversation_ref_id, commands, membership_version)
         VALUES ($1,$2,'slack',$3,$4,$5,$6,$7,$8,'{status}',
           (SELECT version FROM memberships WHERE tenant_id=$1 AND user_id=$5)) RETURNING id`,
        [a.tenantId, a.companyId, account, project, member, one.id, one.actor, one.conversation],
      );
      await c.query(
        `UPDATE channel_bindings SET status='disconnected', revision=revision+1,
           disconnected_at=now(), disconnected_by=$2 WHERE id=$1`,
        [r.rows[0]!.id, member],
      );
      await c.query('COMMIT');
      return r.rows[0]!.id;
    });
    const two = await pair('U2', 'D2');
    await claim(two);
    await as(member)(async (c) => {
      await c.query(`UPDATE channel_binding_challenges SET state='rejected' WHERE id=$1`, [two.id]);
      await c.query('COMMIT');
    });
    const rows = (
      await db.su.query(
        `SELECT challenge_id, decision, provider, bot_id, external_user_id, actor_ref_id,
                conversation_ref_id, binding_id
           FROM channel_pairing_decisions WHERE account_id=$1
          ORDER BY decided_at, binding_revision`,
        [account],
      )
    ).rows;
    expect(rows).toEqual([
      {
        challenge_id: one.id,
        decision: 'approved',
        provider: 'slack',
        bot_id: null,
        external_user_id: null,
        actor_ref_id: one.actor,
        conversation_ref_id: one.conversation,
        binding_id: binding,
      },
      {
        challenge_id: one.id,
        decision: 'removed',
        provider: 'slack',
        bot_id: null,
        external_user_id: null,
        actor_ref_id: one.actor,
        conversation_ref_id: one.conversation,
        binding_id: binding,
      },
      {
        challenge_id: two.id,
        decision: 'rejected',
        provider: 'slack',
        bot_id: null,
        external_user_id: null,
        actor_ref_id: two.actor,
        conversation_ref_id: two.conversation,
        binding_id: null,
      },
    ]);
    // Another tenant's member sees none of them.
    const foreign = await asRuntime(
      db.runtimeUrl,
      { userId: b.userId, tenantId: b.tenantId },
      async (c) => (await c.query(`SELECT 1 FROM channel_pairing_decisions`)).rows.length,
    );
    expect(foreign).toBe(0);
    // A binding that names another account's reference is refused (no receipt either).
    const three = await pair('U3', 'D3');
    await claim(three);
    const err = await as(member)(async (c) =>
      code(
        c.query(
          `INSERT INTO channel_bindings (tenant_id, company_id, provider, account_id, project_id,
             user_id, challenge_id, actor_ref_id, conversation_ref_id, commands, membership_version)
           VALUES ($1,$2,'slack',$3,$4,$5,$6,$7,$8,'{status}',
             (SELECT version FROM memberships WHERE tenant_id=$1 AND user_id=$5))`,
          [
            a.tenantId,
            a.companyId,
            account,
            project,
            member,
            three.id,
            three.conversation,
            three.actor,
          ],
        ),
      ),
    );
    expect(err).toBe('23514');
  });
});
