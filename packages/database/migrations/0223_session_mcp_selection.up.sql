/**
 * Cowork 07d (ADR-0224 addendum): narrow MCP tools for one session and remove its runtime
 * configuration.
 *
 * An AI employee's MCP grant (07b, `agents.allowed_tools`) and the company execution policy stay
 * the authority. A session can only narrow them, for one employee, without touching the grant or
 * any other session that uses the same employee.
 *
 * - `cowork_session_mcp_selections`: the current selection of one (session, employee). No row is
 *   the legacy inherited selection (everything the employee is effectively granted). `explicit`
 *   permits exactly `tools` (an explicit empty selection permits zero MCP tools). `revision` is
 *   the version a change must name (If-Match); every change starts a new `generation`, and the
 *   configuration of every older generation is fenced before anything else is requested.
 * - `cowork_session_mcp_selection_revisions`: append-only history of every selection revision
 *   (who, when, what basis), written by trigger.
 * - `cowork_session_mcp_backend_receipts`: one content-free receipt per (session, employee,
 *   generation, backend): what was configured (tool identities, connection ids and credential
 *   *references* only, never a token), its digest, the backend's acknowledgement, when the
 *   generation was fenced and what is known about removal of any remote configuration. Only an
 *   `applied`, acknowledged, unfenced receipt of the current generation lets an invocation
 *   through; a stale or missing acknowledgement never does.
 * - `cowork_session_mcp_ends`: the attributable end of the session's MCP configuration. After it,
 *   every MCP invocation of a run of the session is denied and the selection cannot change.
 *
 * `auth.cowork_session_mcp_invocation(tool)` is the check the execution worker runs immediately
 * before every MCP invocation of a run started from a session turn (0222): it re-resolves the
 * session end, the session subset and its backend acknowledgement, the active connection and its
 * discovery, the company policy, the employee grant and the run's own authority. Selection
 * changes take the session's advisory lock exclusively and invocations take it shared, so an
 * invocation either finishes before a deselection commits or is decided on the new selection.
 */

-- ------------------------------------------------------------------------- tool identities
CREATE FUNCTION public.cowork_session_mcp_tool_ids_valid(p_tools text[]) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT coalesce(bool_and(x ~ '^mcp:[a-z][a-z0-9-]{1,30}:[A-Za-z0-9_.-]{1,64}$'), true)
         AND count(DISTINCT x) = count(x)
    FROM unnest(p_tools) x
$$;
GRANT EXECUTE ON FUNCTION public.cowork_session_mcp_tool_ids_valid(text[]) TO app_runtime;

/** The advisory lock key that serializes selection changes and end against invocations. */
CREATE FUNCTION public.cowork_session_mcp_lock_key(p_tenant uuid, p_session uuid) RETURNS bigint
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$ SELECT hashtextextended('cowork-session-mcp:' || p_tenant::text || ':' || p_session::text, 0) $$;
GRANT EXECUTE ON FUNCTION public.cowork_session_mcp_lock_key(uuid, uuid) TO app_runtime, aicos_worker;

-- ------------------------------------------------------------------------------- selections
CREATE TABLE cowork_session_mcp_selections (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  session_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  mode text NOT NULL CHECK (mode IN ('inherited', 'explicit')),
  tools text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(tools) <= 30 AND public.cowork_session_mcp_tool_ids_valid(tools)),
  revision integer NOT NULL CHECK (revision > 0),
  generation integer NOT NULL CHECK (generation > 0),
  selection_digest text NOT NULL CHECK (selection_digest ~ '^sha256:[0-9a-f]{64}$'),
  -- What the person reviewed: employee version, policy version and discovery digest.
  basis jsonb NOT NULL CHECK (jsonb_typeof(basis) = 'object'),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (mode = 'explicit' OR cardinality(tools) = 0),
  PRIMARY KEY (tenant_id, session_id, agent_id),
  FOREIGN KEY (tenant_id, company_id, session_id)
    REFERENCES cowork_sessions (tenant_id, company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, company_id, agent_id) REFERENCES agents (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES memberships (tenant_id, user_id)
);

