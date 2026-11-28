import { sql, type Kysely } from 'kysely';

/**
 * Proof that a consumer migrated before its old dependency retires (ADR-0077).
 *
 * - consumer_migration_completions: one immutable row per consumer migration that closed. It
 *   binds the consumer, the environment of the edge being retired, and either the replacement
 *   pin (an active, non-inferred edge of the same consumer and environment on an active sibling
 *   version) with passing `consumer_test` evidence, or — for a consumer that stopped using the
 *   interface — a `verification` evidence record and no other pin on the interface in that
 *   environment. The evidence is about the retired edge (subject `dependency_edge`).
 *   Checked on insert here, not only in the API.
 * - consumer_migrations gains the distinct `removed` outcome. `migrated` and `removed` are
 *   final, carry `migrated_at` (the time the old edge retired), and are reachable only with a
 *   completion of the same outcome. Exceptions (contract.retire_exception) are unchanged.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE consumer_migrations DROP CONSTRAINT consumer_migrations_status_check;
ALTER TABLE consumer_migrations ADD CONSTRAINT consumer_migrations_status_check
  CHECK (status IN ('pending','in_progress','migrated','removed','exception'));
DO $$
DECLARE c text;
BEGIN
  SELECT conname INTO c FROM pg_constraint
   WHERE conrelid = 'consumer_migrations'::regclass AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%migrated_at IS NOT NULL%';
  EXECUTE format('ALTER TABLE consumer_migrations DROP CONSTRAINT %I', c);
END $$;
ALTER TABLE consumer_migrations ADD CONSTRAINT consumer_migrations_closed_at_check
  CHECK ((status IN ('migrated','removed')) = (migrated_at IS NOT NULL));

CREATE TABLE consumer_migration_completions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  consumer_migration_id uuid NOT NULL,
  interface_version_id uuid NOT NULL,
  retired_edge_id uuid NOT NULL,
  consumer_application_id uuid NOT NULL,
  environment text NOT NULL CHECK (environment IN ('development','staging','production')),
  outcome text NOT NULL CHECK (outcome IN ('migrated','removed')),
  replacement_version_id uuid,
  replacement_edge_id uuid,
  evidence_id uuid NOT NULL,
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 2000),
  completed_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, consumer_migration_id),
  UNIQUE (tenant_id, evidence_id),
  CHECK ((outcome = 'migrated') = (replacement_version_id IS NOT NULL)),
  CHECK ((replacement_version_id IS NULL) = (replacement_edge_id IS NULL)),
  CHECK (replacement_version_id <> interface_version_id),
  FOREIGN KEY (tenant_id, company_id, consumer_migration_id) REFERENCES consumer_migrations (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, interface_version_id) REFERENCES interface_versions (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, retired_edge_id) REFERENCES dependency_edges (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, consumer_application_id) REFERENCES applications (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, replacement_version_id) REFERENCES interface_versions (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, replacement_edge_id) REFERENCES dependency_edges (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, evidence_id) REFERENCES evidence_records (tenant_id, company_id, id)
);
CREATE INDEX consumer_migration_completions_version_idx
  ON consumer_migration_completions (tenant_id, interface_version_id);

-- A completion matches its migration, the retired edge's environment, the cited evidence and
-- (for migrated) a live pin on an active sibling version; (for removed) no other pin remains.
CREATE FUNCTION consumer_migration_completion_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE m record; e record; ev record; old_iface uuid; r record; re record;
BEGIN
  SELECT * INTO m FROM consumer_migrations WHERE id = NEW.consumer_migration_id AND tenant_id = NEW.tenant_id;
  IF NOT FOUND OR m.interface_version_id <> NEW.interface_version_id OR m.edge_id <> NEW.retired_edge_id
     OR m.consumer_application_id <> NEW.consumer_application_id OR m.status NOT IN ('pending','in_progress') THEN
    RAISE EXCEPTION 'a completion names an open consumer migration exactly' USING ERRCODE = 'check_violation';
  END IF;
  SELECT environment INTO e FROM dependency_edges WHERE id = NEW.retired_edge_id AND tenant_id = NEW.tenant_id;
  IF e.environment IS DISTINCT FROM NEW.environment THEN
    RAISE EXCEPTION 'a completion is for the retired edge''s environment' USING ERRCODE = 'check_violation';
  END IF;
  SELECT subject_type, subject_id, evidence_type INTO ev FROM evidence_records
   WHERE id = NEW.evidence_id AND tenant_id = NEW.tenant_id;
  IF ev.subject_type IS DISTINCT FROM 'dependency_edge' OR ev.subject_id IS DISTINCT FROM NEW.retired_edge_id
     OR ev.evidence_type IS DISTINCT FROM (CASE NEW.outcome WHEN 'migrated' THEN 'consumer_test' ELSE 'verification' END) THEN
    RAISE EXCEPTION 'a completion cites evidence about the retired edge' USING ERRCODE = 'check_violation';
  END IF;
  SELECT interface_id INTO old_iface FROM interface_versions WHERE id = NEW.interface_version_id AND tenant_id = NEW.tenant_id;
  IF NEW.outcome = 'migrated' THEN
    SELECT interface_id, lifecycle INTO r FROM interface_versions
     WHERE id = NEW.replacement_version_id AND tenant_id = NEW.tenant_id;
    SELECT * INTO re FROM dependency_edges WHERE id = NEW.replacement_edge_id AND tenant_id = NEW.tenant_id;
    IF r.interface_id IS DISTINCT FROM old_iface OR r.lifecycle IS DISTINCT FROM 'active'
       OR re.interface_version_id IS DISTINCT FROM NEW.replacement_version_id
       OR re.consumer_application_id IS DISTINCT FROM NEW.consumer_application_id
       OR re.environment IS DISTINCT FROM NEW.environment
       OR re.retired_at IS NOT NULL OR re.provenance = 'inferred_candidate' THEN
      RAISE EXCEPTION 'a migration completes onto a live pin on an active sibling version' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF EXISTS (
    SELECT 1 FROM dependency_edges d JOIN interface_versions v ON v.id = d.interface_version_id
     WHERE d.tenant_id = NEW.tenant_id AND d.consumer_application_id = NEW.consumer_application_id
       AND d.environment = NEW.environment AND v.interface_id = old_iface
       AND d.id <> NEW.retired_edge_id AND d.retired_at IS NULL AND d.provenance <> 'inferred_candidate') THEN
    RAISE EXCEPTION 'a consumer that still pins the interface did not stop using it' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER consumer_migration_completions_guard BEFORE INSERT ON consumer_migration_completions
  FOR EACH ROW EXECUTE FUNCTION consumer_migration_completion_guard();
CREATE TRIGGER consumer_migration_completions_immutable BEFORE UPDATE OR DELETE ON consumer_migration_completions
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- pending → in_progress → migrated | removed; pending|in_progress → exception. migrated and
-- removed need a completion of that outcome; all three are final.
CREATE OR REPLACE FUNCTION consumer_migration_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pair text := OLD.status || '>' || NEW.status;
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.interface_version_id, NEW.edge_id, NEW.consumer_application_id,
      NEW.owning_project_id, NEW.migration_task_id, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.interface_version_id, OLD.edge_id,
      OLD.consumer_application_id, OLD.owning_project_id, OLD.migration_task_id, OLD.created_at) THEN
    RAISE EXCEPTION 'a consumer migration keeps its version, edge and task' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status <> OLD.status AND pair NOT IN ('pending>in_progress','pending>migrated','in_progress>migrated',
                                               'pending>removed','in_progress>removed',
                                               'pending>exception','in_progress>exception') THEN
    RAISE EXCEPTION 'illegal consumer migration transition %', pair USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status <> OLD.status AND NEW.status IN ('migrated','removed') AND NOT EXISTS (
       SELECT 1 FROM consumer_migration_completions c
        WHERE c.tenant_id = NEW.tenant_id AND c.consumer_migration_id = NEW.id AND c.outcome = NEW.status) THEN
    RAISE EXCEPTION 'a consumer migration closes as % only with a recorded completion', NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END $$;

ALTER TABLE consumer_migration_completions ENABLE ROW LEVEL SECURITY;
ALTER TABLE consumer_migration_completions FORCE ROW LEVEL SECURITY;
CREATE POLICY consumer_migration_completions_runtime ON consumer_migration_completions FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
REVOKE ALL ON consumer_migration_completions FROM PUBLIC, app_runtime;
GRANT SELECT, INSERT ON consumer_migration_completions TO app_runtime;
`.execute(db);
}
