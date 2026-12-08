/**
 * ADR-0219 addendum (Cowork 09b): file intake onto an enrolled installation and multi-root
 * navigation. Builds on 0200 (roots, read grants, reads, pins) and 0207 (reviewed file batches).
 *
 * - `folder_installation_capabilities`: what an installation's worker reports it can do
 *   (`intake-v1`, `batch-ops-v2`). An installation that never reported (an older worker) is
 *   offered neither intake nor the import/copy batch operations.
 * - `folder_intakes` / `folder_intake_items`: a project writer declares the files they are about
 *   to send (relative name, observed type, expected size and digest) for one granted root. The
 *   default intent is a pinned attachment: the root's installation keeps the verified bytes in
 *   its own private state, never in the customer root. Each item has an attributable state:
 *   pending, pinned, changed, refused, expired or unknown (staged/published are derived from the
 *   import operation it is linked to).
 * - `folder_intake_transfers`: one leased job per byte movement. `upload`: the installation
 *   fetches the bytes the asker sent (held only in the API's private relay), verifies size and
 *   digest and pins them. `download`: the installation re-reads its pinned copy, verifies the
 *   digest and relays it to the asker. Same 60-second lease / 3-attempt discipline as reads.
 * - `file_batch_operations` gains `import` (an intake pin to a path of the same root) and `copy`
 *   (a path to a path, optionally from another root of the same installation, with that root's
 *   read grant pinned). The manifest text adds a line only for these kinds, so every v1
 *   manifest digest (and replay of a v1 batch) is unchanged.
 *
 * The file_batch_operations CHECK replacement validates existing rows as the owner; FORCE RLS is
 * lifted around it inside this migration's transaction only.
 *
 * Customer bytes and host paths never reach these tables: only relative names, sizes, digests
 * and outcomes.
 */

-- ------------------------------------------------------------------ installation capabilities
CREATE TABLE folder_installation_capabilities (
  tenant_id uuid NOT NULL,
  pool_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  capabilities text[] NOT NULL
    CHECK (capabilities <@ ARRAY['intake-v1','batch-ops-v2']::text[]),
  reported_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, installation_id),
  FOREIGN KEY (tenant_id, pool_id, installation_id)
    REFERENCES worker_installations (tenant_id, pool_id, id)
);

-- ------------------------------------------------------------------ intakes and items
CREATE TABLE folder_intakes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  root_id uuid NOT NULL,
  root_generation integer NOT NULL CHECK (root_generation >= 1),
  grant_id uuid NOT NULL,
  grant_version integer NOT NULL CHECK (grant_version >= 1),
  pool_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  intent text NOT NULL CHECK (intent IN ('attachment','project_save')),
  -- The reviewed destination directory of a project save ('' is the root itself).
  destination text CHECK (destination = '' OR public.file_batch_path_ok(destination)),
  item_count integer NOT NULL CHECK (item_count BETWEEN 1 AND 20),
  total_bytes bigint NOT NULL CHECK (total_bytes BETWEEN 0 AND 67108864),
  idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  request_digest text NOT NULL CHECK (request_digest ~ '^sha256:[0-9a-f]{64}$'),
  -- The separate reviewed batch an explicit "Save to project folder" staged.
  batch_id uuid,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, project_id, id),
  UNIQUE (tenant_id, project_id, idempotency_key),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, root_id) REFERENCES folder_roots (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, project_id, grant_id)
    REFERENCES project_folder_grants (tenant_id, project_id, id),
  FOREIGN KEY (tenant_id, pool_id, installation_id)
    REFERENCES worker_installations (tenant_id, pool_id, id),
  FOREIGN KEY (tenant_id, project_id, batch_id) REFERENCES file_batches (tenant_id, project_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  CHECK ((intent = 'project_save') = (destination IS NOT NULL))
);
CREATE INDEX folder_intakes_project ON folder_intakes (tenant_id, project_id, created_at DESC);

-- An intake keeps its request; its save batch is set once.
CREATE FUNCTION folder_intake_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.project_id, NEW.root_id, NEW.root_generation,
      NEW.grant_id, NEW.grant_version, NEW.pool_id, NEW.installation_id, NEW.intent,
      NEW.destination, NEW.item_count, NEW.total_bytes, NEW.idempotency_key, NEW.request_digest,
      NEW.created_by, NEW.created_at, NEW.expires_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.project_id, OLD.root_id,
                       OLD.root_generation, OLD.grant_id, OLD.grant_version, OLD.pool_id,
                       OLD.installation_id, OLD.intent, OLD.destination, OLD.item_count,
                       OLD.total_bytes, OLD.idempotency_key, OLD.request_digest, OLD.created_by,
                       OLD.created_at, OLD.expires_at)
     OR (OLD.batch_id IS NOT NULL AND NEW.batch_id IS DISTINCT FROM OLD.batch_id) THEN
    RAISE EXCEPTION 'an intake keeps its request and its save batch' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION folder_intake_guard() FROM PUBLIC;
CREATE TRIGGER folder_intakes_guard BEFORE UPDATE ON folder_intakes
  FOR EACH ROW EXECUTE FUNCTION folder_intake_guard();
