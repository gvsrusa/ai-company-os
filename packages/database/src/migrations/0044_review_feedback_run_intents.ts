import { sql, type Kysely } from 'kysely';

/**
 * Reviewer feedback carried into rework, and run intents (ADR-0056).
 *
 * Feedback:
 * - A rework transition (in_review → ready) may name the run it rejects
 *   (`task_transitions.reviewed_run_id`, a run of the SAME task: composite FK) and cite evidence
 *   (`task_transition_evidence`, a snapshot of immutable evidence rows of the task, its runs or
 *   its pull requests, checked by the API).
 * - The next run of the task snapshots the latest rework transition
 *   (`agent_runs.feedback_transition_id`, also a transition of the same task). The worker may read
 *   that one transition and its citations only: it gives them to the model as untrusted data.
 *
 * Run intents:
 * - `task_run_intents`: one person's advance authorization for one employee to start one run on a
 *   task once its dependencies clear. At most one active intent per task. It records the task
 *   version it was given for; a later edit or transition voids it. Consumption, cancellation and
 *   failure are single, final state changes (guard trigger); rows are never deleted.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- ------------------------------------------------------------------ feedback
-- Validating the new foreign keys reads the referencing tables as the owner, which FORCE RLS
-- would hide; relaxed for the owner inside this migration's transaction only (as in 0016).
ALTER TABLE task_transitions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs NO FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs ADD CONSTRAINT agent_runs_task_scope_uniq UNIQUE (tenant_id, company_id, task_id, id);
ALTER TABLE task_transitions ADD CONSTRAINT task_transitions_task_scope_uniq UNIQUE (tenant_id, company_id, task_id, id);
ALTER TABLE task_transitions ADD COLUMN reviewed_run_id uuid,
  ADD CONSTRAINT task_transitions_reviewed_run_fk FOREIGN KEY (tenant_id, company_id, task_id, reviewed_run_id)
    REFERENCES agent_runs (tenant_id, company_id, task_id, id),
  ADD CONSTRAINT task_transitions_reviewed_run_rework
    CHECK (reviewed_run_id IS NULL OR (from_state = 'in_review' AND to_state = 'ready'));
ALTER TABLE agent_runs ADD COLUMN feedback_transition_id uuid,
  ADD CONSTRAINT agent_runs_feedback_transition_fk FOREIGN KEY (tenant_id, company_id, task_id, feedback_transition_id)
    REFERENCES task_transitions (tenant_id, company_id, task_id, id);
ALTER TABLE task_transitions FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs FORCE ROW LEVEL SECURITY;

CREATE TABLE task_transition_evidence (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  task_id uuid NOT NULL,
  transition_id uuid NOT NULL,
  evidence_id uuid NOT NULL,
  -- Snapshot of the cited (immutable) evidence row, as the reviewer saw it.
  evidence_type text NOT NULL CHECK (length(evidence_type) BETWEEN 1 AND 100),
  origin text NOT NULL CHECK (length(origin) <= 500),
  artifact_uri text CHECK (length(artifact_uri) <= 2000),
  summary jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(summary) = 'object' AND octet_length(summary::text) <= 8000),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, transition_id, evidence_id),
  FOREIGN KEY (tenant_id, company_id, task_id, transition_id) REFERENCES task_transitions (tenant_id, company_id, task_id, id),
  FOREIGN KEY (tenant_id, company_id, evidence_id) REFERENCES evidence_records (tenant_id, company_id, id)
);
CREATE TRIGGER task_transition_evidence_immutable BEFORE UPDATE OR DELETE ON task_transition_evidence
  FOR EACH ROW EXECUTE FUNCTION immutable_row();
ALTER TABLE task_transition_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_transition_evidence FORCE ROW LEVEL SECURITY;
CREATE POLICY task_transition_evidence_read ON task_transition_evidence FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY task_transition_evidence_insert ON task_transition_evidence FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id());
REVOKE ALL ON task_transition_evidence FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT ON task_transition_evidence TO app_runtime;

-- The worker reads the one feedback transition its run snapshotted, and that transition's
-- citations; nothing else of the task's history.
CREATE POLICY task_transitions_worker_feedback ON task_transitions FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND id = (SELECT r.feedback_transition_id FROM agent_runs r WHERE r.id = auth.current_run_id()));
CREATE POLICY task_transition_evidence_worker ON task_transition_evidence FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND transition_id = (SELECT r.feedback_transition_id FROM agent_runs r WHERE r.id = auth.current_run_id()));
GRANT SELECT ON task_transitions, task_transition_evidence TO aicos_worker;

-- ------------------------------------------------------------------ run intents
CREATE TABLE task_run_intents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  task_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  -- The task version the author authorized; any later change of the task voids the intent.
  task_version integer NOT NULL CHECK (task_version > 0),
  expires_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','consumed','cancelled','failed')),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  consumed_at timestamptz,
  run_id uuid,
  cancelled_at timestamptz,
  cancelled_by uuid,
  failed_at timestamptz,
  failure_code text CHECK (failure_code IN ('expired','task_changed','author_not_allowed','not_ready')),
  failure_reason text CHECK (length(failure_reason) BETWEEN 1 AND 2000),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, task_id) REFERENCES tasks (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, agent_id) REFERENCES agents (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, task_id, run_id) REFERENCES agent_runs (tenant_id, company_id, task_id, id),
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '7 days 1 minute'),
  CHECK ((state = 'consumed') = (consumed_at IS NOT NULL AND run_id IS NOT NULL)),
  CHECK ((state = 'cancelled') = (cancelled_at IS NOT NULL AND cancelled_by IS NOT NULL)),
  CHECK ((state = 'failed') = (failed_at IS NOT NULL AND failure_code IS NOT NULL AND failure_reason IS NOT NULL))
);
-- One active intent per task: a replay or a race can never authorize two runs.
CREATE UNIQUE INDEX task_run_intents_one_active ON task_run_intents (tenant_id, task_id) WHERE state = 'active';
CREATE UNIQUE INDEX task_run_intents_one_run ON task_run_intents (tenant_id, run_id) WHERE run_id IS NOT NULL;
CREATE INDEX task_run_intents_task_idx ON task_run_intents (tenant_id, task_id, created_at);

CREATE FUNCTION task_run_intent_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.task_id, NEW.agent_id, NEW.task_version, NEW.expires_at,
      NEW.created_by, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.task_id, OLD.agent_id, OLD.task_version,
      OLD.expires_at, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'a run intent keeps its scope and terms' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state <> 'active' THEN
    RAISE EXCEPTION 'a % run intent is final', OLD.state USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER task_run_intents_guard BEFORE UPDATE ON task_run_intents
  FOR EACH ROW EXECUTE FUNCTION task_run_intent_guard();
CREATE TRIGGER task_run_intents_no_delete BEFORE DELETE ON task_run_intents
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE task_run_intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_run_intents FORCE ROW LEVEL SECURITY;
CREATE POLICY task_run_intents_read ON task_run_intents FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
-- Only people who may start runs authorize one, and only in their own name.
CREATE POLICY task_run_intents_insert ON task_run_intents FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member')
              AND created_by = auth.current_user_id() AND state = 'active');
-- Consumption and failure run in the transaction of whoever closed the last dependency (any
-- member who may review work); cancellation is by a person who may start runs (API-checked).
CREATE POLICY task_run_intents_update ON task_run_intents FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (cancelled_by IS NULL OR cancelled_by = auth.current_user_id()));
REVOKE ALL ON task_run_intents FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT ON task_run_intents TO app_runtime;
GRANT UPDATE (state, consumed_at, run_id, cancelled_at, cancelled_by, failed_at, failure_code, failure_reason)
  ON task_run_intents TO app_runtime;
`.execute(db);
}
