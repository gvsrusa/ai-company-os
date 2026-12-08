/**
 * ADR-0236: custom ACP agent registration, repair and per-mode certification on one enrolled
 * private installation (Cowork slice 12b).
 *
 * - `acp_registrations`: one custom ACP agent registered on one installation. Its current
 *   `revision` advances by exactly one with each repair; nothing else about it changes.
 * - `acp_registration_revisions`: immutable reviewed invocation of each revision: the absolute
 *   executable path, the structured argument vector and its digest, the transport (stdio only),
 *   the adapter and protocol, and the credential references (environment name → tenant secret
 *   id and version, never a value), with the invocation digest over all of them.
 * - `acp_registration_revocations`: the terminal revocation of a registration (one each).
 * - `acp_executable_resolutions`: what the installation found at a revision's executable path
 *   (resolved with its SHA-256, missing, not executable, failed), metadata only. Written only by
 *   `auth.worker_acp_resolution` with the installation's own credential; expires after 30 min.
 * - `acp_handshake_attempts`: immutable attempts of a revision, with the prerequisite checks
 *   they were decided on (observer-labelled, as 0212). A live handshake is execution behind the
 *   isolated job gate (queue 2a/2b), so the API (`app_runtime`) can record only `refused`.
 * - `acp_mode_certifications`: one mode of one revision that passed a bounded task after a
 *   handshake of the same revision, executable and invocation. No login role may insert one.
 * - `run_acp_modes`: the certified mode a run was launched with, fenced by
 *   `public.acp_mode_fence`. No login role may insert one yet (live launch is disabled).
 *
 * RLS: ENABLE + FORCE; owners/admins (active members) read and write registrations, revisions,
 * revocations and refused attempts; any active member reads the mode of a run. Composite FKs are
 * declared against FORCE RLS tables; relaxed for the owner inside this transaction only (0212).
 */
ALTER TABLE worker_pools NO FORCE ROW LEVEL SECURITY;
ALTER TABLE worker_installations NO FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships NO FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs NO FORCE ROW LEVEL SECURITY;

