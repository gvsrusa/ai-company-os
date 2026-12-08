/**
 * ADR-0242 (Cowork 14d): a personal draft queue per session, queued sends and targeted
 * interjection into one named turn.
 *
 * - `cowork_session_draft_queues`: one personal queue per (session, person) and its revision. The
 *   revision moves on every change to the person's queue (add, edit, reorder, remove, clear,
 *   submit), so two tabs reordering the same queue conflict instead of overwriting each other.
 * - `cowork_session_queued_drafts`: the person's drafts. Each keeps a stable `client_send_id`
 *   (unique per session and person), its own `revision`, its place in the queue and a delivery
 *   mode: `queue` (sent later as an ordinary message, or, with a reviewed command, as a 14c turn)
 *   or `interject` (delivered to the exact turn named by `target_turn_id`, whose identity -
 *   session, turn, run and tool revision - is `SessionTurnIdentity`). `payload_digest` binds what
 *   was reviewed (body, mode, target identity, command and pins) and is what the backend
 *   acknowledges.
 *
 *   States: `queued` (unsent, editable), `submitted` (claimed: the message or turn is committed in
 *   the same transaction, or the interjection waits for its turn's backend), `acknowledged` (the
 *   turn's backend acknowledged delivery, `acknowledgement_id`), `failed` (the backend refused it;
 *   editable again) and `outcome_unknown` (the backend fetched it but its turn ended without an
 *   acknowledgement: fenced, not editable, not removable, until the backend reconciles it). An
 *   interjection whose turn ended before its backend fetched it returns to `queued` with the
 *   `session_interjection_target_completed` failure note, for explicit retargeting: it never moves
 *   to another turn by itself.
 * - `cowork_session_turn_interjection_backends`: the backend of a turn that declared the
 *   interjection protocol by fetching its pending interjections with the run's signed envelope.
 *   Interjection is offered only for such turns; every other turn offers ordinary queueing.
 *
 * Drafts are personal: RLS shows a person only their own, and only while they hold a role on a
 * visible session (owner, manager or participant). Backend fetch and acknowledgement run only in
 * the definer functions below, scoped to the authenticated run's own turn. Everything goes with
 * its session by cascade (the 0208/0214 purge); the turns and runs referenced are never touched.
 */

CREATE TABLE cowork_session_draft_queues (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  session_id uuid NOT NULL,
  user_id uuid NOT NULL,
  revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, session_id, user_id),
  FOREIGN KEY (tenant_id, company_id, session_id)
    REFERENCES cowork_sessions (tenant_id, company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id)
);

