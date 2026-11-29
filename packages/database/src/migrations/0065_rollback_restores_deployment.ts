import { sql, type Kysely } from 'kysely';

/**
 * Every rollback is pinned to the exact earlier deployment it restores (ADR-0078, amends
 * ADR-0076 and ADR-0038).
 *
 * - deployments.restores_deployment_id: the historical deployment a rollback returns to, kept
 *   apart from rolls_back_deployment_id (the live deployment it replaces). Composite FK, so it is
 *   always a deployment of the same tenant and company.
 * - Guard: a rollback inserted from now on names the deployment it restores. That deployment is
 *   of the same application and environment, went live (succeeded, or later rolled back) no later
 *   than the deployment being replaced, is not that deployment, and the rollback carries exactly
 *   its revision, artifact digest, build, artifact and repository. The choice changes only while
 *   the rollback is requested (reselection, re-checked); from approval on it is immutable, as the
 *   artifact already is. A rollback without one (requested before this migration and not
 *   resolvable to one exact deployment) cannot be promoted, nor re-pointed at an artifact, until
 *   someone chooses the deployment it restores.
 * - Backfill: an existing rollback whose build and artifact match exactly one earlier deployment
 *   in that environment is bound to the most recent such deployment.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE deployments ADD COLUMN restores_deployment_id uuid;
-- The backfill reads and writes every tenant's rows as the owner, which FORCE RLS would hide;
-- relaxed for the owner inside this migration's transaction only (as in 0016/0044/0064). The
-- ordinary guard is paused for the same reason: the backfill only records what each finished
-- rollback already was, without bumping versions.
ALTER TABLE deployments NO FORCE ROW LEVEL SECURITY;
ALTER TABLE deployments DISABLE TRIGGER deployments_guard;
UPDATE deployments d SET restores_deployment_id = (
  SELECT e.id FROM deployments e
    JOIN deployments p ON p.tenant_id = d.tenant_id AND p.id = d.rolls_back_deployment_id
   WHERE e.tenant_id = d.tenant_id AND e.company_id = d.company_id
     AND e.application_id = d.application_id AND e.environment = d.environment
     AND e.id <> d.id AND e.id <> p.id
     AND e.status IN ('succeeded','rolled_back') AND e.finished_at <= p.finished_at
     AND e.revision = d.revision AND e.artifact_digest = d.artifact_digest
     AND e.build_id = d.build_id AND e.artifact_id = d.artifact_id
     AND e.repository_id = d.repository_id
   ORDER BY e.finished_at DESC, e.id DESC LIMIT 1)
 WHERE d.rolls_back_deployment_id IS NOT NULL;
ALTER TABLE deployments ENABLE TRIGGER deployments_guard;
ALTER TABLE deployments
  ADD CONSTRAINT deployments_restores_fk FOREIGN KEY (tenant_id, company_id, restores_deployment_id)
    REFERENCES deployments (tenant_id, company_id, id),
  ADD CONSTRAINT deployments_restores_is_rollback
    CHECK (restores_deployment_id IS NULL OR rolls_back_deployment_id IS NOT NULL),
  ADD CONSTRAINT deployments_restores_other
    CHECK (restores_deployment_id IS NULL
           OR (restores_deployment_id <> id AND restores_deployment_id <> rolls_back_deployment_id));
ALTER TABLE deployments FORCE ROW LEVEL SECURITY;
CREATE INDEX deployments_restores_idx ON deployments (tenant_id, restores_deployment_id)
  WHERE restores_deployment_id IS NOT NULL;

CREATE FUNCTION deployment_restore_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_restored record;
  v_prior record;
  v_artifact_changed boolean := false;
  v_restore_changed boolean := false;
BEGIN
  IF NEW.rolls_back_deployment_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    v_artifact_changed :=
      (NEW.revision, NEW.artifact_digest, NEW.build_id, NEW.artifact_id, NEW.repository_id)
      IS DISTINCT FROM (OLD.revision, OLD.artifact_digest, OLD.build_id, OLD.artifact_id, OLD.repository_id);
    v_restore_changed := NEW.restores_deployment_id IS DISTINCT FROM OLD.restores_deployment_id;
    IF v_restore_changed AND NOT (OLD.status = 'requested' AND NEW.status = 'requested') THEN
      RAISE EXCEPTION 'the deployment a rollback restores is chosen only while it is requested'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.restores_deployment_id IS NULL THEN
    IF TG_OP = 'INSERT' OR v_artifact_changed THEN
      RAISE EXCEPTION 'a rollback names the earlier deployment it restores'
        USING ERRCODE = 'check_violation';
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.status = 'requested' AND NEW.status = 'approved' THEN
      RAISE EXCEPTION 'choose the earlier deployment this rollback restores before promoting it'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' OR v_artifact_changed OR v_restore_changed THEN
    SELECT * INTO v_prior FROM deployments p
     WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.rolls_back_deployment_id;
    SELECT * INTO v_restored FROM deployments e
     WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.restores_deployment_id;
    IF v_restored.id IS NULL OR v_prior.id IS NULL
       OR v_restored.application_id <> NEW.application_id
       OR v_restored.environment <> NEW.environment
       OR v_restored.status NOT IN ('succeeded','rolled_back')
       OR v_restored.finished_at IS NULL OR v_prior.finished_at IS NULL
       OR v_restored.finished_at > v_prior.finished_at
       OR (v_restored.revision, v_restored.artifact_digest, v_restored.build_id,
           v_restored.artifact_id, v_restored.repository_id)
          IS DISTINCT FROM (NEW.revision, NEW.artifact_digest, NEW.build_id, NEW.artifact_id,
           NEW.repository_id) THEN
      RAISE EXCEPTION 'a rollback restores exactly an earlier deployment of this application in this environment'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER deployments_restore_guard BEFORE INSERT OR UPDATE ON deployments
  FOR EACH ROW EXECUTE FUNCTION deployment_restore_guard();

GRANT UPDATE (restores_deployment_id) ON deployments TO app_runtime;
`.execute(db);
}