CREATE TABLE cowork_session_mcp_selection_revisions (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  session_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  generation integer NOT NULL CHECK (generation > 0),
  mode text NOT NULL CHECK (mode IN ('inherited', 'explicit')),
  tools text[] NOT NULL,
  selection_digest text NOT NULL,
  basis jsonb NOT NULL,
  actor_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, session_id, agent_id, revision),
  FOREIGN KEY (tenant_id, session_id, agent_id)
    REFERENCES cowork_session_mcp_selections (tenant_id, session_id, agent_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, actor_id) REFERENCES memberships (tenant_id, user_id)
);
CREATE TRIGGER cowork_session_mcp_selection_revisions_append_only
  BEFORE UPDATE ON cowork_session_mcp_selection_revisions
  FOR EACH ROW EXECUTE FUNCTION cowork_session_append_only();

-- A revision only moves forward by one and every change starts a new generation.
CREATE FUNCTION public.cowork_session_mcp_selection_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.revision <> 1 OR NEW.generation <> 1 THEN
      RAISE EXCEPTION 'a session MCP selection starts at revision 1' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.revision <> OLD.revision + 1 OR NEW.generation <> OLD.generation + 1
        OR NEW.tenant_id <> OLD.tenant_id OR NEW.company_id <> OLD.company_id
        OR NEW.session_id <> OLD.session_id OR NEW.agent_id <> OLD.agent_id THEN
    RAISE EXCEPTION 'a session MCP selection moves one revision and one generation at a time'
      USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO public.cowork_session_mcp_selection_revisions
    (tenant_id, company_id, session_id, agent_id, revision, generation, mode, tools,
     selection_digest, basis, actor_id)
  VALUES (NEW.tenant_id, NEW.company_id, NEW.session_id, NEW.agent_id, NEW.revision,
          NEW.generation, NEW.mode, NEW.tools, NEW.selection_digest, NEW.basis, NEW.updated_by);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.cowork_session_mcp_selection_guard() FROM PUBLIC;
CREATE TRIGGER cowork_session_mcp_selections_guard
  AFTER INSERT OR UPDATE ON cowork_session_mcp_selections
  FOR EACH ROW EXECUTE FUNCTION public.cowork_session_mcp_selection_guard();

-- ------------------------------------------------------------------------- backend receipts
CREATE TABLE cowork_session_mcp_backend_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  session_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  generation integer NOT NULL CHECK (generation > 0),
  backend text NOT NULL CHECK (backend IN ('hosted', 'codex_exec')),
  transport text NOT NULL CHECK (transport IN ('streamable_http', 'stdio')),
  state text NOT NULL CHECK (state IN ('applied', 'pending', 'skipped', 'incompatible')),
  reason text CHECK (reason IS NULL OR char_length(reason) <= 64),
  -- Tool identities and, per connection, its id, alias and credential reference (never a token).
  configuration jsonb NOT NULL CHECK (jsonb_typeof(configuration) = 'object'),
  config_digest text NOT NULL CHECK (config_digest ~ '^sha256:[0-9a-f]{64}$'),
  acknowledged_at timestamptz,
  fenced_at timestamptz,
  cleanup_state text NOT NULL DEFAULT 'not_required'
    CHECK (cleanup_state IN ('not_required', 'pending', 'removed', 'failed')),
  cleaned_at timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (state <> 'applied' OR acknowledged_at IS NOT NULL),
  UNIQUE (tenant_id, id),
  CONSTRAINT cowork_session_mcp_backend_receipts_one
    UNIQUE (tenant_id, session_id, agent_id, generation, backend),
  FOREIGN KEY (tenant_id, session_id, agent_id)
    REFERENCES cowork_session_mcp_selections (tenant_id, session_id, agent_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, company_id, session_id)
    REFERENCES cowork_sessions (tenant_id, company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);

