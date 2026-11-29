import { sql, type Kysely } from 'kysely';

/**
 * Identifier search and ready plans in the work queue (ADR-0095).
 *
 * - builds_tenant_revision_idx / deployments_tenant_digest_idx: the tenant search resolves a
 *   pasted full commit SHA or artifact digest to every build and deployment that carries it,
 *   across applications. The existing indexes are per application (builds) or per revision
 *   (deployments); these make the tenant-wide exact lookups index scans.
 * - plan_draft_queue_dismissals: a person removes a ready plan from their own work queue for one
 *   version of the draft. Only that person's queue changes: the draft, its tasks and every other
 *   recipient's queue are untouched, and an edit (a new draft version) offers it again. Rows are
 *   immutable; a person reads and writes only their own. The database accepts a dismissal only
 *   for the draft's current version while it is ready.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE INDEX builds_tenant_revision_idx ON builds (tenant_id, revision);
CREATE INDEX deployments_tenant_digest_idx ON deployments (tenant_id, artifact_digest);

CREATE TABLE plan_draft_queue_dismissals (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  draft_id uuid NOT NULL,
  draft_version integer NOT NULL CHECK (draft_version > 0),
  user_id uuid NOT NULL,
  dismissed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, draft_id, user_id, draft_version),
  FOREIGN KEY (tenant_id, company_id, draft_id) REFERENCES plan_drafts (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id)
);

CREATE FUNCTION plan_draft_queue_dismissal_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM plan_drafts d
                  WHERE d.tenant_id = NEW.tenant_id AND d.company_id = NEW.company_id
                    AND d.id = NEW.draft_id AND d.version = NEW.draft_version
                    AND d.status = 'ready') THEN
    RAISE EXCEPTION 'a plan can be dismissed from the queue only at its current version while ready'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.dismissed_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER plan_draft_queue_dismissals_guard BEFORE INSERT ON plan_draft_queue_dismissals
  FOR EACH ROW EXECUTE FUNCTION plan_draft_queue_dismissal_guard();

ALTER TABLE plan_draft_queue_dismissals ENABLE ROW LEVEL SECURITY;
ALTER TABLE plan_draft_queue_dismissals FORCE ROW LEVEL SECURITY;
CREATE POLICY plan_draft_queue_dismissals_read ON plan_draft_queue_dismissals FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND user_id = auth.current_user_id());
CREATE POLICY plan_draft_queue_dismissals_insert ON plan_draft_queue_dismissals FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id());
REVOKE ALL ON plan_draft_queue_dismissals FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT ON plan_draft_queue_dismissals TO app_runtime;
`.execute(db);
}
