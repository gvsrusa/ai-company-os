/**
 * ADR-0229: mediated external harness certification on a private installation (Cowork slice 12).
 *
 * - `harness_certification_attempts`: one immutable row per certification attempt of one tuple
 *   (installation, detected binary version and executable digest, adapter and protocol version,
 *   transport, mode, runtime, effective MCP configuration digest). Every attempt keeps the
 *   prerequisite checks it was decided on, each labelled with who observed it: the platform
 *   (`platform`), the customer-managed host (`customerHost`) or nobody (`notObserved`). The API
 *   (`app_runtime`, owner/admin) can record only a `refused` attempt: live certification waits for
 *   the queue 2a isolating-runtime and 2b broker proofs, so no login role can record an executed
 *   outcome yet.
 * - `harness_certified_tuples`: a tuple that passed. Only a `passed` attempt whose pinned fields
 *   match can be certified (trigger), and no login role may insert one: today none exists.
 * - `harness_tuple_revocations`: the current revocation of a certified tuple (one per tuple).
 * - `run_harness_tuples`: the certified tuple a run was launched with. Insertion is fenced by
 *   `public.harness_tuple_fence`: a revoked, drifted (another binary/version detected), stale,
 *   offline or retired-runtime tuple, or one of a revoked installation or pool, gets no new run.
 *   No login role may insert one yet (no launch path is qualified).
 *
 * RLS: ENABLE + FORCE; owners/admins of the tenant (active members) read attempts, tuples and
 * revocations; any active member reads the tuple of a run. Composite FKs are declared against
 * FORCE RLS tables; relaxed for the owner inside this migration's transaction only (0178, 0201).
 */
ALTER TABLE worker_pools NO FORCE ROW LEVEL SECURITY;
ALTER TABLE worker_installations NO FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships NO FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs NO FORCE ROW LEVEL SECURITY;

/** The prerequisite checks an attempt was decided on (fixed names, bounded detail). */
CREATE FUNCTION public.harness_checks_valid(p jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p IS NOT NULL AND jsonb_typeof(p) = 'array'
     AND jsonb_array_length(p) BETWEEN 1 AND 16
     AND octet_length(p::text) <= 8192
     AND (SELECT count(DISTINCT c ->> 'check') FROM jsonb_array_elements(p) c) = jsonb_array_length(p)
     AND NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(p) c
        WHERE jsonb_typeof(c) <> 'object'
           OR (SELECT count(*) FROM jsonb_object_keys(c)) <> 4
           OR NOT (c ?& ARRAY['check','met','observedBy','detail'])
           OR (c ->> 'check') IS NULL
           OR (c ->> 'check') NOT IN ('installationActive','installationOnline','binaryDetected',
                                      'adapterSupportsVersion','isolatingRuntime',
                                      'brokerModelEffects','brokerToolEffects','credentialCutoff',
                                      'replacementDrain')
           OR jsonb_typeof(c -> 'met') <> 'boolean'
           OR (c ->> 'observedBy') IS NULL
           OR (c ->> 'observedBy') NOT IN ('platform','customerHost','notObserved')
           OR jsonb_typeof(c -> 'detail') <> 'string'
           OR length(c ->> 'detail') NOT BETWEEN 1 AND 300
           -- Nothing unobserved counts as met.
           OR ((c ->> 'observedBy') = 'notObserved' AND (c -> 'met') = 'true'::jsonb))
$$;
REVOKE ALL ON FUNCTION public.harness_checks_valid(jsonb) FROM PUBLIC;

CREATE FUNCTION public.harness_checks_all_met(p jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p) c WHERE (c -> 'met') <> 'true'::jsonb)
$$;
REVOKE ALL ON FUNCTION public.harness_checks_all_met(jsonb) FROM PUBLIC;
-- Pure validators: the API's inserts evaluate them in their CHECK constraints.
GRANT EXECUTE ON FUNCTION public.harness_checks_valid(jsonb), public.harness_checks_all_met(jsonb)
  TO app_runtime;

