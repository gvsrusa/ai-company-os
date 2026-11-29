import { sql, type Kysely } from 'kysely';

/**
 * How a requirement was superseded, and its successor (ADR-0111).
 *
 * - requirements.supersession / supersession_reason: `replaced` or `dropped`, with the reason the
 *   person gave, recorded together and only on a superseded requirement. Requirements superseded
 *   before this migration keep both null: how and why stays explicitly unspecified.
 * - requirements.replaces_id: on a successor, the requirement it replaces (same tenant, company
 *   and project; the composite key keeps the company, a trigger the project). Unique per
 *   predecessor, so a requirement has at most one successor, and never updatable (not granted).
 *   A successor starts as a draft: it needs its own agreement, links and evidence.
 * - At commit, a successor's predecessor is superseded as `replaced`, a `replaced` requirement
 *   has a successor, and a `dropped` one has none: no orphan either way.
 *
 * Only nullable columns are added; every existing row satisfies the new constraints.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- FORCE RLS would hide rows from the new foreign key's validation scan. Row security is relaxed
-- for the owner only inside this migration's transaction and restored below.
ALTER TABLE requirements NO FORCE ROW LEVEL SECURITY;

ALTER TABLE requirements
  ADD COLUMN supersession text CHECK (supersession IN ('replaced','dropped')),
  ADD COLUMN supersession_reason text CHECK (length(supersession_reason) BETWEEN 1 AND 2000),
  ADD COLUMN replaces_id uuid,
  ADD CONSTRAINT requirements_supersession_recorded CHECK (
    (supersession IS NULL) = (supersession_reason IS NULL)
    AND (supersession IS NULL OR status = 'superseded')),
  ADD CONSTRAINT requirements_not_own_successor CHECK (replaces_id IS DISTINCT FROM id),
  ADD CONSTRAINT requirements_one_successor UNIQUE (tenant_id, replaces_id),
  ADD CONSTRAINT requirements_replaces_fk FOREIGN KEY (tenant_id, company_id, replaces_id)
    REFERENCES requirements (tenant_id, company_id, id);

-- A successor replaces a requirement of its own project that is still open, and starts as a
-- draft with no supersession of its own.
CREATE FUNCTION requirement_successor_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.replaces_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM requirements p
                  WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id
                    AND p.id = NEW.replaces_id AND p.project_id = NEW.project_id
                    AND p.status <> 'superseded') THEN
    RAISE EXCEPTION 'a successor replaces an open requirement of its own project'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status <> 'draft' OR NEW.supersession IS NOT NULL THEN
    RAISE EXCEPTION 'a successor starts as a draft' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER requirements_successor_check BEFORE INSERT ON requirements
  FOR EACH ROW EXECUTE FUNCTION requirement_successor_check();

-- At commit: successor and predecessor agree, so neither is left half-recorded.
CREATE FUNCTION requirement_supersession_complete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.replaces_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM requirements p
        WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.replaces_id
          AND p.supersession = 'replaced') THEN
    RAISE EXCEPTION 'a successor''s predecessor is superseded as replaced'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.supersession = 'replaced' AND NOT EXISTS (
       SELECT 1 FROM requirements s WHERE s.tenant_id = NEW.tenant_id AND s.replaces_id = NEW.id) THEN
    RAISE EXCEPTION 'a replaced requirement has a successor' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.supersession = 'dropped' AND EXISTS (
       SELECT 1 FROM requirements s WHERE s.tenant_id = NEW.tenant_id AND s.replaces_id = NEW.id) THEN
    RAISE EXCEPTION 'a dropped requirement has no successor' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER requirements_supersession_complete
  AFTER INSERT OR UPDATE OF status, supersession ON requirements
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION requirement_supersession_complete();

GRANT UPDATE (supersession, supersession_reason) ON requirements TO app_runtime;

ALTER TABLE requirements FORCE ROW LEVEL SECURITY;
`.execute(db);
}
