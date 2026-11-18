import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  asRuntime,
  createTestDatabase,
  seedTenant,
  type Seeded,
  type TestDatabase,
} from '../support/db.js';

/**
 * 0024_signals constraints (OPS-004, OPS-005, OPS-006; ADR-0041): signal dedupe, reported
 * content immutable, set-once triage, incident close only with a verified change record with
 * evidence, the change-record state machine (high risk only through change.implement, author
 * never approves, verification needs evidence, rollback names a rollback deployment),
 * attestation expiry bounds and immutability, Dependabot read outcomes, tenant isolation, the
 * flag-gated webhook lookup and runtime column grants.
 */
let db: TestDatabase;
let a: Seeded;
let b: Seeded;
let other: string; // a second member of tenant a
let task: string;
let source: string;
let repo: string;
const state = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
const as = <T>(userId: string, fn: Parameters<typeof asRuntime<T>>[2]) =>
  asRuntime(db.runtimeUrl, { userId, tenantId: a.tenantId }, fn);

async function signal(kind = 'incident', extra: Record<string, unknown> = {}) {
  const cols = { kind, origin: 'api', severity: 'high', title: 'Checkout 500s', ...extra };
  const keys = Object.keys(cols);
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO signals (tenant_id, company_id, reported_by, ${keys.join(',')})
       VALUES ($1,$2,$3,${keys.map((_, i) => `$${i + 4}`).join(',')}) RETURNING id`,
      [a.tenantId, a.companyId, a.userId, ...Object.values(cols)],
    )
  ).rows[0]!.id;
}
async function change(risk = 'low', signalId: string | null = null, by = a.userId) {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO change_records (tenant_id, company_id, task_id, signal_id, summary, rollback_plan, risk, verification_plan, created_by)
       VALUES ($1,$2,$3,$4,'Raise pool size','Revert config',$5,'Error rate below 0.1%',$6) RETURNING id`,
      [a.tenantId, a.companyId, task, signalId, risk, by],
    )
  ).rows[0]!.id;
}
const evidence = (id: string) =>
  db.su.query(
    `INSERT INTO evidence_records (tenant_id, company_id, subject_type, subject_id, evidence_type, origin, verifier_id)
     VALUES ($1,$2,'change_record',$3,'verification','platform:change-verification',$4)`,
    [a.tenantId, a.companyId, id, a.userId],
  );

beforeAll(async () => {
  db = await createTestDatabase();
  a = await seedTenant(db.su, 'sig-alpha');
  b = await seedTenant(db.su, 'sig-beta');
  other = (
    await db.su.query<{ id: string }>(
      `INSERT INTO users (oidc_issuer, oidc_subject, display_name) VALUES ('http://localhost:8080/realms/aicos','sig-other','O') RETURNING id`,
    )
  ).rows[0]!.id;
  await db.su.query(
    `INSERT INTO memberships (tenant_id, user_id, role, state) VALUES ($1,$2,'admin','active')`,
    [a.tenantId, other],
  );
  const proj = await db.su.query<{ id: string }>(
    `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,'ops','Ops') RETURNING id`,
    [a.tenantId, a.companyId],
  );
  task = (
    await db.su.query<{ id: string }>(
      `INSERT INTO tasks (tenant_id, company_id, project_id, title, created_by, source) VALUES ($1,$2,$3,'Fix','${a.userId}','incident') RETURNING id`,
      [a.tenantId, a.companyId, proj.rows[0]!.id],
    )
  ).rows[0]!.id;
  const prod = await db.su.query<{ id: string }>(
    `INSERT INTO products (tenant_id, company_id, slug, name) VALUES ($1,$2,'prod','Prod') RETURNING id`,
    [a.tenantId, a.companyId],
  );
  const app = await db.su.query<{ id: string }>(
    `INSERT INTO applications (tenant_id, company_id, product_id, owning_project_id, slug, name) VALUES ($1,$2,$3,$4,'orders','Orders') RETURNING id`,
    [a.tenantId, a.companyId, prod.rows[0]!.id, proj.rows[0]!.id],
  );
  repo = (
    await db.su.query<{ id: string }>(
      `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by)
       VALUES ($1,$2,$3,'github','acme','orders','manual','https://github.com/acme/orders',$4) RETURNING id`,
      [a.tenantId, a.companyId, app.rows[0]!.id, a.userId],
    )
  ).rows[0]!.id;
  source = (
    await db.su.query<{ id: string }>(
      `INSERT INTO signal_sources (tenant_id, company_id, name, secret_ref, created_by) VALUES ($1,$2,'pager','env:T_X_SIGNALS',$3) RETURNING id`,
      [a.tenantId, a.companyId, a.userId],
    )
  ).rows[0]!.id;
});
afterAll(async () => db?.drop());