CREATE TABLE harness_certification_attempts (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  pool_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  probe text NOT NULL CHECK (probe = 'codex'),
  binary_version text NOT NULL CHECK (binary_version ~ '^[0-9][0-9A-Za-z.+_-]{0,63}$'),
  executable_sha256 text NOT NULL CHECK (executable_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  -- The inventory report the binary was pinned from (reports are pruned; kept as a reference).
  detection_report_id uuid NOT NULL,
  adapter text NOT NULL CHECK (adapter = 'codex_exec'),
  adapter_version text NOT NULL CHECK (adapter_version ~ '^[0-9]+(\.[0-9]+){0,2}$'),
  protocol_version text NOT NULL CHECK (protocol_version ~ '^[a-z][a-z0-9.-]{0,39}/[0-9]+$'),
  transport text NOT NULL CHECK (transport = 'stdio'),
  mode text NOT NULL CHECK (mode = 'readOnly'),
  runtime text CHECK (runtime ~ '^[A-Za-z0-9][A-Za-z0-9 ._:+/-]{0,99}$'),
  mcp_config_digest text CHECK (mcp_config_digest ~ '^sha256:[0-9a-f]{64}$'),
  outcome text NOT NULL CHECK (outcome IN ('refused','passed','failed','deniedTool',
    'malformedOutput','timedOut','stopped','workerLost')),
  code text NOT NULL CHECK (code ~ '^[a-z][a-z_]{1,40}$'),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 500 AND reason !~ '[[:cntrl:]]'),
  checks jsonb NOT NULL CHECK (public.harness_checks_valid(checks)),
  usage_disposition text NOT NULL CHECK (usage_disposition IN ('none','known','unknown','fenced')),
  input_tokens bigint CHECK (input_tokens >= 0),
  cached_input_tokens bigint CHECK (cached_input_tokens >= 0),
  output_tokens bigint CHECK (output_tokens >= 0),
  exit_receipt jsonb CHECK (exit_receipt IS NULL
    OR (jsonb_typeof(exit_receipt) = 'object' AND octet_length(exit_receipt::text) <= 2048)),
  cleanup_receipt jsonb CHECK (cleanup_receipt IS NULL
    OR (jsonb_typeof(cleanup_receipt) = 'object' AND octet_length(cleanup_receipt::text) <= 2048)),
  run_id uuid,
  requested_by uuid NOT NULL,
  request_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (id),
  FOREIGN KEY (tenant_id, company_id, pool_id) REFERENCES worker_pools (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, pool_id, installation_id)
    REFERENCES worker_installations (tenant_id, pool_id, id),
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, requested_by) REFERENCES memberships (tenant_id, user_id),
  -- Token counts exist exactly when usage is known.
  CHECK ((usage_disposition = 'known') = (input_tokens IS NOT NULL AND output_tokens IS NOT NULL)),
  CHECK (usage_disposition = 'known' OR (input_tokens IS NULL AND cached_input_tokens IS NULL
    AND output_tokens IS NULL)),
  -- A refusal executed nothing: no runtime, usage, exit, cleanup or run.
  CHECK (outcome <> 'refused' OR (usage_disposition = 'none' AND exit_receipt IS NULL
    AND cleanup_receipt IS NULL AND run_id IS NULL)),
  -- An executed attempt names its runtime and MCP configuration and has exit and cleanup receipts.
  CHECK (outcome = 'refused' OR (runtime IS NOT NULL AND mcp_config_digest IS NOT NULL
    AND exit_receipt IS NOT NULL AND cleanup_receipt IS NOT NULL)),
  -- Only an attempt whose every check was met can pass, and only with known or fenced usage.
  CHECK (outcome <> 'passed' OR (public.harness_checks_all_met(checks)
    AND usage_disposition IN ('known','fenced')))
);
CREATE INDEX harness_certification_attempts_installation
  ON harness_certification_attempts (tenant_id, installation_id, created_at DESC);
CREATE TRIGGER harness_certification_attempts_immutable BEFORE UPDATE OR DELETE
  ON harness_certification_attempts FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE harness_certified_tuples (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  pool_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  probe text NOT NULL,
  binary_version text NOT NULL,
  executable_sha256 text NOT NULL,
  adapter text NOT NULL,
  adapter_version text NOT NULL,
  protocol_version text NOT NULL,
  transport text NOT NULL,
  mode text NOT NULL,
  runtime text NOT NULL,
  mcp_config_digest text NOT NULL,
  attempt_id uuid NOT NULL,
  certified_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, attempt_id),
  FOREIGN KEY (tenant_id, attempt_id) REFERENCES harness_certification_attempts (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, pool_id) REFERENCES worker_pools (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, pool_id, installation_id)
    REFERENCES worker_installations (tenant_id, pool_id, id)
);
CREATE INDEX harness_certified_tuples_installation
  ON harness_certified_tuples (tenant_id, installation_id, probe, certified_at DESC);
