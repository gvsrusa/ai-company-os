/**
 * ADR-0243 (Cowork 14e): command-bound authority. Structured questions, invocation decisions
 * and named command stops of one session turn.
 *
 * The authenticated run (its signed envelope, verified by the API, which then acts as the
 * tenant's service principal) is the only writer of requests, commands, command receipts and
 * invocation uses. People write responses and stop requests, and only when they have decision
 * authority on the turn: the person who started it, or the session's owner or a manager.
 *
 * - `cowork_turn_decision_requests`: immutable. A `question` (single choice, multiple choice or
 *   bounded free text) or an `invocation` (tool, redacted arguments, canonical argument digest,
 *   effective-tool revision, destination, scope, allow/deny consequences, authority revision,
 *   expiry). Unique per `(run, client_request_id)` so a retried creation never asks twice;
 *   `request_digest` binds that replay and every response to the exact request. A changed
 *   argument, policy or target is a new request, never an edit.
 * - `cowork_turn_decision_responses`: at most one per request (the primary key), bound to the
 *   request digest by a composite foreign key. Only before expiry and while the turn is live.
 * - `cowork_turn_invocation_uses`: an allow applies once. The run consumes it at effect time,
 *   after the API rechecks grants, spend and the run's effect fence and compares the argument
 *   digest; the primary key makes a second use impossible.
 * - `cowork_turn_commands`: a named command instance of the run, identified by its instance id
 *   and generation (a reused process identifier is a new generation), with the stop capability
 *   the backend advertises. A stop is only accepted where that capability was advertised.
 * - `cowork_turn_command_stops` / `_receipts`: one stop request per command generation and the
 *   backend's receipts. Only a `terminated` receipt from the run makes a command stopped; the
 *   request alone never does. At most one terminal receipt per command.
 *
 * Every row is projected once into the turn's ordered events (0222) as an `activity` event, so
 * committed transitions reach the existing stream and anchor the cards. Everything goes with its
 * turn by cascade (the 0214 purge); visibility follows the turn's (the session's) RLS.
 */

-- Composite foreign keys are validated against FORCE-RLS tables; lift FORCE for this migration
-- only and restore it at the end (as earlier migrations do).
ALTER TABLE cowork_session_turns NO FORCE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_turn_events NO FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs NO FORCE ROW LEVEL SECURITY;
ALTER TABLE projects NO FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships NO FORCE ROW LEVEL SECURITY;

-- The caller is the tenant's own service principal (the API acting for a verified run envelope).
CREATE FUNCTION auth.cowork_decision_service_caller() RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM public.users u
                  WHERE u.id = auth.current_user_id() AND u.kind = 'service'
                    AND u.service_tenant_id = auth.current_tenant_id())
$$;
REVOKE ALL ON FUNCTION auth.cowork_decision_service_caller() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.cowork_decision_service_caller() TO app_runtime;

/*
 * The turn a run belongs to, for the service caller only (sessions are invisible to it under
 * their own RLS): its scope, actor, effective tools and their revision, maximum charge and state.
 */
CREATE FUNCTION auth.cowork_turn_of_run(p_run uuid) RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text := coalesce(current_setting('app.definer', true), ''); v jsonb;
BEGIN
  IF NOT auth.cowork_decision_service_caller() OR NOT auth.is_active_member() THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('app.definer', 'cowork-turn-projection', true);
  SELECT jsonb_build_object('turnId', t.id, 'sessionId', t.session_id, 'companyId', t.company_id,
           'projectId', t.project_id, 'actorId', t.actor_id, 'state', t.state,
           'toolRevision', t.tool_revision, 'effectiveTools', to_jsonb(t.effective_tools),
           'maxChargeMicros', t.max_charge_micros)
    INTO v
    FROM public.cowork_session_turns t
   WHERE t.tenant_id = auth.current_tenant_id() AND t.run_id = p_run;
  PERFORM set_config('app.definer', v_prev, true);
  RETURN v;