-- What a receipt says it configured never changes; a fence is never lifted.
CREATE FUNCTION public.cowork_session_mcp_receipt_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id OR NEW.session_id <> OLD.session_id
     OR NEW.agent_id <> OLD.agent_id OR NEW.generation <> OLD.generation
     OR NEW.backend <> OLD.backend OR NEW.transport <> OLD.transport
     OR NEW.configuration <> OLD.configuration OR NEW.config_digest <> OLD.config_digest
     OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at
     OR (OLD.fenced_at IS NOT NULL AND NEW.fenced_at IS DISTINCT FROM OLD.fenced_at)
     OR (OLD.fenced_at IS NOT NULL AND NEW.state <> OLD.state) THEN
    RAISE EXCEPTION 'a session MCP backend receipt is immutable once fenced'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.cowork_session_mcp_receipt_guard() FROM PUBLIC;
CREATE TRIGGER cowork_session_mcp_backend_receipts_guard
  BEFORE UPDATE ON cowork_session_mcp_backend_receipts
  FOR EACH ROW EXECUTE FUNCTION public.cowork_session_mcp_receipt_guard();

-- ------------------------------------------------------------------------------------- end
CREATE TABLE cowork_session_mcp_ends (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  session_id uuid NOT NULL,
  ended_by uuid NOT NULL,
  ended_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, session_id),
  FOREIGN KEY (tenant_id, company_id, session_id)
    REFERENCES cowork_sessions (tenant_id, company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, ended_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE TRIGGER cowork_session_mcp_ends_append_only BEFORE UPDATE ON cowork_session_mcp_ends
  FOR EACH ROW EXECUTE FUNCTION cowork_session_append_only();

-- ------------------------------------------------------------------------------------- RLS
ALTER TABLE cowork_session_mcp_selections ENABLE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_mcp_selections FORCE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_mcp_selection_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_mcp_selection_revisions FORCE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_mcp_backend_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_mcp_backend_receipts FORCE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_mcp_ends ENABLE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_mcp_ends FORCE ROW LEVEL SECURITY;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['cowork_session_mcp_selections', 'cowork_session_mcp_selection_revisions',
                           'cowork_session_mcp_backend_receipts', 'cowork_session_mcp_ends'] LOOP
    -- Readable with the session (its policy applies to the subquery: owner and participants,
    -- never once deleted).
    EXECUTE format($p$CREATE POLICY %I ON %I FOR SELECT TO app_runtime
      USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
             AND EXISTS (SELECT 1 FROM cowork_sessions s
                          WHERE s.tenant_id = %I.tenant_id AND s.id = %I.session_id))$p$,
      t || '_read', t, t, t);
    -- Written only by the session's owner or a manager, as themselves, before the end.
    EXECUTE format($p$CREATE POLICY %I ON %I FOR INSERT TO app_runtime
      WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
                  AND auth.cowork_session_role(tenant_id, session_id) IN ('owner', 'manager')
                  AND EXISTS (SELECT 1 FROM cowork_sessions s
                               WHERE s.tenant_id = %I.tenant_id AND s.id = %I.session_id
                                 AND s.company_id = %I.company_id))$p$,
      t || '_insert', t, t, t, t);
    -- The execution worker reads the session of the turn its own run belongs to.
    EXECUTE format($p$CREATE POLICY %I ON %I FOR SELECT TO aicos_worker
      USING (tenant_id = auth.current_tenant_id()
             AND session_id = (SELECT x.session_id FROM cowork_session_turns x
                                WHERE x.tenant_id = auth.current_tenant_id()
                                  AND x.run_id = auth.current_run_id()))$p$,
      t || '_worker', t);
  END LOOP;
END $$;

-- The actor is the caller; the selection cannot change after the end.
CREATE POLICY cowork_session_mcp_selections_actor ON cowork_session_mcp_selections
  AS RESTRICTIVE FOR INSERT TO app_runtime
  WITH CHECK (updated_by = auth.current_user_id()
              AND NOT EXISTS (SELECT 1 FROM cowork_session_mcp_ends e
                               WHERE e.tenant_id = cowork_session_mcp_selections.tenant_id
                                 AND e.session_id = cowork_session_mcp_selections.session_id));
