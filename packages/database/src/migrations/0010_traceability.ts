import { sql, type Kysely } from 'kysely';

/**
 * Requirements traceability and the member directory (PRD WORK-001, WORK-004; SAD §7, §9.1).
 *
 * - requirements: versioned statements per project, keyed REQ-n. The key is assigned here, under
 *   a per-project advisory lock, so two concurrent creates can never take the same number.
 *   draft → agreed → superseded (draft → superseded too); an agreed statement is frozen (it is
 *   superseded by a new requirement instead) and a superseded requirement is closed.
 * - requirement_links: a requirement points at the work and records that realize or prove it
 *   (task, design brief, pull request, evidence, interface version). The subject must exist in
 *   the requirement's tenant and company, checked by a trigger since the target table varies.
 * - auth.tenant_members(): display names of the current tenant's members, for people pickers.
 *   The runtime cannot read `users` (ADR-0020); this narrow SECURITY DEFINER function returns
 *   only the members of the caller's current tenant, and only to an active member of it.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- ------------------------------------------------------------------ requirements (WORK-004)
CREATE TABLE requirements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  seq integer NOT NULL CHECK (seq > 0),
  key text NOT NULL,
  statement text NOT NULL CHECK (length(statement) BETWEEN 1 AND 2000),
  rationale text NOT NULL DEFAULT '' CHECK (length(rationale) <= 5000),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','agreed','superseded')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT requirements_key_matches_seq CHECK (key = 'REQ-' || seq),
  UNIQUE (tenant_id, project_id, seq),
  UNIQUE (tenant_id, project_id, key),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE TRIGGER requirements_versioned BEFORE UPDATE ON requirements FOR EACH ROW EXECUTE FUNCTION versioned_row_guard();

-- REQ-n per project. The lock serializes creates in one project so max(seq)+1 is never shared.
CREATE FUNCTION requirement_assign_key() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('requirements:' || NEW.project_id::text, 0));
  SELECT coalesce(max(r.seq), 0) + 1 INTO NEW.seq FROM requirements r
   WHERE r.tenant_id = NEW.tenant_id AND r.project_id = NEW.project_id;
  NEW.key := 'REQ-' || NEW.seq;
  RETURN NEW;
END $$;
CREATE TRIGGER requirements_assign_key BEFORE INSERT ON requirements FOR EACH ROW EXECUTE FUNCTION requirement_assign_key();

CREATE FUNCTION requirement_status_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pair text := OLD.status || '>' || NEW.status;
BEGIN
  IF OLD.status = 'superseded' THEN
    RAISE EXCEPTION 'a superseded requirement is closed' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status <> OLD.status AND pair NOT IN ('draft>agreed','draft>superseded','agreed>superseded') THEN
    RAISE EXCEPTION 'illegal requirement transition %', pair USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'agreed' AND NEW.statement IS DISTINCT FROM OLD.statement THEN
    RAISE EXCEPTION 'an agreed requirement statement is frozen' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER requirements_status_guard BEFORE UPDATE ON requirements FOR EACH ROW EXECUTE FUNCTION requirement_status_guard();

CREATE TABLE requirement_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  requirement_id uuid NOT NULL,
  subject_type text NOT NULL CHECK (subject_type IN ('task','design_brief','pull_request','evidence','interface_version')),
  subject_id uuid NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, requirement_id, subject_type, subject_id),
  FOREIGN KEY (tenant_id, company_id, requirement_id) REFERENCES requirements (tenant_id, company_id, id)
);
CREATE INDEX requirement_links_subject_idx ON requirement_links (tenant_id, subject_type, subject_id);

-- The linked record must exist in the same tenant and company (polymorphic, so not an FK).
CREATE FUNCTION requirement_link_subject_exists() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ok boolean;
BEGIN
  ok := CASE NEW.subject_type
    WHEN 'task' THEN EXISTS (SELECT 1 FROM tasks x WHERE x.id = NEW.subject_id AND x.tenant_id = NEW.tenant_id AND x.company_id = NEW.company_id)
    WHEN 'design_brief' THEN EXISTS (SELECT 1 FROM design_briefs x WHERE x.id = NEW.subject_id AND x.tenant_id = NEW.tenant_id AND x.company_id = NEW.company_id)
    WHEN 'pull_request' THEN EXISTS (SELECT 1 FROM pull_requests x WHERE x.id = NEW.subject_id AND x.tenant_id = NEW.tenant_id AND x.company_id = NEW.company_id)
    WHEN 'evidence' THEN EXISTS (SELECT 1 FROM evidence_records x WHERE x.id = NEW.subject_id AND x.tenant_id = NEW.tenant_id AND x.company_id = NEW.company_id)
    WHEN 'interface_version' THEN EXISTS (SELECT 1 FROM interface_versions x WHERE x.id = NEW.subject_id AND x.tenant_id = NEW.tenant_id AND x.company_id = NEW.company_id)
    ELSE true -- an unknown type is refused by the subject_type CHECK
  END;
  IF NOT ok THEN
    RAISE EXCEPTION 'linked % % not found in this company', NEW.subject_type, NEW.subject_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER requirement_links_subject BEFORE INSERT ON requirement_links FOR EACH ROW EXECUTE FUNCTION requirement_link_subject_exists();

ALTER TABLE requirements ENABLE ROW LEVEL SECURITY;
ALTER TABLE requirements FORCE ROW LEVEL SECURITY;
ALTER TABLE requirement_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE requirement_links FORCE ROW LEVEL SECURITY;
CREATE POLICY requirements_runtime ON requirements FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY requirement_links_runtime ON requirement_links FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
REVOKE ALL ON requirements, requirement_links FROM PUBLIC, app_runtime;
GRANT SELECT, INSERT, UPDATE (statement, rationale, status) ON requirements TO app_runtime;
GRANT SELECT, INSERT, DELETE ON requirement_links TO app_runtime;

-- ------------------------------------------------------------------ member directory (ORG-001)
-- Flag-gated like the other definer paths (ADR-0025): the owner sees the current tenant's
-- memberships only while this function runs. RETURN QUERY materializes the rows before the flag
-- is cleared; an error aborts the transaction, which discards the setting with it.
CREATE POLICY memberships_directory ON memberships FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'directory' AND tenant_id = auth.current_tenant_id());

CREATE FUNCTION auth.tenant_members()
  RETURNS TABLE (user_id uuid, display_name text, role text, state text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- A tenant id without an active membership in it discloses nothing.
  IF NOT coalesce(auth.is_active_member(), false) THEN
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'directory', true);
  RETURN QUERY
    SELECT m.user_id, u.display_name, m.role, m.state
      FROM public.memberships m JOIN public.users u ON u.id = m.user_id
     WHERE m.tenant_id = auth.current_tenant_id()
     ORDER BY lower(u.display_name), m.user_id;
  PERFORM set_config('app.definer', '', true);
END $$;
REVOKE ALL ON FUNCTION auth.tenant_members() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.tenant_members() TO app_runtime;
`.execute(db);
}