END $$;
REVOKE ALL ON FUNCTION auth.cowork_turn_of_run(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.cowork_turn_of_run(uuid) TO app_runtime;

-- Decision authority on a visible turn (invoker: the caller's own RLS on the turn applies).
CREATE FUNCTION auth.cowork_turn_decider(p_tenant uuid, p_turn uuid) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM public.cowork_session_turns t
                  WHERE t.tenant_id = p_tenant AND t.id = p_turn
                    AND (t.actor_id = auth.current_user_id()
                         OR auth.cowork_session_role(p_tenant, t.session_id) IN ('owner', 'manager')))
$$;
REVOKE ALL ON FUNCTION auth.cowork_turn_decider(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.cowork_turn_decider(uuid, uuid) TO app_runtime;

CREATE TABLE cowork_turn_decision_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  session_id uuid NOT NULL,
  turn_id uuid NOT NULL,
  run_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('question', 'invocation')),
  client_request_id uuid NOT NULL,
  request_digest text NOT NULL CHECK (request_digest ~ '^sha256:[0-9a-f]{64}$'),
  -- question
  prompt text CHECK (length(prompt) BETWEEN 1 AND 2000),
  mode text CHECK (mode IN ('single', 'multiple', 'text')),
  options jsonb CHECK (jsonb_typeof(options) = 'array' AND jsonb_array_length(options) <= 20),
  min_selections integer CHECK (min_selections >= 0),
  max_selections integer CHECK (max_selections >= 1),
  max_length integer CHECK (max_length BETWEEN 1 AND 4000),
  -- invocation
  tool text CHECK (length(tool) BETWEEN 1 AND 128),
  tool_seq integer CHECK (tool_seq >= 0),
  arguments_redacted jsonb CHECK (jsonb_typeof(arguments_redacted) = 'object'),
  arguments_digest text CHECK (arguments_digest ~ '^sha256:[0-9a-f]{64}$'),
  tool_revision text CHECK (tool_revision ~ '^sha256:[0-9a-f]{64}$'),
  destination text CHECK (length(destination) BETWEEN 1 AND 300),
  scope text CHECK (length(scope) BETWEEN 1 AND 300),
  consequence_allow text CHECK (length(consequence_allow) BETWEEN 1 AND 500),
  consequence_deny text CHECK (length(consequence_deny) BETWEEN 1 AND 500),
  authority_revision text CHECK (authority_revision ~ '^sha256:[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '24 hours'),
  CHECK (kind <> 'question' OR (prompt IS NOT NULL AND mode IS NOT NULL AND options IS NOT NULL
         AND tool IS NULL AND arguments_digest IS NULL)),
  CHECK (kind <> 'invocation' OR (prompt IS NULL AND tool IS NOT NULL AND tool_seq IS NOT NULL
         AND arguments_redacted IS NOT NULL AND arguments_digest IS NOT NULL
         AND tool_revision IS NOT NULL AND destination IS NOT NULL AND scope IS NOT NULL
         AND consequence_allow IS NOT NULL AND consequence_deny IS NOT NULL
         AND authority_revision IS NOT NULL)),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, turn_id, id, kind, request_digest),
  CONSTRAINT cowork_turn_decision_requests_client UNIQUE (tenant_id, run_id, client_request_id),
  FOREIGN KEY (tenant_id, session_id, turn_id)
    REFERENCES cowork_session_turns (tenant_id, session_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id)
);
CREATE INDEX cowork_turn_decision_requests_turn_idx
  ON cowork_turn_decision_requests (tenant_id, turn_id, created_at, id);