CREATE POLICY cowork_session_mcp_selections_update ON cowork_session_mcp_selections
  FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND auth.cowork_session_role(tenant_id, session_id) IN ('owner', 'manager'))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND updated_by = auth.current_user_id()
              AND NOT EXISTS (SELECT 1 FROM cowork_session_mcp_ends e
                               WHERE e.tenant_id = cowork_session_mcp_selections.tenant_id
                                 AND e.session_id = cowork_session_mcp_selections.session_id));
CREATE POLICY cowork_session_mcp_selection_revisions_actor
  ON cowork_session_mcp_selection_revisions AS RESTRICTIVE FOR INSERT TO app_runtime
  WITH CHECK (actor_id = auth.current_user_id());
CREATE POLICY cowork_session_mcp_backend_receipts_actor ON cowork_session_mcp_backend_receipts
  AS RESTRICTIVE FOR INSERT TO app_runtime
  WITH CHECK (created_by = auth.current_user_id());
-- Fencing and cleanup progress by the session's owner or a manager.
CREATE POLICY cowork_session_mcp_backend_receipts_update ON cowork_session_mcp_backend_receipts
  FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND auth.cowork_session_role(tenant_id, session_id) IN ('owner', 'manager'))
  WITH CHECK (tenant_id = auth.current_tenant_id());
CREATE POLICY cowork_session_mcp_ends_actor ON cowork_session_mcp_ends
  AS RESTRICTIVE FOR INSERT TO app_runtime
  WITH CHECK (ended_by = auth.current_user_id());

-- The worker finds the turn of its own run (0222 grants it nothing else).
CREATE POLICY cowork_session_turns_worker ON cowork_session_turns FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id() AND run_id = auth.current_run_id());

REVOKE ALL ON cowork_session_mcp_selections, cowork_session_mcp_selection_revisions,
  cowork_session_mcp_backend_receipts, cowork_session_mcp_ends
  FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT,
  UPDATE (mode, tools, revision, generation, selection_digest, basis, updated_by, updated_at)
  ON cowork_session_mcp_selections TO app_runtime;
GRANT SELECT, INSERT ON cowork_session_mcp_selection_revisions TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, session_id, agent_id, generation, backend, transport, state,
          reason, configuration, config_digest, acknowledged_at, created_by),
  UPDATE (fenced_at, cleanup_state, cleaned_at)
  ON cowork_session_mcp_backend_receipts TO app_runtime;
GRANT SELECT, INSERT (tenant_id, company_id, session_id, ended_by)
  ON cowork_session_mcp_ends TO app_runtime;
GRANT SELECT ON cowork_session_mcp_selections, cowork_session_mcp_backend_receipts,
  cowork_session_mcp_ends TO aicos_worker;
GRANT SELECT (tenant_id, session_id, agent_id, company_id, run_id) ON cowork_session_turns
  TO aicos_worker;

/*
 * The check before every MCP invocation of a run (the execution worker, as aicos_worker, with
 * the run's tenant and run context). A run that no session turn started is not narrowed here
 * (`applies: false`); its run authority is decided by the caller as before. Otherwise, under the
 * session's advisory lock (shared), the first failing condition denies, in this order:
 * `session_ended`, `deselected`, `backend_not_acknowledged` (explicit selection whose hosted
 * receipt of the current generation is not applied, acknowledged and unfenced),
 * `connection_inactive` (missing, revoked or failed, e.g. its OAuth grant was revoked),
 * `not_discovered`, `policy_denies`, `not_granted` (the employee grant), `not_in_run`.
 */
