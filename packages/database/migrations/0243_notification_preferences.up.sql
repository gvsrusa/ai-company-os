/**
 * ADR-0247 (Cowork 19d): per-device Cowork event preferences and minimum-disclosure pushes.
 *
 * Four new notification classes reach a person's registered browser only when that person turned
 * the class on for that browser:
 *
 * - `turn_complete`: a governed session turn the subscriber started reached a terminal state
 *   (completed, failed or cancelled). One episode per turn: `turn_complete:<turn>`.
 * - `needs_input`: an open structured question (14e) on a live turn the subscriber may decide
 *   (the turn's starter, the session's owner or a manager). Episode `needs_input:<request>`.
 * - `tool_permission`: an open invocation decision (14e), same deciders.
 *   Episode `tool_permission:<request>`.
 * - `routine_event`: a routine occurrence the subscriber sponsors (or requested with Run now)
 *   was decided: fired, skipped, denied or expired. Episode `routine_event:<occurrence>:<state>`.
 *
 * - `push_cowork_preferences`: one row per browser subscription, keyed to the subscription's
 *   tenant AND owner (composite foreign key), four booleans and a revision that moves only when a
 *   boolean changes. No row means every class is off: an existing browser gains nothing on
 *   upgrade. The owner reads and writes it; the tenant's service principal reads it to plan and
 *   send. The owner-triggered device test records its latest outcome here, apart from the classes.
 *   It goes with its subscription by cascade (revoke, or the push service reporting it gone).
 * - `push_kind_enabled(kind, kinds, tenant, subscription)`: the one rule the planner and the
 *   sender apply before every attempt: an existing kind is on when the subscription lists it (as
 *   before); a Cowork class is on when its preference is true.
 * - Planning signals: the source transition and its durable signal commit together. A turn
 *   reaching a terminal state (including through the run-event projection), a decision request
 *   being created by the run, and a routine occurrence being decided each insert one
 *   `outbox_events` row of aggregate type `cowork_push_signal` (no such table, so the row carries
 *   no company and reaches no webhook) naming only the source record. The relay then plans as the
 *   service principal: `auth.cowork_push_recipients` derives the recipients of a turn or decision
 *   from the source record (sessions are private, so it is a definer function with its own
 *   read-only policies); routine sponsors are read directly.
 * - `push_deliveries`: kind, record type and episode constraints widen for the four classes only;
 *   existing rows, subscription kinds, pauses and history are untouched.
 *
 * Nothing about a prompt, answer, tool argument, routine name or actor is stored for a delivery
 * or sent in a payload; the authenticated page shows it after a recheck.
 */

-- Composite foreign keys are validated against FORCE-RLS tables; lift FORCE for this migration
-- only and restore it at the end (as earlier migrations do).
ALTER TABLE push_subscriptions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships NO FORCE ROW LEVEL SECURITY;

ALTER TABLE push_subscriptions
  ADD CONSTRAINT push_subscriptions_owner_key UNIQUE (tenant_id, id, user_id);

CREATE TABLE push_cowork_preferences (
  tenant_id uuid NOT NULL,
  subscription_id uuid NOT NULL,
  user_id uuid NOT NULL,
  turn_complete boolean NOT NULL DEFAULT false,
  needs_input boolean NOT NULL DEFAULT false,
  tool_permission boolean NOT NULL DEFAULT false,
  routine_event boolean NOT NULL DEFAULT false,
  revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
  test_at timestamptz,
  test_outcome text CHECK (test_outcome IN ('accepted', 'rejected', 'rate_limited',
                                            'network_uncertain', 'not_configured',
                                            'device_paused')),
  test_http_status integer CHECK (test_http_status BETWEEN 100 AND 599),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, subscription_id),
  CHECK ((test_at IS NULL) = (test_outcome IS NULL)),
  CHECK (test_http_status IS NULL OR test_outcome IS NOT NULL),
  FOREIGN KEY (tenant_id, subscription_id, user_id)
    REFERENCES push_subscriptions (tenant_id, id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id)
);

-- Scope never changes; the revision moves exactly when one of the four classes changes.
CREATE FUNCTION push_cowork_preferences_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (NEW.tenant_id, NEW.subscription_id, NEW.user_id, NEW.created_at)
     IS DISTINCT FROM (OLD.tenant_id, OLD.subscription_id, OLD.user_id, OLD.created_at) THEN
    RAISE EXCEPTION 'a device preference keeps its device and owner' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.turn_complete, NEW.needs_input, NEW.tool_permission, NEW.routine_event)
     IS DISTINCT FROM (OLD.turn_complete, OLD.needs_input, OLD.tool_permission, OLD.routine_event) THEN
    NEW.revision := OLD.revision + 1;
  ELSE
    NEW.revision := OLD.revision;
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END $$;
CREATE TRIGGER push_cowork_preferences_guard BEFORE UPDATE ON push_cowork_preferences
  FOR EACH ROW EXECUTE FUNCTION push_cowork_preferences_guard();