CREATE TRIGGER folder_intakes_no_delete BEFORE DELETE ON folder_intakes
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE folder_intake_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  intake_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal BETWEEN 1 AND 20),
  -- A relative name of at most 8 components (folders dropped or pasted keep their structure).
  name text NOT NULL CHECK (public.file_batch_path_ok(name)
                            AND cardinality(string_to_array(name, '/')) <= 8),
  observed_type text NOT NULL
    CHECK (observed_type ~ '^[a-z0-9][a-z0-9.+-]{0,62}/[a-z0-9][a-z0-9.+-]{0,62}$'),
  expected_bytes bigint NOT NULL CHECK (expected_bytes BETWEEN 0 AND 16777216),
  expected_digest text NOT NULL CHECK (expected_digest ~ '^sha256:[0-9a-f]{64}$'),
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending','pinned','changed','refused','expired','unknown')),
  reason text CHECK (length(reason) BETWEEN 1 AND 300),
  received_bytes bigint CHECK (received_bytes >= 0),
  received_digest text CHECK (received_digest ~ '^sha256:[0-9a-f]{64}$'),
  pinned_at timestamptz,
  -- What became of the bytes: kept as the installation's pin, or discarded everywhere.
  cleanup text CHECK (cleanup IN ('kept','discarded')),
  -- The import operation of the save batch this item was staged in.
  batch_id uuid,
  operation_id uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, intake_id, id),
  UNIQUE (tenant_id, intake_id, ordinal),
  FOREIGN KEY (tenant_id, intake_id) REFERENCES folder_intakes (tenant_id, id),
  FOREIGN KEY (tenant_id, batch_id, operation_id)
    REFERENCES file_batch_operations (tenant_id, batch_id, id),
  CHECK ((batch_id IS NULL) = (operation_id IS NULL)),
  CHECK (state <> 'pinned' OR (pinned_at IS NOT NULL AND received_digest = expected_digest
                               AND received_bytes = expected_bytes AND cleanup = 'kept'))
);
-- Names that differ only by case collide on case-insensitive hosts.
CREATE UNIQUE INDEX folder_intake_items_name ON folder_intake_items (tenant_id, intake_id, lower(name));

/*
 * The request never changes. People may only return an item to `pending` (to send its bytes
 * again) and link it once to its import operation; every other state is recorded by the
 * installation transport.
 */
CREATE FUNCTION folder_intake_item_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_transport boolean := current_setting('app.definer', true) = 'folder-intake-transport';
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.intake_id, NEW.ordinal, NEW.name, NEW.observed_type,
      NEW.expected_bytes, NEW.expected_digest)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.intake_id, OLD.ordinal, OLD.name,
                       OLD.observed_type, OLD.expected_bytes, OLD.expected_digest)
     OR (OLD.operation_id IS NOT NULL
         AND (NEW.batch_id, NEW.operation_id) IS DISTINCT FROM (OLD.batch_id, OLD.operation_id)) THEN
    RAISE EXCEPTION 'an intake item keeps its request and its operation' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT v_transport AND NEW.state IS DISTINCT FROM OLD.state
     AND NOT (NEW.state = 'pending' AND OLD.state IN ('pending','unknown','refused')) THEN
    RAISE EXCEPTION 'an intake item cannot move from % to %', OLD.state, NEW.state
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT v_transport AND (NEW.received_bytes, NEW.received_digest, NEW.pinned_at, NEW.cleanup)
     IS DISTINCT FROM (OLD.received_bytes, OLD.received_digest, OLD.pinned_at, OLD.cleanup) THEN
    RAISE EXCEPTION 'only the installation records what it received' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION folder_intake_item_guard() FROM PUBLIC;
CREATE TRIGGER folder_intake_items_guard BEFORE UPDATE ON folder_intake_items
  FOR EACH ROW EXECUTE FUNCTION folder_intake_item_guard();
CREATE TRIGGER folder_intake_items_no_delete BEFORE DELETE ON folder_intake_items
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ transfers
CREATE TABLE folder_intake_transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  intake_id uuid NOT NULL,
  item_id uuid NOT NULL,
  direction text NOT NULL CHECK (direction IN ('upload','download')),
  actor_id uuid NOT NULL,
  -- The read grant, root and installation the transfer was requested under.
  grant_id uuid NOT NULL,
  grant_version integer NOT NULL,
  root_id uuid NOT NULL,
  root_generation integer NOT NULL,
  pool_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','leased','completed','failed','expired','cancelled')),
  outcome text CHECK (outcome IN ('pinned','delivered','refused','changed','missing',
                                  'unavailable','unsupported','revoked','expired','unknown')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  lease_id uuid,
  lease_expires_at timestamptz,
  leased_at timestamptz,
  reason text CHECK (length(reason) BETWEEN 1 AND 300),
  received_bytes bigint CHECK (received_bytes >= 0),
  received_digest text CHECK (received_digest ~ '^sha256:[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, project_id, intake_id) REFERENCES folder_intakes (tenant_id, project_id, id),
  FOREIGN KEY (tenant_id, intake_id, item_id) REFERENCES folder_intake_items (tenant_id, intake_id, id),
  FOREIGN KEY (tenant_id, project_id, grant_id)
    REFERENCES project_folder_grants (tenant_id, project_id, id),
  FOREIGN KEY (tenant_id, company_id, root_id) REFERENCES folder_roots (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, pool_id, installation_id)
    REFERENCES worker_installations (tenant_id, pool_id, id),
  FOREIGN KEY (tenant_id, actor_id) REFERENCES memberships (tenant_id, user_id),
  CHECK ((status = 'leased') = (lease_expires_at IS NOT NULL)),
  CHECK (status <> 'leased' OR (lease_id IS NOT NULL AND leased_at IS NOT NULL AND attempts >= 1)),
  CHECK ((status IN ('completed','failed','expired','cancelled')) = (finished_at IS NOT NULL)),
  CHECK ((status IN ('completed','failed','expired','cancelled')) = (outcome IS NOT NULL)),
  CHECK ((outcome IN ('pinned','delivered')) = (received_digest IS NOT NULL)),
  CHECK ((received_digest IS NULL) = (received_bytes IS NULL))
);
-- One open transfer per item and direction.
CREATE UNIQUE INDEX folder_intake_transfers_open ON folder_intake_transfers (tenant_id, item_id, direction)
  WHERE status IN ('queued','leased');
CREATE INDEX folder_intake_transfers_installation ON folder_intake_transfers
  (tenant_id, installation_id, created_at) WHERE status IN ('queued','leased');

CREATE FUNCTION folder_intake_transfer_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.project_id, NEW.intake_id, NEW.item_id,
      NEW.direction, NEW.actor_id, NEW.grant_id, NEW.grant_version, NEW.root_id,
      NEW.root_generation, NEW.pool_id, NEW.installation_id, NEW.expires_at, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.project_id, OLD.intake_id,
                       OLD.item_id, OLD.direction, OLD.actor_id, OLD.grant_id, OLD.grant_version,
                       OLD.root_id, OLD.root_generation, OLD.pool_id, OLD.installation_id,
                       OLD.expires_at, OLD.created_at)
     OR (OLD.status IN ('completed','failed','expired','cancelled') AND NEW IS DISTINCT FROM OLD)
     OR NEW.attempts < OLD.attempts
     OR current_setting('app.definer', true) IS DISTINCT FROM 'folder-intake-transport' THEN
    RAISE EXCEPTION 'an intake transfer changes only through its installation'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION folder_intake_transfer_guard() FROM PUBLIC;
