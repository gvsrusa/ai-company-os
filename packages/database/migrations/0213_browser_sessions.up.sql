/**
 * ADR-0227 addendum (Cowork 13b): open one recorded search citation in a controlled, isolated
 * browser session.
 *
 * Control plane only. No browser runtime is qualified, so the API refuses to open a session
 * unless the deployment enables isolated browsing (ADR-0227 §9), and no worker exists here to
 * claim one. These tables hold who opened what and the lifecycle a qualified worker drives:
 *
 * - `browser_sessions`: one person's session for one citation (run, tool sequence, citation
 *   number) of a recorded `web_search` receipt. It stores the source receipt's facts, the
 *   citation's origin and path (never its query string), the approved destination origins, the
 *   lifecycle state, the generation (advanced by clear, fencing every older command and worker
 *   report), the expiring worker lease (only a SHA-256 of the lease token), the runtime the worker
 *   reported and the current control holder. Owner-only: another person, even an admin, sees
 *   nothing.
 * - `browser_session_controls`: append-only control revisions (person or the run's own employee,
 *   with expiry). Stop and clear revoke agent control before they take effect.
 * - `browser_session_commands`: navigations requested by the person or, while it holds control,
 *   the run's employee. The full URL is kept only until a worker takes the command, then erased;
 *   origin and path remain. A command is fenced to one generation and one control revision.
 * - `browser_session_events`: bounded, sanitized navigation evidence reported by the worker
 *   (origin, path, disposition, reason). Never page bodies, cookies, credentials or URL queries,
 *   and kept apart from the receipt's `search_snippet`.
 * - `browser_session_receipts`: one stop or clear receipt per generation, pending until the
 *   worker reports the disposition (profile disposed or not). An unconfirmed disposal leaves the
 *   session `cleanup_unconfirmed`: quarantined until a worker confirms it.
 *
 * Workers reach these rows only through the SECURITY DEFINER functions below (granted to
 * aicos_worker), each checking the lease token and generation.
 */

CREATE TABLE browser_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  run_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  tool_seq integer NOT NULL CHECK (tool_seq > 0),
  event_seq integer NOT NULL CHECK (event_seq > 0),
  citation_ref integer NOT NULL CHECK (citation_ref BETWEEN 1 AND 999),
  citation_rank integer CHECK (citation_rank > 0),
  citation_title text NOT NULL CHECK (char_length(citation_title) <= 300),
  source_origin text NOT NULL CHECK (char_length(source_origin) BETWEEN 1 AND 300),
  source_path text NOT NULL CHECK (char_length(source_path) BETWEEN 1 AND 512),
  query text CHECK (char_length(query) <= 400),
  retrieved_at timestamptz,
  response_sha256 text CHECK (char_length(response_sha256) <= 80),
  broker_receipt_id uuid,
  connector text CHECK (char_length(connector) <= 40),
  approved_origins text[] NOT NULL CHECK (cardinality(approved_origins) BETWEEN 1 AND 8),
  state text NOT NULL CHECK (state IN ('requested', 'active', 'stopping', 'stopped', 'clearing',
    'cleared', 'worker_lost', 'isolation_failed', 'destination_denied', 'cleanup_unconfirmed')),
  state_reason text CHECK (char_length(state_reason) <= 300),
  generation integer NOT NULL DEFAULT 1 CHECK (generation > 0),
  runtime_identity text CHECK (char_length(runtime_identity) BETWEEN 1 AND 200),
  lease_token_sha256 text CHECK (lease_token_sha256 ~ '^[0-9a-f]{64}$'),
  lease_expires_at timestamptz,
  control_holder text NOT NULL DEFAULT 'person' CHECK (control_holder IN ('person', 'agent')),
  control_revision integer NOT NULL DEFAULT 1 CHECK (control_revision > 0),
  control_agent_id uuid,
  control_expires_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  CHECK ((control_holder = 'agent') = (control_agent_id IS NOT NULL AND control_expires_at IS NOT NULL)),
  CHECK ((lease_token_sha256 IS NULL) = (lease_expires_at IS NULL)),
  CHECK (event_seq = tool_seq + 2),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, control_agent_id) REFERENCES agents (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, owner_user_id) REFERENCES memberships (tenant_id, user_id)
);
-- One open session per person and citation: a repeated or concurrent open returns it.
CREATE UNIQUE INDEX browser_sessions_open
  ON browser_sessions (tenant_id, owner_user_id, run_id, tool_seq, citation_ref)
  WHERE state IN ('requested', 'active', 'stopping');