CREATE TRIGGER harness_certified_tuples_immutable BEFORE UPDATE OR DELETE
  ON harness_certified_tuples FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- A tuple is certified only from a passed attempt whose pinned fields it repeats exactly.
CREATE FUNCTION harness_certified_tuple_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE a harness_certification_attempts;
BEGIN
  SELECT * INTO a FROM harness_certification_attempts
   WHERE tenant_id = NEW.tenant_id AND id = NEW.attempt_id;
  IF NOT FOUND OR a.outcome <> 'passed' THEN
    RAISE EXCEPTION 'a harness tuple is certified only from a passed attempt'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.company_id, NEW.pool_id, NEW.installation_id, NEW.probe, NEW.binary_version,
      NEW.executable_sha256, NEW.adapter, NEW.adapter_version, NEW.protocol_version,
      NEW.transport, NEW.mode, NEW.runtime, NEW.mcp_config_digest)
     IS DISTINCT FROM (a.company_id, a.pool_id, a.installation_id, a.probe, a.binary_version,
      a.executable_sha256, a.adapter, a.adapter_version, a.protocol_version, a.transport, a.mode,
      a.runtime, a.mcp_config_digest) THEN
    RAISE EXCEPTION 'a certified harness tuple repeats its passed attempt exactly'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER harness_certified_tuples_guard BEFORE INSERT ON harness_certified_tuples
  FOR EACH ROW EXECUTE FUNCTION harness_certified_tuple_guard();

CREATE TABLE harness_tuple_revocations (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  tuple_id uuid NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500 AND reason !~ '[[:cntrl:]]'),
  revoked_by uuid NOT NULL,
  request_id uuid NOT NULL,
  revoked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, tuple_id),
  FOREIGN KEY (tenant_id, company_id, tuple_id)
    REFERENCES harness_certified_tuples (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, revoked_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE TRIGGER harness_tuple_revocations_immutable BEFORE UPDATE OR DELETE
  ON harness_tuple_revocations FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE run_harness_tuples (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  run_id uuid NOT NULL,
  tuple_id uuid NOT NULL,
  pinned_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, run_id),
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, tuple_id)
    REFERENCES harness_certified_tuples (tenant_id, company_id, id)
);
CREATE TRIGGER run_harness_tuples_immutable BEFORE UPDATE OR DELETE
  ON run_harness_tuples FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE worker_pools FORCE ROW LEVEL SECURITY;
ALTER TABLE worker_installations FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs FORCE ROW LEVEL SECURITY;

/*
 * Why a certified tuple may not start a new run now, or NULL when it may: `unknown`, `revoked`,
 * `pool_revoked`, `installation_revoked`, `offline` (no heartbeat for 120 s), `not_detected` (the
 * installation's latest report does not detect the binary), `stale` (that report expired),
 * `drifted` (another version or executable digest is detected) or `runtime_retired`. Runs as the
 * owner under its own definer label: the caller (any active member launching a run) cannot read
 * installation reports itself. Tenant-checked against the caller's tenant context.
 */
CREATE FUNCTION public.harness_tuple_fence(p_tuple uuid) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid := auth.current_tenant_id();
  t public.harness_certified_tuples;
  v_pool text; v_inst text; v_seen timestamptz;
  v_obs jsonb; v_fresh boolean; v_reason text;
