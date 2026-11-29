import { sql, type Kysely } from 'kysely';

/**
 * ADR-0125: hand off a provider question to an eligible teammate, and push it to whoever must
 * answer.
 *
 * - `capability_question_assignments`: an append-only record of who answers one provider question
 *   (a clarification decision, ADR-0117). The latest row for a decision names its assignee; with
 *   no row the requester answers. Each row is bound to the request version it was made at (one
 *   assignment per request version, so two racing handoffs cannot both stand), records who
 *   assigned it, from whom, why, and whether it was the assignee's own handoff or an owner's
 *   recovery. The database refuses a row for a request that is not waiting on that very question
 *   (its latest decision into `needs_clarification`). Assignee, assigner and previous assignee
 *   are memberships of the same tenant. Rows are never updated or deleted.
 * - `capability_question` joins the push kinds a subscription may ask for (up to 11). No existing
 *   subscription gains it. Its deliveries are about a capability request; the episode names the
 *   question and its assignment (`question:<decision>:<assignment>` or `…:requester`), so a
 *   handoff is a new episode for the new assignee.
 *
 * `capability_decisions` gains UNIQUE (tenant_id, request_id, id) as the composite FK target;
 * existing rows already satisfy it, and the push checks only widen.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- The FKs below are created on an empty table, but their target constraint and the referenced
-- tables are FORCE RLS; relaxed for the owner inside this migration's transaction only (0105).
ALTER TABLE capability_decisions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE capability_requests NO FORCE ROW LEVEL SECURITY;
ALTER TABLE capability_decisions
  ADD CONSTRAINT capability_decisions_tenant_request_id_key UNIQUE (tenant_id, request_id, id);

CREATE TABLE capability_question_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  request_id uuid NOT NULL,
  decision_id uuid NOT NULL,
  request_version integer NOT NULL CHECK (request_version > 0),
  assignee_id uuid NOT NULL,
  previous_assignee_id uuid NOT NULL,
  assigned_by uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('handoff','recovery')),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, request_id, request_version),
  CHECK (assignee_id <> previous_assignee_id),
  CHECK (kind = 'recovery' OR assigned_by = previous_assignee_id),
  FOREIGN KEY (tenant_id, company_id, request_id) REFERENCES capability_requests (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, request_id, decision_id) REFERENCES capability_decisions (tenant_id, request_id, id),
  FOREIGN KEY (tenant_id, assignee_id) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, previous_assignee_id) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, assigned_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX capability_question_assignments_latest
  ON capability_question_assignments (tenant_id, decision_id, created_at DESC, id DESC);
ALTER TABLE capability_decisions FORCE ROW LEVEL SECURITY;
ALTER TABLE capability_requests FORCE ROW LEVEL SECURITY;

-- Only the open question of a request waiting on it can be assigned, at the request's version.
CREATE FUNCTION capability_question_assignment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r record; latest uuid;
BEGIN
  SELECT state, version INTO r FROM capability_requests
   WHERE tenant_id = NEW.tenant_id AND id = NEW.request_id;
  SELECT id INTO latest FROM capability_decisions
   WHERE tenant_id = NEW.tenant_id AND request_id = NEW.request_id AND to_state = 'needs_clarification'
   ORDER BY created_at DESC, id DESC LIMIT 1;
  IF r.state IS DISTINCT FROM 'needs_clarification' OR latest IS DISTINCT FROM NEW.decision_id
     OR r.version IS DISTINCT FROM NEW.request_version THEN
    RAISE EXCEPTION 'only the open question of a request waiting on it can be assigned'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION capability_question_assignment_guard() FROM PUBLIC;
CREATE TRIGGER capability_question_assignments_guard BEFORE INSERT ON capability_question_assignments
  FOR EACH ROW EXECUTE FUNCTION capability_question_assignment_guard();
CREATE TRIGGER capability_question_assignments_immutable BEFORE UPDATE OR DELETE ON capability_question_assignments
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE capability_question_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE capability_question_assignments FORCE ROW LEVEL SECURITY;
REVOKE ALL ON capability_question_assignments FROM PUBLIC, app_runtime, aicos_worker;
CREATE POLICY capability_question_assignments_read ON capability_question_assignments FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
-- Written by the assigner as themselves (the API decides whether they may).
CREATE POLICY capability_question_assignments_write ON capability_question_assignments FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND assigned_by = auth.current_user_id());
GRANT SELECT ON capability_question_assignments TO app_runtime;
GRANT INSERT (tenant_id, company_id, request_id, decision_id, request_version, assignee_id,
              previous_assignee_id, assigned_by, kind, reason)
  ON capability_question_assignments TO app_runtime;

-- ------------------------------------------------------------------ push: capability_question
ALTER TABLE push_subscriptions DROP CONSTRAINT push_subscriptions_kinds_check;
ALTER TABLE push_subscriptions ADD CONSTRAINT push_subscriptions_kinds_check CHECK (
  cardinality(kinds) BETWEEN 1 AND 11
  AND kinds <@ ARRAY['approval','task_review','failed_run','blocked_task','verification_due',
                     'staging_invalidated','migration_ready','plan_ready','plan_failed',
                     'rework_requested','capability_question']::text[]);
ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_kind_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_kind_check CHECK (
  kind IN ('approval','task_review','failed_run','blocked_task','verification_due',
           'staging_invalidated','migration_ready','plan_ready','plan_failed',
           'rework_requested','capability_question'));
ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_record_kind_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_record_kind_check CHECK (
  (kind IN ('verification_due','staging_invalidated')) = (record_type = 'deployment')
  AND (kind = 'migration_ready') = (record_type = 'consumer_migration')
  AND (kind IN ('plan_ready','plan_failed')) = (record_type = 'plan_draft')
  AND (kind <> 'rework_requested' OR record_type = 'task')
  AND (kind <> 'rework_requested' OR episode ~ '^rework:[0-9a-f-]{36}$')
  AND (kind <> 'capability_question' OR record_type = 'capability_request')
  AND (kind <> 'capability_question'
       OR episode ~ '^question:[0-9a-f-]{36}:([0-9a-f-]{36}|requester)$'));
`.execute(db);
}