CREATE INDEX browser_sessions_run ON browser_sessions (tenant_id, run_id, created_at DESC);
CREATE INDEX browser_sessions_claimable ON browser_sessions (state, created_at)
  WHERE state IN ('requested', 'clearing', 'cleanup_unconfirmed');

-- A session is opened by the authenticated person, for a citation the run's recorded
-- `web_search` receipt actually carries, in the run's own company and project.
CREATE FUNCTION browser_session_open_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.owner_user_id IS DISTINCT FROM auth.current_user_id() THEN
    RAISE EXCEPTION 'a browser session is opened by the authenticated person'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state NOT IN ('requested', 'destination_denied') OR NEW.generation <> 1
     OR NEW.version <> 1 OR NEW.control_holder <> 'person' OR NEW.lease_token_sha256 IS NOT NULL
     OR NEW.runtime_identity IS NOT NULL THEN
    RAISE EXCEPTION 'a browser session starts requested (or denied), held by its person'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM agent_runs r
                  WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.run_id
                    AND r.company_id = NEW.company_id AND r.project_id = NEW.project_id) THEN
    RAISE EXCEPTION 'the session belongs to the run''s company and project'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM run_events ev
     WHERE ev.tenant_id = NEW.tenant_id AND ev.run_id = NEW.run_id AND ev.seq = NEW.event_seq
       AND ev.type = 'TOOL_SUCCEEDED' AND ev.payload->>'tool' = 'web_search'
       AND EXISTS (SELECT 1 FROM jsonb_array_elements(
                     CASE WHEN jsonb_typeof(ev.payload->'webRetrieval'->'citations') = 'array'
                          THEN ev.payload->'webRetrieval'->'citations' ELSE '[]'::jsonb END) c
                    WHERE c->>'ref' = NEW.citation_ref::text)
  ) THEN
    RAISE EXCEPTION 'the citation is one the run''s search receipt recorded'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION browser_session_open_check() FROM PUBLIC;
CREATE TRIGGER browser_sessions_open_check BEFORE INSERT ON browser_sessions
  FOR EACH ROW EXECUTE FUNCTION browser_session_open_check();

-- Every change advances the version by one; the generation and control revision never go back;
-- the source, owner and scope never change; and the state moves only along the lifecycle.
CREATE FUNCTION browser_session_transition(from_state text, to_state text) RETURNS boolean
  LANGUAGE sql IMMUTABLE AS $$
  SELECT from_state = to_state AND from_state NOT IN ('cleared')
      OR (from_state, to_state) IN (
        ('requested', 'active'), ('requested', 'stopped'), ('requested', 'cleared'),
        ('requested', 'clearing'), ('requested', 'worker_lost'),
        ('requested', 'isolation_failed'), ('requested', 'destination_denied'),
        ('active', 'stopping'), ('active', 'stopped'), ('active', 'clearing'),
        ('active', 'worker_lost'), ('active', 'isolation_failed'), ('active', 'destination_denied'),
        ('stopping', 'stopped'), ('stopping', 'clearing'), ('stopping', 'worker_lost'),
        ('stopping', 'isolation_failed'), ('stopping', 'destination_denied'),
        ('stopped', 'clearing'), ('stopped', 'cleared'),
        ('worker_lost', 'clearing'), ('worker_lost', 'cleared'),
        ('isolation_failed', 'clearing'), ('isolation_failed', 'cleared'),
        ('destination_denied', 'clearing'), ('destination_denied', 'cleared'),
        ('clearing', 'cleared'), ('clearing', 'cleanup_unconfirmed'),
        ('cleanup_unconfirmed', 'clearing'), ('cleanup_unconfirmed', 'cleared'))
