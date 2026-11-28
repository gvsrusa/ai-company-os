import { sql, type Kysely } from 'kysely';

/**
 * Pull request impact checks (ADR-0060). One immutable row per check a person runs: the head the
 * contracts were read at, and per registered interface of the pull request's application (with a
 * source in the pull request's repository) the published baseline it was compared with, the
 * outcome and the registered consumers it reaches.
 *
 * - `results` holds the per-interface outcomes; a missing, deleted, unparseable or unreadable
 *   spec is recorded as `unknown`, never `compatible`.
 * - `compatibility` is the worst outcome (NULL only when no interface has a source to check).
 * - A result is never updated: it is stale when the pull request head or an interface's latest
 *   published version no longer matches what the row recorded. Rows are never deleted.
 * - Any active member reads checks; inserting is recorded as the inserting person (the API
 *   additionally requires `task.write`).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE TABLE pull_request_impact_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  pull_request_id uuid NOT NULL,
  application_id uuid NOT NULL,
  head_sha text NOT NULL CHECK (head_sha ~ '^[0-9a-f]{40}$'),
  status text NOT NULL CHECK (status IN ('complete','partial','no_interfaces')),
  compatibility text CHECK (compatibility IN ('compatible','potentially_breaking','breaking','unknown')),
  results jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(results) = 'array'),
  environments text[] NOT NULL DEFAULT '{}'
    CHECK (environments <@ ARRAY['development','staging','production']::text[]),
  coverage_note text NOT NULL CHECK (length(coverage_note) BETWEEN 1 AND 2000),
  requested_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, pull_request_id) REFERENCES pull_requests (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, application_id) REFERENCES applications (tenant_id, company_id, id),
  CHECK ((status = 'no_interfaces') = (compatibility IS NULL))
);
CREATE INDEX pull_request_impact_checks_latest
  ON pull_request_impact_checks (tenant_id, pull_request_id, created_at DESC, id DESC);
CREATE TRIGGER pull_request_impact_checks_immutable BEFORE UPDATE OR DELETE ON pull_request_impact_checks
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE pull_request_impact_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE pull_request_impact_checks FORCE ROW LEVEL SECURITY;
CREATE POLICY pull_request_impact_checks_read ON pull_request_impact_checks FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY pull_request_impact_checks_insert ON pull_request_impact_checks FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND requested_by = auth.current_user_id());

REVOKE ALL ON pull_request_impact_checks FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT ON pull_request_impact_checks TO app_runtime;
`.execute(db);
}
