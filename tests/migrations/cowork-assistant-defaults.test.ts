import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrateTo } from '@aicos/database';
import {
  asRuntime,
  createTestDatabase,
  seedTenant,
  type Seeded,
  type TestDatabase,
} from '../support/db.js';

/**
 * 0203_assistant_settings (ADR-0222), applied to a database that already holds employees.
 * Existing employees get a deterministic order and no preference rows; shared settings are
 * owner/admin writes; lineage is immutable and must match the source's real revision; picker
 * defaults are visible only to their person.
 */
let db: TestDatabase;
let a: Seeded;
let member: string;
const agents: string[] = [];
const digest = 'sha256:' + 'a'.repeat(64);
const code = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
const as = (user: string) => (fn: Parameters<typeof asRuntime>[2]) =>
  asRuntime(db.runtimeUrl, { userId: user, tenantId: a.tenantId }, fn);

beforeAll(async () => {
  db = await createTestDatabase('0202_fair_admission_reservations');
  a = await seedTenant(db.su, `asd-${randomUUID().slice(0, 8)}`);
  const m = await db.su.query<{ id: string }>(
    `INSERT INTO users (oidc_issuer, oidc_subject, display_name) VALUES ('http://localhost:8080/realms/aicos', $1, 'M') RETURNING id`,
    [`asd-member-${randomUUID()}`],
  );
  member = m.rows[0]!.id;
  await db.su.query(
    `INSERT INTO memberships (tenant_id, user_id, role, state) VALUES ($1, $2, 'member', 'active')`,
    [a.tenantId, member],
  );
  // Created out of order on purpose: the order follows created_at, then id.
  for (const [slug, at, status] of [
    ['zed', '2026-01-03', 'active'],
    ['amy', '2026-01-01', 'active'],
    ['old', '2026-01-02', 'retired'],
    ['bea', '2026-01-02', 'paused'],
  ] as const) {
    const r = await db.su.query<{ id: string }>(
      `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest,
                           model_routes, status, created_by, created_at)
       VALUES ($1, $2, $3, $3, 'Analyst', 'Read first.', $4, '{ollama:qwen3:4b}', $5, $6, $7) RETURNING id`,
      [a.tenantId, a.companyId, slug, digest, status, a.userId, at],
    );
    agents.push(r.rows[0]!.id);
  }
  await migrateTo(db.ownerUrl, '0203_assistant_settings');
}, 120_000);

afterAll(async () => {
  await db?.drop();
});

describe('0203_assistant_settings', () => {
  it('places existing employees deterministically and leaves retired ones out', async () => {
    const r = await db.su.query<{ slug: string; position: number; revision: number }>(
      `SELECT a.slug, s.position, s.revision FROM assistant_settings s JOIN agents a ON a.id = s.agent_id
        ORDER BY s.position`,
    );
    expect(r.rows).toEqual([
      { slug: 'amy', position: 0, revision: 1 },
      { slug: 'bea', position: 1, revision: 1 },
      { slug: 'zed', position: 2, revision: 1 },
    ]);
    const o = await db.su.query(`SELECT revision FROM assistant_orders WHERE company_id = $1`, [
      a.companyId,
    ]);
    expect(o.rows).toEqual([{ revision: 1 }]);
    const d = await db.su.query(`SELECT count(*)::int AS n FROM assistant_picker_defaults`);
    expect(d.rows[0].n).toBe(0);
  });

  it('lets members read shared settings but only owners/admins write them', async () => {
    await as(member)(async (c) => {
      expect((await c.query(`SELECT 1 FROM assistant_settings`)).rowCount).toBe(3);
      expect(
        (
          await c.query(`UPDATE assistant_settings SET suggestions = '{x}', updated_by = $1`, [
            member,
          ])
        ).rowCount,
      ).toBe(0);
    });
    await as(a.userId)(async (c) => {
      expect(
        (
          await c.query(
            `UPDATE assistant_settings SET suggestions = '{Plan it}', updated_by = $1`,
            [a.userId],
          )
        ).rowCount,
      ).toBe(3);
      expect(
        await code(
          c.query(`UPDATE assistant_settings SET suggestions = '{" padded"}', updated_by = $1`, [
            a.userId,
          ]),
        ),
      ).toBe('23514');
    });
  });

  it('records lineage only for the source’s current revision, never with a template key, immutably', async () => {
    const [zed, amy] = agents;
    await as(a.userId)(async (c) => {
      const insert = (version: number) =>
        c.query(
          `INSERT INTO assistant_lineage (tenant_id, company_id, agent_id, source_agent_id, source_agent_version,
             source_settings_revision, source_instructions_digest, duplicated_by)
           VALUES ($1, $2, $3, $4, $5, 1, $6, $7)`,
          [a.tenantId, a.companyId, zed, amy, version, digest, a.userId],
        );
      expect(await code(insert(9))).toBe('23514');
    });
    await as(a.userId)(async (c) => {
      await c.query(
        `INSERT INTO assistant_lineage (tenant_id, company_id, agent_id, source_agent_id, source_agent_version,
           source_settings_revision, source_instructions_digest, duplicated_by)
         VALUES ($1, $2, $3, $4, 1, 1, $5, $6)`,
        [a.tenantId, a.companyId, zed, amy, digest, a.userId],
      );
      expect(await code(c.query(`UPDATE assistant_lineage SET source_agent_version = 2`))).toBe(
        '42501',
      );
    });
    await as(member)(async (c) => {
      expect(
        await code(
          c.query(
            `INSERT INTO assistant_lineage (tenant_id, company_id, agent_id, source_agent_id, source_agent_version,
               source_settings_revision, source_instructions_digest, duplicated_by)
             VALUES ($1, $2, $3, $4, 1, 1, $5, $6)`,
            [a.tenantId, a.companyId, zed, amy, digest, member],
          ),
        ),
      ).toBe('42501');
    });
  });

  it('keeps picker defaults personal and well formed', async () => {
    const [zed] = agents;
    await as(member)(async (c) => {
      await c.query(
        `INSERT INTO assistant_picker_defaults (tenant_id, company_id, user_id, agent_id, model_mode, model_value)
         VALUES ($1, $2, $3, $4, 'fixed', 'ollama:qwen3:4b')`,
        [a.tenantId, a.companyId, member, zed],
      );
      expect(
        await code(
          c.query(
            `INSERT INTO assistant_picker_defaults (tenant_id, company_id, user_id, agent_id)
             VALUES ($1, $2, $3, $4)`,
            [a.tenantId, a.companyId, member, zed],
          ),
        ),
      ).toBe('23505');
    });
    await as(member)(async (c) => {
      expect(
        await code(
          c.query(
            `INSERT INTO assistant_picker_defaults (tenant_id, company_id, user_id, agent_id)
             VALUES ($1, $2, $3, $4)`,
            [a.tenantId, a.companyId, a.userId, zed],
          ),
        ),
      ).toBe('42501');
    });
    await as(member)(async (c) => {
      expect(
        await code(
          c.query(
            `INSERT INTO assistant_picker_defaults (tenant_id, company_id, user_id, agent_id, model_mode)
             VALUES ($1, $2, $3, $4, 'fixed')`,
            [a.tenantId, a.companyId, member, zed],
          ),
        ),
      ).toBe('23514');
    });
  });
});