$$;
REVOKE ALL ON FUNCTION browser_session_transition(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION browser_session_transition(text, text) TO app_runtime;

CREATE FUNCTION browser_session_update_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.version <> OLD.version + 1 OR NEW.generation < OLD.generation
     OR NEW.control_revision < OLD.control_revision
     OR NOT browser_session_transition(OLD.state, NEW.state) THEN
    RAISE EXCEPTION 'browser session % cannot move from % to %', OLD.id, OLD.state, NEW.state
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION browser_session_update_check() FROM PUBLIC;
CREATE TRIGGER browser_sessions_update_check BEFORE UPDATE ON browser_sessions
  FOR EACH ROW EXECUTE FUNCTION browser_session_update_check();
CREATE TRIGGER browser_sessions_no_delete BEFORE DELETE ON browser_sessions
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE browser_session_controls (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  session_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  holder text NOT NULL CHECK (holder IN ('person', 'agent')),
  agent_id uuid,
  expires_at timestamptz,
  reason text NOT NULL CHECK (reason IN ('granted', 'revoked', 'stopped', 'cleared')),
  changed_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, session_id, revision),
  CHECK ((holder = 'agent') = (agent_id IS NOT NULL AND expires_at IS NOT NULL)),
  CHECK ((holder = 'agent') = (reason = 'granted')),
  FOREIGN KEY (tenant_id, company_id, session_id) REFERENCES browser_sessions (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, agent_id) REFERENCES agents (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, changed_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE TRIGGER browser_session_controls_immutable BEFORE UPDATE OR DELETE ON browser_session_controls
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE browser_session_commands (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  session_id uuid NOT NULL,
  seq integer NOT NULL CHECK (seq BETWEEN 1 AND 100),
  generation integer NOT NULL CHECK (generation > 0),
  control_revision integer NOT NULL CHECK (control_revision > 0),
  actor text NOT NULL CHECK (actor IN ('person', 'agent')),
  requested_by uuid,
  target_origin text NOT NULL CHECK (char_length(target_origin) BETWEEN 1 AND 300),
  target_path text NOT NULL CHECK (char_length(target_path) BETWEEN 1 AND 512),
  -- The full address only until a worker takes the command; then erased.
  target_url text CHECK (char_length(target_url) BETWEEN 1 AND 2000),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'delivered', 'superseded')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  settled_at timestamptz,
  PRIMARY KEY (tenant_id, session_id, seq),
  CHECK ((actor = 'person') = (requested_by IS NOT NULL)),
  CHECK ((state = 'queued') = (target_url IS NOT NULL)),
  CHECK ((state = 'queued') = (settled_at IS NULL)),
  CHECK (target_url IS NULL OR left(target_url, char_length(target_origin) + 1) = target_origin || '/'),
  FOREIGN KEY (tenant_id, company_id, session_id) REFERENCES browser_sessions (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, requested_by) REFERENCES memberships (tenant_id, user_id)
);

-- A command names an approved origin of an active session at its current generation and control
-- revision, from whoever holds control (the person, or the employee while its grant is current).
CREATE FUNCTION browser_session_command_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM browser_sessions s
     WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.session_id AND s.state = 'active'
       AND s.generation = NEW.generation AND s.control_revision = NEW.control_revision
       AND NEW.target_origin = ANY (s.approved_origins)
       AND ((NEW.actor = 'person' AND s.control_holder = 'person'
             AND NEW.requested_by = s.owner_user_id)
         OR (NEW.actor = 'agent' AND s.control_holder = 'agent' AND s.control_expires_at > now()))
  ) THEN
    RAISE EXCEPTION 'only the current control holder navigates an active session within its approved origins'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION browser_session_command_check() FROM PUBLIC;
CREATE TRIGGER browser_session_commands_check BEFORE INSERT ON browser_session_commands
  FOR EACH ROW EXECUTE FUNCTION browser_session_command_check();

-- Settling only: queued -> delivered (the worker took it) or superseded; the address is erased.
CREATE FUNCTION browser_session_command_settle() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF OLD.state <> 'queued' OR NEW.state NOT IN ('delivered', 'superseded')
     OR NEW.target_url IS NOT NULL
     OR (NEW.tenant_id, NEW.company_id, NEW.session_id, NEW.seq, NEW.generation,
         NEW.control_revision, NEW.actor, NEW.requested_by, NEW.target_origin, NEW.target_path,
         NEW.created_at)
        IS DISTINCT FROM
        (OLD.tenant_id, OLD.company_id, OLD.session_id, OLD.seq, OLD.generation,
         OLD.control_revision, OLD.actor, OLD.requested_by, OLD.target_origin, OLD.target_path,
         OLD.created_at) THEN
    RAISE EXCEPTION 'a browser command is settled once' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION browser_session_command_settle() FROM PUBLIC;
CREATE TRIGGER browser_session_commands_settle BEFORE UPDATE ON browser_session_commands
  FOR EACH ROW EXECUTE FUNCTION browser_session_command_settle();