/** Structured argument vector: 0..32 strings of 1..512 characters, no control characters. */
CREATE FUNCTION public.acp_arguments_valid(p jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p IS NOT NULL AND jsonb_typeof(p) = 'array'
     AND jsonb_array_length(p) <= 32 AND octet_length(p::text) <= 8192
     AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p) a
                      WHERE jsonb_typeof(a) <> 'string'
                         OR length(a #>> '{}') NOT BETWEEN 1 AND 512
                         OR (a #>> '{}') ~ '[[:cntrl:]]')
$$;
/** Credential references: 0..8 `{env, secretId, secretName, version}`, distinct env names. */
CREATE FUNCTION public.acp_credential_refs_valid(p jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p IS NOT NULL AND jsonb_typeof(p) = 'array'
     AND jsonb_array_length(p) <= 8 AND octet_length(p::text) <= 4096
     AND (SELECT count(DISTINCT c ->> 'env') FROM jsonb_array_elements(p) c) = jsonb_array_length(p)
     AND NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(p) c
        WHERE jsonb_typeof(c) <> 'object'
           OR (SELECT count(*) FROM jsonb_object_keys(c)) <> 4
           OR NOT (c ?& ARRAY['env','secretId','secretName','version'])
           OR (c ->> 'env') IS NULL OR (c ->> 'env') !~ '^[A-Z][A-Z0-9_]{0,63}$'
           OR (c ->> 'env') IN ('PATH','HOME') OR (c ->> 'env') ~ '^(LD_|DYLD_|AICOS_)'
           OR (c ->> 'secretId') IS NULL
           OR (c ->> 'secretId') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR (c ->> 'secretName') IS NULL OR (c ->> 'secretName') !~ '^[A-Z][A-Z0-9_]{2,63}$'
           OR jsonb_typeof(c -> 'version') <> 'number' OR (c ->> 'version')::numeric < 1)
$$;
/** The prerequisite checks of a handshake attempt (fixed names; nothing unobserved is met). */
CREATE FUNCTION public.acp_checks_valid(p jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p IS NOT NULL AND jsonb_typeof(p) = 'array'
     AND jsonb_array_length(p) BETWEEN 1 AND 16 AND octet_length(p::text) <= 8192
     AND (SELECT count(DISTINCT c ->> 'check') FROM jsonb_array_elements(p) c) = jsonb_array_length(p)
     AND NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(p) c
        WHERE jsonb_typeof(c) <> 'object'
           OR (SELECT count(*) FROM jsonb_object_keys(c)) <> 4
           OR NOT (c ?& ARRAY['check','met','observedBy','detail'])
           OR (c ->> 'check') IS NULL
           OR (c ->> 'check') NOT IN ('installationActive','installationOnline',
                                      'executableResolved','transportSupported',
                                      'credentialReferencesCurrent','isolatingRuntime',
                                      'brokerModelEffects','brokerToolEffects','credentialCutoff',
                                      'replacementDrain')
           OR jsonb_typeof(c -> 'met') <> 'boolean'
           OR (c ->> 'observedBy') IS NULL
           OR (c ->> 'observedBy') NOT IN ('platform','customerHost','notObserved')
           OR jsonb_typeof(c -> 'detail') <> 'string'
           OR length(c ->> 'detail') NOT BETWEEN 1 AND 300
           OR ((c ->> 'observedBy') = 'notObserved' AND (c -> 'met') = 'true'::jsonb))
$$;
CREATE FUNCTION public.acp_checks_all_met(p jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p) c WHERE (c -> 'met') <> 'true'::jsonb)
$$;
REVOKE ALL ON FUNCTION public.acp_arguments_valid(jsonb), public.acp_credential_refs_valid(jsonb),
  public.acp_checks_valid(jsonb), public.acp_checks_all_met(jsonb) FROM PUBLIC;
-- Pure validators: the API's inserts evaluate them in their CHECK constraints.
GRANT EXECUTE ON FUNCTION public.acp_arguments_valid(jsonb), public.acp_credential_refs_valid(jsonb),
  public.acp_checks_valid(jsonb), public.acp_checks_all_met(jsonb) TO app_runtime;

CREATE TABLE acp_registrations (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  pool_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80 AND name !~ '[[:cntrl:]]'),
  revision integer NOT NULL DEFAULT 1 CHECK (revision BETWEEN 1 AND 100000),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (id),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, pool_id) REFERENCES worker_pools (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, pool_id, installation_id)
    REFERENCES worker_installations (tenant_id, pool_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX acp_registrations_installation
  ON acp_registrations (tenant_id, installation_id, created_at DESC);

CREATE TABLE acp_registration_revocations (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  registration_id uuid NOT NULL,
  revision integer NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500 AND reason !~ '[[:cntrl:]]'),
  revoked_by uuid NOT NULL,
  request_id uuid NOT NULL,
  revoked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, registration_id),
  FOREIGN KEY (tenant_id, company_id, registration_id)
    REFERENCES acp_registrations (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, revoked_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE TRIGGER acp_registration_revocations_immutable BEFORE UPDATE OR DELETE
  ON acp_registration_revocations FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- A registration keeps its scope and name; only a repair advances its revision, by one, and a
-- revoked registration is never repaired. Nothing deletes one.
CREATE FUNCTION acp_registration_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'an ACP registration is revoked, never deleted' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.pool_id, NEW.installation_id, NEW.name,
      NEW.created_by, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.pool_id, OLD.installation_id,
      OLD.name, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'an ACP registration keeps its scope and name' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.revision <> OLD.revision + 1 THEN
    RAISE EXCEPTION 'a repair advances the revision by one' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM acp_registration_revocations r
              WHERE r.tenant_id = OLD.tenant_id AND r.registration_id = OLD.id) THEN
    RAISE EXCEPTION 'a revoked ACP registration is not repaired' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER acp_registrations_guard BEFORE UPDATE OR DELETE ON acp_registrations
  FOR EACH ROW EXECUTE FUNCTION acp_registration_guard();

-- A revocation records the revision it revoked, after waiting for any repair or attempt that
-- holds the registration (so nothing is recorded against a registration revoked under it).
CREATE FUNCTION acp_registration_revocation_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE v_revision integer;
BEGIN
  SELECT revision INTO v_revision FROM acp_registrations
   WHERE tenant_id = NEW.tenant_id AND id = NEW.registration_id FOR UPDATE;
  IF v_revision IS DISTINCT FROM NEW.revision THEN
    RAISE EXCEPTION 'a revocation names the current revision' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER acp_registration_revocations_guard BEFORE INSERT ON acp_registration_revocations
  FOR EACH ROW EXECUTE FUNCTION acp_registration_revocation_guard();

