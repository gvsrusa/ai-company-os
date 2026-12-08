import { createHash, randomBytes, randomUUID } from 'node:crypto';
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
 * 0200_private_folder_grants (ADR-0219), applied to a database that already holds a pool and two
 * installations. Roots register only through an installation credential; a shared pool token,
 * a sibling's path and a lower generation change nothing; a revoked installation's handle is
 * replaced and its grants stop working. Grants are owner/admin writes; reads are the asker's
 * own; only the target installation leases and answers a read, with metadata only; manifests
 * and pins are immutable, and a pin attaches only the revision its own read reviewed.
 */
let db: TestDatabase;
let a: Seeded;
let member: string;
let auditor: string;
const ids: Record<string, string> = {};
const sha = (s: string) => 'sha256:' + createHash('sha256').update(s).digest('hex');
const tokens = {
  pool: 'aicos_pool_' + randomBytes(32).toString('base64url'),
  one: 'aicos_inst_' + randomBytes(32).toString('base64url'),
  two: 'aicos_inst_' + randomBytes(32).toString('base64url'),
};
const code = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
const q = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  (await db.su.query<T & Record<string, unknown>>(text, values)).rows;
const asRole = (user: string) => (fn: Parameters<typeof asRuntime>[2]) =>
  asRuntime(db.runtimeUrl, { userId: user, tenantId: a.tenantId }, fn);

/** Calls an installation function as app_runtime (no tenant context), as the API does. */
const call = async <T extends Record<string, unknown>>(text: string, values: unknown[]) =>
  asRuntime(db.runtimeUrl, {}, async (c) => {
    const rows = (await c.query<T>(text, values)).rows;
    await c.query('COMMIT');
    return rows;
  });
const register = (token: string, inst: string, handle: string, gen: number, label: string) =>
  call<{ outcome: string; root_id: string | null }>(
    `SELECT outcome, root_id::text FROM auth.folder_root_register($1,$2,$3,$4,$5)`,
    [sha(token), inst, handle, gen, label],
  );

beforeAll(async () => {
  db = await createTestDatabase('0198_cowork_planning_intent');
  a = await seedTenant(db.su, `pfg-${randomUUID().slice(0, 8)}`);
  for (const [role, key] of [
    ['member', 'member'],
    ['auditor', 'auditor'],
  ] as const) {
    const [u] = await q<{ id: string }>(
      `INSERT INTO users (oidc_issuer, oidc_subject, display_name)
       VALUES ('http://localhost:8080/realms/aicos', $1, $2) RETURNING id::text`,
      [`sub-${key}-${randomUUID()}`, key],
    );
    await q(
      `INSERT INTO memberships (tenant_id, user_id, role, state) VALUES ($1,$2,$3,'active')`,
      [a.tenantId, u!.id, role],
    );
    if (key === 'member') member = u!.id;
    else auditor = u!.id;
  }
  const [pool] = await q<{ id: string }>(
    `INSERT INTO worker_pools (tenant_id, company_id, name, task_queue, token_sha256, created_by)
     VALUES ($1,$2,'Pool',$3,$4,$5) RETURNING id::text`,
    [a.tenantId, a.companyId, `pool-${randomUUID()}`, sha(tokens.pool), a.userId],
  );
  ids.pool = pool!.id;
  for (const k of ['one', 'two'] as const) {
    const [i] = await q<{ id: string }>(
      `INSERT INTO worker_installations (tenant_id, company_id, pool_id, public_key, enrolled_version)
       VALUES ($1,$2,$3,$4,'aicos-private-worker/1.5.0') RETURNING id::text`,
      [a.tenantId, a.companyId, ids.pool, randomBytes(32)],
    );
    ids[k] = i!.id;
    await q(
      `INSERT INTO worker_installation_credentials (tenant_id, installation_id, token_sha256, expires_at)
       VALUES ($1,$2,$3, now() + interval '15 minutes')`,
      [a.tenantId, i!.id, sha(tokens[k])],
    );
  }
  for (const slug of ['docs', 'other']) {
    const [p] = await q<{ id: string }>(
      `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,$3,$3) RETURNING id::text`,
      [a.tenantId, a.companyId, slug],
    );
    ids[slug] = p!.id;
  }
  const [t] = await q<{ id: string }>(
    `INSERT INTO tasks (tenant_id, company_id, project_id, title, description, created_by)
     VALUES ($1,$2,$3,'Read it','',$4) RETURNING id::text`,
    [a.tenantId, a.companyId, ids.docs, a.userId],
  );
  ids.task = t!.id;
  await migrateTo(db.ownerUrl, '0200_private_folder_grants');
}, 120_000);
afterAll(async () => {
  await db?.drop();
});