ALTER TABLE push_cowork_preferences ENABLE ROW LEVEL SECURITY;
-- FORCE is set at the end: the SQL function below is validated against the table first.
-- The owner of the device, and the tenant's service principal (planner and sender).
CREATE POLICY push_cowork_preferences_read ON push_cowork_preferences FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (user_id = auth.current_user_id() OR (SELECT auth.current_user_kind()) = 'service'));
CREATE POLICY push_cowork_preferences_insert ON push_cowork_preferences FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id() AND (SELECT auth.current_user_kind()) = 'human'
              AND revision IN (0, 1));
CREATE POLICY push_cowork_preferences_update ON push_cowork_preferences FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND user_id = auth.current_user_id() AND (SELECT auth.current_user_kind()) = 'human')
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id());
REVOKE ALL ON push_cowork_preferences FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT,
  INSERT (tenant_id, subscription_id, user_id, turn_complete, needs_input, tool_permission,
          routine_event, revision, test_at, test_outcome, test_http_status),
  UPDATE (turn_complete, needs_input, tool_permission, routine_event, test_at, test_outcome,
          test_http_status)
  ON push_cowork_preferences TO app_runtime;

/*
 * Whether a subscription currently wants one kind of notification. Invoker: the caller's own
 * RLS applies (the owner, or the service principal planning and sending).
 */
CREATE FUNCTION public.push_kind_enabled(p_kind text, p_kinds text[], p_tenant uuid,
                                         p_subscription uuid) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN p_kind IN ('turn_complete', 'needs_input', 'tool_permission', 'routine_event') THEN
      coalesce((SELECT CASE p_kind WHEN 'turn_complete' THEN p.turn_complete
                                   WHEN 'needs_input' THEN p.needs_input
                                   WHEN 'tool_permission' THEN p.tool_permission
                                   ELSE p.routine_event END
                  FROM public.push_cowork_preferences p
                 WHERE p.tenant_id = p_tenant AND p.subscription_id = p_subscription), false)
    ELSE p_kind = ANY(p_kinds)
  END