CREATE TABLE cowork_turn_decision_responses (
  tenant_id uuid NOT NULL,
  request_id uuid NOT NULL,
  session_id uuid NOT NULL,
  turn_id uuid NOT NULL,
  kind text NOT NULL,
  request_digest text NOT NULL,
  disposition text NOT NULL CHECK (disposition IN ('answered', 'declined', 'allowed', 'denied')),
  answer jsonb CHECK (jsonb_typeof(answer) = 'object'),
  actor_id uuid NOT NULL,
  client_decision_id uuid NOT NULL,
  body_digest text NOT NULL CHECK (body_digest ~ '^sha256:[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((kind = 'question') = (disposition IN ('answered', 'declined'))),
  CHECK ((disposition = 'answered') = (answer IS NOT NULL)),
  PRIMARY KEY (tenant_id, request_id),
  CONSTRAINT cowork_turn_decision_responses_client UNIQUE (tenant_id, actor_id, client_decision_id),
  FOREIGN KEY (tenant_id, turn_id, request_id, kind, request_digest)
    REFERENCES cowork_turn_decision_requests (tenant_id, turn_id, id, kind, request_digest)
    ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, session_id, turn_id)
    REFERENCES cowork_session_turns (tenant_id, session_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, actor_id) REFERENCES memberships (tenant_id, user_id)
);

CREATE TABLE cowork_turn_invocation_uses (
  tenant_id uuid NOT NULL,
  request_id uuid NOT NULL,
  session_id uuid NOT NULL,
  turn_id uuid NOT NULL,
  run_id uuid NOT NULL,
  arguments_digest text NOT NULL CHECK (arguments_digest ~ '^sha256:[0-9a-f]{64}$'),
  used_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, request_id),
  FOREIGN KEY (tenant_id, request_id)
    REFERENCES cowork_turn_decision_responses (tenant_id, request_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, session_id, turn_id)
    REFERENCES cowork_session_turns (tenant_id, session_id, id) ON DELETE CASCADE
);

CREATE TABLE cowork_turn_commands (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  session_id uuid NOT NULL,
  turn_id uuid NOT NULL,
  run_id uuid NOT NULL,
  client_request_id uuid NOT NULL,
  request_digest text NOT NULL CHECK (request_digest ~ '^sha256:[0-9a-f]{64}$'),
  instance_id text NOT NULL CHECK (length(instance_id) BETWEEN 1 AND 128),
  generation integer NOT NULL CHECK (generation > 0),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  stop_supported boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, id, generation),
  CONSTRAINT cowork_turn_commands_client UNIQUE (tenant_id, run_id, client_request_id),
  CONSTRAINT cowork_turn_commands_instance UNIQUE (tenant_id, run_id, instance_id, generation),
  FOREIGN KEY (tenant_id, session_id, turn_id)
    REFERENCES cowork_session_turns (tenant_id, session_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id)
);
CREATE INDEX cowork_turn_commands_turn_idx ON cowork_turn_commands (tenant_id, turn_id, created_at, id);

CREATE TABLE cowork_turn_command_stops (
  tenant_id uuid NOT NULL,
  command_id uuid NOT NULL,
  generation integer NOT NULL,
  session_id uuid NOT NULL,
  turn_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  client_decision_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, command_id),
  CONSTRAINT cowork_turn_command_stops_client UNIQUE (tenant_id, actor_id, client_decision_id),
  FOREIGN KEY (tenant_id, command_id, generation)
    REFERENCES cowork_turn_commands (tenant_id, id, generation) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, session_id, turn_id)
    REFERENCES cowork_session_turns (tenant_id, session_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, actor_id) REFERENCES memberships (tenant_id, user_id)
);