CREATE TRIGGER folder_intake_transfers_guard BEFORE UPDATE ON folder_intake_transfers
  FOR EACH ROW EXECUTE FUNCTION folder_intake_transfer_guard();
CREATE TRIGGER folder_intake_transfers_no_delete BEFORE DELETE ON folder_intake_transfers
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ import and copy operations
-- The CHECK and FOREIGN KEY additions validate existing rows as the owner; FORCE RLS is lifted
-- around them (on the tables they read) inside this migration's transaction only (as in 0157).
ALTER TABLE file_batch_operations NO FORCE ROW LEVEL SECURITY;
ALTER TABLE folder_roots NO FORCE ROW LEVEL SECURITY;
ALTER TABLE project_folder_grants NO FORCE ROW LEVEL SECURITY;
ALTER TABLE file_batch_operations DROP CONSTRAINT file_batch_operations_kind_check;
ALTER TABLE file_batch_operations
  ADD CONSTRAINT file_batch_operations_kind_check
    CHECK (kind IN ('move','merge','delete','import','copy')),
  ADD COLUMN intake_item_id uuid,
  ADD COLUMN source_root_id uuid,
  ADD COLUMN source_root_generation integer,
  ADD COLUMN source_grant_id uuid,
  ADD COLUMN source_grant_version integer,
  ADD CONSTRAINT file_batch_operations_intake_item
    FOREIGN KEY (tenant_id, intake_item_id) REFERENCES folder_intake_items (tenant_id, id),
  ADD CONSTRAINT file_batch_operations_source_root
    FOREIGN KEY (tenant_id, source_root_id) REFERENCES folder_roots (tenant_id, id),
  ADD CONSTRAINT file_batch_operations_source_grant
    FOREIGN KEY (tenant_id, source_grant_id) REFERENCES project_folder_grants (tenant_id, id),
  ADD CONSTRAINT file_batch_operations_import_item CHECK ((kind = 'import') = (intake_item_id IS NOT NULL)),
  ADD CONSTRAINT file_batch_operations_copy_source CHECK (source_root_id IS NULL OR kind = 'copy'),
  ADD CONSTRAINT file_batch_operations_source_pinned
    CHECK ((source_root_id IS NULL) = (source_root_generation IS NULL)
           AND (source_root_id IS NULL) = (source_grant_id IS NULL)
           AND (source_root_id IS NULL) = (source_grant_version IS NULL));
ALTER TABLE file_batch_operations FORCE ROW LEVEL SECURITY;
ALTER TABLE folder_roots FORCE ROW LEVEL SECURITY;
ALTER TABLE project_folder_grants FORCE ROW LEVEL SECURITY;

GRANT INSERT (intake_item_id, source_root_id, source_root_generation, source_grant_id,
              source_grant_version)
  ON file_batch_operations TO app_runtime;

-- The request (now including where an import or copy reads from) never changes.
CREATE OR REPLACE FUNCTION file_batch_operation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.batch_id, NEW.ordinal, NEW.kind, NEW.sources, NEW.destination,
      NEW.intake_item_id, NEW.source_root_id, NEW.source_root_generation, NEW.source_grant_id,
      NEW.source_grant_version)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.batch_id, OLD.ordinal, OLD.kind, OLD.sources,
                       OLD.destination, OLD.intake_item_id, OLD.source_root_id,
                       OLD.source_root_generation, OLD.source_grant_id, OLD.source_grant_version)
     OR (OLD.check_state IS NOT NULL AND NEW IS DISTINCT FROM OLD)
     OR current_setting('app.definer', true) IS DISTINCT FROM 'file-batch-transport' THEN
    RAISE EXCEPTION 'a file batch operation is immutable once staged' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

-- ------------------------------------------------------------------ privileges and RLS
ALTER TABLE folder_installation_capabilities ENABLE ROW LEVEL SECURITY;
ALTER TABLE folder_installation_capabilities FORCE ROW LEVEL SECURITY;
ALTER TABLE folder_intakes ENABLE ROW LEVEL SECURITY;
ALTER TABLE folder_intakes FORCE ROW LEVEL SECURITY;
ALTER TABLE folder_intake_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE folder_intake_items FORCE ROW LEVEL SECURITY;
ALTER TABLE folder_intake_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE folder_intake_transfers FORCE ROW LEVEL SECURITY;
REVOKE ALL ON folder_installation_capabilities, folder_intakes, folder_intake_items,
              folder_intake_transfers
  FROM PUBLIC, app_runtime, aicos_worker;

CREATE POLICY folder_installation_capabilities_read ON folder_installation_capabilities
  FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
GRANT SELECT ON folder_installation_capabilities TO app_runtime;

CREATE POLICY folder_intakes_read ON folder_intakes FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY folder_intakes_create ON folder_intakes FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member')
              AND created_by = auth.current_user_id() AND batch_id IS NULL
              AND expires_at <= now() + interval '24 hours');
CREATE POLICY folder_intakes_save ON folder_intakes FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member'))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND batch_id IS NOT NULL);
GRANT SELECT ON folder_intakes TO app_runtime;
GRANT INSERT (tenant_id, company_id, project_id, root_id, root_generation, grant_id, grant_version,
              pool_id, installation_id, intent, destination, item_count, total_bytes,
              idempotency_key, request_digest, created_by, expires_at)
  ON folder_intakes TO app_runtime;
GRANT UPDATE (batch_id) ON folder_intakes TO app_runtime;

