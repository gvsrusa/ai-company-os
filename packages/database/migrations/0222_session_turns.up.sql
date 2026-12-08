/**
 * ADR-0237 (Cowork 14c): compose a governed live turn and resume its ordered events.
 *
 * An ordinary message append (0208) still runs nothing. A *turn* is the one executable path out of
 * a session: a person who can write in the session reviews an eligible composer action (today
 * `run`: one governed run of a ready task of the session's project by one AI employee), sees its
 * scope, effect and maximum charge, and confirms it. The reviewed message, the turn and the run's
 * authorized dispatch intent (the 0004 `agent_runs` row with its `run_dispatches` record) are
 * committed in one transaction.
 *
 * - `cowork_session_turns`: one row per authorized client send. Unique by
 *   `(session, actor, client_send_id)` so a retry after a lost acknowledgement returns the same
 *   turn and never dispatches twice; `request_digest` binds that replay to the actor, body, pins
 *   and reviewed effect (`effect_digest`). The turn keeps the run it dispatched, the qualified
 *   file pins and pinned plan revision it was reviewed with, the maximum charge, the effective
 *   tools and their revision (`tool_revision`, the interface slice 07d consumes), its projected
 *   state and the last turn-event sequence. The message sequence (`cowork_sessions.revision`),
 *   the shared metadata revision (0214) and the turn-event cursor stay three separate counters.
 * - `cowork_session_turn_events`: the ordered, durable projection of the run's actual events
 *   (model, tool, state, terminal) and of the pinned plan revision. Each source event is projected
 *   at most once per turn (`source_event_id`); `sequence` is the turn-event cursor; `occurred_at`
 *   is the server time of the source event. Rows are written only by the projection functions
 *   below (the runtime role has no INSERT grant), from a trigger on `run_events` and from a
 *   catch-up that recovers anything a turn missed (the first queued event, a restart).
 *
 * Visibility follows the session's RLS (owner and explicit participants, never once deleted), so
 * deletion markers hide turns and their projection at once. Turns and events go with their
 * session or message by cascade, so the 0214 purge (and its reapplication of markers to a restored
 * copy) removes them; runs, run events and spend are separate records and are never touched.
 */

CREATE TABLE cowork_session_turns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  session_id uuid NOT NULL,
  message_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  client_send_id uuid NOT NULL,
  request_digest text NOT NULL CHECK (request_digest ~ '^sha256:[0-9a-f]{64}$'),
  effect_digest text NOT NULL CHECK (effect_digest ~ '^sha256:[0-9a-f]{64}$'),
  command text NOT NULL CHECK (command IN ('run')),
  task_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  run_id uuid NOT NULL,
  plan_draft_id uuid,
  plan_version integer CHECK (plan_version > 0),
  pins jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(pins) = 'array' AND jsonb_array_length(pins) <= 10),
  max_charge_micros bigint NOT NULL CHECK (max_charge_micros >= 0),
  effective_tools text[] NOT NULL,
  tool_revision text NOT NULL CHECK (tool_revision ~ '^sha256:[0-9a-f]{64}$'),
  state text NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  last_event_sequence integer NOT NULL DEFAULT 0 CHECK (last_event_sequence >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((plan_draft_id IS NULL) = (plan_version IS NULL)),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, session_id, id),
  CONSTRAINT cowork_session_turns_client UNIQUE (tenant_id, session_id, actor_id, client_send_id),
  CONSTRAINT cowork_session_turns_run UNIQUE (tenant_id, run_id),
  CONSTRAINT cowork_session_turns_message UNIQUE (tenant_id, message_id),
  FOREIGN KEY (tenant_id, company_id, session_id)
    REFERENCES cowork_sessions (tenant_id, company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, session_id, message_id)
    REFERENCES cowork_session_messages (tenant_id, session_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, task_id) REFERENCES tasks (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, agent_id) REFERENCES agents (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, plan_draft_id)
    REFERENCES plan_drafts (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, actor_id) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX cowork_session_turns_session_idx
  ON cowork_session_turns (tenant_id, session_id, created_at DESC, id DESC);