CREATE TABLE acp_registration_revisions (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  registration_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision >= 1),
  executable_path text NOT NULL CHECK (executable_path ~ '^/' AND length(executable_path) <= 1024
    AND executable_path !~ '[[:cntrl:]]' AND executable_path !~ '(^|/)\.\.?(/|$)'
    AND executable_path !~ '//' AND executable_path !~ '/$'),
  arguments jsonb NOT NULL CHECK (public.acp_arguments_valid(arguments)),
  arguments_digest text NOT NULL CHECK (arguments_digest ~ '^sha256:[0-9a-f]{64}$'),
  transport text NOT NULL CHECK (transport = 'stdio'),
  adapter text NOT NULL CHECK (adapter = 'acp_stdio'),
  adapter_version text NOT NULL CHECK (adapter_version ~ '^[0-9]+(\.[0-9]+){0,2}$'),
  protocol_version text NOT NULL CHECK (protocol_version = 'acp/1'),
  credential_refs jsonb NOT NULL CHECK (public.acp_credential_refs_valid(credential_refs)),
  invocation_digest text NOT NULL CHECK (invocation_digest ~ '^sha256:[0-9a-f]{64}$'),
  created_by uuid NOT NULL,
  request_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, registration_id, revision),
  UNIQUE (tenant_id, company_id, registration_id, revision),
  FOREIGN KEY (tenant_id, company_id, registration_id)
    REFERENCES acp_registrations (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE TRIGGER acp_registration_revisions_immutable BEFORE UPDATE OR DELETE
  ON acp_registration_revisions FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- A revision row is written only for the registration's current revision.
CREATE FUNCTION acp_registration_revision_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM acp_registrations g
                  WHERE g.tenant_id = NEW.tenant_id AND g.id = NEW.registration_id
                    AND g.revision = NEW.revision) THEN
    RAISE EXCEPTION 'a revision is recorded as the registration''s current revision'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER acp_registration_revisions_guard BEFORE INSERT ON acp_registration_revisions
  FOR EACH ROW EXECUTE FUNCTION acp_registration_revision_guard();