CREATE POLICY folder_intake_items_read ON folder_intake_items FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY folder_intake_items_create ON folder_intake_items FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND state = 'pending' AND batch_id IS NULL
              AND EXISTS (SELECT 1 FROM folder_intakes i
                           WHERE i.tenant_id = folder_intake_items.tenant_id
                             AND i.id = folder_intake_items.intake_id
                             AND i.created_by = auth.current_user_id()));
CREATE POLICY folder_intake_items_change ON folder_intake_items FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member'))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
GRANT SELECT ON folder_intake_items TO app_runtime;
GRANT INSERT (tenant_id, intake_id, ordinal, name, observed_type, expected_bytes, expected_digest)
  ON folder_intake_items TO app_runtime;
GRANT UPDATE (state, reason, batch_id, operation_id, updated_at) ON folder_intake_items TO app_runtime;

-- A transfer may be requested only under a read grant, root and installation in force now.
CREATE FUNCTION public.folder_intake_grant_current(p_tenant uuid, p_grant uuid, p_version integer,
                                                   p_root uuid, p_generation integer,
                                                   p_installation uuid) RETURNS boolean
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RETURN (SELECT EXISTS (
    SELECT 1 FROM public.project_folder_grants g
      JOIN public.folder_roots f ON f.tenant_id = g.tenant_id AND f.id = g.root_id
      JOIN public.worker_installations i ON i.tenant_id = f.tenant_id AND i.id = f.installation_id
     WHERE g.tenant_id = p_tenant AND g.id = p_grant AND g.version = p_version
       AND g.revoked_at IS NULL AND f.id = p_root AND f.status = 'active'
       AND f.generation = p_generation AND f.installation_id = p_installation
       AND i.status = 'active'));
END $$;
REVOKE ALL ON FUNCTION public.folder_intake_grant_current(uuid, uuid, integer, uuid, integer, uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.folder_intake_grant_current(uuid, uuid, integer, uuid, integer, uuid)
  TO app_runtime;

CREATE POLICY folder_intake_transfers_read ON folder_intake_transfers FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY folder_intake_transfers_request ON folder_intake_transfers FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member')
              AND actor_id = auth.current_user_id() AND status = 'queued' AND attempts = 0
              AND expires_at <= now() + interval '15 minutes'
              AND public.folder_intake_grant_current(tenant_id, grant_id, grant_version, root_id,
                                                     root_generation, installation_id));
GRANT SELECT ON folder_intake_transfers TO app_runtime;
GRANT INSERT (tenant_id, company_id, project_id, intake_id, item_id, direction, actor_id, grant_id,
              grant_version, root_id, root_generation, pool_id, installation_id, expires_at)
  ON folder_intake_transfers TO app_runtime;

-- Definer access (installation credential, no tenant context).
CREATE POLICY folder_installation_capabilities_definer ON folder_installation_capabilities
  FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'folder-intake-transport')
  WITH CHECK (current_setting('app.definer', true) = 'folder-intake-transport');
CREATE POLICY folder_intakes_definer ON folder_intakes FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) IN ('folder-intake-transport','file-batch-transport'));
CREATE POLICY folder_intake_items_definer ON folder_intake_items FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) IN ('folder-intake-transport','file-batch-transport'))
  WITH CHECK (current_setting('app.definer', true) = 'folder-intake-transport');
CREATE POLICY folder_intake_transfers_definer ON folder_intake_transfers FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'folder-intake-transport')
  WITH CHECK (current_setting('app.definer', true) = 'folder-intake-transport');
CREATE POLICY folder_roots_intake_definer ON folder_roots FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'folder-intake-transport');
CREATE POLICY worker_installations_intake_definer ON worker_installations FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'folder-intake-transport');
CREATE POLICY project_folder_grants_intake_definer ON project_folder_grants FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) IN ('folder-intake-transport','file-batch-transport'));

-- ------------------------------------------------------------------ manifest v1 + import/copy

/*
 * The canonical manifest text both the installation and the database digest. A v1 operation
 * (move, merge, delete) contributes exactly the v1 lines; an import adds `intake <item>` and a
 * cross-root copy adds `from <handle> <generation>`, so v1 digests never change.
 */
CREATE OR REPLACE FUNCTION public.file_batch_manifest_digest(p_tenant uuid, p_batch uuid)
  RETURNS text
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RETURN (SELECT 'sha256:' || encode(sha256(convert_to(
           'aicos file batch manifest v1' || chr(10) || b.id::text || chr(10) || f.handle::text
           || chr(10) || b.root_generation::text || chr(10)
           || coalesce((SELECT string_agg(
                 'op ' || o.id::text || ' ' || o.kind || ' ' || o.check_state || chr(10)
                 || CASE WHEN o.intake_item_id IS NULL THEN ''
                         ELSE 'intake ' || o.intake_item_id::text || chr(10) END
                 || CASE WHEN o.source_root_id IS NULL THEN ''
                         ELSE 'from ' || (SELECT x.handle::text FROM public.folder_roots x
                                           WHERE x.tenant_id = o.tenant_id AND x.id = o.source_root_id)
                              || ' ' || o.source_root_generation::text || chr(10) END
                 || (SELECT string_agg('src ' || coalesce(s.digest, '-') || ' ' || s.path || chr(10),
                                       '' ORDER BY s.n)
                       FROM unnest(o.sources, o.source_digests) WITH ORDINALITY AS s(path, digest, n))
                 || CASE WHEN o.destination IS NULL THEN ''
                         ELSE 'dst ' || coalesce(o.destination_before, '-') || ' ' || o.destination
                              || chr(10) END
                 || 'out ' || coalesce(o.output_digest, '-') || ' '
                 || coalesce(o.output_size::text, '-') || chr(10),
                 '' ORDER BY o.ordinal)
                FROM public.file_batch_operations o
               WHERE o.tenant_id = b.tenant_id AND o.batch_id = b.id), ''),
           'UTF8')), 'hex')
    FROM public.file_batches b
    JOIN public.folder_roots f ON f.tenant_id = b.tenant_id AND f.id = b.root_id
   WHERE b.tenant_id = p_tenant AND b.id = p_batch);