CREATE TABLE cowork_session_turn_events (
  tenant_id uuid NOT NULL,
  session_id uuid NOT NULL,
  turn_id uuid NOT NULL,
  sequence integer NOT NULL CHECK (sequence > 0),
  source_event_id text NOT NULL CHECK (source_event_id ~ '^(run_event|plan):[0-9a-f-]{36}(:[0-9]+)?$'),
  source_seq integer,
  kind text NOT NULL CHECK (kind IN ('state', 'model', 'text', 'tool', 'plan', 'terminal', 'activity')),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  occurred_at timestamptz NOT NULL,
  projected_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, turn_id, sequence),
  CONSTRAINT cowork_session_turn_events_source UNIQUE (tenant_id, turn_id, source_event_id),
  FOREIGN KEY (tenant_id, session_id, turn_id)
    REFERENCES cowork_session_turns (tenant_id, session_id, id) ON DELETE CASCADE
);

CREATE TRIGGER cowork_session_turn_events_append_only BEFORE UPDATE ON cowork_session_turn_events
  FOR EACH ROW EXECUTE FUNCTION cowork_session_append_only();

ALTER TABLE cowork_session_turns ENABLE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_turns FORCE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_turn_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_turn_events FORCE ROW LEVEL SECURITY;

-- Turns follow the session's visibility (its policy applies to the subquery).
CREATE POLICY cowork_session_turns_read ON cowork_session_turns FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM cowork_sessions s
                      WHERE s.tenant_id = cowork_session_turns.tenant_id
                        AND s.id = cowork_session_turns.session_id));
-- A person with a role on a visible session records a turn for their own message of that
-- session and for a run they just initiated on the session's project.
CREATE POLICY cowork_session_turns_insert ON cowork_session_turns FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND actor_id = auth.current_user_id()
              AND auth.cowork_session_role(tenant_id, session_id) IS NOT NULL
              AND EXISTS (SELECT 1 FROM cowork_sessions s
                           WHERE s.tenant_id = cowork_session_turns.tenant_id
                             AND s.id = cowork_session_turns.session_id
                             AND s.company_id = cowork_session_turns.company_id
                             AND s.project_id = cowork_session_turns.project_id)
              AND EXISTS (SELECT 1 FROM cowork_session_messages m
                           WHERE m.tenant_id = cowork_session_turns.tenant_id
                             AND m.session_id = cowork_session_turns.session_id
                             AND m.id = cowork_session_turns.message_id
                             AND m.author_id = auth.current_user_id())
              AND EXISTS (SELECT 1 FROM agent_runs r
                           WHERE r.tenant_id = cowork_session_turns.tenant_id
                             AND r.id = cowork_session_turns.run_id
                             AND r.project_id = cowork_session_turns.project_id
                             AND r.task_id = cowork_session_turns.task_id
                             AND r.agent_id = cowork_session_turns.agent_id
                             AND r.initiated_by = auth.current_user_id()));

CREATE POLICY cowork_session_turn_events_read ON cowork_session_turn_events
  FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM cowork_session_turns t
                      WHERE t.tenant_id = cowork_session_turn_events.tenant_id
                        AND t.id = cowork_session_turn_events.turn_id));

-- The projection (below) and the 0214 maintenance run as aicos_owner, only under their own
-- definer setting, never with a request's tenant context alone.
CREATE POLICY cowork_session_turns_projection ON cowork_session_turns FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) IN ('cowork-turn-projection', 'cowork-session-maintenance'))
  WITH CHECK (current_setting('app.definer', true) IN ('cowork-turn-projection', 'cowork-session-maintenance'));
CREATE POLICY cowork_session_turn_events_projection ON cowork_session_turn_events
  FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) IN ('cowork-turn-projection', 'cowork-session-maintenance'))
  WITH CHECK (current_setting('app.definer', true) IN ('cowork-turn-projection', 'cowork-session-maintenance'));
CREATE POLICY run_events_turn_projection ON run_events FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'cowork-turn-projection');

REVOKE ALL ON cowork_session_turns, cowork_session_turn_events FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT,
  INSERT (tenant_id, company_id, project_id, session_id, message_id, actor_id, client_send_id,
          request_digest, effect_digest, command, task_id, agent_id, run_id, plan_draft_id,
          plan_version, pins, max_charge_micros, effective_tools, tool_revision)
  ON cowork_session_turns TO app_runtime;
GRANT SELECT ON cowork_session_turn_events TO app_runtime;

/*
 * Projects one source event into one turn, at most once, as the next turn-event sequence. The
 * caller holds the definer setting. The turn row is locked first, so concurrent projections of
 * the same turn (the run_events trigger and a catch-up) allocate sequences one at a time and a
 * source already projected is never projected again.
 */
CREATE FUNCTION public.cowork_session_turn_project_one(
  p_tenant uuid, p_turn uuid, p_source text, p_seq integer, p_type text, p_payload jsonb,
  p_at timestamptz
) RETURNS void
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_session uuid; v_next integer; v_state text; v_kind text; v_payload jsonb;
  v_text text; v_invocation integer;