CREATE TABLE acp_executable_resolutions (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  pool_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  registration_id uuid NOT NULL,
  revision integer NOT NULL,
  status text NOT NULL CHECK (status IN ('resolved','missing','notExecutable','failed')),
  executable_sha256 text CHECK (executable_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  observed_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  CHECK ((status = 'resolved') = (executable_sha256 IS NOT NULL)),
  CHECK (expires_at > received_at AND expires_at <= received_at + interval '1 hour'),
  FOREIGN KEY (tenant_id, company_id, registration_id, revision)
    REFERENCES acp_registration_revisions (tenant_id, company_id, registration_id, revision),
  FOREIGN KEY (tenant_id, pool_id, installation_id)
    REFERENCES worker_installations (tenant_id, pool_id, id)
);
CREATE INDEX acp_executable_resolutions_latest
  ON acp_executable_resolutions (tenant_id, registration_id, revision, received_at DESC);
CREATE TRIGGER acp_executable_resolutions_immutable BEFORE UPDATE
  ON acp_executable_resolutions FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE acp_handshake_attempts (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  pool_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  registration_id uuid NOT NULL,
  revision integer NOT NULL,
  invocation_digest text NOT NULL CHECK (invocation_digest ~ '^sha256:[0-9a-f]{64}$'),
  -- The resolution the person reviewed (null: missing or not resolved).
  executable_sha256 text CHECK (executable_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  resolution_status text CHECK (resolution_status IN ('resolved','missing','notExecutable','failed')),
  adapter text NOT NULL CHECK (adapter = 'acp_stdio'),
  adapter_version text NOT NULL CHECK (adapter_version ~ '^[0-9]+(\.[0-9]+){0,2}$'),
  protocol_version text NOT NULL CHECK (protocol_version = 'acp/1'),
  transport text NOT NULL CHECK (transport = 'stdio'),
  outcome text NOT NULL CHECK (outcome IN ('refused','handshaken','missingExecutable','offline',
    'authenticationRequired','incompatible','malformedOutput','timedOut','stopped')),
  code text NOT NULL CHECK (code ~ '^[a-z][a-z_]{1,40}$'),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 500 AND reason !~ '[[:cntrl:]]'),
  checks jsonb NOT NULL CHECK (public.acp_checks_valid(checks)),
  negotiated_protocol integer CHECK (negotiated_protocol >= 0),
  agent_info jsonb CHECK (agent_info IS NULL
    OR (jsonb_typeof(agent_info) = 'object' AND octet_length(agent_info::text) <= 512)),
  agent_capabilities jsonb CHECK (agent_capabilities IS NULL
    OR (jsonb_typeof(agent_capabilities) = 'object'
        AND octet_length(agent_capabilities::text) <= 1024)),
  auth_methods jsonb CHECK (auth_methods IS NULL
    OR (jsonb_typeof(auth_methods) = 'array' AND jsonb_array_length(auth_methods) <= 8)),
  modes jsonb CHECK (modes IS NULL
    OR (jsonb_typeof(modes) = 'array' AND jsonb_array_length(modes) <= 16
        AND octet_length(modes::text) <= 4096)),
  runtime text CHECK (runtime ~ '^[A-Za-z0-9][A-Za-z0-9 ._:+/-]{0,99}$'),
  exit_receipt jsonb CHECK (exit_receipt IS NULL
    OR (jsonb_typeof(exit_receipt) = 'object' AND octet_length(exit_receipt::text) <= 2048)),
  requested_by uuid NOT NULL,
  request_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (id),
  FOREIGN KEY (tenant_id, company_id, registration_id, revision)
    REFERENCES acp_registration_revisions (tenant_id, company_id, registration_id, revision),
  FOREIGN KEY (tenant_id, pool_id, installation_id)
    REFERENCES worker_installations (tenant_id, pool_id, id),
  FOREIGN KEY (tenant_id, requested_by) REFERENCES memberships (tenant_id, user_id),
  CHECK ((executable_sha256 IS NOT NULL) = (resolution_status IS NOT DISTINCT FROM 'resolved')),
  -- A refusal executed nothing.
  CHECK (outcome <> 'refused' OR (runtime IS NULL AND exit_receipt IS NULL
    AND negotiated_protocol IS NULL AND agent_info IS NULL AND agent_capabilities IS NULL
    AND auth_methods IS NULL AND modes IS NULL)),
  -- An executed handshake names its runtime and has an exit receipt.
  CHECK (outcome = 'refused' OR (runtime IS NOT NULL AND exit_receipt IS NOT NULL)),
  -- Only a handshake of a resolved executable with every check met negotiates facts.
  CHECK (outcome <> 'handshaken' OR (executable_sha256 IS NOT NULL AND negotiated_protocol = 1
    AND agent_capabilities IS NOT NULL AND auth_methods IS NOT NULL AND modes IS NOT NULL
    AND public.acp_checks_all_met(checks)))
);
CREATE INDEX acp_handshake_attempts_registration
  ON acp_handshake_attempts (tenant_id, registration_id, created_at DESC);
CREATE TRIGGER acp_handshake_attempts_immutable BEFORE UPDATE OR DELETE
  ON acp_handshake_attempts FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- An attempt is of the registration's current revision and invocation, and never of a revoked
-- registration: it holds the registration row against a concurrent repair or revocation.
CREATE FUNCTION acp_handshake_attempt_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE v_revision integer; v_digest text;
BEGIN
  SELECT g.revision INTO v_revision FROM acp_registrations g
   WHERE g.tenant_id = NEW.tenant_id AND g.id = NEW.registration_id FOR SHARE;
  IF v_revision IS DISTINCT FROM NEW.revision THEN
    RAISE EXCEPTION 'an attempt is of the current revision' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM acp_registration_revocations r
              WHERE r.tenant_id = NEW.tenant_id AND r.registration_id = NEW.registration_id) THEN
    RAISE EXCEPTION 'a revoked ACP registration gets no attempt' USING ERRCODE = 'check_violation';
  END IF;
  SELECT v.invocation_digest INTO v_digest FROM acp_registration_revisions v
   WHERE v.tenant_id = NEW.tenant_id AND v.registration_id = NEW.registration_id
     AND v.revision = NEW.revision;
  IF v_digest IS DISTINCT FROM NEW.invocation_digest THEN
    RAISE EXCEPTION 'an attempt repeats its revision''s invocation' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER acp_handshake_attempts_guard BEFORE INSERT ON acp_handshake_attempts
  FOR EACH ROW EXECUTE FUNCTION acp_handshake_attempt_guard();

