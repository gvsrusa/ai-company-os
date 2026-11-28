import { sql, type Kysely } from 'kysely';

/**
 * Acceptance receipts (ADR-0073): what exactly a person accepted.
 *
 * - An acceptance (in_review → accepted) may now name the run it accepts
 *   (`task_transitions.reviewed_run_id`, a run of the same task) and cite evidence
 *   (`task_transition_evidence`), exactly as a rework does (ADR-0056).
 * - Cited evidence snapshots now also keep the evidence record's content digest and observation
 *   time, so a later CI refresh (a new evidence record) never changes what was cited.
 * - `task_acceptance_receipts`: one immutable row per acceptance, written in the transition's
 *   transaction. It freezes the task version, title and criteria the reviewer accepted, the
 *   reviewer and their review basis, the reason, whether evidence was cited (or explicitly not),
 *   and the pull request head (with its checks) where the task had one. `source` says whether a
 *   person accepted through review or the capability-delivery workflow did. An acceptance
 *   without a receipt predates this migration.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- Re-validating a constraint reads the table as the owner, which FORCE RLS would hide; relaxed
-- for the owner inside this migration's transaction only (as in 0016/0044).
ALTER TABLE task_transitions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE task_transitions DROP CONSTRAINT task_transitions_reviewed_run_rework,
  ADD CONSTRAINT task_transitions_reviewed_run_review
    CHECK (reviewed_run_id IS NULL OR (from_state = 'in_review' AND to_state IN ('ready','accepted')));
ALTER TABLE task_transitions FORCE ROW LEVEL SECURITY;

-- The digest and observation time of the cited record, as the reviewer saw it (NULL on
-- citations made before 0064).
ALTER TABLE task_transition_evidence
  ADD COLUMN content_sha256 text CHECK (content_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  ADD COLUMN observed_at timestamptz;

CREATE TABLE task_acceptance_receipts (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  task_id uuid NOT NULL,
  transition_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('review','capability_delivery')),
  -- The task as the reviewer accepted it.
  task_version integer NOT NULL CHECK (task_version > 0),
  task_title text NOT NULL CHECK (length(task_title) BETWEEN 1 AND 300),
  acceptance_criteria jsonb NOT NULL
    CHECK (jsonb_typeof(acceptance_criteria) = 'array' AND octet_length(acceptance_criteria::text) <= 64000),
  reviewer_id uuid NOT NULL,
  review_basis text CHECK (review_basis IN ('named_reviewer','reviewer','sole_reviewer')),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 2000),
  reviewed_run_id uuid,
  -- cited: the citations on the transition; none_cited: the reviewer said no evidence informed
  -- the decision; not_stated: neither was given (an API client or a workflow).
  evidence_basis text NOT NULL CHECK (evidence_basis IN ('cited','none_cited','not_stated')),
  pull_request_id uuid,
  pr_number integer CHECK (pr_number > 0),
  pr_url text CHECK (length(pr_url) <= 2000),
  pr_head_sha text CHECK (pr_head_sha ~ '^[0-9a-f]{40}$'),
  pr_checks_status text CHECK (length(pr_checks_status) <= 50),
  pr_checks_head_sha text CHECK (pr_checks_head_sha ~ '^[0-9a-f]{40}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, transition_id),
  FOREIGN KEY (tenant_id, company_id, task_id, transition_id)
    REFERENCES task_transitions (tenant_id, company_id, task_id, id),
  FOREIGN KEY (tenant_id, company_id, task_id, reviewed_run_id)
    REFERENCES agent_runs (tenant_id, company_id, task_id, id),
  FOREIGN KEY (tenant_id, company_id, task_id, pull_request_id)
    REFERENCES pull_requests (tenant_id, company_id, task_id, id),
  CHECK ((source = 'review') = (review_basis IS NOT NULL)),
  CHECK (source = 'review' OR (reviewed_run_id IS NULL AND evidence_basis = 'not_stated')),
  CHECK ((pull_request_id IS NULL) = (pr_number IS NULL AND pr_url IS NULL AND pr_head_sha IS NULL)),
  CHECK (pull_request_id IS NOT NULL OR (pr_checks_status IS NULL AND pr_checks_head_sha IS NULL))
);
CREATE UNIQUE INDEX task_acceptance_receipts_task ON task_acceptance_receipts (tenant_id, task_id, transition_id);

-- A receipt belongs to an acceptance by the same person, recorded in the same transaction.
CREATE FUNCTION task_acceptance_receipt_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM task_transitions t
                  WHERE t.tenant_id = NEW.tenant_id AND t.id = NEW.transition_id
                    AND t.task_id = NEW.task_id AND t.from_state = 'in_review'
                    AND t.to_state = 'accepted' AND t.actor_type = 'human'
                    AND t.actor_id = NEW.reviewer_id
                    AND t.reviewed_run_id IS NOT DISTINCT FROM NEW.reviewed_run_id
                    -- now() is the transaction's start: only a transition of this transaction.
                    AND t.created_at = now()) THEN
    RAISE EXCEPTION 'a receipt records an acceptance made by its reviewer in this transaction'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER task_acceptance_receipts_check BEFORE INSERT ON task_acceptance_receipts
  FOR EACH ROW EXECUTE FUNCTION task_acceptance_receipt_check();
CREATE TRIGGER task_acceptance_receipts_immutable BEFORE UPDATE OR DELETE ON task_acceptance_receipts
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE task_acceptance_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_acceptance_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY task_acceptance_receipts_read ON task_acceptance_receipts FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY task_acceptance_receipts_insert ON task_acceptance_receipts FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND reviewer_id = auth.current_user_id());
REVOKE ALL ON task_acceptance_receipts FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT ON task_acceptance_receipts TO app_runtime;
`.execute(db);
}