$$;
REVOKE ALL ON FUNCTION public.push_kind_enabled(text, text[], uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.push_kind_enabled(text, text[], uuid, uuid) TO app_runtime;

-- ------------------------------------------------------------------ deliveries: four classes
-- Constraints only widen (from 0169's lists, the latest to change them), so existing rows pass.
ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_kind_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_kind_check CHECK (
  kind IN ('approval','task_review','failed_run','blocked_task','verification_due',
           'staging_invalidated','migration_ready','plan_ready','plan_failed',
           'rework_requested','capability_question','run_outcome_unknown','tracker_conflict',
           'review_question','review_answer','review_returned','knowledge_reopened',
           'turn_complete','needs_input','tool_permission','routine_event'));
ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_record_type_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_record_type_check CHECK (record_type IN
  ('task','change_proposal','access_grant','capability_request','approval_request','deployment',
   'consumer_migration','plan_draft','agent_run','tracker_conflict','review_question',
   'knowledge_item','cowork_turn','cowork_decision','routine_occurrence'));
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_cowork_kind_check CHECK (
  (kind = 'turn_complete') = (record_type = 'cowork_turn')
  AND (kind <> 'turn_complete' OR episode = 'turn_complete:' || record_id::text)
  AND (kind IN ('needs_input','tool_permission')) = (record_type = 'cowork_decision')
  AND (kind NOT IN ('needs_input','tool_permission') OR episode = kind || ':' || record_id::text)
  AND (kind = 'routine_event') = (record_type = 'routine_occurrence')
  AND (kind <> 'routine_event'
       OR episode ~ ('^routine_event:' || record_id::text || ':(fired|skipped|denied|expired)$')));

-- ------------------------------------------------------------------ planning signals
-- The definer functions below insert only this signal, only under their own setting.
CREATE POLICY outbox_events_cowork_push_signal ON outbox_events FOR INSERT TO aicos_owner
  WITH CHECK (current_setting('app.definer', true) = 'cowork-push-signal'
              AND aggregate_type = 'cowork_push_signal' AND tenant_id IS NOT NULL);

CREATE FUNCTION public.cowork_push_signal() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text := coalesce(current_setting('app.definer', true), ''); v_type text;
BEGIN
  v_type := CASE TG_TABLE_NAME WHEN 'cowork_session_turns' THEN 'CoworkTurnEnded'
                               ELSE 'RoutineOccurrenceDecided' END;
  PERFORM set_config('app.definer', 'cowork-push-signal', true);
  INSERT INTO public.outbox_events
    (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
  VALUES (NEW.tenant_id, v_type, 'cowork_push_signal', NEW.id, 1,
          jsonb_build_object('state', NEW.state));
  PERFORM set_config('app.definer', v_prev, true);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.cowork_push_signal() FROM PUBLIC;

-- A decision request has no state column; its signal carries its kind instead.
CREATE FUNCTION public.cowork_push_decision_signal() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text := coalesce(current_setting('app.definer', true), '');
BEGIN
  PERFORM set_config('app.definer', 'cowork-push-signal', true);
  INSERT INTO public.outbox_events
    (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
  VALUES (NEW.tenant_id, 'CoworkDecisionRequested', 'cowork_push_signal', NEW.id, 1,
          jsonb_build_object('kind', NEW.kind));
  PERFORM set_config('app.definer', v_prev, true);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.cowork_push_decision_signal() FROM PUBLIC;

CREATE TRIGGER cowork_session_turns_push_signal AFTER UPDATE OF state ON cowork_session_turns
  FOR EACH ROW
  WHEN (OLD.state IN ('queued', 'running') AND NEW.state IN ('completed', 'failed', 'cancelled'))
  EXECUTE FUNCTION public.cowork_push_signal();
CREATE TRIGGER cowork_turn_decision_requests_push_signal AFTER INSERT
  ON cowork_turn_decision_requests
  FOR EACH ROW EXECUTE FUNCTION public.cowork_push_decision_signal();
CREATE TRIGGER routine_occurrences_push_signal AFTER UPDATE OF state ON routine_occurrences
  FOR EACH ROW
  WHEN (OLD.state = 'scheduled' AND NEW.state IN ('fired', 'skipped', 'denied', 'expired'))
  EXECUTE FUNCTION public.cowork_push_signal();

-- ------------------------------------------------------------------ recipients of a source
-- Read-only, tenant-bound, and only under the planner's own setting.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['cowork_session_turns', 'cowork_sessions',
                           'cowork_session_participants', 'cowork_session_deletions',
                           'cowork_turn_decision_requests', 'cowork_turn_decision_responses'] LOOP
    EXECUTE format($p$CREATE POLICY %I ON %I FOR SELECT TO aicos_owner
      USING (current_setting('app.definer', true) = 'cowork-push-plan'
             AND tenant_id = auth.current_tenant_id())$p$, t || '_push_plan', t);
  END LOOP;
END $$;

/*
 * The company and the people a turn or decision episode is for, derived from the source record
 * while it is still in the state the episode announces; no row otherwise. Only the tenant's own
 * service principal (the relay) may ask. A turn alerts the person who started it; an open
 * question or invocation decision alerts its deciders (the starter, the session's owner and its
 * managers). Membership and visibility are rechecked as each subscriber before every attempt.
 */
CREATE FUNCTION auth.cowork_push_recipients(p_kind text, p_record uuid)
  RETURNS TABLE (company_id uuid, recipients uuid[])
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_prev text := coalesce(current_setting('app.definer', true), '');
  v_tenant uuid := auth.current_tenant_id();
BEGIN
  IF v_tenant IS NULL OR auth.current_user_kind() IS DISTINCT FROM 'service'
     OR NOT auth.is_active_member() THEN
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'cowork-push-plan', true);
  IF p_kind = 'turn_complete' THEN
    RETURN QUERY
      SELECT t.company_id, ARRAY[t.actor_id]
        FROM public.cowork_session_turns t
       WHERE t.tenant_id = v_tenant AND t.id = p_record
         AND t.state IN ('completed', 'failed', 'cancelled')
         AND NOT EXISTS (SELECT 1 FROM public.cowork_session_deletions d
                          WHERE d.tenant_id = t.tenant_id AND d.session_id = t.session_id);
  ELSIF p_kind IN ('needs_input', 'tool_permission') THEN
    RETURN QUERY
      SELECT r.company_id,
             ARRAY(SELECT DISTINCT u FROM unnest(
               ARRAY[t.actor_id, s.owner_id]
               || ARRAY(SELECT pa.user_id FROM public.cowork_session_participants pa
                         WHERE pa.tenant_id = s.tenant_id AND pa.session_id = s.id
                           AND pa.can_manage)) u)
        FROM public.cowork_turn_decision_requests r
        JOIN public.cowork_session_turns t ON t.tenant_id = r.tenant_id AND t.id = r.turn_id
        JOIN public.cowork_sessions s ON s.tenant_id = r.tenant_id AND s.id = r.session_id
       WHERE r.tenant_id = v_tenant AND r.id = p_record
         AND r.kind = CASE p_kind WHEN 'needs_input' THEN 'question' ELSE 'invocation' END
         AND r.expires_at > clock_timestamp() AND t.state IN ('queued', 'running')
         AND NOT EXISTS (SELECT 1 FROM public.cowork_turn_decision_responses x
                          WHERE x.tenant_id = r.tenant_id AND x.request_id = r.id)
         AND NOT EXISTS (SELECT 1 FROM public.cowork_session_deletions d
                          WHERE d.tenant_id = r.tenant_id AND d.session_id = r.session_id);
  END IF;
  PERFORM set_config('app.definer', v_prev, true);
END $$;
REVOKE ALL ON FUNCTION auth.cowork_push_recipients(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.cowork_push_recipients(text, uuid) TO app_runtime;

ALTER TABLE push_cowork_preferences FORCE ROW LEVEL SECURITY;
ALTER TABLE push_subscriptions FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