CREATE TRIGGER browser_session_commands_no_delete BEFORE DELETE ON browser_session_commands
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE browser_session_events (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  session_id uuid NOT NULL,
  seq integer NOT NULL CHECK (seq BETWEEN 1 AND 200),
  generation integer NOT NULL CHECK (generation > 0),
  actor text NOT NULL CHECK (actor IN ('person', 'agent', 'worker')),
  kind text NOT NULL CHECK (kind IN ('navigated', 'redirect_denied', 'subresource_denied',
    'destination_denied', 'blocked_action', 'timeout', 'page_error')),
  origin text CHECK (char_length(origin) <= 300),
  path text CHECK (char_length(path) <= 512),
  disposition text NOT NULL CHECK (disposition IN ('allowed', 'denied')),
  reason text CHECK (char_length(reason) <= 300),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, session_id, seq),
  CHECK ((kind = 'navigated') = (disposition = 'allowed')),
  CHECK (path IS NULL OR (position('?' IN path) = 0 AND position('#' IN path) = 0)),
  FOREIGN KEY (tenant_id, company_id, session_id) REFERENCES browser_sessions (tenant_id, company_id, id)
);
CREATE TRIGGER browser_session_events_immutable BEFORE UPDATE OR DELETE ON browser_session_events
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE browser_session_receipts (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  session_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('stop', 'clear')),
  generation integer NOT NULL CHECK (generation > 0),
  requested_by uuid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  disposition text NOT NULL CHECK (disposition IN ('pending', 'stopped', 'not_started', 'cleared',
    'nothing_to_clear', 'cleanup_unconfirmed')),
  profile_disposed boolean,
  runtime_identity text CHECK (char_length(runtime_identity) <= 200),
  reason text CHECK (char_length(reason) <= 300),
  confirmed_at timestamptz,
  PRIMARY KEY (tenant_id, session_id, kind, generation),
  CHECK ((disposition = 'pending') = (confirmed_at IS NULL)),
  CHECK (kind = 'clear' OR disposition IN ('pending', 'stopped', 'not_started')),
  CHECK (kind = 'stop' OR disposition IN ('pending', 'cleared', 'nothing_to_clear', 'cleanup_unconfirmed')),
  CHECK (disposition <> 'cleared' OR profile_disposed),
  CHECK (disposition <> 'cleanup_unconfirmed' OR NOT profile_disposed),
  FOREIGN KEY (tenant_id, company_id, session_id) REFERENCES browser_sessions (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, requested_by) REFERENCES memberships (tenant_id, user_id)
);

-- A receipt is settled from pending once; a retried disposal of a quarantined profile settles
-- `cleanup_unconfirmed` to `cleared`. Nothing else changes.
CREATE FUNCTION browser_session_receipt_settle() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT (OLD.disposition = 'pending' OR (OLD.disposition = 'cleanup_unconfirmed'
                                           AND NEW.disposition = 'cleared'))
     OR (NEW.tenant_id, NEW.company_id, NEW.session_id, NEW.kind, NEW.generation,
         NEW.requested_by, NEW.requested_at)
        IS DISTINCT FROM
        (OLD.tenant_id, OLD.company_id, OLD.session_id, OLD.kind, OLD.generation,
         OLD.requested_by, OLD.requested_at) THEN
    RAISE EXCEPTION 'a browser session receipt is settled once' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION browser_session_receipt_settle() FROM PUBLIC;
CREATE TRIGGER browser_session_receipts_settle BEFORE UPDATE ON browser_session_receipts
  FOR EACH ROW EXECUTE FUNCTION browser_session_receipt_settle();
CREATE TRIGGER browser_session_receipts_no_delete BEFORE DELETE ON browser_session_receipts
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE browser_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE browser_sessions FORCE ROW LEVEL SECURITY;
ALTER TABLE browser_session_controls ENABLE ROW LEVEL SECURITY;
ALTER TABLE browser_session_controls FORCE ROW LEVEL SECURITY;
ALTER TABLE browser_session_commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE browser_session_commands FORCE ROW LEVEL SECURITY;
ALTER TABLE browser_session_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE browser_session_events FORCE ROW LEVEL SECURITY;
ALTER TABLE browser_session_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE browser_session_receipts FORCE ROW LEVEL SECURITY;