CREATE FUNCTION auth.cowork_session_mcp_invocation(p_tool text) RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid := auth.current_tenant_id();
  v_run uuid := auth.current_run_id();
  v_session uuid; v_agent uuid; v_company uuid;
  v_mode text; v_tools text[]; v_generation integer; v_revision integer;
  v_alias text; v_name text; v_status text; v_discovered jsonb; v_policy text[];
  v_granted text[]; v_run_tools text[];
  v_deny text;
BEGIN
  IF p_tool IS NULL OR p_tool !~ '^mcp:' THEN
    RETURN jsonb_build_object('applies', false);
  END IF;
  SELECT t.session_id, t.agent_id, t.company_id INTO v_session, v_agent, v_company
    FROM public.cowork_session_turns t WHERE t.tenant_id = v_tenant AND t.run_id = v_run;
  IF v_session IS NULL THEN
    RETURN jsonb_build_object('applies', false);
  END IF;
  PERFORM pg_advisory_xact_lock_shared(public.cowork_session_mcp_lock_key(v_tenant, v_session));
  SELECT s.mode, s.tools, s.generation, s.revision
    INTO v_mode, v_tools, v_generation, v_revision
    FROM public.cowork_session_mcp_selections s
   WHERE s.tenant_id = v_tenant AND s.session_id = v_session AND s.agent_id = v_agent;
  v_alias := split_part(p_tool, ':', 2);
  v_name := substr(p_tool, char_length('mcp:' || v_alias || ':') + 1);
  IF EXISTS (SELECT 1 FROM public.cowork_session_mcp_ends e
              WHERE e.tenant_id = v_tenant AND e.session_id = v_session) THEN
    v_deny := 'session_ended';
  ELSIF v_mode = 'explicit' AND NOT (p_tool = ANY (v_tools)) THEN
    v_deny := 'deselected';
  ELSIF v_mode IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.cowork_session_mcp_backend_receipts r
       WHERE r.tenant_id = v_tenant AND r.session_id = v_session AND r.agent_id = v_agent
         AND r.generation = v_generation AND r.backend = 'hosted' AND r.state = 'applied'
         AND r.acknowledged_at IS NOT NULL AND r.fenced_at IS NULL) THEN
    v_deny := 'backend_not_acknowledged';
  END IF;
  IF v_deny IS NULL THEN
    SELECT c.status, c.discovered_tools INTO v_status, v_discovered
      FROM public.connections c
     WHERE c.tenant_id = v_tenant AND c.company_id = v_company AND c.provider = 'mcp'
       AND c.alias = v_alias;
    SELECT p.allowed_tools INTO v_policy FROM public.execution_policies p
     WHERE p.tenant_id = v_tenant AND p.company_id = v_company;
    SELECT a.allowed_tools INTO v_granted FROM public.agents a
     WHERE a.tenant_id = v_tenant AND a.id = v_agent;
    SELECT r.effective_tools INTO v_run_tools FROM public.agent_runs r
     WHERE r.tenant_id = v_tenant AND r.id = v_run;
    IF v_status IS DISTINCT FROM 'active' THEN
      v_deny := 'connection_inactive';
    ELSIF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(v_discovered, '[]'::jsonb)) d
                       WHERE d->>'name' = v_name) THEN
      v_deny := 'not_discovered';
    ELSIF NOT (p_tool = ANY (coalesce(v_policy, '{}'))) THEN
      v_deny := 'policy_denies';
    ELSIF NOT (p_tool = ANY (coalesce(v_granted, '{}'))) THEN
      v_deny := 'not_granted';
    ELSIF NOT (p_tool = ANY (coalesce(v_run_tools, '{}'))) THEN
      v_deny := 'not_in_run';
    END IF;
  END IF;
  RETURN jsonb_build_object('applies', true, 'allowed', v_deny IS NULL, 'reason', v_deny,
                            'sessionId', v_session, 'agentId', v_agent,
                            'selectionRevision', coalesce(v_revision, 0),
                            'generation', coalesce(v_generation, 0));
END $$;
REVOKE ALL ON FUNCTION auth.cowork_session_mcp_invocation(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.cowork_session_mcp_invocation(text) TO aicos_worker;