describe('signals', () => {
  it('deduplicate per webhook source and require ids where the origin needs them', async () => {
    await signal('alert', { origin: 'webhook', source_id: source, external_id: 'evt-1' });
    expect(
      await state(signal('alert', { origin: 'webhook', source_id: source, external_id: 'evt-1' })),
    ).toBe('23505');
    expect(await state(signal('alert', { origin: 'webhook', source_id: source }))).toBe('23514');
    expect(await state(signal('alert', { origin: 'api', source_id: source }))).toBe('23514');
    expect(await state(signal('alert', { severity: 'urgent' }))).toBe('23514');
    await signal('alert', { external_id: 'api-1' });
    expect(await state(signal('alert', { external_id: 'api-1' }))).toBe('23505');
  });

  it('keep what was reported; application and task are set once', async () => {
    const s = await signal('alert');
    await as(a.userId, async (c) => {
      expect(await state(c.query(`UPDATE signals SET title = 'x' WHERE id = $1`, [s]))).toBe(
        '42501',
      );
    });
    expect(await state(db.su.query(`UPDATE signals SET title = 'x' WHERE id = $1`, [s]))).toBe(
      '23514',
    );
    await db.su.query(`UPDATE signals SET task_id = $2 WHERE id = $1`, [s, task]);
    expect(await state(db.su.query(`UPDATE signals SET task_id = NULL WHERE id = $1`, [s]))).toBe(
      '23514',
    );
    expect(await state(db.su.query(`DELETE FROM signals WHERE id = $1`, [s]))).toBe('42501');
  });

  it('close an incident only with a verified change record of it that has evidence', async () => {
    const s = await signal('incident');
    const close = (cr: string | null) =>
      as(a.userId, (c) =>
        c.query(
          `UPDATE signals SET status = 'closed', closed_at = now(), closed_by = $2, resolution = 'fixed', closing_change_record_id = $3 WHERE id = $1`,
          [s, a.userId, cr],
        ),
      );
    expect(await state(close(null))).toBe('23514');
    // An untriaged signal (no remediation task) cannot be linked (0025).
    expect(await state(change('low', s))).toBe('23514');
    await db.su.query(`UPDATE signals SET task_id = $2 WHERE id = $1`, [s, task]);
    const cr = await change('low', s);
    expect(await state(close(cr))).toBe('23514'); // draft
    // Drive the record forward with the person's context set on the superuser session.
    await db.su.query(`SELECT set_config('app.user_id', $1, false)`, [other]);
    await db.su.query(
      `UPDATE change_records SET status = 'approved', approved_by = $2, approved_at = now() WHERE id = $1`,
      [cr, other],
    );
    await db.su.query(
      `UPDATE change_records SET status = 'implemented', implemented_by = $2, implemented_at = now() WHERE id = $1`,
      [cr, other],
    );
    // Verification needs evidence.
    expect(
      await state(
        db.su.query(
          `UPDATE change_records SET status = 'verified', verified_by = $2, verified_at = now() WHERE id = $1`,
          [cr, other],
        ),
      ),
    ).toBe('23514');
    await evidence(cr);
    await db.su.query(
      `UPDATE change_records SET status = 'verified', verified_by = $2, verified_at = now() WHERE id = $1`,
      [cr, other],
    );
    await db.su.query(`SELECT set_config('app.user_id', '', false)`);
    // Closed by someone other than the person in context is refused.
    await as(a.userId, async (c) => {
      expect(
        await state(
          c.query(
            `UPDATE signals SET status = 'closed', closed_at = now(), closed_by = $2, resolution = 'fixed', closing_change_record_id = $3 WHERE id = $1`,
            [s, other, cr],
          ),
        ),
      ).toBe('23514');
    });
    await close(cr);
  });
});

