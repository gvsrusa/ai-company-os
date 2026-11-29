import { sql, type Kysely } from 'kysely';

/**
 * Destination-safe merge mode per repository (ADR-0082).
 *
 * - `repository_merge_modes`: per repository, who completes an approved `pull_request.merge`.
 *   `direct` (the platform calls GitHub's merge API, today's behaviour) or `external` (a person
 *   completes the merge on GitHub; the platform issues zero merge writes and records the merge
 *   only after observing it at the approved head and destination). Versioned (If-Match); owners
 *   and admins write it as themselves, any active member reads it. No row means `direct`
 *   (version 0), so existing repositories and open requests keep today's behaviour. The shared
 *   merge-target builder (ADR-0075) binds the mode and version, so the worker gets a run-bound
 *   read of its run's company, exactly as for `repository_check_policies` (0066).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE TABLE repository_merge_modes (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  repository_id uuid NOT NULL,
  mode text NOT NULL CHECK (mode IN ('direct','external')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, repository_id),
  FOREIGN KEY (tenant_id, company_id, repository_id) REFERENCES repositories (tenant_id, company_id, id)
);
CREATE TRIGGER repository_merge_modes_versioned BEFORE UPDATE ON repository_merge_modes
  FOR EACH ROW EXECUTE FUNCTION bump_version();

ALTER TABLE repository_merge_modes ENABLE ROW LEVEL SECURITY;
ALTER TABLE repository_merge_modes FORCE ROW LEVEL SECURITY;
CREATE POLICY repository_merge_modes_read ON repository_merge_modes FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY repository_merge_modes_insert ON repository_merge_modes FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')
              AND updated_by = auth.current_user_id());
CREATE POLICY repository_merge_modes_update ON repository_merge_modes FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')
              AND updated_by = auth.current_user_id());
-- The worker's merge tool builds the same target as a person's request (ADR-0075).
CREATE POLICY repository_merge_modes_worker ON repository_merge_modes FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND company_id = (SELECT r.company_id FROM agent_runs r WHERE r.id = auth.current_run_id()));

REVOKE ALL ON repository_merge_modes FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT, UPDATE ON repository_merge_modes TO app_runtime;
GRANT SELECT ON repository_merge_modes TO aicos_worker;
`.execute(db);
}
