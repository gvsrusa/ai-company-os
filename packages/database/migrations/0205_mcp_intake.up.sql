/**
 * ADR-0224: MCP intake, connection-bound OAuth and revocation (Cowork slice 07c).
 *
 * - `mcp_intake_reviews`: one reviewed manifest. Pasted JSON (or a detected installation
 *   observation) is parsed as data into sanitized candidates; only the candidates, their
 *   disposition and a digest over them are kept, never the submitted document. A review expires,
 *   is applied at most once, and only by the person who reviewed it. A detected-config review is
 *   bound to the pool, installation and the exact report it read.
 * - `mcp_intake_connections`: which connection a confirmed candidate created (source mapping).
 * - `mcp_oauth_attempts`: one single-use, expiring authorization attempt bound to actor, tenant,
 *   company, connection, issuer, client and redirect destination. Only the SHA-256 of the state
 *   is stored; the PKCE verifier never leaves the server. `consumed_at` is set before the code is
 *   exchanged, so a replayed callback is refused even when the exchange fails.
 * - `mcp_oauth_grants`: the current OAuth binding of a connection. Tokens live only in the
 *   approved credential store (`tenant_secrets`, sealed by the vault keyring); this row names
 *   them.
 * - `mcp_oauth_revocations`: revocation receipts. Revoking fences the connection and revokes the
 *   stored secrets in one transaction (the next invocation is denied); provider-side cleanup is
 *   retried with an observable disposition. Until it succeeds the token to revoke is kept
 *   re-sealed under the receipt's own vault binding, and erased once cleanup is done.
 * - `mcp_config_intake_optins` / `installation_mcp_config_reports`: an owner or admin opts one
 *   enrolled installation in to reporting sanitized MCP configuration metadata (fixed sources,
 *   names, transport, endpoint origin and path; never commands, arguments, environment values,
 *   header values or host paths). Reports are written only by
 *   `auth.worker_installation_mcp_config_report` for the installation the live credential
 *   resolves to (never the shared pool token). Freshness is derived on read.
 *
 * Every table: ENABLE + FORCE RLS for tenant + active membership; operator tables also require
 * owner or admin (`integration.manage`). Composite tenant FKs; relaxed FORCE for the owner inside
 * this migration's transaction only (0178, 0187, 0201).
 */
ALTER TABLE connections NO FORCE ROW LEVEL SECURITY;
ALTER TABLE worker_pools NO FORCE ROW LEVEL SECURITY;
ALTER TABLE worker_installations NO FORCE ROW LEVEL SECURITY;
ALTER TABLE tenant_secrets NO FORCE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------ detected configuration
CREATE FUNCTION public.mcp_config_entries_valid(p jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p IS NOT NULL AND jsonb_typeof(p) = 'array'
     AND jsonb_array_length(p) BETWEEN 0 AND 50
     AND octet_length(p::text) <= 16384
     AND NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(p) o
        WHERE jsonb_typeof(o) <> 'object'
           OR (SELECT count(*) FROM jsonb_object_keys(o)) <> 7
           OR NOT (o ?& ARRAY['source','name','transport','endpoint','hasCommand','hasEnv','hasHeaders'])
           OR (o ->> 'source') IS NULL
           OR (o ->> 'source') NOT IN ('claude_code_user','claude_code_project','cursor_user','vscode_user')
           OR (o ->> 'name') IS NULL OR (o ->> 'name') !~ '^[A-Za-z0-9_.-]{1,64}$'
           OR (o ->> 'transport') IS NULL
           OR (o ->> 'transport') NOT IN ('streamable_http','sse','stdio','websocket','unknown')
           OR jsonb_typeof(o -> 'endpoint') NOT IN ('string','null')
           OR ((o ->> 'endpoint') IS NOT NULL
               AND (length(o ->> 'endpoint') > 760
                    OR (o ->> 'endpoint') !~ '^https?://[-A-Za-z0-9.:]+(/[-A-Za-z0-9._~!$&''()*+,;=:@%/]*)?$'))
           OR jsonb_typeof(o -> 'hasCommand') <> 'boolean'
           OR jsonb_typeof(o -> 'hasEnv') <> 'boolean'
           OR jsonb_typeof(o -> 'hasHeaders') <> 'boolean')