CREATE TABLE cowork_turn_command_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  command_id uuid NOT NULL,
  generation integer NOT NULL,
  session_id uuid NOT NULL,
  turn_id uuid NOT NULL,
  run_id uuid NOT NULL,
  kind text NOT NULL
    CHECK (kind IN ('acknowledged', 'terminated', 'already_terminal', 'unknown', 'exited')),
  exit_code integer,
  detail text CHECK (length(detail) <= 500),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (exit_code IS NULL OR kind = 'exited'),
  CONSTRAINT cowork_turn_command_receipts_kind UNIQUE (tenant_id, command_id, kind),
  FOREIGN KEY (tenant_id, command_id, generation)
    REFERENCES cowork_turn_commands (tenant_id, id, generation) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, session_id, turn_id)
    REFERENCES cowork_session_turns (tenant_id, session_id, id) ON DELETE CASCADE
);
-- A command ends once: terminated by a stop, found already terminal, or exited on its own.
CREATE UNIQUE INDEX cowork_turn_command_receipts_terminal
  ON cowork_turn_command_receipts (tenant_id, command_id)
  WHERE kind IN ('terminated', 'already_terminal', 'exited');

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['cowork_turn_decision_requests', 'cowork_turn_decision_responses',
                           'cowork_turn_invocation_uses', 'cowork_turn_commands',
                           'cowork_turn_command_stops', 'cowork_turn_command_receipts'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION cowork_session_append_only()',
                   t || '_append_only', t);
    -- Readers: whoever can see the turn (its session's visibility), and the service caller,
    -- which the API scopes to the one run whose envelope it verified.
    EXECUTE format($p$CREATE POLICY %I ON %I FOR SELECT TO app_runtime
      USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
             AND (EXISTS (SELECT 1 FROM cowork_session_turns x
                           WHERE x.tenant_id = %I.tenant_id AND x.id = %I.turn_id)
                  OR (SELECT auth.cowork_decision_service_caller())))$p$,
      t || '_read', t, t, t);
    EXECUTE format($p$CREATE POLICY %I ON %I FOR ALL TO aicos_owner
      USING (current_setting('app.definer', true) = 'cowork-session-maintenance')
      WITH CHECK (current_setting('app.definer', true) = 'cowork-session-maintenance')$p$,
      t || '_maintenance', t);
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC, app_runtime, aicos_worker', t);
  END LOOP;
END $$;

-- Run-side writes: the service caller, for the run's own turn (scope copied from that turn).
CREATE POLICY cowork_turn_decision_requests_backend ON cowork_turn_decision_requests
  FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.cowork_decision_service_caller())
              AND auth.cowork_turn_of_run(run_id) @> jsonb_build_object(
                    'turnId', turn_id, 'sessionId', session_id, 'companyId', company_id,
                    'projectId', project_id)
              AND auth.cowork_turn_of_run(run_id)->>'state' IN ('queued', 'running'));
CREATE POLICY cowork_turn_commands_backend ON cowork_turn_commands FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.cowork_decision_service_caller())
              AND auth.cowork_turn_of_run(run_id) @> jsonb_build_object(
                    'turnId', turn_id, 'sessionId', session_id, 'companyId', company_id,
                    'projectId', project_id)
              AND auth.cowork_turn_of_run(run_id)->>'state' IN ('queued', 'running'));
-- A receipt about a stop needs that stop; an exit needs none.
CREATE POLICY cowork_turn_command_receipts_backend ON cowork_turn_command_receipts
  FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.cowork_decision_service_caller())
              AND EXISTS (SELECT 1 FROM cowork_turn_commands c
                           WHERE c.tenant_id = cowork_turn_command_receipts.tenant_id
                             AND c.id = cowork_turn_command_receipts.command_id
                             AND c.generation = cowork_turn_command_receipts.generation
                             AND c.run_id = cowork_turn_command_receipts.run_id
                             AND c.session_id = cowork_turn_command_receipts.session_id
                             AND c.turn_id = cowork_turn_command_receipts.turn_id)
              AND (kind = 'exited'
                   OR EXISTS (SELECT 1 FROM cowork_turn_command_stops s
                               WHERE s.tenant_id = cowork_turn_command_receipts.tenant_id
                                 AND s.command_id = cowork_turn_command_receipts.command_id
                                 AND s.generation = cowork_turn_command_receipts.generation)));
