import { sql, type Kysely } from 'kysely';

/**
 * Plans generated against agreed requirements, and failed plans in the work queue (ADR-0103).
 *
 * Requirements:
 * - plan_draft_requirements: the agreed requirements a person selected for a draft, snapshotted
 *   at creation (id, version, key, statement) while the draft is still `draft`. Only agreed
 *   requirements of the draft's own project, matching the requirement's current row. Immutable.
 *   The planning run reads its own draft's snapshot (prompt data, never instructions).
 * - plan_draft_tasks.requirement_ids: the proposed mapping of a task to requirements; every id
 *   must be one of its draft's snapshot (trigger), without duplicates. People correct it while
 *   the draft is ready, as any other proposed-task field. Existing rows map to nothing.
 *
 * Failed plans:
 * - plan_drafts.retry_of: "Generate again" creates a new draft naming the failed one it replaces;
 *   at most one replacement per failed draft (unique), for the same objective and project.
 * - The planning worker announces its own draft failing (`PlanDraftFailed`, in the generation
 *   transaction), as the API already does for dispatch and reconciliation failures.
 * - `plan_failed` becomes an opt-in push kind (no existing subscription gains it; up to 9 kinds),
 *   whose delivery names its plan draft.
 * - A failed plan can be dismissed from one's own queue (at its current version), as a ready one.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- ------------------------------------------------------------------ requirement snapshot
CREATE TABLE plan_draft_requirements (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  draft_id uuid NOT NULL,
  requirement_id uuid NOT NULL,
  position integer NOT NULL CHECK (position BETWEEN 0 AND 49),
  requirement_version integer NOT NULL CHECK (requirement_version > 0),
  key text NOT NULL CHECK (key ~ '^REQ-[1-9][0-9]*$'),
  statement text NOT NULL CHECK (length(statement) BETWEEN 1 AND 2000),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, draft_id, requirement_id),
  UNIQUE (tenant_id, draft_id, position),
  UNIQUE (tenant_id, draft_id, key),
  FOREIGN KEY (tenant_id, company_id, draft_id) REFERENCES plan_drafts (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, requirement_id)
    REFERENCES requirements (tenant_id, company_id, id)
);

CREATE FUNCTION plan_draft_requirement_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d record; r record;
BEGIN
  SELECT status, project_id INTO d FROM plan_drafts
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.draft_id;
  IF d.status IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'requirements are selected only when a plan draft is created'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT project_id, status, version, key, statement INTO r FROM requirements
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.requirement_id;
  IF r.project_id IS DISTINCT FROM d.project_id OR r.status IS DISTINCT FROM 'agreed'
     OR (r.version, r.key, r.statement) IS DISTINCT FROM
        (NEW.requirement_version, NEW.key, NEW.statement) THEN
    RAISE EXCEPTION 'a plan draft snapshots agreed requirements of its own project as they are'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.created_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER plan_draft_requirements_guard BEFORE INSERT ON plan_draft_requirements
  FOR EACH ROW EXECUTE FUNCTION plan_draft_requirement_guard();
CREATE TRIGGER plan_draft_requirements_immutable BEFORE UPDATE OR DELETE ON plan_draft_requirements
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE plan_draft_requirements ENABLE ROW LEVEL SECURITY;
ALTER TABLE plan_draft_requirements FORCE ROW LEVEL SECURITY;
CREATE POLICY plan_draft_requirements_read ON plan_draft_requirements FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY plan_draft_requirements_insert ON plan_draft_requirements FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member'));
-- The planning run reads its own draft's snapshot only.
CREATE POLICY plan_draft_requirements_worker_read ON plan_draft_requirements FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND EXISTS (SELECT 1 FROM plan_drafts d
                      WHERE d.tenant_id = plan_draft_requirements.tenant_id
                        AND d.id = plan_draft_requirements.draft_id
                        AND d.planning_run_id = auth.current_run_id()));
REVOKE ALL ON plan_draft_requirements FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT ON plan_draft_requirements TO app_runtime;
GRANT SELECT ON plan_draft_requirements TO aicos_worker;

-- ------------------------------------------------------------------ proposed mapping
ALTER TABLE plan_draft_tasks
  ADD COLUMN requirement_ids uuid[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(requirement_ids) <= 50);

CREATE FUNCTION plan_draft_task_requirements_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF cardinality(NEW.requirement_ids) <> (SELECT count(DISTINCT x) FROM unnest(NEW.requirement_ids) x) THEN
    RAISE EXCEPTION 'a proposed task names each requirement once' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(NEW.requirement_ids) x
              WHERE NOT EXISTS (SELECT 1 FROM plan_draft_requirements r
                                 WHERE r.tenant_id = NEW.tenant_id AND r.draft_id = NEW.draft_id
                                   AND r.requirement_id = x)) THEN
    RAISE EXCEPTION 'a proposed task maps only to requirements selected for its draft'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER plan_draft_tasks_requirements BEFORE INSERT OR UPDATE OF requirement_ids
  ON plan_draft_tasks FOR EACH ROW EXECUTE FUNCTION plan_draft_task_requirements_guard();
GRANT UPDATE (requirement_ids) ON plan_draft_tasks TO app_runtime;

-- ------------------------------------------------------------------ replacement of a failed draft
ALTER TABLE plan_drafts ADD COLUMN retry_of uuid;
-- NOT VALID: the column is new (all NULL), so there is nothing to validate; new rows ARE checked.
-- A validating scan would run under FORCE RLS, which the migrator refuses (as 0005).
ALTER TABLE plan_drafts ADD CONSTRAINT plan_drafts_retry_of_fk
  FOREIGN KEY (tenant_id, company_id, retry_of) REFERENCES plan_drafts (tenant_id, company_id, id)
  NOT VALID;
ALTER TABLE plan_drafts ADD CONSTRAINT plan_drafts_retry_of_key UNIQUE (tenant_id, retry_of);

CREATE FUNCTION plan_draft_retry_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.retry_of IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM plan_drafts p
        WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id AND p.id = NEW.retry_of
          AND p.status = 'failed' AND p.objective_id = NEW.objective_id
          AND p.project_id = NEW.project_id) THEN
    RAISE EXCEPTION 'only a failed plan draft is generated again, for its objective and project'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER plan_drafts_retry BEFORE INSERT ON plan_drafts
  FOR EACH ROW EXECUTE FUNCTION plan_draft_retry_guard();

-- ------------------------------------------------------------------ failure announcement
-- The planning worker announces its own draft failing, in the generation transaction.
CREATE POLICY outbox_events_worker_plan_failed ON outbox_events FOR INSERT TO aicos_worker
  WITH CHECK (
    tenant_id = auth.current_tenant_id()
    AND event_type = 'PlanDraftFailed' AND aggregate_type = 'plan_draft'
    AND EXISTS (SELECT 1 FROM plan_drafts d
                 WHERE d.tenant_id = auth.current_tenant_id() AND d.id = aggregate_id
                   AND d.planning_run_id = auth.current_run_id() AND d.status = 'failed'));

-- ------------------------------------------------------------------ plan_failed push
ALTER TABLE push_subscriptions DROP CONSTRAINT push_subscriptions_kinds_check;
ALTER TABLE push_subscriptions ADD CONSTRAINT push_subscriptions_kinds_check CHECK (
  cardinality(kinds) BETWEEN 1 AND 9
  AND kinds <@ ARRAY['approval','task_review','failed_run','blocked_task','verification_due',
                     'staging_invalidated','migration_ready','plan_ready','plan_failed']::text[]);
ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_kind_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_kind_check CHECK (
  kind IN ('approval','task_review','failed_run','blocked_task','verification_due',
           'staging_invalidated','migration_ready','plan_ready','plan_failed'));
ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_record_kind_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_record_kind_check CHECK (
  (kind IN ('verification_due','staging_invalidated')) = (record_type = 'deployment')
  AND (kind = 'migration_ready') = (record_type = 'consumer_migration')
  AND (kind IN ('plan_ready','plan_failed')) = (record_type = 'plan_draft'));

-- ------------------------------------------------------------------ dismissing a failed plan
CREATE OR REPLACE FUNCTION plan_draft_queue_dismissal_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM plan_drafts d
                  WHERE d.tenant_id = NEW.tenant_id AND d.company_id = NEW.company_id
                    AND d.id = NEW.draft_id AND d.version = NEW.draft_version
                    AND d.status IN ('ready','failed')) THEN
    RAISE EXCEPTION 'a plan can be dismissed from the queue only at its current version while ready or failed'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.dismissed_at := now();
  RETURN NEW;
END $$;
`.execute(db);
}