$$;
REVOKE ALL ON FUNCTION public.mcp_config_entries_valid(jsonb) FROM PUBLIC;

CREATE TABLE mcp_config_intake_optins (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  pool_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  enabled boolean NOT NULL,
  changed_by uuid NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, installation_id),
  FOREIGN KEY (tenant_id, company_id, pool_id) REFERENCES worker_pools (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, pool_id, installation_id)
    REFERENCES worker_installations (tenant_id, pool_id, id),
  FOREIGN KEY (tenant_id, changed_by) REFERENCES memberships (tenant_id, user_id)
);

CREATE TABLE installation_mcp_config_reports (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  pool_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  report_id uuid NOT NULL,
  sequence bigint NOT NULL CHECK (sequence > 0),
  observed_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  entries jsonb NOT NULL CHECK (public.mcp_config_entries_valid(entries)),
  PRIMARY KEY (tenant_id, installation_id, report_id),
  UNIQUE (tenant_id, installation_id, sequence),
  CHECK (expires_at > received_at AND expires_at <= received_at + interval '1 hour'),
  CHECK (observed_at <= received_at + interval '1 minute'),
  FOREIGN KEY (tenant_id, company_id, pool_id) REFERENCES worker_pools (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, pool_id, installation_id)
    REFERENCES worker_installations (tenant_id, pool_id, id)
);
CREATE INDEX installation_mcp_config_reports_latest
  ON installation_mcp_config_reports (tenant_id, pool_id, installation_id, sequence DESC);
CREATE TRIGGER installation_mcp_config_reports_immutable BEFORE UPDATE ON installation_mcp_config_reports
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ reviews
CREATE TABLE mcp_intake_reviews (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('json','installation')),
  pool_id uuid,
  installation_id uuid,
  report_id uuid,
  digest text NOT NULL CHECK (digest ~ '^sha256:[0-9a-f]{64}$'),
  candidates jsonb NOT NULL CHECK (jsonb_typeof(candidates) = 'array'
                                   AND jsonb_array_length(candidates) BETWEEN 1 AND 50
                                   AND octet_length(candidates::text) <= 65536),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  applied_at timestamptz,
  receipt jsonb,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, company_id, pool_id) REFERENCES worker_pools (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, pool_id, installation_id)
    REFERENCES worker_installations (tenant_id, pool_id, id),
  CHECK ((source = 'installation') = (pool_id IS NOT NULL AND installation_id IS NOT NULL
                                       AND report_id IS NOT NULL)),
  CHECK (source = 'installation' OR (pool_id IS NULL AND installation_id IS NULL AND report_id IS NULL)),
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '1 hour'),
  CHECK ((applied_at IS NULL) = (receipt IS NULL))
);

-- A review changes once: when it is applied.
CREATE FUNCTION mcp_intake_review_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.applied_at IS NOT NULL THEN
    RAISE EXCEPTION 'an applied intake review is final' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.source, NEW.pool_id, NEW.installation_id,
      NEW.report_id, NEW.digest, NEW.candidates, NEW.created_by, NEW.created_at, NEW.expires_at)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.company_id, OLD.source, OLD.pool_id, OLD.installation_id,
      OLD.report_id, OLD.digest, OLD.candidates, OLD.created_by, OLD.created_at, OLD.expires_at) THEN
    RAISE EXCEPTION 'a reviewed manifest does not change' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION mcp_intake_review_guard() FROM PUBLIC;
CREATE TRIGGER mcp_intake_reviews_guard BEFORE UPDATE ON mcp_intake_reviews
  FOR EACH ROW EXECUTE FUNCTION mcp_intake_review_guard();