CREATE TABLE cowork_session_queued_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  session_id uuid NOT NULL,
  user_id uuid NOT NULL,
  position integer NOT NULL CHECK (position > 0),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  client_send_id uuid NOT NULL,
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 20000),
  delivery_mode text NOT NULL CHECK (delivery_mode IN ('queue', 'interject')),
  target_turn_id uuid,
  command jsonb CHECK (command IS NULL OR jsonb_typeof(command) = 'object'),
  pins jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(pins) = 'array' AND jsonb_array_length(pins) <= 10),
  payload_digest text NOT NULL CHECK (payload_digest ~ '^sha256:[0-9a-f]{64}$'),
  state text NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued', 'submitted', 'acknowledged', 'failed', 'outcome_unknown')),
  message_id uuid,
  turn_id uuid,
  delivered_at timestamptz,
  acknowledgement_id uuid,
  acknowledged_at timestamptz,
  failure_code text CHECK (failure_code ~ '^[a-z_]{1,64}$'),
  failure_detail text CHECK (char_length(failure_detail) <= 500),
  submitted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CONSTRAINT cowork_session_queued_drafts_client
    UNIQUE (tenant_id, session_id, user_id, client_send_id),
  -- An interjection names its turn; an ordinary queued send names none and carries no pins
  -- without a command.
  CHECK ((delivery_mode = 'interject') = (target_turn_id IS NOT NULL)),
  CHECK (delivery_mode = 'queue' OR (command IS NULL AND jsonb_array_length(pins) = 0)),
  CHECK (command IS NOT NULL OR jsonb_array_length(pins) = 0),
  CHECK ((state = 'acknowledged') = (acknowledgement_id IS NOT NULL)),
  CHECK (state IN ('queued', 'failed') OR submitted_at IS NOT NULL),
  FOREIGN KEY (tenant_id, session_id, user_id)
    REFERENCES cowork_session_draft_queues (tenant_id, session_id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, company_id, session_id)
    REFERENCES cowork_sessions (tenant_id, company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, session_id, target_turn_id)
    REFERENCES cowork_session_turns (tenant_id, session_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, session_id, turn_id)
    REFERENCES cowork_session_turns (tenant_id, session_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, session_id, message_id)
    REFERENCES cowork_session_messages (tenant_id, session_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX cowork_session_queued_drafts_queue_idx
  ON cowork_session_queued_drafts (tenant_id, session_id, user_id, position, id);
CREATE INDEX cowork_session_queued_drafts_target_idx
  ON cowork_session_queued_drafts (tenant_id, target_turn_id) WHERE target_turn_id IS NOT NULL;

CREATE TABLE cowork_session_turn_interjection_backends (
  tenant_id uuid NOT NULL,
  session_id uuid NOT NULL,
  turn_id uuid NOT NULL,
  run_id uuid NOT NULL,
  protocol text NOT NULL CHECK (protocol IN ('interjection.v1')),
  declared_at timestamptz NOT NULL DEFAULT now(),
  last_fetch_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, turn_id),
  FOREIGN KEY (tenant_id, session_id, turn_id)
    REFERENCES cowork_session_turns (tenant_id, session_id, id) ON DELETE CASCADE
);

/*
 * An acknowledgement, a delivery mark and the backend's refusal are the backend's facts: only
 * the delivery definer sets them. A person's transaction can claim, reconcile (return an
 * unfetched interjection of an ended turn to the queue, or fence a fetched one as unknown) and
 * edit an unsent draft, never invent a delivery.
 */
CREATE FUNCTION cowork_session_queued_draft_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_backend boolean := current_setting('app.definer', true) = 'cowork-interjection-delivery';
BEGIN
  IF v_backend THEN
    RETURN NEW;
  END IF;
  IF NEW.acknowledgement_id IS DISTINCT FROM OLD.acknowledgement_id
     OR NEW.acknowledged_at IS DISTINCT FROM OLD.acknowledged_at
     OR NEW.delivered_at IS DISTINCT FROM OLD.delivered_at
     OR (NEW.state = 'acknowledged' AND OLD.state <> 'acknowledged')
     OR (NEW.state = 'failed' AND OLD.state <> 'failed') THEN
    RAISE EXCEPTION 'only the turn''s backend records a delivery outcome'
      USING ERRCODE = '42501';
  END IF;
  -- A fetched interjection is fenced until its backend reconciles it.
  IF OLD.state IN ('outcome_unknown', 'acknowledged') AND NEW.state IS DISTINCT FROM OLD.state THEN
    RAISE EXCEPTION 'a delivered or uncertain send stays as it is' USING ERRCODE = '42501';
  END IF;
  IF OLD.state = 'submitted' AND NEW.state = 'queued' AND OLD.delivered_at IS NOT NULL THEN
    RAISE EXCEPTION 'a fetched interjection cannot return to the queue' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION cowork_session_queued_draft_guard() FROM PUBLIC;
CREATE TRIGGER cowork_session_queued_drafts_guard BEFORE UPDATE ON cowork_session_queued_drafts
  FOR EACH ROW EXECUTE FUNCTION cowork_session_queued_draft_guard();

