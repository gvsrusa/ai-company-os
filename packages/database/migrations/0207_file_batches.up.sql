/**
 * ADR-0226: reviewed file batches staged and published to a registered private root.
 *
 * Builds on ADR-0219 (0200). Read grants stay read-only; writing needs three further, separate
 * decisions, each revocable:
 *
 * - `folder_write_installations`: an owner or admin opts one enrolled installation in as a
 *   dedicated host that may change customer roots. Every other installation (and the shared pool
 *   token) stays read-only.
 * - `project_folder_write_grants`: an owner or admin grants one project `stage` or `publish`, each
 *   separately, for one root of an opted-in installation. Versioned (If-Match `"0"` first).
 * - `file_batches` / `file_batch_operations`: a project writer proposes a batch of move, merge and
 *   delete operations by relative path. The root's installation stages it: it reads the sources,
 *   keeps the proposed output bytes in its own journal and reports, per operation, the source
 *   digests, the destination's revision or expected absence, the output digest and a check
 *   (ready, overwrite, delete, collision, source_missing, refused, unsupported). The staged
 *   manifest is immutable and has a digest computed here.
 * - `file_batch_attempts`: the jobs (stage, publish, reconcile) the root's installation alone
 *   leases, with a 60-second lease and at most 3 attempts. A publish attempt names the reviewed
 *   manifest digest, the exact selection and each destructive confirmation, bound by a selection
 *   digest, and is persisted with one `pending` receipt per selected operation before anything
 *   can change on the machine (intent before mutation).
 * - `file_batch_receipts`: one per selected operation and attempt: applied, untouched,
 *   changed_source, changed_destination, refused or needs_inspection. Final once reported.
 *
 * Customer bytes and absolute paths never reach these tables: only relative names, sizes and
 * digests. Installations report through `auth.file_batch_lease` and `auth.file_batch_report`,
 * which resolve the credential with `public.worker_pool_principal` (ADR-0195).
 */

-- A relative path inside a root: non-empty components, no `.`/`..`, backslash or control chars.
CREATE FUNCTION public.file_batch_path_ok(p text) RETURNS boolean
  LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp
AS $$
  SELECT length(p) BETWEEN 1 AND 300 AND p !~ '[[:cntrl:]\\]' AND p NOT LIKE '/%'
     AND p NOT LIKE '%/' AND p NOT LIKE '%//%'
     AND ('/' || p || '/') NOT LIKE '%/../%' AND ('/' || p || '/') NOT LIKE '%/./%'
$$;

CREATE FUNCTION public.file_batch_paths_ok(p text[]) RETURNS boolean
  LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp
AS $$
  SELECT cardinality(p) BETWEEN 1 AND 20
     AND NOT EXISTS (SELECT 1 FROM unnest(p) x WHERE NOT public.file_batch_path_ok(x))
$$;
-- CHECK constraints run with the inserting role's privileges.
GRANT EXECUTE ON FUNCTION public.file_batch_path_ok(text), public.file_batch_paths_ok(text[])
  TO app_runtime;

-- ------------------------------------------------------------------ dedicated installations
CREATE TABLE folder_write_installations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  pool_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  enabled boolean NOT NULL DEFAULT true,
  changed_by uuid NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, installation_id),
  FOREIGN KEY (tenant_id, company_id, pool_id) REFERENCES worker_pools (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, pool_id, installation_id)
    REFERENCES worker_installations (tenant_id, pool_id, id),
  FOREIGN KEY (tenant_id, changed_by) REFERENCES memberships (tenant_id, user_id)
);

CREATE FUNCTION folder_write_installation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.pool_id, NEW.installation_id)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.pool_id, OLD.installation_id) THEN
    RAISE EXCEPTION 'a write opt-in keeps its installation' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW IS DISTINCT FROM OLD AND NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'a write opt-in change is the next version' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION folder_write_installation_guard() FROM PUBLIC;
CREATE TRIGGER folder_write_installations_guard BEFORE UPDATE ON folder_write_installations
  FOR EACH ROW EXECUTE FUNCTION folder_write_installation_guard();
CREATE TRIGGER folder_write_installations_no_delete BEFORE DELETE ON folder_write_installations
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ stage / publish grants
CREATE TABLE project_folder_write_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  root_id uuid NOT NULL,
  pool_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  capability text NOT NULL CHECK (capability IN ('stage','publish')),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  granted_by uuid NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by uuid,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, project_id, id),
  UNIQUE (tenant_id, project_id, root_id, capability),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, root_id) REFERENCES folder_roots (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, pool_id, installation_id)
    REFERENCES worker_installations (tenant_id, pool_id, id),
  FOREIGN KEY (tenant_id, granted_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, revoked_by) REFERENCES memberships (tenant_id, user_id),
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
);

CREATE FUNCTION project_folder_write_grant_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.project_id, NEW.root_id, NEW.pool_id,
      NEW.installation_id, NEW.capability)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.project_id, OLD.root_id,
                       OLD.pool_id, OLD.installation_id, OLD.capability) THEN
    RAISE EXCEPTION 'a write grant keeps its project, root and capability'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW IS DISTINCT FROM OLD AND NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'a write grant change is the next version' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION project_folder_write_grant_guard() FROM PUBLIC;
CREATE TRIGGER project_folder_write_grants_guard BEFORE UPDATE ON project_folder_write_grants
  FOR EACH ROW EXECUTE FUNCTION project_folder_write_grant_guard();
