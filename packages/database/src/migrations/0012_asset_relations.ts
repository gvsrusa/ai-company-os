import { sql, type Kysely } from 'kysely';

/**
 * Asset relationships, automatic knowledge ingestion and invalidation (PRD KNW-004, KNW-005,
 * KNW-007, KNW-010, LIF-011). ADR-0032.
 *
 * - asset_relations: typed "from <relation> to" edges between catalog assets. Edges implied by
 *   catalog foreign keys (product contains application, application contains repository,
 *   application produces interface/data asset, application consumes interface) are written by
 *   the API at the same time as the catalog row, and backfilled here once. `derives_from`
 *   (data lineage) is declared explicitly. Endpoints are polymorphic, so a trigger checks that
 *   both exist in the relation's tenant and company.
 * - knowledge_items gains its origin (the accepted task or the published interface version) and
 *   knowledge_evidence links an item to the evidence records it summarizes.
 * - knowledge_ingest_failures: automatic ingestion never fails the operation that triggered it;
 *   a failure is recorded here instead and listed to members.
 * - change_proposals gains indirect_consumers (transitive consumers with their path).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- The owner is subject to FORCE RLS, which would hide rows from the backfill and from FK
-- validation. Relaxed for the owner inside this migration's transaction only, restored below.
ALTER TABLE products NO FORCE ROW LEVEL SECURITY;
ALTER TABLE applications NO FORCE ROW LEVEL SECURITY;
ALTER TABLE repositories NO FORCE ROW LEVEL SECURITY;
ALTER TABLE interfaces NO FORCE ROW LEVEL SECURITY;
ALTER TABLE interface_versions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE data_assets NO FORCE ROW LEVEL SECURITY;
ALTER TABLE dependency_edges NO FORCE ROW LEVEL SECURITY;
ALTER TABLE artifacts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE tasks NO FORCE ROW LEVEL SECURITY;
ALTER TABLE knowledge_items NO FORCE ROW LEVEL SECURITY;
ALTER TABLE audit_events NO FORCE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------ asset relations (KNW-004)
CREATE TABLE asset_relations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  from_type text NOT NULL CHECK (from_type IN ('product','application','repository','artifact','deployment','interface','data_asset')),
  from_id uuid NOT NULL,
  relation text NOT NULL CHECK (relation IN ('contains','built_from','produces','deployed_as','consumes','derives_from')),
  to_type text NOT NULL CHECK (to_type IN ('product','application','repository','artifact','deployment','interface','data_asset')),
  to_id uuid NOT NULL,
  -- catalog: implied by a catalog record; declared: stated by a person (lineage).
  origin text NOT NULL CHECK (origin IN ('catalog','declared')),
  evidence_id uuid,
  observed_at timestamptz NOT NULL DEFAULT now(),
  -- NULL only for relations backfilled from records whose creator was never recorded.
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, from_type, from_id, relation, to_type, to_id),
  CONSTRAINT asset_relation_not_self CHECK (from_type <> to_type OR from_id <> to_id),
  -- Shapes of the relations written so far; built_from and deployed_as arrive with build and
  -- deployment records (no deployment record exists yet, so the endpoint trigger refuses them).
  CONSTRAINT asset_relation_shape CHECK (
    (relation = 'contains' AND ((from_type = 'product' AND to_type = 'application')
                                OR (from_type = 'application' AND to_type = 'repository')))
    OR (relation IN ('produces','consumes') AND from_type = 'application' AND to_type IN ('interface','data_asset'))
    OR (relation = 'derives_from' AND from_type IN ('data_asset','interface','artifact')
                                  AND to_type IN ('data_asset','interface','artifact'))
    OR relation IN ('built_from','deployed_as')),
  CONSTRAINT asset_relation_declared_lineage CHECK ((origin = 'declared') = (relation = 'derives_from')),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, evidence_id) REFERENCES evidence_records (tenant_id, company_id, id)
);
CREATE INDEX asset_relations_from_idx ON asset_relations (tenant_id, from_type, from_id);
CREATE INDEX asset_relations_to_idx ON asset_relations (tenant_id, to_type, to_id);
CREATE INDEX asset_relations_company_idx ON asset_relations (tenant_id, company_id, relation);

-- Both endpoints must be records of the relation's tenant and company (polymorphic, so not FKs).
CREATE FUNCTION asset_exists(p_tenant uuid, p_company uuid, p_type text, p_id uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT CASE p_type
    WHEN 'product' THEN EXISTS (SELECT 1 FROM products x WHERE x.id = p_id AND x.tenant_id = p_tenant AND x.company_id = p_company)
    WHEN 'application' THEN EXISTS (SELECT 1 FROM applications x WHERE x.id = p_id AND x.tenant_id = p_tenant AND x.company_id = p_company)
    WHEN 'repository' THEN EXISTS (SELECT 1 FROM repositories x WHERE x.id = p_id AND x.tenant_id = p_tenant AND x.company_id = p_company)
    WHEN 'artifact' THEN EXISTS (SELECT 1 FROM artifacts x WHERE x.id = p_id AND x.tenant_id = p_tenant AND x.company_id = p_company)
    WHEN 'interface' THEN EXISTS (SELECT 1 FROM interfaces x WHERE x.id = p_id AND x.tenant_id = p_tenant AND x.company_id = p_company)
    WHEN 'data_asset' THEN EXISTS (SELECT 1 FROM data_assets x WHERE x.id = p_id AND x.tenant_id = p_tenant AND x.company_id = p_company)
    ELSE false -- deployment: no deployment records exist yet
  END
$$;
REVOKE ALL ON FUNCTION asset_exists(uuid, uuid, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION asset_exists(uuid, uuid, text, uuid) TO app_runtime;

CREATE FUNCTION asset_relation_endpoints() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT asset_exists(NEW.tenant_id, NEW.company_id, NEW.from_type, NEW.from_id) THEN
    RAISE EXCEPTION 'asset % % not found in this company', NEW.from_type, NEW.from_id USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NOT asset_exists(NEW.tenant_id, NEW.company_id, NEW.to_type, NEW.to_id) THEN
    RAISE EXCEPTION 'asset % % not found in this company', NEW.to_type, NEW.to_id USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER asset_relations_endpoints BEFORE INSERT ON asset_relations
  FOR EACH ROW EXECUTE FUNCTION asset_relation_endpoints();
CREATE TRIGGER asset_relations_immutable BEFORE UPDATE ON asset_relations
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- One-time backfill of the relations implied by existing catalog records (the API maintains
-- them from now on). created_by: the person who created the implying record, where the audit trail names one.
INSERT INTO asset_relations (tenant_id, company_id, from_type, from_id, relation, to_type, to_id, origin, observed_at, created_by)
SELECT a.tenant_id, a.company_id, 'product', a.product_id, 'contains', 'application', a.id, 'catalog', a.created_at,
       (SELECT e.actor_id FROM audit_events e WHERE e.tenant_id = a.tenant_id AND e.resource_type = 'application'
                 AND e.resource_id = a.id AND e.action = 'application.created' LIMIT 1)
FROM applications a;
INSERT INTO asset_relations (tenant_id, company_id, from_type, from_id, relation, to_type, to_id, origin, observed_at, created_by)
SELECT r.tenant_id, r.company_id, 'application', r.application_id, 'contains', 'repository', r.id, 'catalog', r.created_at, r.created_by
FROM repositories r;
INSERT INTO asset_relations (tenant_id, company_id, from_type, from_id, relation, to_type, to_id, origin, observed_at, created_by)
SELECT i.tenant_id, i.company_id, 'application', i.application_id, 'produces', 'interface', i.id, 'catalog', i.created_at,
       (SELECT e.actor_id FROM audit_events e WHERE e.tenant_id = i.tenant_id AND e.resource_type = 'interface'
                 AND e.resource_id = i.id AND e.action = 'interface.created' LIMIT 1)
FROM interfaces i;
INSERT INTO asset_relations (tenant_id, company_id, from_type, from_id, relation, to_type, to_id, origin, observed_at, created_by)
SELECT d.tenant_id, d.company_id, 'application', d.owning_application_id, 'produces', 'data_asset', d.id, 'catalog', d.created_at,
       (SELECT e.actor_id FROM audit_events e WHERE e.tenant_id = d.tenant_id AND e.resource_type = 'data_asset'
                 AND e.resource_id = d.id AND e.action = 'data_asset.created' LIMIT 1)
FROM data_assets d;
-- Consumption: active, non-candidate dependency edges on any version of an interface.
INSERT INTO asset_relations (tenant_id, company_id, from_type, from_id, relation, to_type, to_id, origin, evidence_id, observed_at, created_by)
SELECT DISTINCT ON (e.tenant_id, e.consumer_application_id, v.interface_id)
       e.tenant_id, e.company_id, 'application', e.consumer_application_id, 'consumes', 'interface', v.interface_id,
       'catalog', e.evidence_id, e.created_at, e.created_by
FROM dependency_edges e JOIN interface_versions v ON v.id = e.interface_version_id AND v.tenant_id = e.tenant_id
WHERE e.retired_at IS NULL AND e.provenance <> 'inferred_candidate' AND v.company_id = e.company_id
ORDER BY e.tenant_id, e.consumer_application_id, v.interface_id, e.created_at;

ALTER TABLE asset_relations ENABLE ROW LEVEL SECURITY;
ALTER TABLE asset_relations FORCE ROW LEVEL SECURITY;
CREATE POLICY asset_relations_runtime ON asset_relations FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
REVOKE ALL ON asset_relations FROM PUBLIC, app_runtime;
GRANT SELECT, INSERT ON asset_relations TO app_runtime;

-- ------------------------------------------------------------------ knowledge origin (KNW-005)
ALTER TABLE knowledge_items
  ADD COLUMN origin_task_id uuid,
  ADD COLUMN origin_interface_version_id uuid,
  ADD CONSTRAINT knowledge_single_origin CHECK (origin_task_id IS NULL OR origin_interface_version_id IS NULL),
  ADD CONSTRAINT knowledge_origin_task_fk FOREIGN KEY (tenant_id, company_id, origin_task_id)
    REFERENCES tasks (tenant_id, company_id, id),
  ADD CONSTRAINT knowledge_origin_version_fk FOREIGN KEY (tenant_id, company_id, origin_interface_version_id)
    REFERENCES interface_versions (tenant_id, company_id, id);
CREATE INDEX knowledge_items_origin_version_idx ON knowledge_items (tenant_id, origin_interface_version_id)
  WHERE origin_interface_version_id IS NOT NULL;
CREATE INDEX knowledge_items_source_idx ON knowledge_items (tenant_id, company_id, source_type, status);

-- The origin is content too: immutable like the rest of an item.
CREATE OR REPLACE FUNCTION knowledge_lifecycle_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pair text := OLD.status || '>' || NEW.status;
BEGIN
  IF OLD.status IN ('invalidated','superseded') THEN
    RAISE EXCEPTION 'a % knowledge item is closed', OLD.status USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.company_id, NEW.scope_type, NEW.scope_id, NEW.kind, NEW.title, NEW.body, NEW.source_type,
      NEW.source_uri, NEW.source_revision, NEW.captured_at, NEW.valid_until, NEW.classification,
      NEW.author_type, NEW.author_id, NEW.origin_task_id, NEW.origin_interface_version_id)
     IS DISTINCT FROM
     (OLD.company_id, OLD.scope_type, OLD.scope_id, OLD.kind, OLD.title, OLD.body, OLD.source_type,
      OLD.source_uri, OLD.source_revision, OLD.captured_at, OLD.valid_until, OLD.classification,
      OLD.author_type, OLD.author_id, OLD.origin_task_id, OLD.origin_interface_version_id) THEN
    RAISE EXCEPTION 'knowledge content is immutable; supersede the item instead' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status <> OLD.status AND pair NOT IN ('current>stale','stale>current','current>invalidated',
      'stale>invalidated','current>superseded','stale>superseded') THEN
    RAISE EXCEPTION 'illegal knowledge transition %', pair USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TABLE knowledge_evidence (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  knowledge_item_id uuid NOT NULL,
  evidence_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, knowledge_item_id, evidence_id),
  FOREIGN KEY (tenant_id, company_id, knowledge_item_id) REFERENCES knowledge_items (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, evidence_id) REFERENCES evidence_records (tenant_id, company_id, id)
);
ALTER TABLE knowledge_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge_evidence FORCE ROW LEVEL SECURITY;
-- A link is visible only with its item (restricted items stay hidden from members).
CREATE POLICY knowledge_evidence_runtime ON knowledge_evidence FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM knowledge_items k WHERE k.id = knowledge_item_id))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND EXISTS (SELECT 1 FROM knowledge_items k WHERE k.id = knowledge_item_id));
REVOKE ALL ON knowledge_evidence FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT ON knowledge_evidence TO app_runtime;

-- ------------------------------------------------------------------ ingestion failures
CREATE TABLE knowledge_ingest_failures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  subject_type text NOT NULL CHECK (subject_type IN ('task','interface_version','pull_request')),
  subject_id uuid NOT NULL,
  error_code text CHECK (length(error_code) BETWEEN 1 AND 20),
  error text NOT NULL CHECK (length(error) BETWEEN 1 AND 2000),
  actor_id uuid NOT NULL,
  correlation_id uuid NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id)
);
CREATE INDEX knowledge_ingest_failures_company_idx ON knowledge_ingest_failures (tenant_id, company_id, at DESC);
CREATE TRIGGER knowledge_ingest_failures_immutable BEFORE UPDATE OR DELETE ON knowledge_ingest_failures
  FOR EACH ROW EXECUTE FUNCTION immutable_row();
ALTER TABLE knowledge_ingest_failures ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge_ingest_failures FORCE ROW LEVEL SECURITY;
CREATE POLICY knowledge_ingest_failures_runtime ON knowledge_ingest_failures FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
REVOKE ALL ON knowledge_ingest_failures FROM PUBLIC, app_runtime;
GRANT SELECT, INSERT ON knowledge_ingest_failures TO app_runtime;

-- ------------------------------------------------------------------ impact (KNW-007)
ALTER TABLE change_proposals ADD COLUMN indirect_consumers jsonb NOT NULL DEFAULT '[]'::jsonb
  CHECK (jsonb_typeof(indirect_consumers) = 'array');

ALTER TABLE products FORCE ROW LEVEL SECURITY;
ALTER TABLE applications FORCE ROW LEVEL SECURITY;
ALTER TABLE repositories FORCE ROW LEVEL SECURITY;
ALTER TABLE interfaces FORCE ROW LEVEL SECURITY;
ALTER TABLE interface_versions FORCE ROW LEVEL SECURITY;
ALTER TABLE data_assets FORCE ROW LEVEL SECURITY;
ALTER TABLE dependency_edges FORCE ROW LEVEL SECURITY;
ALTER TABLE artifacts FORCE ROW LEVEL SECURITY;
ALTER TABLE tasks FORCE ROW LEVEL SECURITY;
ALTER TABLE knowledge_items FORCE ROW LEVEL SECURITY;
ALTER TABLE audit_events FORCE ROW LEVEL SECURITY;
`.execute(db);
}