ALTER TABLE cowork_session_draft_queues ENABLE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_draft_queues FORCE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_queued_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_queued_drafts FORCE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_turn_interjection_backends ENABLE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_turn_interjection_backends FORCE ROW LEVEL SECURITY;

-- A person's own queue and drafts, while they hold a role on the visible session.
CREATE POLICY cowork_session_draft_queues_own ON cowork_session_draft_queues FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND user_id = auth.current_user_id()
         AND auth.cowork_session_role(tenant_id, session_id) IS NOT NULL)
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id()
              AND auth.cowork_session_role(tenant_id, session_id) IS NOT NULL
              AND EXISTS (SELECT 1 FROM cowork_sessions s
                           WHERE s.tenant_id = cowork_session_draft_queues.tenant_id
                             AND s.id = cowork_session_draft_queues.session_id
                             AND s.company_id = cowork_session_draft_queues.company_id));
CREATE POLICY cowork_session_queued_drafts_read ON cowork_session_queued_drafts
  FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND user_id = auth.current_user_id()
         AND auth.cowork_session_role(tenant_id, session_id) IS NOT NULL);
CREATE POLICY cowork_session_queued_drafts_insert ON cowork_session_queued_drafts
  FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id()
              AND auth.cowork_session_role(tenant_id, session_id) IS NOT NULL
              AND state = 'queued' AND acknowledgement_id IS NULL AND delivered_at IS NULL
              AND EXISTS (SELECT 1 FROM cowork_sessions s
                           WHERE s.tenant_id = cowork_session_queued_drafts.tenant_id
                             AND s.id = cowork_session_queued_drafts.session_id
                             AND s.company_id = cowork_session_queued_drafts.company_id));
CREATE POLICY cowork_session_queued_drafts_update ON cowork_session_queued_drafts
  FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND user_id = auth.current_user_id()
         AND auth.cowork_session_role(tenant_id, session_id) IS NOT NULL)
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id()
              AND auth.cowork_session_role(tenant_id, session_id) IS NOT NULL);
-- Removing never touches an interjection in flight or one whose delivery is unknown.
CREATE POLICY cowork_session_queued_drafts_delete ON cowork_session_queued_drafts
  FOR DELETE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND user_id = auth.current_user_id()
         AND auth.cowork_session_role(tenant_id, session_id) IS NOT NULL
         AND (state IN ('queued', 'failed', 'acknowledged')
              OR (state = 'submitted' AND delivery_mode = 'queue')));
-- Whether a visible turn's backend takes interjections.
CREATE POLICY cowork_session_turn_interjection_backends_read
  ON cowork_session_turn_interjection_backends FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM cowork_session_turns t
                      WHERE t.tenant_id = cowork_session_turn_interjection_backends.tenant_id
                        AND t.id = cowork_session_turn_interjection_backends.turn_id));

-- The delivery definer (below) and the 0214 maintenance run as aicos_owner, only under their own
-- definer setting.
CREATE POLICY cowork_session_draft_queues_delivery ON cowork_session_draft_queues
  FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) IN ('cowork-interjection-delivery', 'cowork-session-maintenance'))
  WITH CHECK (current_setting('app.definer', true) IN ('cowork-interjection-delivery', 'cowork-session-maintenance'));
CREATE POLICY cowork_session_queued_drafts_delivery ON cowork_session_queued_drafts
  FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) IN ('cowork-interjection-delivery', 'cowork-session-maintenance'))
  WITH CHECK (current_setting('app.definer', true) IN ('cowork-interjection-delivery', 'cowork-session-maintenance'));
CREATE POLICY cowork_session_turn_interjection_backends_delivery
  ON cowork_session_turn_interjection_backends FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) IN ('cowork-interjection-delivery', 'cowork-session-maintenance'))
  WITH CHECK (current_setting('app.definer', true) IN ('cowork-interjection-delivery', 'cowork-session-maintenance'));