describe('signal recurrence (0036)', () => {
  it('a recurrence names a closed signal of the same alert, once; it is set once', async () => {
    const prior = await signal('alert', { external_id: 'rec-1' });
    // While the prior signal is open, neither a recurrence nor a second first occurrence.
    expect(await state(signal('alert', { external_id: 'rec-1', previous_signal_id: prior }))).toBe(
      '23514',
    );
    expect(await state(signal('alert', { external_id: 'rec-1' }))).toBe('23505');
    // Closed (and committed) by the person in context.
    await db.su.query(
      `BEGIN; SELECT set_config('app.user_id', '${a.userId}', true);
       UPDATE signals SET status = 'closed', closed_at = now(), closed_by = '${a.userId}', resolution = 'ok'
        WHERE id = '${prior}'; COMMIT;`,
    );
    // Another alert, kind or origin cannot claim it.
    expect(await state(signal('alert', { external_id: 'rec-2', previous_signal_id: prior }))).toBe(
      '23514',
    );
    expect(
      await state(signal('test_failure', { external_id: 'rec-1', previous_signal_id: prior })),
    ).toBe('23514');
    const next = await signal('alert', { external_id: 'rec-1', previous_signal_id: prior });
    // One recurrence per signal (concurrent deliveries record it once).
    expect(await state(signal('alert', { external_id: 'rec-1', previous_signal_id: prior }))).toBe(
      '23505',
    );
    // Set once: a signal keeps whom it recurs from.
    expect(
      await state(
        as(a.userId, (c) =>
          c.query(`UPDATE signals SET previous_signal_id = NULL WHERE id = $1`, [next]),
        ),
      ),
    ).toBe('42501');
    expect(
      await state(
        db.su.query(`UPDATE signals SET previous_signal_id = NULL WHERE id = $1`, [next]),
      ),
    ).toBe('23514');
    // A signal that is not this company's (or does not exist) cannot be named.
    expect(
      await state(
        signal('alert', {
          external_id: 'rec-1',
          previous_signal_id: '00000000-0000-4000-8000-000000000000',
        }),
      ),
    ).toBe('23514');
  });
});

describe('Dependabot recurrence needs an upstream close (0039)', () => {
  it('only a signal closed upstream can recur; closed_upstream is Dependabot-and-closed only', async () => {
    const dep = (extra: Record<string, unknown> = {}) =>
      signal('vulnerability', {
        origin: 'github_dependabot',
        repository_id: repo,
        external_id: 'dep-1',
        ...extra,
      });
    const close = (id: string, upstream: boolean) =>
      db.su.query(
        `BEGIN; SELECT set_config('app.user_id', '${a.userId}', true);
         UPDATE signals SET status = 'closed', closed_at = now(), closed_by = '${a.userId}',
                resolution = 'x', closed_upstream = ${upstream} WHERE id = '${id}'; COMMIT;`,
      );
    const byPerson = await dep();
    await close(byPerson, false);
    expect(await state(dep({ previous_signal_id: byPerson }))).toBe('23514');
    // A signal of another origin cannot be marked closed upstream; an open one neither.
    const api = await signal('alert', { external_id: 'dep-api' });
    expect(
      await state(db.su.query(`UPDATE signals SET closed_upstream = true WHERE id = $1`, [api])),
    ).toBe('23514');
    const other = await dep({ external_id: 'dep-2' });
    await close(other, true);
    expect(await state(dep({ external_id: 'dep-2', previous_signal_id: other }))).toBeUndefined();
  });
});