BEGIN
  SELECT t.session_id, t.last_event_sequence + 1, t.state INTO v_session, v_next, v_state
    FROM public.cowork_session_turns t
   WHERE t.tenant_id = p_tenant AND t.id = p_turn FOR UPDATE;
  IF NOT FOUND OR EXISTS (SELECT 1 FROM public.cowork_session_turn_events e
                           WHERE e.tenant_id = p_tenant AND e.turn_id = p_turn
                             AND e.source_event_id = p_source) THEN
    RETURN;
  END IF;
  CASE
    WHEN p_type = 'PLAN_PINNED' THEN
      v_kind := 'plan'; v_payload := p_payload;
    WHEN p_type = 'RUN_QUEUED' THEN
      v_kind := 'state'; v_payload := jsonb_build_object('state', 'queued');
    WHEN p_type = 'RUN_STARTED' THEN
      v_kind := 'state'; v_payload := jsonb_build_object('state', 'running');
      IF v_state = 'queued' THEN v_state := 'running'; END IF;
    WHEN p_type = 'BUDGET_EXHAUSTED' THEN
      v_kind := 'state'; v_payload := jsonb_build_object('state', 'budget_exhausted');
    WHEN p_type = 'MODEL_REQUESTED' THEN
      v_kind := 'model'; v_payload := jsonb_build_object('state', 'requested');
    WHEN p_type = 'MODEL_FAILED' THEN
      v_kind := 'model';
      v_payload := jsonb_build_object('state', 'failed',
                                      'detail', left(coalesce(p_payload->>'error', ''), 500));
    WHEN p_type = 'MODEL_FALLBACK' THEN
      v_kind := 'model'; v_payload := jsonb_build_object('state', 'fallback');
    WHEN p_type = 'MODEL_COMPLETED' THEN
      v_text := coalesce(p_payload->>'contentPreview', '');
      IF v_text = '' THEN
        v_kind := 'model'; v_payload := jsonb_build_object('state', 'completed');
      ELSE
        v_kind := 'text';
        v_payload := jsonb_build_object('text', left(v_text, 501),
                                        'truncated', right(v_text, 1) = '…');
      END IF;
    WHEN p_type IN ('TOOL_REQUESTED', 'TOOL_ALLOWED', 'TOOL_REJECTED', 'TOOL_SUCCEEDED',
                    'TOOL_FAILED') THEN
      v_kind := 'tool';
      IF p_type = 'TOOL_REQUESTED' OR p_seq IS NULL THEN
        v_invocation := p_seq;
      ELSE
        -- The request this decision or result belongs to: the latest earlier request of the tool.
        SELECT (e.payload->>'invocation')::integer INTO v_invocation
          FROM public.cowork_session_turn_events e
         WHERE e.tenant_id = p_tenant AND e.turn_id = p_turn AND e.kind = 'tool'
           AND e.payload->>'state' = 'requested'
           AND e.payload->>'tool' IS NOT DISTINCT FROM p_payload->>'tool'
           AND e.source_seq < p_seq
         ORDER BY e.source_seq DESC LIMIT 1;
        v_invocation := coalesce(v_invocation, p_seq);
      END IF;
      v_payload := jsonb_build_object(
        'invocation', v_invocation,
        'tool', left(coalesce(p_payload->>'tool', 'unknown'), 128),
        'state', lower(substr(p_type, 6)),
        'detail', CASE
          WHEN p_type = 'TOOL_REQUESTED' THEN left(coalesce(p_payload->>'argumentsPreview', ''), 500)
          WHEN p_type = 'TOOL_REJECTED' THEN left(coalesce(p_payload->>'reason', ''), 500)
          WHEN p_type = 'TOOL_FAILED' THEN left(coalesce(p_payload->>'error', ''), 500)
          ELSE '' END);
    WHEN p_type IN ('RUN_COMPLETED', 'RUN_FAILED', 'RUN_CANCELLED') THEN
      v_kind := 'terminal';
      v_state := CASE p_type WHEN 'RUN_COMPLETED' THEN 'completed'
                             WHEN 'RUN_FAILED' THEN 'failed' ELSE 'cancelled' END;
      v_payload := jsonb_build_object('outcome', v_state);
    ELSE
      v_kind := 'activity'; v_payload := jsonb_build_object('type', left(p_type, 64));
  END CASE;
  INSERT INTO public.cowork_session_turn_events
    (tenant_id, session_id, turn_id, sequence, source_event_id, source_seq, kind, payload,
     occurred_at)
  VALUES (p_tenant, v_session, p_turn, v_next, p_source, p_seq, v_kind, v_payload, p_at);
  UPDATE public.cowork_session_turns SET last_event_sequence = v_next, state = v_state
   WHERE tenant_id = p_tenant AND id = p_turn;