CREATE TRIGGER project_folder_write_grants_no_delete BEFORE DELETE ON project_folder_write_grants
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ batches and operations
CREATE TABLE file_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  root_id uuid NOT NULL,
  root_generation integer NOT NULL CHECK (root_generation >= 1),
  pool_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 120 AND title !~ '[[:cntrl:]]'
                             AND title = btrim(title)),
  status text NOT NULL DEFAULT 'staging'
    CHECK (status IN ('staging','staged','stage_failed','publishing','reconciling','published',
                      'partial','reconciliation_required','discarded')),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  manifest_digest text CHECK (manifest_digest ~ '^sha256:[0-9a-f]{64}$'),
  reason text CHECK (length(reason) BETWEEN 1 AND 300),
  idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  staged_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, project_id, id),
  UNIQUE (tenant_id, project_id, idempotency_key),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, root_id) REFERENCES folder_roots (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, pool_id, installation_id)
    REFERENCES worker_installations (tenant_id, pool_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  CHECK ((manifest_digest IS NULL) = (staged_at IS NULL)),
  CHECK (status IN ('staging','stage_failed','discarded') OR manifest_digest IS NOT NULL)
);
CREATE INDEX file_batches_company ON file_batches (tenant_id, company_id, created_at DESC);

/*
 * A batch keeps its request; its manifest digest is set once (when staged); every status change
 * is the next version. Results of an installation's work (staged, published, partial, …) are
 * recorded only by the installation transport; people move a batch to publishing, reconciling
 * or discarded.
 */
CREATE FUNCTION file_batch_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_transport boolean := current_setting('app.definer', true) = 'file-batch-transport';
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.project_id, NEW.root_id, NEW.root_generation,
      NEW.pool_id, NEW.installation_id, NEW.title, NEW.idempotency_key, NEW.created_by,
      NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.project_id, OLD.root_id,
                       OLD.root_generation, OLD.pool_id, OLD.installation_id, OLD.title,
                       OLD.idempotency_key, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'a file batch keeps its request' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.manifest_digest IS NOT NULL
     AND (NEW.manifest_digest, NEW.staged_at) IS DISTINCT FROM (OLD.manifest_digest, OLD.staged_at) THEN
    RAISE EXCEPTION 'a staged manifest is immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW IS DISTINCT FROM OLD AND NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'a file batch change is the next version' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status, NEW.status) IN (('staged','publishing'), ('partial','publishing'),
                                    ('partial','reconciling'), ('published','reconciling'),
                                    ('reconciliation_required','reconciling'),
                                    ('staged','discarded'), ('partial','discarded'),
                                    ('stage_failed','discarded'))
       OR (v_transport AND (OLD.status, NEW.status) IN (
            ('staging','staged'), ('staging','stage_failed'),
            ('publishing','published'), ('publishing','partial'), ('publishing','staged'),
            ('publishing','reconciliation_required'),
            ('reconciling','published'), ('reconciling','partial'), ('reconciling','staged'),
            ('reconciling','reconciliation_required')))) THEN
    RAISE EXCEPTION 'a file batch cannot move from % to %', OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION file_batch_guard() FROM PUBLIC;
CREATE TRIGGER file_batches_guard BEFORE UPDATE ON file_batches
  FOR EACH ROW EXECUTE FUNCTION file_batch_guard();
CREATE TRIGGER file_batches_no_delete BEFORE DELETE ON file_batches
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE file_batch_operations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal BETWEEN 1 AND 50),
  kind text NOT NULL CHECK (kind IN ('move','merge','delete')),
  sources text[] NOT NULL CHECK (public.file_batch_paths_ok(sources)),
  destination text CHECK (public.file_batch_path_ok(destination)),
  -- What the installation found when it staged the batch (NULL until staged).
  source_digests text[],
  destination_before text CHECK (destination_before = 'absent'
                                 OR destination_before ~ '^sha256:[0-9a-f]{64}$'),
  output_digest text CHECK (output_digest ~ '^sha256:[0-9a-f]{64}$'),
  output_size bigint CHECK (output_size >= 0),
  check_state text CHECK (check_state IN ('ready','overwrite','delete','collision',
                                          'source_missing','refused','unsupported')),
  check_reason text CHECK (length(check_reason) BETWEEN 1 AND 300),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, batch_id, id),
  UNIQUE (tenant_id, batch_id, ordinal),
  FOREIGN KEY (tenant_id, batch_id) REFERENCES file_batches (tenant_id, id),
  CHECK ((kind = 'delete') = (destination IS NULL)),
  CHECK (kind = 'merge' OR cardinality(sources) = 1),
  CHECK (source_digests IS NULL OR cardinality(source_digests) = cardinality(sources)),
  CHECK ((check_state IS NULL) = (source_digests IS NULL)),
  CHECK ((output_digest IS NULL) = (output_size IS NULL)),
  CHECK (check_state IS DISTINCT FROM 'ready'
         OR (kind <> 'delete' AND destination_before = 'absent' AND output_digest IS NOT NULL)),
  CHECK (check_state IS DISTINCT FROM 'overwrite'
         OR (kind <> 'delete' AND destination_before <> 'absent' AND output_digest IS NOT NULL)),
  CHECK (check_state IS DISTINCT FROM 'delete' OR kind = 'delete')
);

-- The request never changes; the staged facts are written once, by the installation transport.
CREATE FUNCTION file_batch_operation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.batch_id, NEW.ordinal, NEW.kind, NEW.sources, NEW.destination)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.batch_id, OLD.ordinal, OLD.kind, OLD.sources,
                       OLD.destination)
     OR (OLD.check_state IS NOT NULL AND NEW IS DISTINCT FROM OLD)
     OR current_setting('app.definer', true) IS DISTINCT FROM 'file-batch-transport' THEN
    RAISE EXCEPTION 'a file batch operation is immutable once staged' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION file_batch_operation_guard() FROM PUBLIC;