CREATE TABLE acp_mode_certifications (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  pool_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  registration_id uuid NOT NULL,
  revision integer NOT NULL,
  mode text NOT NULL CHECK (mode ~ '^[A-Za-z0-9._:-]{1,64}$'),
  autonomy text NOT NULL CHECK (autonomy IN ('supervised','fullAuto')),
  executable_sha256 text NOT NULL CHECK (executable_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  invocation_digest text NOT NULL CHECK (invocation_digest ~ '^sha256:[0-9a-f]{64}$'),
  adapter text NOT NULL,
  adapter_version text NOT NULL,
  protocol_version text NOT NULL,
  transport text NOT NULL,
  runtime text NOT NULL,
  mcp_config_digest text NOT NULL CHECK (mcp_config_digest ~ '^sha256:[0-9a-f]{64}$'),
  handshake_attempt_id uuid NOT NULL,
  -- The receipt of the bounded task that passed in this mode (exit, usage, cleanup).
  task_receipt jsonb NOT NULL CHECK (jsonb_typeof(task_receipt) = 'object'
    AND octet_length(task_receipt::text) <= 4096),
  certified_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (id),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, handshake_attempt_id) REFERENCES acp_handshake_attempts (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, registration_id, revision)
    REFERENCES acp_registration_revisions (tenant_id, company_id, registration_id, revision),
  FOREIGN KEY (tenant_id, pool_id, installation_id)
    REFERENCES worker_installations (tenant_id, pool_id, id)
);
CREATE INDEX acp_mode_certifications_registration
  ON acp_mode_certifications (tenant_id, registration_id, revision, certified_at DESC);
CREATE TRIGGER acp_mode_certifications_immutable BEFORE UPDATE OR DELETE
  ON acp_mode_certifications FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- A mode is certified only after a handshake of the same revision, executable, invocation and
-- runtime that advertised it.
CREATE FUNCTION acp_mode_certification_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE a acp_handshake_attempts;
BEGIN
  SELECT * INTO a FROM acp_handshake_attempts
   WHERE tenant_id = NEW.tenant_id AND id = NEW.handshake_attempt_id;
  IF NOT FOUND OR a.outcome <> 'handshaken' THEN
    RAISE EXCEPTION 'a mode is certified only after a successful handshake'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.company_id, NEW.pool_id, NEW.installation_id, NEW.registration_id, NEW.revision,
      NEW.executable_sha256, NEW.invocation_digest, NEW.adapter, NEW.adapter_version,
      NEW.protocol_version, NEW.transport, NEW.runtime)
     IS DISTINCT FROM (a.company_id, a.pool_id, a.installation_id, a.registration_id, a.revision,
      a.executable_sha256, a.invocation_digest, a.adapter, a.adapter_version, a.protocol_version,
      a.transport, a.runtime) THEN
    RAISE EXCEPTION 'a mode certification repeats its handshake''s tuple'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(a.modes) m WHERE m ->> 'id' = NEW.mode) THEN
    RAISE EXCEPTION 'a certified mode is one the handshake advertised'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER acp_mode_certifications_guard BEFORE INSERT ON acp_mode_certifications
  FOR EACH ROW EXECUTE FUNCTION acp_mode_certification_guard();

CREATE TABLE run_acp_modes (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  run_id uuid NOT NULL,
  certification_id uuid NOT NULL,
  -- What the launcher selected (the fence compares it with the current registration).
  revision integer NOT NULL,
  invocation_digest text NOT NULL,
  pinned_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, run_id),
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, certification_id)
    REFERENCES acp_mode_certifications (tenant_id, company_id, id)
);
CREATE TRIGGER run_acp_modes_immutable BEFORE UPDATE OR DELETE
  ON run_acp_modes FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE worker_pools FORCE ROW LEVEL SECURITY;
ALTER TABLE worker_installations FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs FORCE ROW LEVEL SECURITY;

/*
 * Why a certified mode may not start a new run now with the selected revision and invocation,
 * or NULL when it may: `unknown`, `revoked` (the registration), `pool_revoked`,
 * `installation_revoked`, `offline`, `repaired` (the registration has a newer revision than the
 * certification), `stale_selection` (the selection names another revision or invocation),
 * `not_resolved` (no current resolution), `missing_executable`, `drifted` (another executable is
 * resolved) or `runtime_retired`. Definer: the launching member cannot read registrations.
 */
CREATE FUNCTION public.acp_mode_fence(p_certification uuid, p_revision integer, p_invocation text)
  RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid := auth.current_tenant_id();
  c public.acp_mode_certifications;
  v_current integer; v_pool text; v_inst text; v_seen timestamptz;
  v_status text; v_sha text; v_reason text;
