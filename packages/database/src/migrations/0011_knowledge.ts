import { sql, type Kysely } from 'kysely';

/**
 * Knowledge store with provenance, freshness and kinds (PRD KNW-001, KNW-002, KNW-003, KNW-008,
 * KNW-009; SAD §4 Knowledge, §15). ADR-0031.
 *
 * - knowledge_items: one row per version of a knowledge item. Content is immutable; an edit
 *   inserts a new row and marks the old one superseded (superseded_by → new row).
 * - Authority rules are CHECK constraints: a fact cites a source URI or an authoritative source
 *   type; a decision is recorded by a person; an agent may record only summaries and inferences.
 * - status: current ⇄ stale → invalidated | superseded (both terminal).
 * - Full-text search over a generated, weighted tsvector (title A, body B) with a GIN index.
 * - Visibility: restricted items are readable only by owners and admins (row policy). The
 *   run-bound worker reads its run's company and never restricted items.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE TABLE knowledge_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  scope_type text NOT NULL CHECK (scope_type IN ('company','project','agent','application')),
  scope_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('fact','decision','summary','inference')),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  body text NOT NULL CHECK (length(body) >= 1 AND octet_length(body) <= 51200),
  source_type text NOT NULL CHECK (source_type IN ('human','document','repository','api_spec','run_output','task_completion')),
  source_uri text CHECK (length(source_uri) BETWEEN 1 AND 2000),
  source_revision text CHECK (length(source_revision) BETWEEN 1 AND 200),
  captured_at timestamptz NOT NULL DEFAULT now(),
  valid_until timestamptz,
  classification text NOT NULL DEFAULT 'internal' CHECK (classification IN ('public','internal','confidential','restricted')),
  status text NOT NULL DEFAULT 'current' CHECK (status IN ('current','stale','invalidated','superseded')),
  superseded_by uuid,
  invalidation_reason text CHECK (length(invalidation_reason) BETWEEN 1 AND 1000),
  invalidated_by uuid,
  invalidated_at timestamptz,
  author_type text NOT NULL CHECK (author_type IN ('human','agent','service')),
  author_id uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  search tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', title), 'A') || setweight(to_tsvector('english', body), 'B')
  ) STORED,
  -- Authority rules (KNW-008), mirrored by knowledgeAuthorityViolation() in @aicos/domain.
  CONSTRAINT knowledge_fact_has_source CHECK (
    kind <> 'fact' OR source_uri IS NOT NULL OR source_type IN ('document','repository','api_spec')),
  CONSTRAINT knowledge_decision_by_human CHECK (kind <> 'decision' OR author_type = 'human'),
  CONSTRAINT knowledge_agent_kinds CHECK (author_type <> 'agent' OR kind IN ('summary','inference')),
  CONSTRAINT knowledge_company_scope CHECK (scope_type <> 'company' OR scope_id = company_id),
  CONSTRAINT knowledge_validity_after_capture CHECK (valid_until IS NULL OR valid_until > captured_at),
  CONSTRAINT knowledge_superseded_link CHECK ((status = 'superseded') = (superseded_by IS NOT NULL)),
  CONSTRAINT knowledge_not_own_successor CHECK (superseded_by IS NULL OR superseded_by <> id),
  CONSTRAINT knowledge_invalidation CHECK (
    (status = 'invalidated') = (invalidation_reason IS NOT NULL AND invalidated_at IS NOT NULL AND invalidated_by IS NOT NULL)),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, superseded_by) REFERENCES knowledge_items (tenant_id, company_id, id)
);
CREATE INDEX knowledge_items_search_idx ON knowledge_items USING gin (search);
CREATE INDEX knowledge_items_company_idx ON knowledge_items (tenant_id, company_id, status, captured_at DESC);
CREATE INDEX knowledge_items_scope_idx ON knowledge_items (tenant_id, scope_type, scope_id);
CREATE TRIGGER knowledge_items_versioned BEFORE UPDATE ON knowledge_items FOR EACH ROW EXECUTE FUNCTION versioned_row_guard();

-- The scope must be a record of the item's tenant and company (polymorphic, so not an FK).
CREATE FUNCTION knowledge_scope_exists() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ok boolean;
BEGIN
  ok := CASE NEW.scope_type
    WHEN 'company' THEN NEW.scope_id = NEW.company_id
    WHEN 'project' THEN EXISTS (SELECT 1 FROM projects x WHERE x.id = NEW.scope_id AND x.tenant_id = NEW.tenant_id AND x.company_id = NEW.company_id)
    WHEN 'agent' THEN EXISTS (SELECT 1 FROM agents x WHERE x.id = NEW.scope_id AND x.tenant_id = NEW.tenant_id AND x.company_id = NEW.company_id)
    WHEN 'application' THEN EXISTS (SELECT 1 FROM applications x WHERE x.id = NEW.scope_id AND x.tenant_id = NEW.tenant_id AND x.company_id = NEW.company_id)
    ELSE true -- an unknown type is refused by the scope_type CHECK
  END;
  IF NOT ok THEN
    RAISE EXCEPTION 'knowledge scope % % not found in this company', NEW.scope_type, NEW.scope_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER knowledge_items_scope BEFORE INSERT ON knowledge_items FOR EACH ROW EXECUTE FUNCTION knowledge_scope_exists();

-- Content is immutable (an edit is a new row); only the lifecycle moves, and never out of a
-- terminal state.
CREATE FUNCTION knowledge_lifecycle_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pair text := OLD.status || '>' || NEW.status;
BEGIN
  IF OLD.status IN ('invalidated','superseded') THEN
    RAISE EXCEPTION 'a % knowledge item is closed', OLD.status USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.company_id, NEW.scope_type, NEW.scope_id, NEW.kind, NEW.title, NEW.body, NEW.source_type,
      NEW.source_uri, NEW.source_revision, NEW.captured_at, NEW.valid_until, NEW.classification,
      NEW.author_type, NEW.author_id)
     IS DISTINCT FROM
     (OLD.company_id, OLD.scope_type, OLD.scope_id, OLD.kind, OLD.title, OLD.body, OLD.source_type,
      OLD.source_uri, OLD.source_revision, OLD.captured_at, OLD.valid_until, OLD.classification,
      OLD.author_type, OLD.author_id) THEN
    RAISE EXCEPTION 'knowledge content is immutable; supersede the item instead' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status <> OLD.status AND pair NOT IN ('current>stale','stale>current','current>invalidated',
      'stale>invalidated','current>superseded','stale>superseded') THEN
    RAISE EXCEPTION 'illegal knowledge transition %', pair USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER knowledge_items_lifecycle BEFORE UPDATE ON knowledge_items FOR EACH ROW EXECUTE FUNCTION knowledge_lifecycle_guard();

ALTER TABLE knowledge_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge_items FORCE ROW LEVEL SECURITY;
-- Restricted items: owners and admins only, enforced here as well as in the API.
CREATE POLICY knowledge_items_runtime ON knowledge_items FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (classification <> 'restricted'
              OR (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (classification <> 'restricted'
                   OR (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')));
-- Agents: read-only, the run's company only, never restricted (knowledge_search tool).
CREATE POLICY knowledge_items_worker ON knowledge_items FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND company_id = (SELECT r.company_id FROM agent_runs r WHERE r.id = auth.current_run_id())
         AND classification <> 'restricted');
REVOKE ALL ON knowledge_items FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT, UPDATE (status, superseded_by, invalidation_reason, invalidated_by, invalidated_at)
  ON knowledge_items TO app_runtime;
GRANT SELECT ON knowledge_items TO aicos_worker;
`.execute(db);
}