CREATE TRIGGER file_batch_operations_guard BEFORE UPDATE ON file_batch_operations
  FOR EACH ROW EXECUTE FUNCTION file_batch_operation_guard();
CREATE TRIGGER file_batch_operations_no_delete BEFORE DELETE ON file_batch_operations
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ attempts and receipts
CREATE TABLE file_batch_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  number integer NOT NULL CHECK (number >= 1),
  kind text NOT NULL CHECK (kind IN ('stage','publish','reconcile')),
  actor_id uuid NOT NULL,
  idempotency_key text CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  -- The stage grant (stage) or publish grant (publish, reconcile) the attempt was made under.
  grant_id uuid NOT NULL,
  grant_version integer NOT NULL,
  root_id uuid NOT NULL,
  root_generation integer NOT NULL,
  pool_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  -- The batch status to return to when the attempt ends without reaching the machine.
  prior_status text NOT NULL,
  manifest_digest text CHECK (manifest_digest ~ '^sha256:[0-9a-f]{64}$'),
  -- publish: {operations:[{operationId, confirmation}]}; reconcile: {operations:[{operationId}]}.
  selection jsonb CHECK (selection IS NULL OR (jsonb_typeof(selection) = 'object'
                                               AND octet_length(selection::text) <= 16384)),
  selection_digest text CHECK (selection_digest ~ '^sha256:[0-9a-f]{64}$'),
  reconciles uuid,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','leased','completed','failed','expired','cancelled')),
  outcome text CHECK (outcome IN ('staged','stage_failed','applied','partial','not_applied',
                                  'reconciled','refused','revoked','expired')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  lease_id uuid,
  lease_expires_at timestamptz,
  leased_at timestamptz,
  reason text CHECK (length(reason) BETWEEN 1 AND 300),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, batch_id, id),
  UNIQUE (tenant_id, batch_id, number),
  UNIQUE (tenant_id, batch_id, idempotency_key),
  FOREIGN KEY (tenant_id, project_id, batch_id) REFERENCES file_batches (tenant_id, project_id, id),
  FOREIGN KEY (tenant_id, project_id, grant_id)
    REFERENCES project_folder_write_grants (tenant_id, project_id, id),
  FOREIGN KEY (tenant_id, company_id, root_id) REFERENCES folder_roots (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, pool_id, installation_id)
    REFERENCES worker_installations (tenant_id, pool_id, id),
  FOREIGN KEY (tenant_id, actor_id) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, batch_id, reconciles) REFERENCES file_batch_attempts (tenant_id, batch_id, id),
  CHECK ((status = 'leased') = (lease_expires_at IS NOT NULL)),
  CHECK (status <> 'leased' OR (lease_id IS NOT NULL AND leased_at IS NOT NULL AND attempts >= 1)),
  CHECK ((status IN ('completed','failed','expired','cancelled')) = (finished_at IS NOT NULL)),
  CHECK ((status IN ('completed','failed','expired','cancelled')) = (outcome IS NOT NULL)),
  CHECK ((kind = 'stage') = (manifest_digest IS NULL)),
  CHECK ((kind = 'publish') = (selection_digest IS NOT NULL AND idempotency_key IS NOT NULL)),
  CHECK ((kind = 'stage') = (selection IS NULL)),
  CHECK ((kind = 'reconcile') = (reconciles IS NOT NULL))
);
-- One open attempt per batch.
CREATE UNIQUE INDEX file_batch_attempts_open ON file_batch_attempts (tenant_id, batch_id)
  WHERE status IN ('queued','leased');
CREATE INDEX file_batch_attempts_installation ON file_batch_attempts
  (tenant_id, installation_id, created_at) WHERE status IN ('queued','leased');

CREATE FUNCTION file_batch_attempt_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.project_id, NEW.batch_id, NEW.number, NEW.kind,
      NEW.actor_id, NEW.idempotency_key, NEW.grant_id, NEW.grant_version, NEW.root_id,
      NEW.root_generation, NEW.pool_id, NEW.installation_id, NEW.prior_status,
      NEW.manifest_digest, NEW.selection, NEW.selection_digest, NEW.reconciles, NEW.expires_at,
      NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.project_id, OLD.batch_id,
                       OLD.number, OLD.kind, OLD.actor_id, OLD.idempotency_key, OLD.grant_id,
                       OLD.grant_version, OLD.root_id, OLD.root_generation, OLD.pool_id,
                       OLD.installation_id, OLD.prior_status, OLD.manifest_digest, OLD.selection,
                       OLD.selection_digest, OLD.reconciles, OLD.expires_at, OLD.created_at) THEN
    RAISE EXCEPTION 'a file batch attempt keeps its request' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status IN ('completed','failed','expired','cancelled') AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'a finished file batch attempt is final' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.attempts < OLD.attempts THEN
    RAISE EXCEPTION 'file batch attempts only grow' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION file_batch_attempt_guard() FROM PUBLIC;
CREATE TRIGGER file_batch_attempts_guard BEFORE UPDATE ON file_batch_attempts
  FOR EACH ROW EXECUTE FUNCTION file_batch_attempt_guard();
CREATE TRIGGER file_batch_attempts_no_delete BEFORE DELETE ON file_batch_attempts
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE file_batch_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  attempt_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  -- The name a person typed to confirm an overwrite or delete (publish attempts only).
  confirmation text CHECK (length(confirmation) BETWEEN 1 AND 300),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','applied','untouched','changed_source','changed_destination',
                      'refused','needs_inspection')),
  destination_after text CHECK (destination_after = 'absent'
                                OR destination_after ~ '^sha256:[0-9a-f]{64}$'),
  reason text CHECK (length(reason) BETWEEN 1 AND 300),
  reported_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, attempt_id, operation_id),
  FOREIGN KEY (tenant_id, batch_id, attempt_id) REFERENCES file_batch_attempts (tenant_id, batch_id, id),
  FOREIGN KEY (tenant_id, batch_id, operation_id)
    REFERENCES file_batch_operations (tenant_id, batch_id, id),
  CHECK ((status = 'pending') = (reported_at IS NULL))
);
CREATE INDEX file_batch_receipts_batch ON file_batch_receipts (tenant_id, batch_id, operation_id);