describe('change records', () => {
  it('start as drafts and keep their plans', async () => {
    expect(
      await state(
        db.su.query(
          `INSERT INTO change_records (tenant_id, company_id, task_id, summary, rollback_plan, risk, verification_plan, created_by, status)
           VALUES ($1,$2,$3,'s','r','low','v',$4,'approved')`,
          [a.tenantId, a.companyId, task, a.userId],
        ),
      ),
    ).toBe('23514');
    expect(
      await state(
        db.su.query(
          `INSERT INTO change_records (tenant_id, company_id, task_id, summary, rollback_plan, risk, verification_plan, created_by)
           VALUES ($1,$2,$3,'s','','low','v',$4)`,
          [a.tenantId, a.companyId, task, a.userId],
        ),
      ),
    ).toBe('23514');
    const cr = await change();
    expect(
      await state(db.su.query(`UPDATE change_records SET risk = 'high' WHERE id = $1`, [cr])),
    ).toBe('23514');
  });

  it('the author never approves; high risk only through an approved change.implement', async () => {
    const cr = await change('low');
    const approve = (by: string, req: string | null = null, id = cr) =>
      as(by, (c) =>
        c.query(
          `UPDATE change_records SET status = 'approved', approved_by = $2, approved_at = now(), approval_request_id = $3 WHERE id = $1`,
          [id, by, req],
        ),
      );
    expect(await state(approve(a.userId))).toBe('23514');
    expect(await state(approve(other))).toBeUndefined();
    const high = await change('high');
    expect(await state(approve(other, null, high))).toBe('23514');
    const req = async (target: string, status: string) =>
      (
        await db.su.query<{ id: string }>(
          `INSERT INTO approval_requests (tenant_id, company_id, action, target, target_digest, requested_by_type, requested_by_id, reason, policy_version, required_approvals, approver_role, status, expires_at)
           VALUES ($1,$2,'change.implement',$3,'sha256:' || encode(sha256(gen_random_uuid()::text::bytea),'hex'),'human',$4,'r',0,1,'admin',$5, now() + interval '1 day') RETURNING id`,
          [a.tenantId, a.companyId, JSON.stringify({ changeRecordId: target }), a.userId, status],
        )
      ).rows[0]!.id;
    expect(await state(approve(other, await req(high, 'pending'), high))).toBe('23514');
    expect(await state(approve(other, await req(cr, 'approved'), high))).toBe('23514');
    expect(await state(approve(other, await req(high, 'approved'), high))).toBeUndefined();
  });

  it('roll back only from implemented or verified, naming a rollback deployment if any', async () => {
    const cr = await change('low');
    await db.su.query(`SELECT set_config('app.user_id', $1, false)`, [other]);
    expect(
      await state(
        db.su.query(
          `UPDATE change_records SET status = 'rolled_back', rolled_back_by = $2, rolled_back_at = now(), rollback_reason = 'x' WHERE id = $1`,
          [cr, other],
        ),
      ),
    ).toBe('23514');
    await db.su.query(`SELECT set_config('app.user_id', '', false)`);
  });
});