CREATE TABLE mcp_intake_connections (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  review_id uuid NOT NULL,
  candidate_key text NOT NULL CHECK (candidate_key ~ '^e[0-9]{1,2}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, connection_id),
  UNIQUE (tenant_id, review_id, candidate_key),
  FOREIGN KEY (tenant_id, company_id, connection_id) REFERENCES connections (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, review_id) REFERENCES mcp_intake_reviews (tenant_id, company_id, id)
);
CREATE TRIGGER mcp_intake_connections_immutable BEFORE UPDATE ON mcp_intake_connections
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ OAuth
CREATE TABLE mcp_oauth_attempts (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  review_id uuid,
  state_sha256 text NOT NULL UNIQUE CHECK (state_sha256 ~ '^[0-9a-f]{64}$'),
  code_verifier text NOT NULL CHECK (code_verifier ~ '^[A-Za-z0-9_-]{43,128}$'),
  issuer text NOT NULL CHECK (length(issuer) BETWEEN 8 AND 500),
  authorization_endpoint text NOT NULL CHECK (length(authorization_endpoint) BETWEEN 8 AND 1000),
  token_endpoint text NOT NULL CHECK (length(token_endpoint) BETWEEN 8 AND 1000),
  revocation_endpoint text CHECK (length(revocation_endpoint) BETWEEN 8 AND 1000),
  issuer_in_response boolean NOT NULL,
  client_id text NOT NULL CHECK (client_id ~ '^[A-Za-z0-9._:~-]{1,200}$'),
  redirect_uri text NOT NULL CHECK (length(redirect_uri) BETWEEN 8 AND 1000),
  resource text NOT NULL CHECK (length(resource) BETWEEN 8 AND 1000),
  scope text CHECK (scope ~ '^[\x21\x23-\x5B\x5D-\x7E]+( [\x21\x23-\x5B\x5D-\x7E]+)*$' AND length(scope) <= 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  outcome text NOT NULL DEFAULT 'pending'
    CHECK (outcome IN ('pending','granted','denied','exchange_failed')),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, connection_id) REFERENCES connections (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, actor_id) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, company_id, review_id) REFERENCES mcp_intake_reviews (tenant_id, company_id, id),
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '15 minutes'),
  CHECK ((outcome = 'pending') OR consumed_at IS NOT NULL)
);
CREATE INDEX mcp_oauth_attempts_connection ON mcp_oauth_attempts (tenant_id, connection_id, created_at DESC);

CREATE FUNCTION mcp_oauth_attempt_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.connection_id, NEW.actor_id, NEW.review_id,
      NEW.state_sha256, NEW.code_verifier, NEW.issuer, NEW.authorization_endpoint,
      NEW.token_endpoint, NEW.revocation_endpoint, NEW.issuer_in_response, NEW.client_id,
      NEW.redirect_uri, NEW.resource, NEW.scope, NEW.created_at, NEW.expires_at)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.company_id, OLD.connection_id, OLD.actor_id, OLD.review_id,
      OLD.state_sha256, OLD.code_verifier, OLD.issuer, OLD.authorization_endpoint,
      OLD.token_endpoint, OLD.revocation_endpoint, OLD.issuer_in_response, OLD.client_id,
      OLD.redirect_uri, OLD.resource, OLD.scope, OLD.created_at, OLD.expires_at) THEN
    RAISE EXCEPTION 'an authorization attempt keeps its binding' USING ERRCODE = 'check_violation';
  END IF;
  -- Consumed once; a consumed attempt only records how the exchange ended.
  IF OLD.consumed_at IS NOT NULL AND (NEW.consumed_at IS DISTINCT FROM OLD.consumed_at
                                      OR OLD.outcome <> 'pending') THEN
    RAISE EXCEPTION 'an authorization attempt is used once' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION mcp_oauth_attempt_guard() FROM PUBLIC;
CREATE TRIGGER mcp_oauth_attempts_guard BEFORE UPDATE ON mcp_oauth_attempts
  FOR EACH ROW EXECUTE FUNCTION mcp_oauth_attempt_guard();

CREATE TABLE mcp_oauth_grants (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  attempt_id uuid NOT NULL,
  issuer text NOT NULL,
  client_id text NOT NULL,
  revocation_endpoint text,
  access_secret text NOT NULL CHECK (access_secret ~ '^[A-Z][A-Z0-9_]{2,63}$'),
  refresh_secret text CHECK (refresh_secret ~ '^[A-Z][A-Z0-9_]{2,63}$'),
  scope text CHECK (length(scope) <= 500),
  access_expires_at timestamptz,
  granted_by uuid NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked','replaced')),
  ended_at timestamptz,
  ended_by uuid,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, connection_id) REFERENCES connections (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, attempt_id) REFERENCES mcp_oauth_attempts (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, access_secret) REFERENCES tenant_secrets (tenant_id, company_id, name),
  FOREIGN KEY (tenant_id, company_id, refresh_secret) REFERENCES tenant_secrets (tenant_id, company_id, name),
  FOREIGN KEY (tenant_id, granted_by) REFERENCES memberships (tenant_id, user_id),
  CHECK ((status = 'active') = (ended_at IS NULL AND ended_by IS NULL))
);
-- One active OAuth binding per connection; a new authorization replaces the old one.
CREATE UNIQUE INDEX mcp_oauth_grants_active ON mcp_oauth_grants (tenant_id, connection_id)
  WHERE status = 'active';