CREATE POLICY cowork_session_turns_interjection_delivery ON cowork_session_turns
  FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'cowork-interjection-delivery');

REVOKE ALL ON cowork_session_draft_queues, cowork_session_queued_drafts,
  cowork_session_turn_interjection_backends FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT (tenant_id, company_id, session_id, user_id, revision),
  UPDATE (revision, updated_at)
  ON cowork_session_draft_queues TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, session_id, user_id, position, client_send_id, body,
          delivery_mode, target_turn_id, command, pins, payload_digest),
  UPDATE (position, revision, body, delivery_mode, target_turn_id, command, pins,
          payload_digest, state, message_id, turn_id, failure_code, failure_detail,
          submitted_at, updated_at),
  DELETE
  ON cowork_session_queued_drafts TO app_runtime;
GRANT SELECT ON cowork_session_turn_interjection_backends TO app_runtime;

/*
 * The authenticated run's backend fetches the interjections submitted to its own turn. The first
 * fetch declares the interjection protocol for that turn (interjection is offered from then on).
 * Each returned interjection is marked fetched (`delivered_at`): from here on it cannot return
 * to the queue; if the turn ends without an acknowledgement it is fenced as `outcome_unknown`.
 * Nothing is returned once the turn has ended. The caller (the API, after verifying the run's
 * signed envelope) holds the run's tenant context.
 */
CREATE FUNCTION public.cowork_session_interjections_fetch(p_tenant uuid, p_run uuid)
  RETURNS TABLE (id uuid, session_id uuid, turn_id uuid, client_send_id uuid, body text,
                 payload_digest text, submitted_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_prev text := coalesce(current_setting('app.definer', true), '');
  v_turn uuid; v_session uuid; v_state text;
BEGIN
  IF p_tenant IS DISTINCT FROM auth.current_tenant_id() THEN
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'cowork-interjection-delivery', true);
  SELECT t.id, t.session_id, t.state INTO v_turn, v_session, v_state
    FROM public.cowork_session_turns t WHERE t.tenant_id = p_tenant AND t.run_id = p_run;
  IF v_turn IS NULL THEN
    PERFORM set_config('app.definer', v_prev, true);
    RETURN;
  END IF;
  INSERT INTO public.cowork_session_turn_interjection_backends
    (tenant_id, session_id, turn_id, run_id, protocol)
  VALUES (p_tenant, v_session, v_turn, p_run, 'interjection.v1')
  ON CONFLICT ON CONSTRAINT cowork_session_turn_interjection_backends_pkey DO UPDATE SET last_fetch_at = now();
  IF v_state IN ('completed', 'failed', 'cancelled') THEN
    PERFORM set_config('app.definer', v_prev, true);
    RETURN;
  END IF;
  RETURN QUERY
    UPDATE public.cowork_session_queued_drafts d
       SET delivered_at = coalesce(d.delivered_at, now())
     WHERE d.tenant_id = p_tenant AND d.target_turn_id = v_turn AND d.state = 'submitted'
       AND d.delivery_mode = 'interject'
    RETURNING d.id, d.session_id, d.target_turn_id, d.client_send_id, d.body, d.payload_digest,
              d.submitted_at;
  PERFORM set_config('app.definer', v_prev, true);
