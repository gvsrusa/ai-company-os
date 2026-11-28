import { sql, type Kysely } from 'kysely';

/**
 * CI evidence at the reviewed revision (ADR-0071).
 *
 * - pull_requests gains what the last check read covered: `checks_head_sha` (the commit the
 *   check runs were read for), `checks_completeness` (complete | truncated | unavailable; null
 *   while never read) and `checks_total` (the count GitHub reported, if any). `checks_status`
 *   gains `incomplete`: a partial read may report an observed failure but never success or
 *   neutral — enforced here, not only in the API.
 * - Existing reads are backfilled honestly: they were taken at the stored head; a list of fewer
 *   than 100 runs was the whole first page (complete), 100 runs may have hidden a second page
 *   (truncated, and a recorded success or neutral becomes incomplete).
 * - ci_check_observations: one immutable row per `ci_check` evidence record of a pull request —
 *   the head it was read for, its coverage, the GitHub check-run ids it saw and the evidence
 *   digest (which covers the head, so identical summaries on different heads stay distinct).
 *   Unique per pull request and digest. Same tenant RLS as evidence_records.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- The backfill runs as the owner, which FORCE RLS would bind (see 0015); restored below.
ALTER TABLE pull_requests NO FORCE ROW LEVEL SECURITY;
ALTER TABLE pull_requests DROP CONSTRAINT pull_requests_checks_status_check;
ALTER TABLE pull_requests
  ADD COLUMN checks_head_sha text CHECK (checks_head_sha ~ '^[0-9a-f]{40}$'),
  ADD COLUMN checks_completeness text CHECK (checks_completeness IN ('complete','truncated','unavailable')),
  ADD COLUMN checks_total integer CHECK (checks_total >= 0);

UPDATE pull_requests
   SET checks_head_sha = head_sha,
       checks_completeness = CASE WHEN jsonb_array_length(checks) < 100 THEN 'complete' ELSE 'truncated' END,
       checks_status = CASE WHEN jsonb_array_length(checks) >= 100 AND checks_status IN ('success','neutral')
                            THEN 'incomplete' ELSE checks_status END
 WHERE checks_status <> 'unknown' OR jsonb_array_length(checks) > 0;

ALTER TABLE pull_requests
  ADD CONSTRAINT pull_requests_checks_status_check
    CHECK (checks_status IN ('unknown','pending','success','failure','neutral','incomplete')),
  ADD CONSTRAINT pull_requests_checks_read_check
    CHECK ((checks_completeness IS NULL) = (checks_head_sha IS NULL)),
  ADD CONSTRAINT pull_requests_checks_green_complete_check
    CHECK (checks_status NOT IN ('success','neutral') OR checks_completeness = 'complete');

ALTER TABLE pull_requests FORCE ROW LEVEL SECURITY;
GRANT UPDATE (checks_head_sha, checks_completeness, checks_total) ON pull_requests TO app_runtime;

CREATE TABLE ci_check_observations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  evidence_id uuid NOT NULL,
  pull_request_id uuid NOT NULL,
  head_sha text NOT NULL CHECK (head_sha ~ '^[0-9a-f]{40}$'),
  status text NOT NULL CHECK (status IN ('success','failure')),
  completeness text NOT NULL CHECK (completeness IN ('complete','truncated','unavailable')),
  observed_runs integer NOT NULL CHECK (observed_runs >= 0),
  reported_total integer CHECK (reported_total >= 0),
  check_run_ids text[] NOT NULL CHECK (cardinality(check_run_ids) <= 5000),
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, evidence_id),
  UNIQUE (tenant_id, pull_request_id, content_sha256),
  CHECK (status <> 'success' OR completeness = 'complete'),
  FOREIGN KEY (tenant_id, company_id, evidence_id) REFERENCES evidence_records (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, pull_request_id) REFERENCES pull_requests (tenant_id, company_id, id)
);
CREATE TRIGGER ci_check_observations_immutable BEFORE UPDATE OR DELETE ON ci_check_observations
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE ci_check_observations ENABLE ROW LEVEL SECURITY;
ALTER TABLE ci_check_observations FORCE ROW LEVEL SECURITY;
CREATE POLICY ci_check_observations_runtime ON ci_check_observations FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
REVOKE ALL ON ci_check_observations FROM PUBLIC, app_runtime;
GRANT SELECT, INSERT ON ci_check_observations TO app_runtime;
`.execute(db);
}