-- An allow is used once, before its expiry, by the run it was asked for.
CREATE POLICY cowork_turn_invocation_uses_backend ON cowork_turn_invocation_uses
  FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.cowork_decision_service_caller())
              AND EXISTS (SELECT 1 FROM cowork_turn_decision_requests r
                            JOIN cowork_turn_decision_responses p
                              ON p.tenant_id = r.tenant_id AND p.request_id = r.id
                           WHERE r.tenant_id = cowork_turn_invocation_uses.tenant_id
                             AND r.id = cowork_turn_invocation_uses.request_id
                             AND r.run_id = cowork_turn_invocation_uses.run_id
                             AND r.turn_id = cowork_turn_invocation_uses.turn_id
                             AND r.session_id = cowork_turn_invocation_uses.session_id
                             AND r.arguments_digest = cowork_turn_invocation_uses.arguments_digest
                             AND p.disposition = 'allowed'
                             AND r.expires_at > clock_timestamp()));

-- People: a decider on the live turn, as themself, once, before expiry.
CREATE POLICY cowork_turn_decision_responses_decide ON cowork_turn_decision_responses
  FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND actor_id = auth.current_user_id()
              AND auth.cowork_turn_decider(tenant_id, turn_id)
              AND EXISTS (SELECT 1 FROM cowork_turn_decision_requests r
                            JOIN cowork_session_turns t ON t.tenant_id = r.tenant_id AND t.id = r.turn_id
                           WHERE r.tenant_id = cowork_turn_decision_responses.tenant_id
                             AND r.id = cowork_turn_decision_responses.request_id
                             AND r.session_id = cowork_turn_decision_responses.session_id
                             AND r.expires_at > clock_timestamp()
                             AND t.state IN ('queued', 'running')));
-- A stop only where the backend advertised it, for a command that has not ended.
CREATE POLICY cowork_turn_command_stops_decide ON cowork_turn_command_stops
  FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND actor_id = auth.current_user_id()
              AND auth.cowork_turn_decider(tenant_id, turn_id)
              AND EXISTS (SELECT 1 FROM cowork_turn_commands c
                            JOIN cowork_session_turns t ON t.tenant_id = c.tenant_id AND t.id = c.turn_id
                           WHERE c.tenant_id = cowork_turn_command_stops.tenant_id
                             AND c.id = cowork_turn_command_stops.command_id
                             AND c.generation = cowork_turn_command_stops.generation
                             AND c.session_id = cowork_turn_command_stops.session_id
                             AND c.turn_id = cowork_turn_command_stops.turn_id
                             AND c.stop_supported
                             AND t.state IN ('queued', 'running'))
              AND NOT EXISTS (SELECT 1 FROM cowork_turn_command_receipts x
                               WHERE x.tenant_id = cowork_turn_command_stops.tenant_id
                                 AND x.command_id = cowork_turn_command_stops.command_id
                                 AND x.kind IN ('terminated', 'already_terminal', 'exited')));

GRANT SELECT,
  INSERT (tenant_id, company_id, project_id, session_id, turn_id, run_id, kind, client_request_id,
          request_digest, prompt, mode, options, min_selections, max_selections, max_length, tool,
          tool_seq, arguments_redacted, arguments_digest, tool_revision, destination, scope,
          consequence_allow, consequence_deny, authority_revision, expires_at)
  ON cowork_turn_decision_requests TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, request_id, session_id, turn_id, kind, request_digest, disposition, answer,
          actor_id, client_decision_id, body_digest)
  ON cowork_turn_decision_responses TO app_runtime;
GRANT SELECT, INSERT (tenant_id, request_id, session_id, turn_id, run_id, arguments_digest)
  ON cowork_turn_invocation_uses TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, project_id, session_id, turn_id, run_id, client_request_id,
          request_digest, instance_id, generation, name, stop_supported)
  ON cowork_turn_commands TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, command_id, generation, session_id, turn_id, actor_id, client_decision_id)
  ON cowork_turn_command_stops TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, command_id, generation, session_id, turn_id, run_id, kind, exit_code, detail)
  ON cowork_turn_command_receipts TO app_runtime;

