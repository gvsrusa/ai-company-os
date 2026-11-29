import { sql, type Kysely } from 'kysely';

/**
 * ADR-0116: observed pull request state changes (open → closed, closed → open, open → merged…),
 * one immutable row per change GitHub reported, appended in the same transaction as the winning
 * write of the pull request's state, and only when the stored state changed (compared against
 * the row as locked before that write). The company "Changes since" feed reads them.
 *
 * - `observed_at`: when the read that observed the change started (the ordering key of
 *   refreshes, ADR-0071); `created_at` (insertion time) is when it was recorded.
 * - `provider_*`: what GitHub reported with the change: the head it named and, for a merge, the
 *   merge commit, merge time and the login it named as the merger (provider text, never a
 *   platform identity). Who caused the read (`actor_type`, `actor_id`) is recorded separately.
 * - `via`: a refresh (a person's, or the reconciler's after a webhook flagged the pull request),
 *   or an approved merge request that GitHub reported merged.
 *
 * Existing pull requests get no rows: their stored state is the baseline the next observation
 * compares with; nothing is inferred about changes no read recorded.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE TABLE pull_request_state_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  pull_request_id uuid NOT NULL,
  from_state text NOT NULL CHECK (from_state IN ('open','closed','merged')),
  to_state text NOT NULL CHECK (to_state IN ('open','closed','merged')),
  observed_at timestamptz NOT NULL,
  provider_head_sha text NOT NULL CHECK (provider_head_sha ~ '^[0-9a-f]{40}$'),
  provider_merge_commit_sha text CHECK (provider_merge_commit_sha ~ '^[0-9a-f]{40}$'),
  provider_merged_at timestamptz,
  provider_merged_by text CHECK (provider_merged_by ~ '^[A-Za-z0-9-]{1,39}(\\[bot\\])?$'),
  via text NOT NULL CHECK (via IN ('refresh','approved_merge')),
  actor_type text NOT NULL CHECK (actor_type IN ('human','service')),
  actor_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (from_state <> to_state),
  CHECK (to_state = 'merged' OR (provider_merge_commit_sha IS NULL AND provider_merged_at IS NULL
                                 AND provider_merged_by IS NULL)),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, pull_request_id) REFERENCES pull_requests (tenant_id, company_id, id)
);
CREATE TRIGGER pull_request_state_changes_immutable BEFORE UPDATE OR DELETE ON pull_request_state_changes
  FOR EACH ROW EXECUTE FUNCTION immutable_row();
CREATE INDEX pull_request_state_changes_company_time_idx
  ON pull_request_state_changes (tenant_id, company_id, created_at, id);
CREATE INDEX pull_request_state_changes_pr_idx
  ON pull_request_state_changes (tenant_id, pull_request_id, created_at);

ALTER TABLE pull_request_state_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE pull_request_state_changes FORCE ROW LEVEL SECURITY;
CREATE POLICY pull_request_state_changes_runtime ON pull_request_state_changes FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
REVOKE ALL ON pull_request_state_changes FROM PUBLIC, app_runtime;
GRANT SELECT, INSERT ON pull_request_state_changes TO app_runtime;
`.execute(db);
}