-- People: the session's own person, while an active member of the tenant.
CREATE POLICY browser_sessions_owner ON browser_sessions FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND owner_user_id = auth.current_user_id())
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND owner_user_id = auth.current_user_id());
CREATE POLICY browser_session_controls_owner ON browser_session_controls FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM browser_sessions s
                      WHERE s.tenant_id = browser_session_controls.tenant_id
                        AND s.id = browser_session_controls.session_id))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND changed_by = auth.current_user_id()
              AND EXISTS (SELECT 1 FROM browser_sessions s
                           WHERE s.tenant_id = browser_session_controls.tenant_id
                             AND s.id = browser_session_controls.session_id));
CREATE POLICY browser_session_commands_owner ON browser_session_commands FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM browser_sessions s
                      WHERE s.tenant_id = browser_session_commands.tenant_id
                        AND s.id = browser_session_commands.session_id))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND EXISTS (SELECT 1 FROM browser_sessions s
                           WHERE s.tenant_id = browser_session_commands.tenant_id
                             AND s.id = browser_session_commands.session_id));
CREATE POLICY browser_session_events_owner ON browser_session_events FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM browser_sessions s
                      WHERE s.tenant_id = browser_session_events.tenant_id
                        AND s.id = browser_session_events.session_id));
CREATE POLICY browser_session_receipts_owner ON browser_session_receipts FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM browser_sessions s
                      WHERE s.tenant_id = browser_session_receipts.tenant_id
                        AND s.id = browser_session_receipts.session_id))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND requested_by = auth.current_user_id()
              AND EXISTS (SELECT 1 FROM browser_sessions s
                           WHERE s.tenant_id = browser_session_receipts.tenant_id
                             AND s.id = browser_session_receipts.session_id));

-- Workers: only inside the SECURITY DEFINER functions below, which mark themselves.
CREATE POLICY browser_sessions_worker ON browser_sessions FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'browser-worker')
  WITH CHECK (current_setting('app.definer', true) = 'browser-worker');
CREATE POLICY browser_session_commands_worker ON browser_session_commands FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'browser-worker')
  WITH CHECK (current_setting('app.definer', true) = 'browser-worker');
CREATE POLICY browser_session_events_worker ON browser_session_events FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'browser-worker')
  WITH CHECK (current_setting('app.definer', true) = 'browser-worker');
CREATE POLICY browser_session_receipts_worker ON browser_session_receipts FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'browser-worker')
  WITH CHECK (current_setting('app.definer', true) = 'browser-worker');
CREATE POLICY browser_session_controls_worker ON browser_session_controls FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'browser-worker');
-- The run's recorded citation, read by the claim to hand the worker its first address.
CREATE POLICY run_events_browser_worker ON run_events FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'browser-worker');

REVOKE ALL ON browser_sessions, browser_session_controls, browser_session_commands,
  browser_session_events, browser_session_receipts FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT,
  INSERT (tenant_id, company_id, project_id, run_id, owner_user_id, tool_seq, event_seq,
          citation_ref, citation_rank, citation_title, source_origin, source_path, query,
          retrieved_at, response_sha256, broker_receipt_id, connector, approved_origins, state,
          state_reason),
  UPDATE (state, state_reason, generation, lease_token_sha256, lease_expires_at, control_holder,
          control_revision, control_agent_id, control_expires_at, version)
  ON browser_sessions TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, session_id, revision, holder, agent_id, expires_at, reason,
          changed_by)
  ON browser_session_controls TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, session_id, seq, generation, control_revision, actor,
          requested_by, target_origin, target_path, target_url),
  UPDATE (state, target_url, settled_at)
  ON browser_session_commands TO app_runtime;
GRANT SELECT ON browser_session_events TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, session_id, kind, generation, requested_by, disposition,
          profile_disposed, reason, confirmed_at)
  ON browser_session_receipts TO app_runtime;

-- ---------------------------------------------------------------------------------------------
-- Worker interface (frozen for the isolated browser worker; no qualified worker exists yet).
-- A worker proves its lease with the token it chose at claim; only its SHA-256 is stored.

-- How long an unclaimed request waits for a worker before it is reported lost.
CREATE FUNCTION browser_session_claim_window() RETURNS interval LANGUAGE sql IMMUTABLE
  AS $$ SELECT interval '2 minutes' $$;
REVOKE ALL ON FUNCTION browser_session_claim_window() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION browser_session_claim_window() TO app_runtime;