-- --------------------------------------------------------------- projection into the turn events
ALTER TABLE cowork_session_turn_events DROP CONSTRAINT cowork_session_turn_events_source_event_id_check;
ALTER TABLE cowork_session_turn_events ADD CONSTRAINT cowork_session_turn_events_source_event_id_check
  CHECK (source_event_id ~ '^(run_event|plan|decision):[0-9a-f-]{36}(:[0-9]+)?$');

/*
 * Each committed request, response, use, command, stop and receipt becomes one `activity` event of
 * its turn (0222 projects an unknown type as `activity` with that type), in commit order with the
 * run's own events. The source id is the row's identity, so it is projected at most once.
 */
CREATE FUNCTION public.cowork_turn_decision_event() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_prev text := coalesce(current_setting('app.definer', true), '');
  v_source text; v_type text; v_at timestamptz;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'cowork_turn_decision_requests' THEN
      v_source := 'decision:' || NEW.id; v_at := NEW.created_at;
      v_type := CASE NEW.kind WHEN 'question' THEN 'QUESTION_REQUESTED'
                              ELSE 'INVOCATION_DECISION_REQUESTED' END;
    WHEN 'cowork_turn_decision_responses' THEN
      v_source := 'decision:' || NEW.request_id || ':1'; v_at := NEW.created_at;
      v_type := CASE NEW.disposition WHEN 'answered' THEN 'QUESTION_ANSWERED'
                                     WHEN 'declined' THEN 'QUESTION_DECLINED'
                                     WHEN 'allowed' THEN 'INVOCATION_ALLOWED'
                                     ELSE 'INVOCATION_DENIED' END;
    WHEN 'cowork_turn_invocation_uses' THEN
      v_source := 'decision:' || NEW.request_id || ':2'; v_at := NEW.used_at;
      v_type := 'INVOCATION_USED';
    WHEN 'cowork_turn_commands' THEN
      v_source := 'decision:' || NEW.id; v_at := NEW.created_at; v_type := 'COMMAND_STARTED';
    WHEN 'cowork_turn_command_stops' THEN
      v_source := 'decision:' || NEW.command_id || ':1'; v_at := NEW.created_at;
      v_type := 'COMMAND_STOP_REQUESTED';
    ELSE
      v_source := 'decision:' || NEW.id; v_at := NEW.created_at;
      v_type := CASE NEW.kind WHEN 'acknowledged' THEN 'COMMAND_STOP_ACKNOWLEDGED'
                              WHEN 'terminated' THEN 'COMMAND_TERMINATED'
                              WHEN 'already_terminal' THEN 'COMMAND_ALREADY_TERMINAL'
                              WHEN 'unknown' THEN 'COMMAND_STOP_UNKNOWN'
                              ELSE 'COMMAND_EXITED' END;
  END CASE;
  PERFORM set_config('app.definer', 'cowork-turn-projection', true);
  PERFORM public.cowork_session_turn_project_one(NEW.tenant_id, NEW.turn_id, v_source, NULL,
    v_type, '{}'::jsonb, v_at);
  PERFORM set_config('app.definer', v_prev, true);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.cowork_turn_decision_event() FROM PUBLIC;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['cowork_turn_decision_requests', 'cowork_turn_decision_responses',
                           'cowork_turn_invocation_uses', 'cowork_turn_commands',
                           'cowork_turn_command_stops', 'cowork_turn_command_receipts'] LOOP
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT ON %I FOR EACH ROW EXECUTE FUNCTION public.cowork_turn_decision_event()',
                   t || '_turn_event', t);
  END LOOP;
END $$;

ALTER TABLE cowork_session_turns FORCE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_turn_events FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE projects FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