CREATE TABLE mcp_oauth_revocations (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  requested_by uuid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  -- Local invalidation is part of the revoking transaction: it is always done.
  local_disposition text NOT NULL DEFAULT 'invalidated' CHECK (local_disposition = 'invalidated'),
  provider_disposition text NOT NULL DEFAULT 'pending'
    CHECK (provider_disposition IN ('pending','revoked','failed','not_supported')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 100),
  last_attempt_at timestamptz,
  last_error text CHECK (length(last_error) <= 500),
  completed_at timestamptz,
  -- The token to revoke at the provider, re-sealed under this receipt's binding until cleanup ends.
  cleanup_hint text CHECK (cleanup_hint IN ('refresh_token','access_token')),
  cleanup_ct bytea CHECK (octet_length(cleanup_ct) BETWEEN 29 AND 16412),
  cleanup_key_ct bytea CHECK (octet_length(cleanup_key_ct) = 60),
  cleanup_key_version integer CHECK (cleanup_key_version > 0),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, connection_id) REFERENCES connections (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, grant_id) REFERENCES mcp_oauth_grants (tenant_id, id),
  FOREIGN KEY (tenant_id, requested_by) REFERENCES memberships (tenant_id, user_id),
  UNIQUE (tenant_id, grant_id),
  CHECK ((cleanup_ct IS NULL) = (cleanup_key_ct IS NULL)
         AND (cleanup_ct IS NULL) = (cleanup_key_version IS NULL)
         AND (cleanup_ct IS NULL) = (cleanup_hint IS NULL)),
  -- Token material is kept only while provider cleanup can still be retried.
  CHECK (provider_disposition IN ('pending','failed') OR cleanup_ct IS NULL),
  CHECK ((completed_at IS NOT NULL) = (provider_disposition IN ('revoked','not_supported')))
);
CREATE INDEX mcp_oauth_revocations_connection ON mcp_oauth_revocations (tenant_id, connection_id, requested_at DESC);

ALTER TABLE connections FORCE ROW LEVEL SECURITY;
ALTER TABLE worker_pools FORCE ROW LEVEL SECURITY;
ALTER TABLE worker_installations FORCE ROW LEVEL SECURITY;
ALTER TABLE tenant_secrets FORCE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------ RLS
-- Intake, OAuth and revocation are integration management: owners and admins of the tenant.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['mcp_config_intake_optins','installation_mcp_config_reports',
                           'mcp_intake_reviews','mcp_intake_connections','mcp_oauth_attempts',
                           'mcp_oauth_grants','mcp_oauth_revocations'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC, app_runtime, aicos_worker', t);
    EXECUTE format($p$CREATE POLICY %I ON %I FOR ALL TO app_runtime
      USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
             AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'))
      WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
             AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'))$p$,
      t || '_operator', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE (enabled, changed_by, changed_at) ON mcp_config_intake_optins TO app_runtime;
GRANT SELECT ON installation_mcp_config_reports TO app_runtime;
GRANT SELECT, INSERT, UPDATE (applied_at, receipt) ON mcp_intake_reviews TO app_runtime;
GRANT SELECT, INSERT ON mcp_intake_connections TO app_runtime;
GRANT SELECT, INSERT, UPDATE (consumed_at, outcome) ON mcp_oauth_attempts TO app_runtime;
GRANT SELECT, INSERT, UPDATE (status, ended_at, ended_by) ON mcp_oauth_grants TO app_runtime;
GRANT SELECT, INSERT, UPDATE (provider_disposition, attempts, last_attempt_at, last_error,
  completed_at, cleanup_hint, cleanup_ct, cleanup_key_ct, cleanup_key_version)
  ON mcp_oauth_revocations TO app_runtime;

-- Definer access for installation reports (installation credential, no tenant context).
CREATE POLICY installation_mcp_config_reports_definer ON installation_mcp_config_reports FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'mcp-config')
  WITH CHECK (current_setting('app.definer', true) = 'mcp-config');
CREATE POLICY mcp_config_intake_optins_definer ON mcp_config_intake_optins FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'mcp-config');