CREATE FUNCTION file_batch_receipt_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.batch_id, NEW.attempt_id, NEW.operation_id, NEW.confirmation)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.batch_id, OLD.attempt_id, OLD.operation_id,
                       OLD.confirmation)
     OR (OLD.status <> 'pending' AND NEW IS DISTINCT FROM OLD) THEN
    RAISE EXCEPTION 'a reported receipt is final' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION file_batch_receipt_guard() FROM PUBLIC;
CREATE TRIGGER file_batch_receipts_guard BEFORE UPDATE ON file_batch_receipts
  FOR EACH ROW EXECUTE FUNCTION file_batch_receipt_guard();
CREATE TRIGGER file_batch_receipts_no_delete BEFORE DELETE ON file_batch_receipts
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ privileges and RLS
ALTER TABLE folder_write_installations ENABLE ROW LEVEL SECURITY;
ALTER TABLE folder_write_installations FORCE ROW LEVEL SECURITY;
ALTER TABLE project_folder_write_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_folder_write_grants FORCE ROW LEVEL SECURITY;
ALTER TABLE file_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE file_batches FORCE ROW LEVEL SECURITY;
ALTER TABLE file_batch_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE file_batch_operations FORCE ROW LEVEL SECURITY;
ALTER TABLE file_batch_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE file_batch_attempts FORCE ROW LEVEL SECURITY;
ALTER TABLE file_batch_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE file_batch_receipts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON folder_write_installations, project_folder_write_grants, file_batches,
              file_batch_operations, file_batch_attempts, file_batch_receipts
  FROM PUBLIC, app_runtime, aicos_worker;

CREATE POLICY folder_write_installations_read ON folder_write_installations FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY folder_write_installations_create ON folder_write_installations FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')
              AND changed_by = auth.current_user_id() AND version = 1 AND enabled);
CREATE POLICY folder_write_installations_change ON folder_write_installations FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')
              AND changed_by = auth.current_user_id());
GRANT SELECT ON folder_write_installations TO app_runtime;
GRANT INSERT (tenant_id, company_id, pool_id, installation_id, changed_by)
  ON folder_write_installations TO app_runtime;
GRANT UPDATE (version, enabled, changed_by, changed_at) ON folder_write_installations TO app_runtime;

CREATE POLICY project_folder_write_grants_read ON project_folder_write_grants FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY project_folder_write_grants_create ON project_folder_write_grants FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')
              AND granted_by = auth.current_user_id() AND revoked_at IS NULL AND version = 1);
CREATE POLICY project_folder_write_grants_change ON project_folder_write_grants FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')
              AND (revoked_by IS NULL OR revoked_by = auth.current_user_id())
              AND (revoked_at IS NOT NULL OR granted_by = auth.current_user_id()));
GRANT SELECT ON project_folder_write_grants TO app_runtime;
GRANT INSERT (tenant_id, company_id, project_id, root_id, pool_id, installation_id, capability,
              granted_by)
  ON project_folder_write_grants TO app_runtime;
GRANT UPDATE (version, granted_by, granted_at, revoked_at, revoked_by)
  ON project_folder_write_grants TO app_runtime;

-- A write grant of this project, root and capability that is in force now, for an opted-in
-- installation that is still the root's and active.
CREATE FUNCTION public.file_batch_grant_current(p_tenant uuid, p_grant uuid, p_version integer,
                                                p_capability text) RETURNS boolean
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RETURN (SELECT EXISTS (
    SELECT 1 FROM public.project_folder_write_grants g
      JOIN public.folder_roots f ON f.tenant_id = g.tenant_id AND f.id = g.root_id
      JOIN public.worker_installations i ON i.tenant_id = g.tenant_id AND i.id = g.installation_id
      JOIN public.folder_write_installations w
        ON w.tenant_id = g.tenant_id AND w.installation_id = g.installation_id
     WHERE g.tenant_id = p_tenant AND g.id = p_grant AND g.version = p_version
       AND g.capability = p_capability AND g.revoked_at IS NULL
       AND f.status = 'active' AND f.installation_id = g.installation_id
       AND i.status = 'active' AND w.enabled));
END $$;
REVOKE ALL ON FUNCTION public.file_batch_grant_current(uuid, uuid, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.file_batch_grant_current(uuid, uuid, integer, text) TO app_runtime;

CREATE POLICY file_batches_read ON file_batches FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY file_batches_create ON file_batches FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member')
              AND created_by = auth.current_user_id() AND status = 'staging' AND version = 1
              AND manifest_digest IS NULL);
CREATE POLICY file_batches_change ON file_batches FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member'))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND status IN ('publishing','reconciling','discarded'));
GRANT SELECT ON file_batches TO app_runtime;
GRANT INSERT (tenant_id, company_id, project_id, root_id, root_generation, pool_id,
              installation_id, title, idempotency_key, created_by)
  ON file_batches TO app_runtime;
GRANT UPDATE (status, version, updated_at) ON file_batches TO app_runtime;

CREATE POLICY file_batch_operations_read ON file_batch_operations FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY file_batch_operations_create ON file_batch_operations FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND source_digests IS NULL AND check_state IS NULL
              AND EXISTS (SELECT 1 FROM file_batches b
                           WHERE b.tenant_id = file_batch_operations.tenant_id
                             AND b.id = file_batch_operations.batch_id AND b.status = 'staging'
                             AND b.created_by = auth.current_user_id()));