BEGIN
  IF v_tenant IS NULL OR p_certification IS NULL OR NOT auth.is_active_member() THEN
    RETURN 'unknown';
  END IF;
  PERFORM set_config('app.definer', 'acp-fence', true);
  SELECT * INTO c FROM public.acp_mode_certifications m
   WHERE m.tenant_id = v_tenant AND m.id = p_certification;
  IF NOT FOUND THEN
    v_reason := 'unknown';
  ELSIF EXISTS (SELECT 1 FROM public.acp_registration_revocations r
                 WHERE r.tenant_id = v_tenant AND r.registration_id = c.registration_id) THEN
    v_reason := 'revoked';
  ELSE
    SELECT g.revision INTO v_current FROM public.acp_registrations g
     WHERE g.tenant_id = v_tenant AND g.id = c.registration_id;
    SELECT p.status, i.status, i.last_seen_at INTO v_pool, v_inst, v_seen
      FROM public.worker_installations i
      JOIN public.worker_pools p ON p.tenant_id = i.tenant_id AND p.id = i.pool_id
     WHERE i.tenant_id = v_tenant AND i.id = c.installation_id;
    IF v_pool IS DISTINCT FROM 'active' THEN
      v_reason := 'pool_revoked';
    ELSIF v_inst IS DISTINCT FROM 'active' THEN
      v_reason := 'installation_revoked';
    ELSIF v_seen IS NULL OR v_seen <= now() - interval '120 seconds' THEN
      v_reason := 'offline';
    ELSIF v_current IS DISTINCT FROM c.revision THEN
      v_reason := 'repaired';
    ELSIF p_revision IS DISTINCT FROM c.revision OR p_invocation IS DISTINCT FROM c.invocation_digest THEN
      v_reason := 'stale_selection';
    ELSIF EXISTS (SELECT 1 FROM public.runtime_retirements rr
                   WHERE rr.kind = 'container_runtime' AND rr.version = c.runtime
                     AND rr.unretired_at IS NULL) THEN
      v_reason := 'runtime_retired';
    ELSE
      SELECT x.status, x.executable_sha256 INTO v_status, v_sha
        FROM public.acp_executable_resolutions x
       WHERE x.tenant_id = v_tenant AND x.registration_id = c.registration_id
         AND x.revision = c.revision AND x.expires_at > now()
       ORDER BY x.received_at DESC LIMIT 1;
      IF v_status IS NULL THEN
        v_reason := 'not_resolved';
      ELSIF v_status <> 'resolved' THEN
        v_reason := 'missing_executable';
      ELSIF v_sha IS DISTINCT FROM c.executable_sha256 THEN
        v_reason := 'drifted';
      END IF;
    END IF;
  END IF;
  PERFORM set_config('app.definer', '', true);
  RETURN v_reason;