BEGIN
  IF v_tenant IS NULL OR p_tuple IS NULL OR NOT auth.is_active_member() THEN
    RETURN 'unknown';
  END IF;
  PERFORM set_config('app.definer', 'harness-fence', true);
  SELECT * INTO t FROM public.harness_certified_tuples c
   WHERE c.tenant_id = v_tenant AND c.id = p_tuple;
  IF NOT FOUND THEN
    v_reason := 'unknown';
  ELSIF EXISTS (SELECT 1 FROM public.harness_tuple_revocations r
                 WHERE r.tenant_id = v_tenant AND r.tuple_id = t.id) THEN
    v_reason := 'revoked';
  ELSE
    SELECT p.status, i.status, i.last_seen_at INTO v_pool, v_inst, v_seen
      FROM public.worker_installations i
      JOIN public.worker_pools p ON p.tenant_id = i.tenant_id AND p.id = i.pool_id
     WHERE i.tenant_id = v_tenant AND i.id = t.installation_id;
    IF v_pool IS DISTINCT FROM 'active' THEN
      v_reason := 'pool_revoked';
    ELSIF v_inst IS DISTINCT FROM 'active' THEN
      v_reason := 'installation_revoked';
    ELSIF v_seen IS NULL OR v_seen <= now() - interval '120 seconds' THEN
      v_reason := 'offline';
    ELSIF EXISTS (SELECT 1 FROM public.runtime_retirements rr
                   WHERE rr.kind = 'container_runtime' AND rr.version = t.runtime
                     AND rr.unretired_at IS NULL) THEN
      v_reason := 'runtime_retired';
    ELSE
      SELECT o, r.expires_at > now() INTO v_obs, v_fresh
        FROM public.installation_cli_reports r
        CROSS JOIN LATERAL jsonb_array_elements(r.observations) o
       WHERE r.tenant_id = v_tenant AND r.installation_id = t.installation_id
         AND r.sequence = (SELECT max(x.sequence) FROM public.installation_cli_reports x
                            WHERE x.tenant_id = v_tenant AND x.installation_id = t.installation_id)
         AND o ->> 'probe' = t.probe;
      IF v_obs IS NULL OR v_obs ->> 'status' <> 'detected' THEN
        v_reason := 'not_detected';
      ELSIF NOT v_fresh THEN
        v_reason := 'stale';
      ELSIF v_obs ->> 'executableSha256' <> t.executable_sha256
         OR v_obs ->> 'version' <> t.binary_version THEN
        v_reason := 'drifted';
      END IF;
    END IF;
  END IF;
  PERFORM set_config('app.definer', '', true);
  RETURN v_reason;
END $$;
REVOKE ALL ON FUNCTION public.harness_tuple_fence(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.harness_tuple_fence(uuid) TO app_runtime;

-- No new run is pinned to a tuple the fence refuses.
CREATE FUNCTION run_harness_tuple_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE v_reason text;
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM auth.current_tenant_id() THEN
    RAISE EXCEPTION 'a run is pinned to a harness tuple in its own tenant context'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_reason := public.harness_tuple_fence(NEW.tuple_id);
  IF v_reason IS NOT NULL THEN
    RAISE EXCEPTION 'harness tuple not launchable: %', v_reason USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER run_harness_tuples_guard BEFORE INSERT ON run_harness_tuples
  FOR EACH ROW EXECUTE FUNCTION run_harness_tuple_guard();

ALTER TABLE harness_certification_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE harness_certification_attempts FORCE ROW LEVEL SECURITY;
ALTER TABLE harness_certified_tuples ENABLE ROW LEVEL SECURITY;
ALTER TABLE harness_certified_tuples FORCE ROW LEVEL SECURITY;
ALTER TABLE harness_tuple_revocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE harness_tuple_revocations FORCE ROW LEVEL SECURITY;
ALTER TABLE run_harness_tuples ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_harness_tuples FORCE ROW LEVEL SECURITY;
REVOKE ALL ON harness_certification_attempts, harness_certified_tuples, harness_tuple_revocations,
  run_harness_tuples FROM PUBLIC, app_runtime, aicos_worker;

-- Certification is an operator view: owners and admins of the tenant, never members or auditors.
CREATE POLICY harness_certification_attempts_read ON harness_certification_attempts
  FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
-- The API records only refusals: no executed outcome until the isolation and broker proofs pass.
CREATE POLICY harness_certification_attempts_refusal ON harness_certification_attempts
  FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND requested_by = auth.current_user_id() AND outcome = 'refused'
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
CREATE POLICY harness_certified_tuples_read ON harness_certified_tuples FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
CREATE POLICY harness_tuple_revocations_read ON harness_tuple_revocations FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
CREATE POLICY harness_tuple_revocations_insert ON harness_tuple_revocations
  FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND revoked_by = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
CREATE POLICY run_harness_tuples_read ON run_harness_tuples FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
GRANT SELECT, INSERT ON harness_certification_attempts, harness_tuple_revocations TO app_runtime;
GRANT SELECT ON harness_certified_tuples, run_harness_tuples TO app_runtime;

-- The fence's definer reads (no tenant-role restriction: it decides launchability, not visibility).
CREATE POLICY harness_certified_tuples_fence ON harness_certified_tuples FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'harness-fence');
CREATE POLICY harness_tuple_revocations_fence ON harness_tuple_revocations FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'harness-fence');
CREATE POLICY worker_installations_harness_fence ON worker_installations FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'harness-fence');
CREATE POLICY worker_pools_harness_fence ON worker_pools FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'harness-fence');
CREATE POLICY installation_cli_reports_harness_fence ON installation_cli_reports
  FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'harness-fence');