GRANT SELECT ON file_batch_operations TO app_runtime;
GRANT INSERT (tenant_id, batch_id, ordinal, kind, sources, destination)
  ON file_batch_operations TO app_runtime;

CREATE POLICY file_batch_attempts_read ON file_batch_attempts FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY file_batch_attempts_create ON file_batch_attempts FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member')
              AND actor_id = auth.current_user_id() AND status = 'queued' AND attempts = 0
              AND expires_at <= now() + interval '15 minutes'
              AND public.file_batch_grant_current(tenant_id, grant_id, grant_version,
                    CASE WHEN kind = 'stage' THEN 'stage' ELSE 'publish' END));
GRANT SELECT ON file_batch_attempts TO app_runtime;
GRANT INSERT (tenant_id, company_id, project_id, batch_id, number, kind, actor_id,
              idempotency_key, grant_id, grant_version, root_id, root_generation, pool_id,
              installation_id, prior_status, manifest_digest, selection, selection_digest,
              reconciles, expires_at)
  ON file_batch_attempts TO app_runtime;

CREATE POLICY file_batch_receipts_read ON file_batch_receipts FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY file_batch_receipts_create ON file_batch_receipts FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND status = 'pending'
              AND EXISTS (SELECT 1 FROM file_batch_attempts a
                           WHERE a.tenant_id = file_batch_receipts.tenant_id
                             AND a.id = file_batch_receipts.attempt_id AND a.status = 'queued'
                             AND a.actor_id = auth.current_user_id()));
GRANT SELECT ON file_batch_receipts TO app_runtime;
GRANT INSERT (tenant_id, batch_id, attempt_id, operation_id, confirmation)
  ON file_batch_receipts TO app_runtime;

-- Definer access (installation credential, no tenant context).
CREATE POLICY folder_write_installations_definer ON folder_write_installations FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'file-batch-transport');
CREATE POLICY project_folder_write_grants_definer ON project_folder_write_grants FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'file-batch-transport');
CREATE POLICY file_batches_definer ON file_batches FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'file-batch-transport')
  WITH CHECK (current_setting('app.definer', true) = 'file-batch-transport');
CREATE POLICY file_batch_operations_definer ON file_batch_operations FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'file-batch-transport')
  WITH CHECK (current_setting('app.definer', true) = 'file-batch-transport');
CREATE POLICY file_batch_attempts_definer ON file_batch_attempts FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'file-batch-transport')
  WITH CHECK (current_setting('app.definer', true) = 'file-batch-transport');
CREATE POLICY file_batch_receipts_definer ON file_batch_receipts FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'file-batch-transport')
  WITH CHECK (current_setting('app.definer', true) = 'file-batch-transport');
CREATE POLICY folder_roots_batch_definer ON folder_roots FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'file-batch-transport');
CREATE POLICY worker_installations_batch_definer ON worker_installations FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'file-batch-transport');

-- ------------------------------------------------------------------ installation functions

