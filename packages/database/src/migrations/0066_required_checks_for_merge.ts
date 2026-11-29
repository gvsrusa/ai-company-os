import { sql, type Kysely } from 'kysely';

/**
 * Required named CI checks per repository before merge (ADR-0079).
 *
 * - `repository_check_policies`: per repository, the CI checks a `pull_request.merge` requires,
 *   as `[{name, appId, appSlug}]` (a check-run name and, where names collide, the GitHub App
 *   that must produce it). Versioned (If-Match); owners and admins write it, any active member
 *   reads it. No row, or an empty list, means no requirement (version 0 while none is stored).
 *   The shared merge-target builder (ADR-0075) reads it, so the worker gets a run-bound read of
 *   its run's company, exactly as for `repository_merge_policies` (0061).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE TABLE repository_check_policies (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  repository_id uuid NOT NULL,
  required_checks jsonb NOT NULL
    CHECK (jsonb_typeof(required_checks) = 'array' AND jsonb_array_length(required_checks) <= 25),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, repository_id),
  FOREIGN KEY (tenant_id, company_id, repository_id) REFERENCES repositories (tenant_id, company_id, id)
);
CREATE TRIGGER repository_check_policies_versioned BEFORE UPDATE ON repository_check_policies
  FOR EACH ROW EXECUTE FUNCTION bump_version();

ALTER TABLE repository_check_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE repository_check_policies FORCE ROW LEVEL SECURITY;
CREATE POLICY repository_check_policies_read ON repository_check_policies FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY repository_check_policies_insert ON repository_check_policies FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')
              AND updated_by = auth.current_user_id());
CREATE POLICY repository_check_policies_update ON repository_check_policies FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')
              AND updated_by = auth.current_user_id());
-- The worker's merge tool builds the same target as a person's request (ADR-0075).
CREATE POLICY repository_check_policies_worker ON repository_check_policies FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND company_id = (SELECT r.company_id FROM agent_runs r WHERE r.id = auth.current_run_id()));

REVOKE ALL ON repository_check_policies FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT, UPDATE ON repository_check_policies TO app_runtime;
GRANT SELECT ON repository_check_policies TO aicos_worker;
`.execute(db);
}