END $$;

/*
 * Whether the attempt may still reach the machine: its grant, root and installation are current,
 * every cross-root copy's source read grant and root generation are unchanged, and every import
 * still names a pinned intake item.
 */
CREATE OR REPLACE FUNCTION public.file_batch_attempt_current(p_tenant uuid, p_attempt uuid)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RETURN (SELECT EXISTS (
    SELECT 1 FROM public.file_batch_attempts a
      JOIN public.folder_roots f ON f.tenant_id = a.tenant_id AND f.id = a.root_id
     WHERE a.tenant_id = p_tenant AND a.id = p_attempt
       AND f.generation = a.root_generation AND f.installation_id = a.installation_id
       AND public.file_batch_grant_current(a.tenant_id, a.grant_id, a.grant_version,
             CASE WHEN a.kind = 'stage' THEN 'stage' ELSE 'publish' END)
       AND NOT EXISTS (
         SELECT 1 FROM public.file_batch_operations o
          WHERE o.tenant_id = a.tenant_id AND o.batch_id = a.batch_id
            AND ((o.source_root_id IS NOT NULL AND NOT EXISTS (
                    SELECT 1 FROM public.project_folder_grants g
                      JOIN public.folder_roots s ON s.tenant_id = g.tenant_id AND s.id = g.root_id
                     WHERE g.tenant_id = o.tenant_id AND g.id = o.source_grant_id
                       AND g.version = o.source_grant_version AND g.revoked_at IS NULL
                       AND s.id = o.source_root_id AND s.status = 'active'
                       AND s.generation = o.source_root_generation
                       AND s.installation_id = a.installation_id))
              OR (o.intake_item_id IS NOT NULL AND NOT EXISTS (
                    SELECT 1 FROM public.folder_intake_items it
                     WHERE it.tenant_id = o.tenant_id AND it.id = o.intake_item_id
                       AND it.state = 'pinned'))))));
END $$;

/*
 * Leases the oldest open file-batch attempt for the calling installation (0207), now describing
 * where an import or copy reads from. A v1 operation's description is unchanged.
 */
CREATE OR REPLACE FUNCTION auth.file_batch_lease(p_token_sha256 text, p_installation_id uuid)
  RETURNS TABLE (outcome text, attempt_id uuid, lease_id uuid, kind text, input jsonb,
                 attempt integer, lease_expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_pool uuid; v_tenant uuid; v_company uuid; v_inst uuid;
  v_id uuid; x record;
BEGIN
  IF p_token_sha256 IS NULL OR p_installation_id IS NULL THEN
    RETURN;
  END IF;
  SELECT r.pool_id, r.tenant_id, r.company_id, r.installation_id
    INTO v_pool, v_tenant, v_company, v_inst
    FROM public.worker_pool_principal(p_token_sha256) r;
  IF v_pool IS NULL THEN
    RETURN;
  END IF;
  IF v_inst IS NULL THEN
    RETURN QUERY SELECT 'installation_required'::text, NULL::uuid, NULL::uuid, NULL::text,
                        NULL::jsonb, NULL::integer, NULL::timestamptz;
    RETURN;
  END IF;
  IF v_inst <> p_installation_id THEN
    RETURN QUERY SELECT 'wrong_installation'::text, NULL::uuid, NULL::uuid, NULL::text,
                        NULL::jsonb, NULL::integer, NULL::timestamptz;
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'file-batch-transport', true);
  FOR x IN
    SELECT a.id, a.attempts, a.expires_at <= now() AS past
      FROM public.file_batch_attempts a
     WHERE a.tenant_id = v_tenant AND a.installation_id = v_inst
       AND (a.status = 'queued' OR (a.status = 'leased' AND a.lease_expires_at <= now()))
       AND (a.expires_at <= now() OR (a.status = 'leased' AND a.attempts >= 3)
            OR NOT public.file_batch_attempt_current(v_tenant, a.id))
     FOR UPDATE OF a
  LOOP
    UPDATE public.file_batch_attempts a
       SET status = CASE WHEN x.past OR x.attempts >= 3 THEN 'expired' ELSE 'cancelled' END,
           outcome = CASE WHEN x.past OR x.attempts >= 3 THEN 'expired' ELSE 'revoked' END,
           lease_expires_at = NULL, finished_at = now(),
           reason = CASE WHEN x.past OR x.attempts >= 3
                         THEN 'The installation did not finish before the attempt expired.'
                         ELSE 'The grant, folder or installation changed before the installation began.' END
     WHERE a.id = x.id;
    PERFORM public.file_batch_settle(v_tenant, x.id, x.attempts > 0);
  END LOOP;
  SELECT c.id INTO v_id FROM public.file_batch_attempts c
   WHERE c.tenant_id = v_tenant AND c.installation_id = v_inst
     AND (c.status = 'queued'
          OR (c.status = 'leased' AND c.lease_expires_at <= now() AND c.attempts < 3))
     AND c.expires_at > now()
   ORDER BY c.created_at, c.id
   LIMIT 1
   FOR UPDATE SKIP LOCKED;
  IF v_id IS NULL THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT 'none'::text, NULL::uuid, NULL::uuid, NULL::text, NULL::jsonb,
                        NULL::integer, NULL::timestamptz;
    RETURN;
  END IF;
  RETURN QUERY
    UPDATE public.file_batch_attempts a
       SET status = 'leased', attempts = a.attempts + 1, lease_id = gen_random_uuid(),
           lease_expires_at = LEAST(now() + interval '60 seconds', a.expires_at), leased_at = now()
      FROM public.folder_roots f
     WHERE a.id = v_id AND f.tenant_id = a.tenant_id AND f.id = a.root_id
    RETURNING 'leased'::text, a.id, a.lease_id, a.kind,
      jsonb_build_object(
        'attemptId', a.id, 'batchId', a.batch_id, 'tenantId', a.tenant_id, 'kind', a.kind,
        'handle', f.handle, 'generation', a.root_generation,
        'manifestDigest', a.manifest_digest, 'selectionDigest', a.selection_digest,
        'operations', CASE
          WHEN a.kind = 'stage' THEN (
            SELECT coalesce(jsonb_agg(
                     jsonb_build_object('operationId', o.id, 'kind', o.kind,
                                        'sources', to_jsonb(o.sources),
                                        'destination', o.destination)
                     || CASE WHEN o.intake_item_id IS NULL THEN '{}'::jsonb
                             ELSE jsonb_build_object(
                               'intakeItemId', o.intake_item_id,
                               'intakeDigest', (SELECT it.received_digest
                                                  FROM public.folder_intake_items it
                                                 WHERE it.tenant_id = o.tenant_id
                                                   AND it.id = o.intake_item_id)) END
                     || CASE WHEN o.source_root_id IS NULL THEN '{}'::jsonb
                             ELSE jsonb_build_object(
                               'sourceHandle', (SELECT s.handle FROM public.folder_roots s
                                                 WHERE s.tenant_id = o.tenant_id
                                                   AND s.id = o.source_root_id),
                               'sourceGeneration', o.source_root_generation) END
                     ORDER BY o.ordinal), '[]'::jsonb)
              FROM public.file_batch_operations o
             WHERE o.tenant_id = a.tenant_id AND o.batch_id = a.batch_id)
          ELSE (
            SELECT coalesce(jsonb_agg(jsonb_build_object('operationId', r.operation_id,
                                                         'confirmation', r.confirmation)
                                      ORDER BY o.ordinal), '[]'::jsonb)
              FROM public.file_batch_receipts r
              JOIN public.file_batch_operations o
                ON o.tenant_id = r.tenant_id AND o.id = r.operation_id
             WHERE r.tenant_id = a.tenant_id AND r.attempt_id = a.id)
          END),
      a.attempts, a.lease_expires_at;
  PERFORM set_config('app.definer', '', true);
