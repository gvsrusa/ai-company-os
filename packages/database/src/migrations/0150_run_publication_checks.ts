import { sql, type Kysely } from 'kysely';

/**
 * ADR-0167: what reached GitHub after a terminal publication failure.
 *
 * `run_publication_checks`: append-only, dated observations of a run's branch and pull request,
 * made by a person through a read-only provider inspection. Each names the publication attempt
 * it checked (the run's `publication` authorization, by its sequence: a composite FK to
 * `run_effect_authorizations (tenant_id, run_id, kind, seq)`, so it is that run's own
 * authorization), what was expected (pinned base, expected tree, target branch), what was
 * observed (branch commit, tree, parents, pull request) and how each compared. Only `verified`
 * carries the pull request's link. An observation never changes the run, its events or its
 * review requirements: it is evidence next to the terminal history, not a run outcome.
 *
 * ENABLE + FORCE RLS; members read and insert their own checks (tenant + active membership,
 * `checked_by` is the caller); nobody updates or deletes. `checked_at` is the database's clock.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE TABLE run_publication_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  run_id uuid NOT NULL,
  authorization_kind text NOT NULL DEFAULT 'publication' CHECK (authorization_kind = 'publication'),
  authorization_seq integer NOT NULL CHECK (authorization_seq >= 0),
  repository_id uuid NOT NULL,
  branch text NOT NULL CHECK (length(branch) BETWEEN 1 AND 255),
  outcome text NOT NULL CHECK (outcome IN (
    'verified','branch_without_pull_request','branch_missing','branch_other_parent',
    'branch_other_tree','pull_request_head_moved','pull_request_retargeted','pull_request_closed',
    'pull_request_other_repository','provider_unavailable','incomplete_response')),
  expected jsonb NOT NULL CHECK (jsonb_typeof(expected) = 'object' AND octet_length(expected::text) <= 2048),
  observed jsonb NOT NULL CHECK (jsonb_typeof(observed) = 'object' AND octet_length(observed::text) <= 8192),
  comparison jsonb NOT NULL CHECK (jsonb_typeof(comparison) = 'object' AND octet_length(comparison::text) <= 1024),
  detail text CHECK (length(detail) <= 500),
  pull_request_number integer CHECK (pull_request_number > 0),
  pull_request_url text CHECK (length(pull_request_url) <= 300),
  checked_by uuid NOT NULL,
  started_at timestamptz NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, run_id, authorization_kind, authorization_seq)
    REFERENCES run_effect_authorizations (tenant_id, run_id, kind, seq),
  FOREIGN KEY (tenant_id, company_id, repository_id) REFERENCES repositories (tenant_id, company_id, id),
  CHECK ((outcome = 'verified') = (pull_request_url IS NOT NULL AND pull_request_number IS NOT NULL)),
  CHECK (started_at <= checked_at)
);
CREATE INDEX run_publication_checks_run ON run_publication_checks (tenant_id, run_id, checked_at DESC, id);

-- The database's own clock dates the observation; the read must have started shortly before.
CREATE FUNCTION run_publication_check_stamp() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.checked_at := clock_timestamp();
  IF NEW.started_at > NEW.checked_at OR NEW.started_at < NEW.checked_at - interval '10 minutes' THEN
    RAISE EXCEPTION 'run_publication_checks: the inspection must have started within the last 10 minutes'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION run_publication_check_stamp() FROM PUBLIC;
CREATE TRIGGER run_publication_checks_stamp BEFORE INSERT ON run_publication_checks
  FOR EACH ROW EXECUTE FUNCTION run_publication_check_stamp();
CREATE TRIGGER run_publication_checks_immutable BEFORE UPDATE OR DELETE ON run_publication_checks
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE run_publication_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_publication_checks FORCE ROW LEVEL SECURITY;
REVOKE ALL ON run_publication_checks FROM PUBLIC, app_runtime, aicos_worker;
CREATE POLICY run_publication_checks_read ON run_publication_checks FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY run_publication_checks_insert ON run_publication_checks FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND checked_by = auth.current_user_id());
GRANT INSERT (tenant_id, company_id, run_id, authorization_seq, repository_id, branch,
                      outcome, expected, observed, comparison, detail, pull_request_number,
                      pull_request_url, checked_by, started_at)
  ON run_publication_checks TO app_runtime;
GRANT SELECT ON run_publication_checks TO app_runtime;
`.execute(db);
}