END $$;
REVOKE ALL ON FUNCTION public.cowork_session_interjections_fetch(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cowork_session_interjections_fetch(uuid, uuid) TO app_runtime;

/*
 * The authenticated run's backend acknowledges (or refuses) one interjection of its own turn,
 * bound to the payload digest it received. Only a fetched interjection can be acknowledged; a
 * repeat with the same outcome returns the same acknowledgement. A late acknowledgement, after
 * the turn ended, reconciles an `outcome_unknown` interjection. Returns
 * (state, acknowledgement_id, acknowledged_at) or the error codes `missing`, `digest`, `unfetched`
 * and `decided`.
 */
CREATE FUNCTION public.cowork_session_interjection_acknowledge(
  p_tenant uuid, p_run uuid, p_id uuid, p_digest text, p_outcome text, p_reason text
) RETURNS TABLE (code text, state text, acknowledgement_id uuid, acknowledged_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_prev text := coalesce(current_setting('app.definer', true), '');
  d record;
BEGIN
  IF p_tenant IS DISTINCT FROM auth.current_tenant_id() OR p_outcome NOT IN ('delivered', 'rejected') THEN
    RETURN QUERY SELECT 'missing'::text, NULL::text, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'cowork-interjection-delivery', true);
  SELECT x.* INTO d FROM public.cowork_session_queued_drafts x
    JOIN public.cowork_session_turns t ON t.tenant_id = x.tenant_id AND t.id = x.target_turn_id
   WHERE x.tenant_id = p_tenant AND x.id = p_id AND t.run_id = p_run
     AND x.delivery_mode = 'interject'
   FOR UPDATE OF x;
  IF NOT FOUND THEN
    PERFORM set_config('app.definer', v_prev, true);
    RETURN QUERY SELECT 'missing'::text, NULL::text, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  IF d.payload_digest <> p_digest THEN
    PERFORM set_config('app.definer', v_prev, true);
    RETURN QUERY SELECT 'digest'::text, d.state, d.acknowledgement_id, d.acknowledged_at;
    RETURN;
  END IF;
  IF d.state = 'acknowledged' AND p_outcome = 'delivered'
     OR d.state = 'failed' AND p_outcome = 'rejected'
        AND d.failure_code = 'session_interjection_rejected' THEN
    PERFORM set_config('app.definer', v_prev, true);
    RETURN QUERY SELECT 'ok'::text, d.state, d.acknowledgement_id, d.acknowledged_at;
    RETURN;
  END IF;
  IF d.state NOT IN ('submitted', 'outcome_unknown') THEN
    PERFORM set_config('app.definer', v_prev, true);
    RETURN QUERY SELECT 'decided'::text, d.state, d.acknowledgement_id, d.acknowledged_at;
    RETURN;
  END IF;
  IF d.delivered_at IS NULL THEN
    PERFORM set_config('app.definer', v_prev, true);
    RETURN QUERY SELECT 'unfetched'::text, d.state, d.acknowledgement_id, d.acknowledged_at;
    RETURN;
  END IF;
  IF p_outcome = 'delivered' THEN
    UPDATE public.cowork_session_queued_drafts x
       SET state = 'acknowledged', acknowledgement_id = gen_random_uuid(),
           acknowledged_at = now(), failure_code = NULL, failure_detail = NULL,
           updated_at = now()
     WHERE x.tenant_id = p_tenant AND x.id = p_id;
  ELSE
    UPDATE public.cowork_session_queued_drafts x
       SET state = 'failed', failure_code = 'session_interjection_rejected', delivered_at = NULL,
           failure_detail = left(coalesce(nullif(p_reason, ''), 'The turn did not take it.'), 500),
           revision = x.revision + 1, updated_at = now()
     WHERE x.tenant_id = p_tenant AND x.id = p_id;
  END IF;
  UPDATE public.cowork_session_draft_queues q SET revision = q.revision + 1, updated_at = now()
   WHERE q.tenant_id = p_tenant AND q.session_id = d.session_id AND q.user_id = d.user_id;
  RETURN QUERY SELECT 'ok'::text, x.state, x.acknowledgement_id, x.acknowledged_at
    FROM public.cowork_session_queued_drafts x WHERE x.tenant_id = p_tenant AND x.id = p_id;
  PERFORM set_config('app.definer', v_prev, true);
END $$;
REVOKE ALL ON FUNCTION public.cowork_session_interjection_acknowledge(uuid, uuid, uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cowork_session_interjection_acknowledge(uuid, uuid, uuid, text, text, text) TO app_runtime;