END $$;

-- ------------------------------------------------------------------ installation functions

/*
 * Records what the calling installation's worker can do. Unknown capabilities (a newer worker)
 * are ignored. Outcomes: recorded, installation_required, wrong_installation.
 */
CREATE FUNCTION auth.folder_capabilities_report(p_token_sha256 text, p_installation_id uuid,
                                                p_capabilities text[])
  RETURNS TABLE (outcome text, capabilities text[])
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_pool uuid; v_tenant uuid; v_company uuid; v_inst uuid; v_caps text[];
BEGIN
  IF p_token_sha256 IS NULL OR p_installation_id IS NULL OR p_capabilities IS NULL THEN
    RETURN;
  END IF;
  SELECT r.pool_id, r.tenant_id, r.company_id, r.installation_id
    INTO v_pool, v_tenant, v_company, v_inst
    FROM public.worker_pool_principal(p_token_sha256) r;
  IF v_pool IS NULL THEN
    RETURN;
  END IF;
  IF v_inst IS NULL THEN
    RETURN QUERY SELECT 'installation_required'::text, NULL::text[];
    RETURN;
  END IF;
  IF v_inst <> p_installation_id THEN
    RETURN QUERY SELECT 'wrong_installation'::text, NULL::text[];
    RETURN;
  END IF;
  v_caps := ARRAY(SELECT DISTINCT c FROM unnest(p_capabilities) c
                   WHERE c = ANY (ARRAY['intake-v1','batch-ops-v2']) ORDER BY c);
  PERFORM set_config('app.definer', 'folder-intake-transport', true);
  INSERT INTO public.folder_installation_capabilities AS x
         (tenant_id, pool_id, installation_id, capabilities)
  VALUES (v_tenant, v_pool, v_inst, v_caps)
  ON CONFLICT (tenant_id, installation_id)
  DO UPDATE SET capabilities = EXCLUDED.capabilities, reported_at = now();
  PERFORM set_config('app.definer', '', true);
  RETURN QUERY SELECT 'recorded'::text, v_caps;
END $$;

-- Whether a transfer may still reach the machine: its grant, root and installation are current.
CREATE FUNCTION public.folder_intake_transfer_current(p_tenant uuid, p_transfer uuid)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RETURN (SELECT public.folder_intake_grant_current(t.tenant_id, t.grant_id, t.grant_version,
                                                    t.root_id, t.root_generation, t.installation_id)
            FROM public.folder_intake_transfers t
           WHERE t.tenant_id = p_tenant AND t.id = p_transfer);
END $$;
REVOKE ALL ON FUNCTION public.folder_intake_transfer_current(uuid, uuid) FROM PUBLIC;

/*
 * Settles an item after an upload ended without a verified pin: the bytes the relay held are
 * gone, so the item returns to `pending` (send it again) unless the transfer may have reached
 * the machine (`unknown`) or the grant changed (`refused`).
 */