-- The canonical manifest text both the installation and the database digest.
CREATE FUNCTION public.file_batch_manifest_digest(p_tenant uuid, p_batch uuid) RETURNS text
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RETURN (SELECT 'sha256:' || encode(sha256(convert_to(
           'aicos file batch manifest v1' || chr(10) || b.id::text || chr(10) || f.handle::text
           || chr(10) || b.root_generation::text || chr(10)
           || coalesce((SELECT string_agg(
                 'op ' || o.id::text || ' ' || o.kind || ' ' || o.check_state || chr(10)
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
REVOKE ALL ON FUNCTION public.file_batch_manifest_digest(uuid, uuid) FROM PUBLIC;

-- Whether the attempt may still reach the machine: its grant, root and installation are current.
CREATE FUNCTION public.file_batch_attempt_current(p_tenant uuid, p_attempt uuid) RETURNS boolean
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RETURN (SELECT EXISTS (
    SELECT 1 FROM public.file_batch_attempts a
      JOIN public.folder_roots f ON f.tenant_id = a.tenant_id AND f.id = a.root_id
     WHERE a.tenant_id = p_tenant AND a.id = p_attempt
       AND f.generation = a.root_generation AND f.installation_id = a.installation_id
       AND public.file_batch_grant_current(a.tenant_id, a.grant_id, a.grant_version,
             CASE WHEN a.kind = 'stage' THEN 'stage' ELSE 'publish' END)));
END $$;
REVOKE ALL ON FUNCTION public.file_batch_attempt_current(uuid, uuid) FROM PUBLIC;

/*
 * Settles the batch after an attempt ended. Stage: staged or stage_failed. Publish/reconcile:
 * needs_inspection anywhere in the attempt → reconciliation_required; every receipt applied →
 * published; anything applied (now or before) → partial; otherwise back to staged. An attempt
 * that never reached the machine returns the batch to its prior status; one that was leased and
 * then lost leaves the outcome unknown → reconciliation_required.
 */
CREATE FUNCTION public.file_batch_settle(p_tenant uuid, p_attempt uuid, p_reached boolean)
  RETURNS void LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE a record; v_status text; v_total int; v_applied int; v_inspect int; v_pending int;
        v_ever boolean;
BEGIN
  SELECT * INTO a FROM public.file_batch_attempts x WHERE x.tenant_id = p_tenant AND x.id = p_attempt;
  IF a.kind = 'stage' THEN
    v_status := CASE WHEN a.outcome = 'staged' THEN 'staged' ELSE 'stage_failed' END;
  ELSE
    SELECT count(*), count(*) FILTER (WHERE r.status = 'applied'),
           count(*) FILTER (WHERE r.status = 'needs_inspection'),
           count(*) FILTER (WHERE r.status = 'pending')
      INTO v_total, v_applied, v_inspect, v_pending
      FROM public.file_batch_receipts r WHERE r.tenant_id = p_tenant AND r.attempt_id = a.id;
    SELECT EXISTS (SELECT 1 FROM public.file_batch_receipts r
                    WHERE r.tenant_id = p_tenant AND r.batch_id = a.batch_id
                      AND r.attempt_id <> a.id AND r.status = 'applied')
      INTO v_ever;
    IF v_pending > 0 AND p_reached THEN
      v_status := 'reconciliation_required';
    ELSIF v_pending > 0 THEN
      UPDATE public.file_batch_receipts r
         SET status = 'untouched', reported_at = now(),
             reason = 'The attempt ended before the installation received it.'
       WHERE r.tenant_id = p_tenant AND r.attempt_id = a.id AND r.status = 'pending';
      v_status := a.prior_status;
    ELSIF v_inspect > 0 THEN
      v_status := 'reconciliation_required';
    ELSIF v_applied = v_total AND v_total > 0 THEN
      v_status := 'published';
    ELSIF v_applied > 0 OR v_ever THEN
      v_status := 'partial';
    ELSE
      v_status := 'staged';
    END IF;
  END IF;
  UPDATE public.file_batches b
     SET status = v_status, version = b.version + 1, updated_at = now(),
         reason = CASE WHEN a.kind = 'stage' AND v_status = 'stage_failed' THEN a.reason
                       ELSE b.reason END
   WHERE b.tenant_id = p_tenant AND b.id = a.batch_id AND b.status <> v_status;
END $$;
REVOKE ALL ON FUNCTION public.file_batch_settle(uuid, uuid, boolean) FROM PUBLIC;

/*
 * Leases the oldest open attempt for the calling installation. Attempts past their deadline
 * expire; attempts whose grant, root or installation changed before they reached the machine are
 * cancelled as revoked. Outcomes: leased, none, installation_required, wrong_installation.
 */
CREATE FUNCTION auth.file_batch_lease(p_token_sha256 text, p_installation_id uuid)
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
            SELECT coalesce(jsonb_agg(jsonb_build_object('operationId', o.id, 'kind', o.kind,
                                                         'sources', to_jsonb(o.sources),
                                                         'destination', o.destination)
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

/*
 * Renews, records a receipt of, completes or fails an attempt the calling installation holds.
 * Outcomes: accepted, not_found, wrong_installation, finished, lease_lost, revoked, invalid,
 * installation_required. `proceed` (renew, receipt) is false once the attempt's grant, root or
 * installation changed: the installation stops before its next change and completes with what it
 * did. A stage answer is discarded when its grant changed; publication receipts are facts and
 * are always kept.
 */
CREATE FUNCTION auth.file_batch_report(p_token_sha256 text, p_installation_id uuid,
    p_attempt_id uuid, p_lease_id uuid, p_action text, p_payload jsonb, p_reason text)
  RETURNS TABLE (outcome text, lease_expires_at timestamptz, proceed boolean)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_pool uuid; v_tenant uuid; v_company uuid; v_inst uuid;
  a record; v_outcome text; v_expires timestamptz; v_current boolean; v_digest text;
  v_n integer; v_bad boolean;
BEGIN
  IF p_token_sha256 IS NULL OR p_installation_id IS NULL OR p_attempt_id IS NULL
     OR p_action IS NULL OR p_action NOT IN ('renew','receipt','complete','fail') THEN
    RETURN;
  END IF;
  SELECT x.pool_id, x.tenant_id, x.company_id, x.installation_id
    INTO v_pool, v_tenant, v_company, v_inst
    FROM public.worker_pool_principal(p_token_sha256) x;
  IF v_pool IS NULL THEN
    RETURN;
  END IF;
  IF v_inst IS NULL THEN
    RETURN QUERY SELECT 'installation_required'::text, NULL::timestamptz, false;
    RETURN;
  END IF;
  IF v_inst <> p_installation_id THEN
    RETURN QUERY SELECT 'wrong_installation'::text, NULL::timestamptz, false;
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'file-batch-transport', true);
  SELECT * INTO a FROM public.file_batch_attempts x
   WHERE x.tenant_id = v_tenant AND x.id = p_attempt_id FOR UPDATE;
  v_current := a.id IS NOT NULL AND public.file_batch_attempt_current(v_tenant, a.id);
  IF a.id IS NULL THEN
    v_outcome := 'not_found';
  ELSIF a.installation_id <> v_inst THEN
    v_outcome := 'wrong_installation';
  ELSIF a.status IN ('completed','failed','expired','cancelled') THEN
    v_outcome := 'finished';
  ELSIF a.status <> 'leased' OR a.lease_id IS DISTINCT FROM p_lease_id
        OR a.lease_expires_at <= now() THEN
    v_outcome := 'lease_lost';
  ELSIF a.kind = 'stage' AND (a.expires_at <= now() OR NOT v_current) THEN
    UPDATE public.file_batch_attempts x
       SET status = CASE WHEN a.expires_at <= now() THEN 'expired' ELSE 'cancelled' END,
           outcome = CASE WHEN a.expires_at <= now() THEN 'expired' ELSE 'revoked' END,
           lease_expires_at = NULL, finished_at = now(),
           reason = CASE WHEN a.expires_at <= now()
                         THEN 'The installation answered after the attempt expired.'
                         ELSE 'The grant, folder or installation changed before the answer arrived.' END
     WHERE x.id = a.id;
    PERFORM public.file_batch_settle(v_tenant, a.id, true);
    v_outcome := CASE WHEN a.expires_at <= now() THEN 'finished' ELSE 'revoked' END;
  ELSIF p_action = 'renew' THEN
    UPDATE public.file_batch_attempts x
       SET lease_expires_at = LEAST(now() + interval '60 seconds', x.expires_at)
     WHERE x.id = a.id RETURNING x.lease_expires_at INTO v_expires;
    v_outcome := 'accepted';
  ELSIF p_action = 'receipt' THEN
    -- {operationId, status, destinationAfter, reason}
    IF a.kind = 'stage' OR p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object'
       OR (SELECT count(*) FROM jsonb_object_keys(p_payload)) <> 4
       OR NOT (p_payload ?& ARRAY['operationId','status','destinationAfter','reason'])
       OR p_payload->>'status' IS NULL
       OR p_payload->>'status' NOT IN ('applied','untouched','changed_source',
                                       'changed_destination','refused','needs_inspection')
       OR (a.kind = 'reconcile' AND p_payload->>'status' NOT IN ('applied','untouched','needs_inspection'))
       OR (jsonb_typeof(p_payload->'destinationAfter') <> 'null'
           AND p_payload->>'destinationAfter' !~ '^(absent|sha256:[0-9a-f]{64})$')
       OR (jsonb_typeof(p_payload->'reason') <> 'null'
           AND length(p_payload->>'reason') NOT BETWEEN 1 AND 300)
       OR p_payload->>'operationId' !~ '^[0-9a-f-]{36}$' THEN
      v_outcome := 'invalid';
    ELSE
      UPDATE public.file_batch_receipts r
         SET status = p_payload->>'status',
             destination_after = p_payload->>'destinationAfter',
             reason = p_payload->>'reason', reported_at = now()
       WHERE r.tenant_id = v_tenant AND r.attempt_id = a.id
         AND r.operation_id = (p_payload->>'operationId')::uuid AND r.status = 'pending';
      GET DIAGNOSTICS v_n = ROW_COUNT;
      IF v_n = 1 OR EXISTS (SELECT 1 FROM public.file_batch_receipts r
                             WHERE r.tenant_id = v_tenant AND r.attempt_id = a.id
                               AND r.operation_id = (p_payload->>'operationId')::uuid
                               AND r.status = p_payload->>'status') THEN
        v_outcome := 'accepted';
      ELSE
        v_outcome := 'invalid';
      END IF;
    END IF;
  ELSIF a.kind = 'stage' AND p_action = 'complete' THEN
    -- {manifestDigest, operations:[{operationId, sourceDigests, destinationBefore, output,
    --  check, reason}]} in the batch's order. Any malformed part makes the answer invalid and
    -- leaves nothing of it recorded.
    BEGIN
    IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object'
       OR NOT (p_payload ?& ARRAY['manifestDigest','operations'])
       OR jsonb_typeof(p_payload->'operations') <> 'array'
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_payload->'operations') e(v)
                   WHERE jsonb_typeof(e.v) <> 'object'
                      OR NOT (e.v ?& ARRAY['operationId','sourceDigests','destinationBefore',
                                           'output','check','reason'])
                      OR jsonb_typeof(e.v->'sourceDigests') <> 'array'
                      OR (jsonb_typeof(e.v->'output') = 'object'
                          AND NOT (e.v->'output' ?& ARRAY['digest','sizeBytes']))) THEN
      RAISE EXCEPTION 'malformed stage answer' USING ERRCODE = 'data_exception';
    END IF;
    WITH p AS (
      SELECT e.v, e.n FROM jsonb_array_elements(p_payload->'operations') WITH ORDINALITY e(v, n)
    ), o AS (
      SELECT o.*, row_number() OVER (ORDER BY o.ordinal) AS n
        FROM public.file_batch_operations o
       WHERE o.tenant_id = v_tenant AND o.batch_id = a.batch_id
    )
    SELECT jsonb_typeof(p_payload) <> 'object'
        OR (SELECT count(*) FROM jsonb_object_keys(p_payload)) <> 2
        OR coalesce(p_payload->>'manifestDigest', '') !~ '^sha256:[0-9a-f]{64}$'
        OR jsonb_typeof(p_payload->'operations') IS DISTINCT FROM 'array'
        OR jsonb_array_length(p_payload->'operations') <> (SELECT count(*) FROM o)
        OR EXISTS (
          SELECT 1 FROM p JOIN o ON o.n = p.n
           WHERE jsonb_typeof(p.v) <> 'object'
              OR (SELECT count(*) FROM jsonb_object_keys(p.v)) <> 6
              OR p.v->>'operationId' IS DISTINCT FROM o.id::text
              OR jsonb_typeof(p.v->'sourceDigests') IS DISTINCT FROM 'array'
              OR jsonb_array_length(p.v->'sourceDigests') <> cardinality(o.sources)
              OR EXISTS (SELECT 1 FROM jsonb_array_elements(p.v->'sourceDigests') d(x)
                          WHERE jsonb_typeof(d.x) <> 'null'
                            AND (jsonb_typeof(d.x) <> 'string'
                                 OR d.x #>> '{}' !~ '^sha256:[0-9a-f]{64}$'))
              OR (jsonb_typeof(p.v->'destinationBefore') <> 'null'
                  AND (o.destination IS NULL
                       OR p.v->>'destinationBefore' !~ '^(absent|sha256:[0-9a-f]{64})$'))
              OR (jsonb_typeof(p.v->'output') <> 'null'
                  AND (jsonb_typeof(p.v->'output') <> 'object'
                       OR (SELECT count(*) FROM jsonb_object_keys(p.v->'output')) <> 2
                       OR coalesce(p.v#>>'{output,digest}', '') !~ '^sha256:[0-9a-f]{64}$'
                       OR jsonb_typeof(p.v#>'{output,sizeBytes}') IS DISTINCT FROM 'number'
                       OR (p.v#>>'{output,sizeBytes}')::numeric < 0
                       OR (p.v#>>'{output,sizeBytes}')::numeric
                          <> trunc((p.v#>>'{output,sizeBytes}')::numeric)))
              OR p.v->>'check' IS NULL
              OR p.v->>'check' NOT IN ('ready','overwrite','delete','collision','source_missing',
                                       'refused','unsupported')
              OR (jsonb_typeof(p.v->'reason') <> 'null'
                  AND (jsonb_typeof(p.v->'reason') <> 'string'
                       OR length(p.v->>'reason') NOT BETWEEN 1 AND 300))
              -- A check that permits publication must describe everything publication needs.
              OR (p.v->>'check' IN ('ready','overwrite','delete')
                  AND EXISTS (SELECT 1 FROM jsonb_array_elements(p.v->'sourceDigests') d(x)
                               WHERE jsonb_typeof(d.x) = 'null'))
              OR (p.v->>'check' = 'ready' AND (o.kind = 'delete'
                  OR p.v->>'destinationBefore' IS DISTINCT FROM 'absent'
                  OR jsonb_typeof(p.v->'output') <> 'object'))
              OR (p.v->>'check' = 'overwrite' AND (o.kind = 'delete'
                  OR coalesce(p.v->>'destinationBefore', 'absent') = 'absent'
                  OR jsonb_typeof(p.v->'output') <> 'object'))
              OR (p.v->>'check' = 'delete' AND o.kind <> 'delete'))
      INTO v_bad;
    IF v_bad IS NOT FALSE THEN
      RAISE EXCEPTION 'invalid stage answer' USING ERRCODE = 'data_exception';
    END IF;
      UPDATE public.file_batch_operations o
         SET source_digests = ARRAY(SELECT d.x #>> '{}' FROM jsonb_array_elements(p.v->'sourceDigests') d(x)),
             destination_before = p.v->>'destinationBefore',
             output_digest = p.v#>>'{output,digest}',
             output_size = (p.v#>>'{output,sizeBytes}')::bigint,
             check_state = p.v->>'check',
             check_reason = p.v->>'reason'
        FROM jsonb_array_elements(p_payload->'operations') p(v)
       WHERE o.tenant_id = v_tenant AND o.batch_id = a.batch_id
         AND o.id::text = p.v->>'operationId';
      v_digest := public.file_batch_manifest_digest(v_tenant, a.batch_id);
      IF v_digest IS DISTINCT FROM p_payload->>'manifestDigest' THEN
        -- The installation's manifest is not the one recorded: keep nothing of it.
        RAISE EXCEPTION 'file batch manifest digest mismatch' USING ERRCODE = 'data_exception';
      END IF;
      UPDATE public.file_batches b
         SET manifest_digest = v_digest, staged_at = now(), status = 'staged',
             version = b.version + 1, updated_at = now()
       WHERE b.tenant_id = v_tenant AND b.id = a.batch_id;
      UPDATE public.file_batch_attempts x
         SET status = 'completed', outcome = 'staged', lease_expires_at = NULL, finished_at = now()
       WHERE x.id = a.id;
      v_outcome := 'accepted';
    EXCEPTION WHEN data_exception THEN
      v_outcome := 'invalid';
    END;
  ELSIF p_action IN ('complete','fail') THEN
    IF p_action = 'fail' AND (p_reason IS NULL OR length(p_reason) NOT BETWEEN 1 AND 300) THEN
      v_outcome := 'invalid';
    ELSE
      -- Whatever the installation did not report it did not touch (its journal says so).
      UPDATE public.file_batch_receipts r
         SET status = 'untouched', reported_at = now(),
             reason = coalesce(p_reason, 'The installation stopped before this change.')
       WHERE r.tenant_id = v_tenant AND r.attempt_id = a.id AND r.status = 'pending';
      UPDATE public.file_batch_attempts x
         SET status = CASE WHEN p_action = 'fail' THEN 'failed' ELSE 'completed' END,
             outcome = CASE
               WHEN p_action = 'fail' AND a.kind = 'stage' THEN 'stage_failed'
               WHEN p_action = 'fail' THEN 'refused'
               WHEN a.kind = 'reconcile' THEN 'reconciled'
               WHEN NOT EXISTS (SELECT 1 FROM public.file_batch_receipts r
                                 WHERE r.tenant_id = v_tenant AND r.attempt_id = a.id
                                   AND r.status <> 'applied') THEN 'applied'
               WHEN EXISTS (SELECT 1 FROM public.file_batch_receipts r
                             WHERE r.tenant_id = v_tenant AND r.attempt_id = a.id
                               AND r.status = 'applied') THEN 'partial'
               ELSE 'not_applied' END,
             reason = p_reason, lease_expires_at = NULL, finished_at = now()
       WHERE x.id = a.id;
      PERFORM public.file_batch_settle(v_tenant, a.id, true);
      v_outcome := 'accepted';
    END IF;
  ELSE
    v_outcome := 'invalid';
  END IF;
  PERFORM set_config('app.definer', '', true);
  RETURN QUERY SELECT v_outcome, CASE WHEN v_outcome = 'accepted' THEN v_expires END,
                      v_outcome = 'accepted' AND v_current;
END $$;

REVOKE ALL ON FUNCTION auth.file_batch_lease(text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.file_batch_report(text, uuid, uuid, uuid, text, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.file_batch_lease(text, uuid) TO app_runtime;
GRANT EXECUTE ON FUNCTION auth.file_batch_report(text, uuid, uuid, uuid, text, jsonb, text)
  TO app_runtime;