/*
 * One sanitized MCP configuration report of the installation the bearer digest resolves to. No
 * row: the credential is unknown, expired, or its installation or pool is revoked (401).
 * Otherwise `outcome`: `recorded`, `duplicate`, `conflict`, `out_of_order`, `mismatch` (the shared
 * pool token, or another installation's credential), `not_opted_in` (no owner or admin opted
 * this installation in), `invalid_time` or `invalid`. The last 5 reports are kept.
 */
CREATE FUNCTION auth.worker_installation_mcp_config_report(
  p_token_sha256 text, p_installation uuid, p_report uuid, p_sequence bigint,
  p_observed_at timestamptz, p_expires_in integer, p_entries jsonb)
  RETURNS TABLE (outcome text, received_at timestamptz, expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_pool uuid; v_tenant uuid; v_company uuid; v_inst uuid;
  v_old public.installation_mcp_config_reports;
  v_received timestamptz; v_expires timestamptz;
BEGIN
  IF p_installation IS NULL OR p_report IS NULL OR p_sequence IS NULL OR p_sequence <= 0
     OR p_observed_at IS NULL OR p_expires_in IS NULL OR p_expires_in NOT BETWEEN 60 AND 3600
     OR NOT public.mcp_config_entries_valid(p_entries) THEN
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
  PERFORM pg_advisory_xact_lock(hashtextextended('mcp-config:' || v_inst::text, 0));
  PERFORM set_config('app.definer', 'mcp-config', true);
  IF NOT EXISTS (SELECT 1 FROM public.mcp_config_intake_optins o
                  WHERE o.tenant_id = v_tenant AND o.installation_id = v_inst AND o.enabled) THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT 'not_opted_in'::text, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;
  SELECT * INTO v_old FROM public.installation_mcp_config_reports r
   WHERE r.tenant_id = v_tenant AND r.installation_id = v_inst AND r.report_id = p_report;
  IF FOUND THEN
    PERFORM set_config('app.definer', '', true);
    IF v_old.sequence = p_sequence AND v_old.observed_at = p_observed_at
       AND v_old.entries = p_entries
       AND v_old.expires_at = v_old.received_at + make_interval(secs => p_expires_in) THEN
      RETURN QUERY SELECT 'duplicate'::text, v_old.received_at, v_old.expires_at;
    ELSE
      RETURN QUERY SELECT 'conflict'::text, NULL::timestamptz, NULL::timestamptz;
    END IF;
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM public.installation_mcp_config_reports r
              WHERE r.tenant_id = v_tenant AND r.installation_id = v_inst
                AND r.sequence >= p_sequence) THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT 'out_of_order'::text, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;
  INSERT INTO public.installation_mcp_config_reports AS r
    (tenant_id, company_id, pool_id, installation_id, report_id, sequence, observed_at,
     received_at, expires_at, entries)
  VALUES (v_tenant, v_company, v_pool, v_inst, p_report, p_sequence, p_observed_at,
          now(), now() + make_interval(secs => p_expires_in), p_entries)
  RETURNING r.received_at, r.expires_at INTO v_received, v_expires;
  DELETE FROM public.installation_mcp_config_reports d
   WHERE d.tenant_id = v_tenant AND d.installation_id = v_inst
     AND d.sequence < (SELECT min(k.sequence) FROM (
           SELECT r.sequence FROM public.installation_mcp_config_reports r
            WHERE r.tenant_id = v_tenant AND r.installation_id = v_inst
            ORDER BY r.sequence DESC LIMIT 5) k);
  PERFORM set_config('app.definer', '', true);
  RETURN QUERY SELECT 'recorded'::text, v_received, v_expires;
END $$;
REVOKE ALL ON FUNCTION auth.worker_installation_mcp_config_report(text, uuid, uuid, bigint,
  timestamptz, integer, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.worker_installation_mcp_config_report(text, uuid, uuid, bigint,
  timestamptz, integer, jsonb) TO app_runtime;
