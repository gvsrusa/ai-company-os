import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATION_NAMES, migrateTo } from '@aicos/database';
import { createTestDatabase, seedTenant, type Seeded, type TestDatabase } from '../support/db.js';

/**
 * 0113 (ADR-0126): requirement decisions are backfilled from the audit trail with the original
 * actor, time and versions; a supersession without a recorded reason keeps it null, and one
 * whose kind was never recorded is not backfilled. New rows are checked against the requirement.
 */
const THIS = '0113_requirement_decisions_and_follow_up_tasks';
let db: TestDatabase;
let a: Seeded;
let project: string;
const ids: Record<string, string> = {};

const requirement = async (statement: string, extra = '') =>
  (
    await db.su.query<{ id: string }>(
      `INSERT INTO requirements (tenant_id, company_id, project_id, statement, created_by)
       VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [a.tenantId, a.companyId, project, statement + extra, a.userId],
    )
  ).rows[0]!.id;
const audit = (action: string, id: string, meta: object, at: string) =>
  db.su.query(
    `INSERT INTO audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id,
       correlation_id, event_metadata, created_at)
     VALUES ($1,'human',$2,$3,'requirement',$4,gen_random_uuid(),$5,$6)`,
    [a.tenantId, a.userId, action, id, JSON.stringify(meta), at],
  );

beforeAll(async () => {
  const before = MIGRATION_NAMES[MIGRATION_NAMES.indexOf(THIS) - 1]!;
  db = await createTestDatabase(before);
  a = await seedTenant(db.su, 'alpha');
  project = (
    await db.su.query<{ id: string }>(
      `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,'proj','P') RETURNING id`,
      [a.tenantId, a.companyId],
    )
  ).rows[0]!.id;
  // Agreed (and later re-sent as agreed), replaced with a reason, dropped without a recorded
  // reason, and superseded before how was recorded.
  ids.agreed = await requirement('agreed');
  await db.su.query(`UPDATE requirements SET status = 'agreed' WHERE id = $1`, [ids.agreed]);
  await audit(
    'requirement.updated',
    ids.agreed,
    { status: 'agreed', fromVersion: 1, toVersion: 2 },
    '2026-01-01T00:00:00Z',
  );
  await audit(
    'requirement.updated',
    ids.agreed,
    { status: 'agreed', rationale: 'x', fromVersion: 2, toVersion: 3 },
    '2026-01-02T00:00:00Z',
  );
  ids.replaced = await requirement('replaced');
  await db.su.query('BEGIN');
  ids.successor = (
    await db.su.query<{ id: string }>(
      `INSERT INTO requirements (tenant_id, company_id, project_id, statement, created_by, replaces_id)
       VALUES ($1,$2,$3,'successor',$4,$5) RETURNING id`,
      [a.tenantId, a.companyId, project, a.userId, ids.replaced],
    )
  ).rows[0]!.id;
  await db.su.query(
    `UPDATE requirements SET status = 'superseded', supersession = 'replaced',
            supersession_reason = 'Scope changed' WHERE id = $1`,
    [ids.replaced],
  );
  await db.su.query('COMMIT');
  ids.dropped = await requirement('dropped');
  await db.su.query(
    `UPDATE requirements SET status = 'superseded', supersession = 'dropped',
            supersession_reason = 'Gone' WHERE id = $1`,
    [ids.dropped],
  );
  ids.unspecified = await requirement('unspecified');
  await db.su.query(`SET session_replication_role = replica`);
  try {
    await db.su.query(`UPDATE requirements SET status = 'superseded' WHERE id = $1`, [
      ids.unspecified,
    ]);
  } finally {
    await db.su.query(`SET session_replication_role = DEFAULT`);
  }
  const replacedVersion = (
    await db.su.query<{ version: number }>(`SELECT version FROM requirements WHERE id = $1`, [
      ids.replaced,
    ])
  ).rows[0]!.version;
  ids.replacedVersion = String(replacedVersion);
  await audit(
    'requirement.superseded',
    ids.replaced,
    {
      supersession: 'replaced',
      fromVersion: replacedVersion - 1,
      toVersion: replacedVersion,
      successorId: ids.successor,
    },
    '2026-01-03T00:00:00Z',
  );
  await audit('requirement.superseded', ids.dropped, {}, '2026-01-04T00:00:00Z');
  await audit('requirement.superseded', ids.unspecified, {}, '2026-01-05T00:00:00Z');
  await migrateTo(db.ownerUrl, THIS);
}, 120_000);
afterAll(async () => db?.drop());

describe('requirement decisions (0113)', () => {
  it('backfills from the audit trail with the original actor, time and versions', async () => {
    const rows = await db.su.query(
      `SELECT requirement_id, kind, from_version, to_version, successor_id, reason, actor_id,
              created_at FROM requirement_decisions ORDER BY created_at`,
    );
    expect(rows.rows).toEqual([
      {
        requirement_id: ids.agreed,
        kind: 'agreed',
        from_version: 1,
        to_version: 2,
        successor_id: null,
        reason: null,
        actor_id: a.userId,
        created_at: new Date('2026-01-01T00:00:00Z'),
      },
      expect.objectContaining({
        requirement_id: ids.replaced,
        kind: 'replaced',
        from_version: Number(ids.replacedVersion) - 1,
        to_version: Number(ids.replacedVersion),
        successor_id: ids.successor,
        reason: 'Scope changed',
      }),
      // The reason is the requirement's; versions absent from the event: now-version only.
      expect.objectContaining({
        requirement_id: ids.dropped,
        kind: 'dropped',
        from_version: null,
        successor_id: null,
        reason: 'Gone',
      }),
    ]);
  });

  it('keeps row security forced and refuses records that do not match the requirement', async () => {
    const forced = await db.su.query<{ relname: string; f: boolean }>(
      `SELECT relname, relforcerowsecurity AS f FROM pg_class
        WHERE relname IN ('requirements','audit_events','memberships','requirement_decisions','task_follow_ups')
        ORDER BY relname`,
    );
    expect(forced.rows.every((r) => r.f)).toBe(true);
    expect(forced.rows).toHaveLength(5);
    const insert = (kind: string, id: string, version: number) =>
      db.su.query(
        `INSERT INTO requirement_decisions (tenant_id, company_id, project_id, requirement_id, kind,
           to_version, actor_id) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [a.tenantId, a.companyId, project, id, kind, version, a.userId],
      );
    const fresh = await requirement('draft');
    await expect(insert('agreed', fresh, 1)).rejects.toThrow(/as it now is/);
    await expect(insert('dropped', ids.agreed, 1)).rejects.toThrow(/as it now is/);
    // A second agreement of the same requirement.
    await expect(insert('agreed', ids.agreed, 1)).rejects.toThrow();
    await expect(
      db.su.query(`DELETE FROM requirement_decisions WHERE requirement_id = $1`, [ids.agreed]),
    ).rejects.toThrow();
  });
});