describe('attestations, Dependabot reads, isolation and grants', () => {
  it('attestations expire within 366 days and cannot be changed or backdated', async () => {
    await as(a.userId, async (c) => {
      expect(
        await state(
          c.query(
            `INSERT INTO policy_attestations (tenant_id, company_id, subject, attested_by, expires_at) VALUES ($1,$2,'access_grants',$3, now() + interval '400 days')`,
            [a.tenantId, a.companyId, a.userId],
          ),
        ),
      ).toBe('23514');
    });
    await as(a.userId, async (c) => {
      expect(
        await state(
          c.query(
            `INSERT INTO policy_attestations (tenant_id, company_id, subject, attested_by, attested_at, expires_at) VALUES ($1,$2,'access_grants',$3, now() - interval '200 days', now() + interval '1 day')`,
            [a.tenantId, a.companyId, a.userId],
          ),
        ),
      ).toBe('42501');
    });
    await as(a.userId, async (c) => {
      expect(
        await state(
          c.query(
            `INSERT INTO policy_attestations (tenant_id, company_id, subject, attested_by, expires_at) VALUES ($1,$2,'access_grants',$3, now() + interval '90 days')`,
            [a.tenantId, a.companyId, other],
          ),
        ),
      ).toBe('42501'); // someone else's name
    });
    const r = await db.su.query<{ id: string }>(
      `INSERT INTO policy_attestations (tenant_id, company_id, subject, attested_by, expires_at) VALUES ($1,$2,'worker_pools',$3, now() + interval '90 days') RETURNING id`,
      [a.tenantId, a.companyId, a.userId],
    );
    expect(
      await state(
        db.su.query(
          `UPDATE policy_attestations SET expires_at = now() + interval '1 year' WHERE id = $1`,
          [r.rows[0]!.id],
        ),
      ),
    ).toBe('42501');
  });

  it('a Dependabot read that was not enabled or failed never carries counts', async () => {
    expect(
      await state(
        db.su.query(
          `INSERT INTO security_alert_syncs (tenant_id, company_id, repository_id, outcome, synced_by)
           VALUES ($1,$2,$3,'failed',$4)`,
          [a.tenantId, a.companyId, repo, a.userId],
        ),
      ),
    ).toBe('23514'); // a failure says why
    // 0025: a partial read records what it read and closes nothing.
    const partial = (closed: number) =>
      db.su.query(
        `INSERT INTO security_alert_syncs (tenant_id, company_id, repository_id, outcome, open_alerts, recorded, closed, detail, synced_by)
         VALUES ($1,$2,$3,'partial',100,3,$4,'page 2 failed',$5)`,
        [a.tenantId, a.companyId, repo, closed, a.userId],
      );
    expect(await state(partial(1))).toBe('23514');
    expect(await state(partial(0))).toBeUndefined();
    expect(
      await state(
        db.su.query(
          `INSERT INTO security_alert_syncs (tenant_id, company_id, repository_id, outcome, synced_by)
           VALUES ($1,$2,$3,'partial',$4)`,
          [a.tenantId, a.companyId, repo, a.userId],
        ),
      ),
    ).toBe('23514');
    expect(
      await state(
        db.su.query(
          `INSERT INTO security_alert_syncs (tenant_id, company_id, repository_id, outcome, open_alerts, recorded, closed, detail, synced_by)
           VALUES ($1,$2,$3,'not_enabled',0,0,0,'404',$4)`,
          [a.tenantId, a.companyId, repo, a.userId],
        ),
      ),
    ).toBe('23514');
  });

  it('another tenant sees nothing; the webhook lookup works only through the definer', async () => {
    await asRuntime(db.runtimeUrl, { userId: b.userId, tenantId: b.tenantId }, async (c) => {
      for (const t of ['signals', 'signal_sources', 'change_records', 'policy_attestations'])
        expect((await c.query(`SELECT 1 FROM ${t}`)).rowCount, t).toBe(0);
      const r = await c.query(`SELECT * FROM auth.signal_source_target($1)`, [source]);
      expect(r.rows).toEqual([
        {
          tenant_id: a.tenantId,
          company_id: a.companyId,
          secret_ref: 'env:T_X_SIGNALS',
          status: 'active',
        },
      ]);
    });
    const owner = await createOwnerClient();
    try {
      expect((await owner.query(`SELECT 1 FROM signal_sources`)).rowCount).toBe(0);
    } finally {
      await owner.end();
    }
  });

  it('runtime cannot rewrite a source secret, delete records or touch other columns', async () => {
    await as(a.userId, async (c) => {
      expect(
        await state(
          c.query(`UPDATE signal_sources SET secret_ref = 'env:OTHER_SECRET' WHERE id = $1`, [
            source,
          ]),
        ),
      ).toBe('42501');
    });
    await as(a.userId, async (c) => {
      expect(await state(c.query(`DELETE FROM change_records`))).toBe('42501');
    });
    await db.su.query(`UPDATE signal_sources SET status = 'disabled' WHERE id = $1`, [source]);
    expect(
      await state(
        db.su.query(`UPDATE signal_sources SET status = 'active' WHERE id = $1`, [source]),
      ),
    ).toBe('23514');
  });
});

async function createOwnerClient() {
  const pg = (await import('pg')).default;
  const c = new pg.Client({ connectionString: db.ownerUrl });
  await c.connect();
  return c;
}