END $$;
REVOKE ALL ON FUNCTION public.cowork_session_turn_project_one(uuid, uuid, text, integer, text, jsonb, timestamptz) FROM PUBLIC;

-- Every run event of a run a turn dispatched is projected as it is written (worker or API).
CREATE FUNCTION public.cowork_session_turn_run_event() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text := coalesce(current_setting('app.definer', true), ''); v_turn uuid;
BEGIN
  PERFORM set_config('app.definer', 'cowork-turn-projection', true);
  SELECT t.id INTO v_turn FROM public.cowork_session_turns t
   WHERE t.tenant_id = NEW.tenant_id AND t.run_id = NEW.run_id;
  IF v_turn IS NOT NULL THEN
    PERFORM public.cowork_session_turn_project_one(NEW.tenant_id, v_turn, 'run_event:' || NEW.id,
      NEW.seq, NEW.type, NEW.payload, NEW.created_at);
  END IF;
  PERFORM set_config('app.definer', v_prev, true);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.cowork_session_turn_run_event() FROM PUBLIC;
CREATE TRIGGER run_events_cowork_turn_projection AFTER INSERT ON run_events
  FOR EACH ROW EXECUTE FUNCTION public.cowork_session_turn_run_event();

/*
 * Catch-up: projects the turn's pinned plan revision and every committed event of its run that
 * the turn does not hold yet, in run order. Called by the API right after recording a turn (its
 * run's first event was written before the turn existed) and on every read, so a projection that
 * missed an event (a restart) recovers from the run's durable events. The caller must have a role
 * on the session in the current tenant; returns the turn's last event sequence.
 */
CREATE FUNCTION public.cowork_session_turn_sync(p_tenant uuid, p_turn uuid) RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_prev text := coalesce(current_setting('app.definer', true), '');
  v_session uuid; v_run uuid; v_plan uuid; v_version integer; v_last integer; e record;
BEGIN
  IF p_tenant IS DISTINCT FROM auth.current_tenant_id() OR NOT auth.is_active_member() THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('app.definer', 'cowork-turn-projection', true);
  SELECT t.session_id, t.run_id, t.plan_draft_id, t.plan_version
    INTO v_session, v_run, v_plan, v_version
    FROM public.cowork_session_turns t WHERE t.tenant_id = p_tenant AND t.id = p_turn;
  IF v_session IS NULL OR auth.cowork_session_role(p_tenant, v_session) IS NULL THEN
    PERFORM set_config('app.definer', v_prev, true);
    RETURN NULL;
  END IF;
  IF v_plan IS NOT NULL THEN
    PERFORM public.cowork_session_turn_project_one(p_tenant, p_turn,
      'plan:' || v_plan || ':' || v_version, NULL, 'PLAN_PINNED',
      jsonb_build_object('planDraftId', v_plan, 'version', v_version),
      (SELECT t.created_at FROM public.cowork_session_turns t
        WHERE t.tenant_id = p_tenant AND t.id = p_turn));
  END IF;
  FOR e IN SELECT r.id, r.seq, r.type, r.payload, r.created_at FROM public.run_events r
            WHERE r.tenant_id = p_tenant AND r.run_id = v_run
              AND NOT EXISTS (SELECT 1 FROM public.cowork_session_turn_events x
                               WHERE x.tenant_id = p_tenant AND x.turn_id = p_turn
                                 AND x.source_event_id = 'run_event:' || r.id)
            ORDER BY r.seq, r.created_at, r.id LOOP
    PERFORM public.cowork_session_turn_project_one(p_tenant, p_turn, 'run_event:' || e.id, e.seq,
      e.type, e.payload, e.created_at);
  END LOOP;
  SELECT t.last_event_sequence INTO v_last FROM public.cowork_session_turns t
   WHERE t.tenant_id = p_tenant AND t.id = p_turn;
  PERFORM set_config('app.definer', v_prev, true);
  RETURN v_last;
END $$;
REVOKE ALL ON FUNCTION public.cowork_session_turn_sync(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cowork_session_turn_sync(uuid, uuid) TO app_runtime;