CREATE FUNCTION public.folder_intake_settle(p_tenant uuid, p_transfer uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE t record;
BEGIN
  SELECT * INTO t FROM public.folder_intake_transfers x WHERE x.tenant_id = p_tenant AND x.id = p_transfer;
  IF t.direction <> 'upload' THEN
    IF t.outcome IN ('changed','missing') THEN
      UPDATE public.folder_intake_items i
         SET state = 'changed', reason = t.reason, updated_at = now()
       WHERE i.tenant_id = p_tenant AND i.id = t.item_id AND i.state = 'pinned';
    END IF;
    RETURN;
  END IF;
  UPDATE public.folder_intake_items i
     SET state = CASE
           WHEN t.outcome = 'pinned' THEN 'pinned'
           WHEN t.outcome IN ('refused','unsupported','revoked','changed','missing') THEN 'refused'
           WHEN t.outcome = 'unknown' THEN 'unknown'
           ELSE 'pending' END,
         reason = CASE WHEN t.outcome = 'pinned' THEN NULL ELSE t.reason END,
         received_bytes = CASE WHEN t.outcome = 'pinned' THEN t.received_bytes ELSE i.received_bytes END,
         received_digest = CASE WHEN t.outcome = 'pinned' THEN t.received_digest ELSE i.received_digest END,
         pinned_at = CASE WHEN t.outcome = 'pinned' THEN now() ELSE i.pinned_at END,
         cleanup = CASE WHEN t.outcome = 'pinned' THEN 'kept' ELSE 'discarded' END,
         updated_at = now()
   WHERE i.tenant_id = p_tenant AND i.id = t.item_id AND i.state <> 'pinned';
END $$;
REVOKE ALL ON FUNCTION public.folder_intake_settle(uuid, uuid) FROM PUBLIC;

/*
 * Leases the oldest open transfer targeted at the calling installation. Transfers past their
 * deadline expire (`expired`, or `unknown` when a lease was lost three times); transfers whose
 * grant, root or installation changed are cancelled as revoked. Outcomes: leased, none,
 * installation_required, wrong_installation.
 */
CREATE FUNCTION auth.folder_intake_lease(p_token_sha256 text, p_installation_id uuid)
  RETURNS TABLE (outcome text, transfer_id uuid, lease_id uuid, direction text, input jsonb,
                 attempt integer, lease_expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_pool uuid; v_tenant uuid; v_company uuid; v_inst uuid;
  v_id uuid; x record;
BEGIN
  IF p_token_sha256 IS NULL OR p_installation_id IS NULL THEN
    RETURN;
  END IF;
  SELECT r.pool_id, r.tenant_id, r.company_id, r.installation_id
    INTO v_pool, v_tenant, v_company, v_inst
    FROM public.worker_pool_principal(p_token_sha256) r;
  IF v_pool IS NULL THEN
    RETURN;
  END IF;
  IF v_inst IS NULL THEN
    RETURN QUERY SELECT 'installation_required'::text, NULL::uuid, NULL::uuid, NULL::text,
                        NULL::jsonb, NULL::integer, NULL::timestamptz;
    RETURN;
  END IF;
  IF v_inst <> p_installation_id THEN
    RETURN QUERY SELECT 'wrong_installation'::text, NULL::uuid, NULL::uuid, NULL::text,
                        NULL::jsonb, NULL::integer, NULL::timestamptz;
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'folder-intake-transport', true);
  FOR x IN
    SELECT t.id, t.attempts, t.expires_at <= now() AS past
      FROM public.folder_intake_transfers t
     WHERE t.tenant_id = v_tenant AND t.installation_id = v_inst
       AND (t.status = 'queued' OR (t.status = 'leased' AND t.lease_expires_at <= now()))
       AND (t.expires_at <= now() OR (t.status = 'leased' AND t.attempts >= 3)
            OR NOT public.folder_intake_transfer_current(v_tenant, t.id))
     FOR UPDATE OF t
  LOOP
    UPDATE public.folder_intake_transfers t
       SET status = CASE WHEN x.past OR x.attempts >= 3 THEN 'expired' ELSE 'cancelled' END,
           outcome = CASE WHEN x.attempts > 0 AND (x.past OR x.attempts >= 3) THEN 'unknown'
                          WHEN x.past THEN 'expired' ELSE 'revoked' END,
           lease_expires_at = NULL, finished_at = now(),
           reason = CASE
             WHEN x.attempts > 0 AND (x.past OR x.attempts >= 3)
               THEN 'The installation took the transfer but never answered; whether it kept the bytes is unknown.'
             WHEN x.past THEN 'The installation did not take the transfer before it expired.'
             ELSE 'The grant, folder or installation changed before the installation began.' END
     WHERE t.id = x.id;
    PERFORM public.folder_intake_settle(v_tenant, x.id);
  END LOOP;
  SELECT c.id INTO v_id FROM public.folder_intake_transfers c
   WHERE c.tenant_id = v_tenant AND c.installation_id = v_inst
     AND (c.status = 'queued'
          OR (c.status = 'leased' AND c.lease_expires_at <= now() AND c.attempts < 3))
     AND c.expires_at > now()
   ORDER BY c.created_at, c.id
   LIMIT 1
   FOR UPDATE SKIP LOCKED;
  IF v_id IS NULL THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT 'none'::text, NULL::uuid, NULL::uuid, NULL::text, NULL::jsonb,
                        NULL::integer, NULL::timestamptz;
    RETURN;
  END IF;
  RETURN QUERY
    UPDATE public.folder_intake_transfers t
       SET status = 'leased', attempts = t.attempts + 1, lease_id = gen_random_uuid(),
           lease_expires_at = LEAST(now() + interval '60 seconds', t.expires_at), leased_at = now()
      FROM public.folder_roots f, public.folder_intake_items i
     WHERE t.id = v_id AND f.tenant_id = t.tenant_id AND f.id = t.root_id
       AND i.tenant_id = t.tenant_id AND i.id = t.item_id
    RETURNING 'leased'::text, t.id, t.lease_id, t.direction,
              jsonb_build_object('transferId', t.id, 'tenantId', t.tenant_id,
                                 'direction', t.direction, 'handle', f.handle,
                                 'generation', t.root_generation, 'itemId', t.item_id,
                                 'sizeBytes', i.expected_bytes, 'digest', i.expected_digest),
              t.attempts, t.lease_expires_at;
  PERFORM set_config('app.definer', '', true);
END $$;

/*
 * Renews, checks (`fetch`: the lease is held, before bytes move), completes or fails a transfer
 * the calling installation holds. Outcomes: accepted, not_found, wrong_installation, finished,
 * lease_lost, revoked, invalid, installation_required. A completion must report exactly the
 * expected size and digest; anything else is recorded as refused and nothing is pinned.
 */
CREATE FUNCTION auth.folder_intake_report(p_token_sha256 text, p_installation_id uuid,
    p_transfer_id uuid, p_lease_id uuid, p_action text, p_size bigint, p_digest text,
    p_outcome text, p_reason text)
  RETURNS TABLE (outcome text, lease_expires_at timestamptz, direction text, item_state text,
                 expected_bytes bigint, expected_digest text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_pool uuid; v_tenant uuid; v_company uuid; v_inst uuid;
  t record; it record; v_outcome text; v_expires timestamptz; v_state text; v_bytes bigint;
  v_digest text;
BEGIN
  IF p_token_sha256 IS NULL OR p_installation_id IS NULL OR p_transfer_id IS NULL
     OR p_action IS NULL OR p_action NOT IN ('renew','fetch','complete','fail') THEN
    RETURN;
  END IF;
  SELECT x.pool_id, x.tenant_id, x.company_id, x.installation_id
    INTO v_pool, v_tenant, v_company, v_inst
    FROM public.worker_pool_principal(p_token_sha256) x;
  IF v_pool IS NULL THEN
    RETURN;
  END IF;
  IF v_inst IS NULL THEN
    RETURN QUERY SELECT 'installation_required'::text, NULL::timestamptz, NULL::text, NULL::text,
                        NULL::bigint, NULL::text;
    RETURN;
  END IF;
  IF v_inst <> p_installation_id THEN
    RETURN QUERY SELECT 'wrong_installation'::text, NULL::timestamptz, NULL::text, NULL::text,
                        NULL::bigint, NULL::text;
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'folder-intake-transport', true);
  SELECT * INTO t FROM public.folder_intake_transfers x
   WHERE x.tenant_id = v_tenant AND x.id = p_transfer_id FOR UPDATE;
  IF t.id IS NULL THEN
    v_outcome := 'not_found';
  ELSIF t.installation_id <> v_inst THEN
    v_outcome := 'wrong_installation';
  ELSIF t.status IN ('completed','failed','expired','cancelled') THEN
    v_outcome := 'finished';
  ELSIF t.status <> 'leased' OR t.lease_id IS DISTINCT FROM p_lease_id
        OR t.lease_expires_at <= now() THEN
    v_outcome := 'lease_lost';
  ELSIF t.expires_at <= now() OR NOT public.folder_intake_transfer_current(v_tenant, t.id) THEN
    UPDATE public.folder_intake_transfers x
       SET status = CASE WHEN t.expires_at <= now() THEN 'expired' ELSE 'cancelled' END,
           outcome = CASE WHEN t.expires_at <= now() THEN 'unknown' ELSE 'revoked' END,
           lease_expires_at = NULL, finished_at = now(),
           reason = CASE WHEN t.expires_at <= now()
                         THEN 'The installation answered after the transfer expired; whether it kept the bytes is unknown.'
                         ELSE 'The grant, folder or installation changed before the answer arrived.' END
     WHERE x.id = t.id;
    PERFORM public.folder_intake_settle(v_tenant, t.id);
    v_outcome := CASE WHEN t.expires_at <= now() THEN 'finished' ELSE 'revoked' END;
  ELSIF p_action = 'renew' THEN
    UPDATE public.folder_intake_transfers x
       SET lease_expires_at = LEAST(now() + interval '60 seconds', x.expires_at)
     WHERE x.id = t.id RETURNING x.lease_expires_at INTO v_expires;
    v_outcome := 'accepted';
  ELSIF p_action = 'fetch' THEN
    v_outcome := 'accepted';
  ELSIF p_action = 'complete' THEN
    SELECT * INTO it FROM public.folder_intake_items i WHERE i.tenant_id = v_tenant AND i.id = t.item_id;
    IF p_size IS NULL OR p_digest IS NULL OR p_digest !~ '^sha256:[0-9a-f]{64}$' OR p_size < 0 THEN
      v_outcome := 'invalid';
    ELSE
      IF p_size = it.expected_bytes AND p_digest = it.expected_digest THEN
        UPDATE public.folder_intake_transfers x
           SET status = 'completed',
               outcome = CASE WHEN t.direction = 'upload' THEN 'pinned' ELSE 'delivered' END,
               received_bytes = p_size, received_digest = p_digest,
               lease_expires_at = NULL, finished_at = now()
         WHERE x.id = t.id;
      ELSE
        UPDATE public.folder_intake_transfers x
           SET status = 'completed', outcome = CASE WHEN t.direction = 'upload' THEN 'refused'
                                                     ELSE 'changed' END,
               reason = 'The bytes the installation holds are not the declared size and digest; nothing was pinned.',
               lease_expires_at = NULL, finished_at = now()
         WHERE x.id = t.id;
      END IF;
      PERFORM public.folder_intake_settle(v_tenant, t.id);
      v_outcome := 'accepted';
    END IF;
  ELSIF p_action = 'fail' THEN
    IF p_outcome IS NULL OR p_outcome NOT IN ('refused','changed','missing','unavailable','unsupported')
       OR p_reason IS NULL OR length(p_reason) NOT BETWEEN 1 AND 300 THEN
      v_outcome := 'invalid';
    ELSE
      UPDATE public.folder_intake_transfers x
         SET status = 'failed', outcome = p_outcome, reason = p_reason,
             lease_expires_at = NULL, finished_at = now()
       WHERE x.id = t.id;
      PERFORM public.folder_intake_settle(v_tenant, t.id);
      v_outcome := 'accepted';
    END IF;
  ELSE
    v_outcome := 'invalid';
  END IF;
  SELECT i.state, i.expected_bytes, i.expected_digest INTO v_state, v_bytes, v_digest
    FROM public.folder_intake_items i
   WHERE i.tenant_id = v_tenant AND i.id = t.item_id AND v_outcome <> 'wrong_installation';
  PERFORM set_config('app.definer', '', true);
  RETURN QUERY SELECT v_outcome, CASE WHEN v_outcome = 'accepted' THEN v_expires END,
                      CASE WHEN v_outcome = 'wrong_installation' THEN NULL ELSE t.direction END,
                      v_state, v_bytes, v_digest;
END $$;

REVOKE ALL ON FUNCTION auth.folder_capabilities_report(text, uuid, text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.folder_intake_lease(text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.folder_intake_report(text, uuid, uuid, uuid, text, bigint, text, text, text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.folder_capabilities_report(text, uuid, text[]) TO app_runtime;
GRANT EXECUTE ON FUNCTION auth.folder_intake_lease(text, uuid) TO app_runtime;
GRANT EXECUTE ON FUNCTION auth.folder_intake_report(text, uuid, uuid, uuid, text, bigint, text, text, text)
  TO app_runtime;