END $$;
REVOKE ALL ON FUNCTION public.acp_mode_fence(uuid, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.acp_mode_fence(uuid, integer, text) TO app_runtime;

-- No new run is pinned to a mode the fence refuses.
CREATE FUNCTION run_acp_mode_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE v_reason text;
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM auth.current_tenant_id() THEN
    RAISE EXCEPTION 'a run is pinned to an ACP mode in its own tenant context'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_reason := public.acp_mode_fence(NEW.certification_id, NEW.revision, NEW.invocation_digest);
  IF v_reason IS NOT NULL THEN
    RAISE EXCEPTION 'ACP mode not launchable: %', v_reason USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER run_acp_modes_guard BEFORE INSERT ON run_acp_modes
  FOR EACH ROW EXECUTE FUNCTION run_acp_mode_guard();

ALTER TABLE acp_registrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE acp_registrations FORCE ROW LEVEL SECURITY;
ALTER TABLE acp_registration_revocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE acp_registration_revocations FORCE ROW LEVEL SECURITY;
ALTER TABLE acp_registration_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE acp_registration_revisions FORCE ROW LEVEL SECURITY;
ALTER TABLE acp_executable_resolutions ENABLE ROW LEVEL SECURITY;
ALTER TABLE acp_executable_resolutions FORCE ROW LEVEL SECURITY;
ALTER TABLE acp_handshake_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE acp_handshake_attempts FORCE ROW LEVEL SECURITY;
ALTER TABLE acp_mode_certifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE acp_mode_certifications FORCE ROW LEVEL SECURITY;
ALTER TABLE run_acp_modes ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_acp_modes FORCE ROW LEVEL SECURITY;
REVOKE ALL ON acp_registrations, acp_registration_revocations, acp_registration_revisions,
  acp_executable_resolutions, acp_handshake_attempts, acp_mode_certifications, run_acp_modes
  FROM PUBLIC, app_runtime, aicos_worker;

-- Registration is an operator view and action: owners and admins, never members or auditors.
CREATE POLICY acp_registrations_read ON acp_registrations FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
CREATE POLICY acp_registrations_insert ON acp_registrations FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id() AND revision = 1
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
CREATE POLICY acp_registrations_repair ON acp_registrations FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'))
  WITH CHECK (tenant_id = auth.current_tenant_id());
CREATE POLICY acp_registration_revisions_read ON acp_registration_revisions FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
CREATE POLICY acp_registration_revisions_insert ON acp_registration_revisions
  FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
CREATE POLICY acp_registration_revocations_read ON acp_registration_revocations
  FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
CREATE POLICY acp_registration_revocations_insert ON acp_registration_revocations
  FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND revoked_by = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
CREATE POLICY acp_executable_resolutions_read ON acp_executable_resolutions
  FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
CREATE POLICY acp_handshake_attempts_read ON acp_handshake_attempts FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
-- The API records only refusals: a live handshake waits for the isolation and broker proofs.
CREATE POLICY acp_handshake_attempts_refusal ON acp_handshake_attempts FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND requested_by = auth.current_user_id() AND outcome = 'refused'
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
CREATE POLICY acp_mode_certifications_read ON acp_mode_certifications FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
CREATE POLICY run_acp_modes_read ON run_acp_modes FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
GRANT SELECT, INSERT ON acp_registrations, acp_registration_revisions,
  acp_registration_revocations, acp_handshake_attempts TO app_runtime;
GRANT UPDATE (revision, updated_at) ON acp_registrations TO app_runtime;
GRANT SELECT ON acp_executable_resolutions, acp_mode_certifications, run_acp_modes TO app_runtime;

-- The fence's definer reads.
CREATE POLICY acp_mode_certifications_fence ON acp_mode_certifications FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'acp-fence');
CREATE POLICY acp_registrations_fence ON acp_registrations FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) IN ('acp-fence','acp-resolution'));
CREATE POLICY acp_registration_revocations_fence ON acp_registration_revocations
  FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) IN ('acp-fence','acp-resolution'));
CREATE POLICY acp_registration_revisions_resolution ON acp_registration_revisions
  FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'acp-resolution');
CREATE POLICY acp_executable_resolutions_definer ON acp_executable_resolutions FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) IN ('acp-fence','acp-resolution'))
  WITH CHECK (current_setting('app.definer', true) = 'acp-resolution');
CREATE POLICY worker_installations_acp_fence ON worker_installations FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'acp-fence');
CREATE POLICY worker_pools_acp_fence ON worker_pools FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'acp-fence');

/*
 * The registrations an installation resolves: each unrevoked registration of the installation
 * the bearer digest resolves to (never the shared pool token), at its current revision, with the
 * executable path only. No row: unknown credential or revoked installation/pool (401). One
 * `mismatch` row: another installation's credential or the shared pool token. Otherwise one `ok`
 * row per registration, or a single `ok` row with nulls when there is none.
 */
CREATE FUNCTION auth.worker_acp_registrations(p_token_sha256 text, p_installation uuid)
  RETURNS TABLE (outcome text, registration_id uuid, revision integer, executable_path text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_pool uuid; v_tenant uuid; v_inst uuid; v_any boolean := false; r record;
BEGIN
  SELECT p.pool_id, p.tenant_id, p.installation_id INTO v_pool, v_tenant, v_inst
    FROM public.worker_pool_principal(p_token_sha256) p;
  IF v_pool IS NULL THEN
    RETURN;
  END IF;
  IF v_inst IS NULL OR p_installation IS NULL OR v_inst <> p_installation THEN
    RETURN QUERY SELECT 'mismatch'::text, NULL::uuid, NULL::integer, NULL::text;
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'acp-resolution', true);
  FOR r IN
    SELECT g.id, g.revision AS rev, v.executable_path AS path
      FROM public.acp_registrations g
      JOIN public.acp_registration_revisions v
        ON v.tenant_id = g.tenant_id AND v.registration_id = g.id AND v.revision = g.revision
     WHERE g.tenant_id = v_tenant AND g.installation_id = v_inst
       AND NOT EXISTS (SELECT 1 FROM public.acp_registration_revocations x
                        WHERE x.tenant_id = g.tenant_id AND x.registration_id = g.id)
     ORDER BY g.created_at, g.id
     LIMIT 50
  LOOP
    v_any := true;
    outcome := 'ok'; registration_id := r.id; revision := r.rev; executable_path := r.path;
    RETURN NEXT;
  END LOOP;
  PERFORM set_config('app.definer', '', true);
  IF NOT v_any THEN
    RETURN QUERY SELECT 'ok'::text, NULL::uuid, NULL::integer, NULL::text;
  END IF;