describe('0200_private_folder_grants', () => {
  it('forces RLS on every new table and keeps the installation functions off PUBLIC', async () => {
    const r = await q<{ relname: string; rls: boolean; force: boolean }>(
      `SELECT relname, relrowsecurity AS rls, relforcerowsecurity AS force FROM pg_class
       WHERE relname IN ('folder_roots','project_folder_grants','folder_manifests','folder_reads','task_folder_pins')
       ORDER BY relname`,
    );
    expect(r).toHaveLength(5);
    expect(r.every((x) => x.rls && x.force)).toBe(true);
    const exec = await q<{ proname: string }>(
      `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname IN ('auth','public') AND p.proname LIKE 'folder%'
         AND has_function_privilege('public', p.oid, 'EXECUTE')`,
    );
    expect(exec).toEqual([]);
    // No login role writes roots, manifests or read results directly.
    await asRole(a.userId)(async (c) => {
      expect(
        await code(
          c.query(
            `INSERT INTO folder_roots (tenant_id, company_id, pool_id, installation_id, handle, generation, label)
             VALUES ($1,$2,$3,$4,gen_random_uuid(),1,'x')`,
            [a.tenantId, a.companyId, ids.pool, ids.one],
          ),
        ),
      ).toBe('42501');
    });
  });

  it('registers a root only for the calling installation', async () => {
    const handle = randomUUID();
    ids.handle = handle;
    expect(await register(tokens.pool, ids.one!, handle, 1, 'Docs')).toEqual([
      { outcome: 'installation_required', root_id: null },
    ]);
    expect(await register(tokens.two, ids.one!, handle, 1, 'Docs')).toEqual([
      { outcome: 'wrong_installation', root_id: null },
    ]);
    expect(await register('aicos_inst_unknown', ids.one!, handle, 1, 'Docs')).toEqual([]);
    const [first] = await register(tokens.one, ids.one!, handle, 2, 'Docs');
    expect(first!.outcome).toBe('registered');
    ids.root = first!.root_id!;
    expect((await register(tokens.one, ids.one!, handle, 2, 'Docs'))[0]!.outcome).toBe('unchanged');
    expect((await register(tokens.one, ids.one!, handle, 1, 'Docs'))[0]!.outcome).toBe(
      'stale_generation',
    );
    expect((await register(tokens.one, ids.one!, handle, 3, 'Docs v3'))[0]!.outcome).toBe(
      'updated',
    );
    // An active sibling cannot take the handle; control characters are refused.
    expect((await register(tokens.two, ids.two!, handle, 9, 'Mine'))[0]!.outcome).toBe(
      'handle_taken',
    );
    expect(await register(tokens.one, ids.one!, randomUUID(), 1, 'bad\nlabel')).toEqual([]);
  });

  it('lets owners and admins grant, and nobody else', async () => {
    const grant = `INSERT INTO project_folder_grants (tenant_id, company_id, project_id, root_id, granted_by)
                   VALUES ($1,$2,$3,$4,$5) RETURNING id::text`;
    await asRole(member)(async (c) => {
      expect(
        await code(c.query(grant, [a.tenantId, a.companyId, ids.docs, ids.root, member])),
      ).toBe('42501');
    });
    await asRole(member)(async (c) => {
      // A member sees no root that is not granted to a project.
      expect((await c.query(`SELECT 1 FROM folder_roots`)).rowCount).toBe(0);
    });
    const [g] = await q<{ id: string }>(grant, [
      a.tenantId,
      a.companyId,
      ids.docs,
      ids.root,
      a.userId,
    ]);
    ids.grant = g!.id;
    await asRole(member)(async (c) => {
      expect((await c.query(`SELECT 1 FROM folder_roots`)).rowCount).toBe(1);
    });
    // A version is the next one or nothing.
    expect(
      await code(
        db.su.query(
          `UPDATE project_folder_grants SET version = 5, revoked_at = now(), revoked_by = $2 WHERE id = $1`,
          [ids.grant, a.userId],
        ),
      ),
    ).toBe('23514');
    expect(
      await code(db.su.query(`DELETE FROM project_folder_grants WHERE id = $1`, [ids.grant])),
    ).toBeTruthy();
  });

  it('leases a read only to its target installation and records a manifest of metadata', async () => {
    const insertRead = (user: string, extra = '', values: unknown[] = []) =>
      `INSERT INTO folder_reads (tenant_id, company_id, project_id, actor_id, grant_id, grant_version,
         root_id, root_generation, pool_id, target_installation_id, kind, target_path, expires_at${extra})
       VALUES ('${a.tenantId}','${a.companyId}','${ids.docs}','${user}','${ids.grant}',1,'${ids.root}',3,
               '${ids.pool}','${ids.one}','manifest','', now() + interval '5 minutes'${values.join('')})
       RETURNING id::text`;
    // Nobody requests a read in someone else's name.
    await asRole(auditor)(async (c) => {
      expect(await code(c.query(insertRead(member)))).toBe('42501');
    });
    const read = await asRuntime(
      db.runtimeUrl,
      { userId: auditor, tenantId: a.tenantId },
      async (c) => {
        const r = await c.query<{ id: string }>(insertRead(auditor));
        await c.query('COMMIT');
        return r.rows[0]!.id;
      },
    );
    // The asker sees it; the owner does not.
    await asRole(a.userId)(async (c) => {
      expect((await c.query(`SELECT 1 FROM folder_reads WHERE id = $1`, [read])).rowCount).toBe(0);
    });
    const lease = (token: string, inst: string) =>
      call<{
        outcome: string;
        read_id: string | null;
        lease_id: string | null;
        input: Record<string, unknown> | null;
      }>(
        `SELECT outcome, read_id::text, lease_id::text, input FROM auth.folder_read_lease($1,$2)`,
        [sha(token), inst],
      );
    expect((await lease(tokens.pool, ids.one!))[0]!.outcome).toBe('installation_required');
    expect((await lease(tokens.two, ids.two!))[0]!.outcome).toBe('none');
    const [l] = await lease(tokens.one, ids.one!);
    expect(l).toMatchObject({ outcome: 'leased', read_id: read });
    expect(l!.input).toEqual({
      readId: read,
      tenantId: a.tenantId,
      kind: 'manifest',
      handle: ids.handle,
      generation: 3,
      path: '',
      expectedDigest: null,
    });
    const report = (token: string, inst: string, action: string, result: unknown) =>
      call<{ outcome: string; manifest_id: string | null }>(
        `SELECT outcome, manifest_id::text FROM auth.folder_read_report($1,$2,$3,$4,$5,$6::jsonb,NULL,NULL)`,
        [
          sha(token),
          inst,
          read,
          l!.lease_id,
          action,
          result === null ? null : JSON.stringify(result),
        ],
      );
    expect((await report(tokens.two, ids.two!, 'renew', null))[0]!.outcome).toBe(
      'wrong_installation',
    );
    // Traversing, absolute, nested or duplicate names are refused before anything is recorded.
    for (const name of ['../etc', '/abs', 'a/b', 'x/']) {
      expect(
        (
          await report(tokens.one, ids.one!, 'complete', {
            directory: '',
            truncated: false,
            entries: [{ name, kind: 'file', sizeBytes: 1 }],
          })
        )[0]!.outcome,
        name,
      ).toBe('invalid');
    }
    const [done] = await report(tokens.one, ids.one!, 'complete', {
      directory: '',
      truncated: false,
      entries: [
        { name: 'b.txt', kind: 'file', sizeBytes: 5 },
        { name: 'a', kind: 'directory', sizeBytes: null },
      ],
    });
    expect(done!.outcome).toBe('accepted');
    const [m] = await q<{ entries: { id: string; name: string }[]; digest: string }>(
      `SELECT entries, digest FROM folder_manifests WHERE id = $1`,
      [done!.manifest_id],
    );
    expect(m!.entries.map((e) => e.name)).toEqual(['a', 'b.txt']);
    expect(m!.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(
      await code(
        db.su.query(`UPDATE folder_manifests SET truncated = true WHERE id = $1`, [
          done!.manifest_id,
        ]),
      ),
    ).toBe('23514');
    // A finished read is final: a late answer changes nothing.
    expect(
      (
        await report(tokens.one, ids.one!, 'complete', {
          directory: '',
          truncated: false,
          entries: [],
        })
      )[0]!.outcome,
    ).toBe('finished');
    ids.manifest = done!.manifest_id!;
    ids.entry = m!.entries.find((e) => e.name === 'b.txt')!.id;
  });

  it('pins only the revision the pinning person reviewed, once', async () => {
    const [r] = await q<{ id: string }>(
      `INSERT INTO folder_reads (tenant_id, company_id, project_id, actor_id, grant_id, grant_version,
         root_id, root_generation, pool_id, target_installation_id, kind, manifest_id, entry_id,
         target_path, expires_at, status, outcome, result, finished_at)
       VALUES ($1,$2,$3,$4,$5,1,$6,3,$7,$8,'preview',$9,$10,'b.txt', now() + interval '5 minutes',
               'completed','ready',$11::jsonb, now()) RETURNING id::text`,
      [
        a.tenantId,
        a.companyId,
        ids.docs,
        member,
        ids.grant,
        ids.root,
        ids.pool,
        ids.one,
        ids.manifest,
        ids.entry,
        JSON.stringify({ digest: sha('hello'), sizeBytes: 5, previewBytes: 5, truncated: false }),
      ],
    );
    const pin = (user: string, digest: string, key: string, project = ids.docs) =>
      `INSERT INTO task_folder_pins (tenant_id, company_id, project_id, task_id, grant_id, grant_version,
         root_id, root_generation, installation_id, pool_id, read_id, manifest_id, entry_id, name,
         size_bytes, digest, idempotency_key, pinned_by)
       VALUES ('${a.tenantId}','${a.companyId}','${project}','${ids.task}','${ids.grant}',1,'${ids.root}',3,
         '${ids.one}','${ids.pool}','${r!.id}','${ids.manifest}','${ids.entry}','b.txt',5,'${digest}','${key}','${user}')`;
    await asRole(auditor)(async (c) => {
      // Refused (the trigger and the role policy both stand in the way).
      expect(await code(c.query(pin(auditor, sha('hello'), 'key-auditor-1')))).toMatch(
        /^(42501|23514)$/,
      );
    });
    // Another person's read, or another digest, is not this person's reviewed revision.
    await asRole(a.userId)(async (c) => {
      expect(await code(c.query(pin(a.userId, sha('hello'), 'key-owner-1')))).toBe('23514');
    });
    await asRole(member)(async (c) => {
      expect(await code(c.query(pin(member, sha('other'), 'key-member-0')))).toBe('23514');
    });
    await asRole(member)(async (c) => {
      await c.query(pin(member, sha('hello'), 'key-member-1'));
      await c.query('COMMIT');
    });
    await asRole(member)(async (c) => {
      expect(await code(c.query(pin(member, sha('hello'), 'key-member-2')))).toBe('23505');
    });
    expect(
      await code(
        db.su.query(`UPDATE task_folder_pins SET digest = digest WHERE read_id = $1`, [r!.id]),
      ),
    ).toBeTruthy();
  });

  it('replaces a revoked installation’s handle and ends the old root’s grants', async () => {
    await q(
      `UPDATE worker_installations SET status = 'revoked', version = version + 1, revoked_at = now(), revoked_by = $2 WHERE id = $1`,
      [ids.one, a.userId],
    );
    expect(await register(tokens.one, ids.one!, ids.handle!, 4, 'Docs')).toEqual([]);
    const [r] = await register(tokens.two, ids.two!, ids.handle!, 1, 'Docs');
    expect(r!.outcome).toBe('registered');
    expect(r!.root_id).not.toBe(ids.root);
    const [old] = await q<{ status: string }>(`SELECT status FROM folder_roots WHERE id = $1`, [
      ids.root,
    ]);
    expect(old!.status).toBe('replaced');
    const [current] = await q<{ ok: boolean }>(
      `SELECT bool_and(public.folder_read_current(tenant_id, id)) AS ok FROM folder_reads WHERE root_id = $1`,
      [ids.root],
    );
    expect(current!.ok).toBe(false);
    await asRole(member)(async (c) => {
      // The replaced root is no longer visible to a member; the new one is not granted yet.
      expect((await c.query(`SELECT 1 FROM folder_roots`)).rowCount).toBe(0);
    });
  });
});