-- Claims the oldest session that needs a worker: a fresh request (purpose `browse`, with the
-- citation's address) or a clear whose profile still needs disposal (purpose `dispose`).
CREATE FUNCTION browser_session_claim(p_runtime text, p_token_sha256 text, p_lease_seconds integer)
  RETURNS TABLE (session_id uuid, tenant_id uuid, generation integer, purpose text,
                 source_url text, approved_origins text[])
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_prev text;
  s public.browser_sessions;
  v_url text;
BEGIN
  IF p_runtime IS NULL OR char_length(p_runtime) NOT BETWEEN 1 AND 200
     OR p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$'
     OR p_lease_seconds NOT BETWEEN 5 AND 300 THEN
    RAISE EXCEPTION 'invalid browser worker claim' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_prev := coalesce(current_setting('app.definer', true), '');
  PERFORM set_config('app.definer', 'browser-worker', true);
  SELECT * INTO s FROM public.browser_sessions b
   WHERE (b.state = 'requested' AND b.created_at > now() - public.browser_session_claim_window())
      OR (b.state IN ('clearing', 'cleanup_unconfirmed')
          AND (b.lease_expires_at IS NULL OR b.lease_expires_at < now()))
   ORDER BY b.created_at, b.id LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF s.id IS NULL THEN
    PERFORM set_config('app.definer', v_prev, true);
    RETURN;
  END IF;
  UPDATE public.browser_sessions b
     SET state = CASE WHEN s.state = 'requested' THEN 'active'
                      WHEN s.state = 'cleanup_unconfirmed' THEN 'clearing' ELSE s.state END,
         runtime_identity = p_runtime, lease_token_sha256 = p_token_sha256,
         lease_expires_at = now() + make_interval(secs => p_lease_seconds),
         version = b.version + 1
   WHERE b.tenant_id = s.tenant_id AND b.id = s.id;
  IF s.state = 'requested' THEN
    SELECT c->>'url' INTO v_url
      FROM public.run_events ev,
           jsonb_array_elements(ev.payload->'webRetrieval'->'citations') c
     WHERE ev.tenant_id = s.tenant_id AND ev.run_id = s.run_id AND ev.seq = s.event_seq
       AND c->>'ref' = s.citation_ref::text
     LIMIT 1;
  END IF;
  PERFORM set_config('app.definer', v_prev, true);
  RETURN QUERY SELECT s.id, s.tenant_id, s.generation,
    CASE WHEN s.state = 'requested' THEN 'browse' ELSE 'dispose' END, v_url, s.approved_origins;
END $$;

-- The session row a lease-holding worker may act on, locked; NULL when the token, generation or
-- lease does not hold (the worker has lost the session and must stop).
CREATE FUNCTION browser_session_leased(p_session uuid, p_generation integer, p_token_sha256 text)
  RETURNS public.browser_sessions
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
DECLARE s public.browser_sessions;
BEGIN
  SELECT * INTO s FROM public.browser_sessions b
   WHERE b.id = p_session AND b.generation = p_generation
     AND b.lease_token_sha256 = p_token_sha256 AND b.lease_expires_at > now()
   FOR UPDATE;
  RETURN s;
END $$;
REVOKE ALL ON FUNCTION browser_session_leased(uuid, integer, text) FROM PUBLIC;

-- Renews the lease; returns the state the worker must act on (active, stopping, clearing), or
-- NULL when the lease is lost or the generation was superseded by a clear.
CREATE FUNCTION browser_session_renew(p_session uuid, p_generation integer, p_token_sha256 text,
                                      p_lease_seconds integer)
  RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_prev text; s public.browser_sessions;
BEGIN
  IF p_lease_seconds NOT BETWEEN 5 AND 300 THEN
    RAISE EXCEPTION 'invalid lease' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_prev := coalesce(current_setting('app.definer', true), '');
  PERFORM set_config('app.definer', 'browser-worker', true);
  s := public.browser_session_leased(p_session, p_generation, p_token_sha256);
  IF s.id IS NOT NULL THEN
    UPDATE public.browser_sessions b
       SET lease_expires_at = now() + make_interval(secs => p_lease_seconds), version = b.version + 1
     WHERE b.tenant_id = s.tenant_id AND b.id = s.id;
  END IF;
  PERFORM set_config('app.definer', v_prev, true);
  RETURN s.state;
END $$;

-- Takes the next navigation for this generation and control revision (erasing its address from
-- the record); commands of an older generation or control revision are superseded, never run.
CREATE FUNCTION browser_session_next_command(p_session uuid, p_generation integer,
                                            p_token_sha256 text)
  RETURNS TABLE (seq integer, actor text, url text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_prev text; s public.browser_sessions; c public.browser_session_commands;
BEGIN
  v_prev := coalesce(current_setting('app.definer', true), '');
  PERFORM set_config('app.definer', 'browser-worker', true);
  s := public.browser_session_leased(p_session, p_generation, p_token_sha256);
  IF s.id IS NULL OR s.state <> 'active' THEN
    PERFORM set_config('app.definer', v_prev, true);
    RETURN;
  END IF;
  UPDATE public.browser_session_commands x
     SET state = 'superseded', target_url = NULL, settled_at = clock_timestamp()
   WHERE x.tenant_id = s.tenant_id AND x.session_id = s.id AND x.state = 'queued'
     AND (x.generation <> s.generation OR x.control_revision <> s.control_revision
          OR (x.actor = 'agent' AND (s.control_holder <> 'agent' OR s.control_expires_at <= now())));
  SELECT * INTO c FROM public.browser_session_commands x
   WHERE x.tenant_id = s.tenant_id AND x.session_id = s.id AND x.state = 'queued'
   ORDER BY x.seq LIMIT 1 FOR UPDATE;
  IF c.seq IS NOT NULL THEN
    UPDATE public.browser_session_commands x
       SET state = 'delivered', target_url = NULL, settled_at = clock_timestamp()
     WHERE x.tenant_id = c.tenant_id AND x.session_id = c.session_id AND x.seq = c.seq;
  END IF;
  PERFORM set_config('app.definer', v_prev, true);
  IF c.seq IS NOT NULL THEN
    RETURN QUERY SELECT c.seq, c.actor, c.target_url;
  END IF;
END $$;

-- Appends one sanitized navigation event (at most 200 per session; later ones are dropped and
-- the call returns false).
CREATE FUNCTION browser_session_report(p_session uuid, p_generation integer, p_token_sha256 text,
                                      p_actor text, p_kind text, p_origin text, p_path text,
                                      p_disposition text, p_reason text)
  RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_prev text; s public.browser_sessions; v_seq integer;
BEGIN
  v_prev := coalesce(current_setting('app.definer', true), '');
  PERFORM set_config('app.definer', 'browser-worker', true);
  s := public.browser_session_leased(p_session, p_generation, p_token_sha256);
  IF s.id IS NULL THEN
    PERFORM set_config('app.definer', v_prev, true);
    RETURN false;
  END IF;
  SELECT coalesce(max(e.seq), 0) + 1 INTO v_seq FROM public.browser_session_events e
   WHERE e.tenant_id = s.tenant_id AND e.session_id = s.id;
  IF v_seq > 200 THEN
    PERFORM set_config('app.definer', v_prev, true);
    RETURN false;
  END IF;
  INSERT INTO public.browser_session_events (tenant_id, company_id, session_id, seq, generation,
    actor, kind, origin, path, disposition, reason)
  VALUES (s.tenant_id, s.company_id, s.id, v_seq, s.generation, p_actor, p_kind, p_origin, p_path,
          p_disposition, p_reason);
  PERFORM set_config('app.definer', v_prev, true);
  RETURN true;
END $$;

-- Ends the worker's lease with its outcome. `stopped` confirms a stop (or the worker ended the
-- job itself, with a reason); `isolation_failed` / `destination_denied` end it on a failure;
-- `cleared` reports the profile's disposal: confirmed -> cleared, not confirmed ->
-- cleanup_unconfirmed (quarantined until a later claim confirms it). Returns the new state.
CREATE FUNCTION browser_session_finish(p_session uuid, p_generation integer, p_token_sha256 text,
                                      p_outcome text, p_profile_disposed boolean, p_reason text)
  RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_prev text; s public.browser_sessions; v_state text;
BEGIN
  IF p_outcome NOT IN ('stopped', 'cleared', 'isolation_failed', 'destination_denied') THEN
    RAISE EXCEPTION 'invalid browser worker outcome' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_prev := coalesce(current_setting('app.definer', true), '');
  PERFORM set_config('app.definer', 'browser-worker', true);
  s := public.browser_session_leased(p_session, p_generation, p_token_sha256);
  IF s.id IS NULL THEN
    PERFORM set_config('app.definer', v_prev, true);
    RETURN NULL;
  END IF;
  IF p_outcome = 'cleared' THEN
    IF s.state <> 'clearing' THEN
      RAISE EXCEPTION 'only a clearing session reports disposal' USING ERRCODE = 'check_violation';
    END IF;
    v_state := CASE WHEN p_profile_disposed THEN 'cleared' ELSE 'cleanup_unconfirmed' END;
    UPDATE public.browser_session_receipts r
       SET disposition = v_state, profile_disposed = coalesce(p_profile_disposed, false),
           runtime_identity = s.runtime_identity, reason = left(p_reason, 300),
           confirmed_at = clock_timestamp()
     WHERE r.tenant_id = s.tenant_id AND r.session_id = s.id AND r.kind = 'clear'
       AND r.generation = s.generation AND r.disposition IN ('pending', 'cleanup_unconfirmed');
  ELSIF s.state = 'clearing' THEN
    RAISE EXCEPTION 'a clearing session reports its disposal' USING ERRCODE = 'check_violation';
  ELSE
    v_state := p_outcome;
    UPDATE public.browser_session_receipts r
       SET disposition = 'stopped', runtime_identity = s.runtime_identity,
           reason = left(p_reason, 300), confirmed_at = clock_timestamp()
     WHERE r.tenant_id = s.tenant_id AND r.session_id = s.id AND r.kind = 'stop'
       AND r.generation = s.generation AND r.disposition = 'pending';
  END IF;
  UPDATE public.browser_session_commands x
     SET state = 'superseded', target_url = NULL, settled_at = clock_timestamp()
   WHERE x.tenant_id = s.tenant_id AND x.session_id = s.id AND x.state = 'queued';
  UPDATE public.browser_sessions b
     SET state = v_state, state_reason = left(p_reason, 300), lease_token_sha256 = NULL,
         lease_expires_at = NULL, version = b.version + 1
   WHERE b.tenant_id = s.tenant_id AND b.id = s.id;
  PERFORM set_config('app.definer', v_prev, true);
  RETURN v_state;
END $$;

-- The run's own employee navigates while it holds an unexpired control grant at this revision.
-- Called by the agent runtime inside the run's context (auth.current_run_id()).
CREATE FUNCTION browser_session_agent_navigate(p_session uuid, p_control_revision integer,
                                              p_url text, p_origin text, p_path text)
  RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_prev text; s public.browser_sessions; v_seq integer;
BEGIN
  v_prev := coalesce(current_setting('app.definer', true), '');
  PERFORM set_config('app.definer', 'browser-worker', true);
  SELECT * INTO s FROM public.browser_sessions b
   WHERE b.id = p_session AND b.tenant_id = auth.current_tenant_id()
     AND b.run_id = auth.current_run_id()
   FOR UPDATE;
  IF s.id IS NULL OR s.state <> 'active' OR s.control_holder <> 'agent'
     OR s.control_revision <> p_control_revision OR s.control_expires_at <= now() THEN
    PERFORM set_config('app.definer', v_prev, true);
    RAISE EXCEPTION 'browser_control_required: the employee does not hold control of this session'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  SELECT coalesce(max(x.seq), 0) + 1 INTO v_seq FROM public.browser_session_commands x
   WHERE x.tenant_id = s.tenant_id AND x.session_id = s.id;
  INSERT INTO public.browser_session_commands (tenant_id, company_id, session_id, seq, generation,
    control_revision, actor, target_origin, target_path, target_url)
  VALUES (s.tenant_id, s.company_id, s.id, v_seq, s.generation, s.control_revision, 'agent',
          p_origin, p_path, p_url);
  PERFORM set_config('app.definer', v_prev, true);
  RETURN v_seq;
END $$;

REVOKE ALL ON FUNCTION browser_session_claim(text, text, integer),
  browser_session_renew(uuid, integer, text, integer),
  browser_session_next_command(uuid, integer, text),
  browser_session_report(uuid, integer, text, text, text, text, text, text, text),
  browser_session_finish(uuid, integer, text, text, boolean, text),
  browser_session_agent_navigate(uuid, integer, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION browser_session_claim(text, text, integer),
  browser_session_renew(uuid, integer, text, integer),
  browser_session_next_command(uuid, integer, text),
  browser_session_report(uuid, integer, text, text, text, text, text, text, text),
  browser_session_finish(uuid, integer, text, text, boolean, text),
  browser_session_agent_navigate(uuid, integer, text, text, text) TO aicos_worker;