END $$;
REVOKE ALL ON FUNCTION auth.worker_acp_registrations(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.worker_acp_registrations(text, uuid) TO app_runtime;

/*
 * One resolution of a registration revision by the installation it is registered on. No row:
 * unknown credential or revoked installation/pool (401). `outcome`: `recorded`, `mismatch`
 * (shared pool token or another installation's credential), `unknown_registration` (not this
 * installation's, or revoked), `stale_revision` (not the current revision), `invalid_time` or
 * `invalid`. Keeps the 10 latest resolutions of each registration.
 */
CREATE FUNCTION auth.worker_acp_resolution(
  p_token_sha256 text, p_installation uuid, p_registration uuid, p_revision integer,
  p_status text, p_sha256 text, p_observed_at timestamptz)
  RETURNS TABLE (outcome text, received_at timestamptz, expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_pool uuid; v_tenant uuid; v_company uuid; v_inst uuid; v_current integer;
  v_received timestamptz; v_expires timestamptz;
BEGIN
  IF p_installation IS NULL OR p_registration IS NULL OR p_revision IS NULL
     OR p_observed_at IS NULL OR p_status IS NULL
     OR p_status NOT IN ('resolved','missing','notExecutable','failed')
     OR ((p_status = 'resolved') <> (p_sha256 IS NOT NULL))
     OR (p_sha256 IS NOT NULL AND p_sha256 !~ '^sha256:[0-9a-f]{64}$') THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;
  SELECT r.pool_id, r.tenant_id, r.company_id, r.installation_id
    INTO v_pool, v_tenant, v_company, v_inst
    FROM public.worker_pool_principal(p_token_sha256) r;
  IF v_pool IS NULL THEN
    RETURN;
  END IF;
  IF v_inst IS NULL OR v_inst <> p_installation THEN
    RETURN QUERY SELECT 'mismatch'::text, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;
  IF p_observed_at > now() + interval '1 minute' OR p_observed_at < now() - interval '10 minutes' THEN
    RETURN QUERY SELECT 'invalid_time'::text, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'acp-resolution', true);
  SELECT g.revision INTO v_current FROM public.acp_registrations g
   WHERE g.tenant_id = v_tenant AND g.id = p_registration AND g.installation_id = v_inst
     AND NOT EXISTS (SELECT 1 FROM public.acp_registration_revocations x
                      WHERE x.tenant_id = g.tenant_id AND x.registration_id = g.id);
  IF v_current IS NULL THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT 'unknown_registration'::text, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;
  IF v_current <> p_revision THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT 'stale_revision'::text, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;
  INSERT INTO public.acp_executable_resolutions AS x
    (tenant_id, company_id, pool_id, installation_id, registration_id, revision, status,
     executable_sha256, observed_at, received_at, expires_at)
  VALUES (v_tenant, v_company, v_pool, v_inst, p_registration, p_revision, p_status, p_sha256,
          p_observed_at, now(), now() + interval '30 minutes')
  RETURNING x.received_at, x.expires_at INTO v_received, v_expires;
  DELETE FROM public.acp_executable_resolutions d
   WHERE d.tenant_id = v_tenant AND d.registration_id = p_registration
     AND d.id NOT IN (SELECT k.id FROM public.acp_executable_resolutions k
                       WHERE k.tenant_id = v_tenant AND k.registration_id = p_registration
                       ORDER BY k.received_at DESC, k.id DESC LIMIT 10);
  PERFORM set_config('app.definer', '', true);
  RETURN QUERY SELECT 'recorded'::text, v_received, v_expires;
END $$;
REVOKE ALL ON FUNCTION auth.worker_acp_resolution(text, uuid, uuid, integer, text, text,
  timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.worker_acp_resolution(text, uuid, uuid, integer, text, text,
  timestamptz) TO app_runtime;
