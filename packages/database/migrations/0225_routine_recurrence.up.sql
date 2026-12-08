/**
 * ADR-0231 addendum (Cowork 19b): approve recurrence and reconcile missed triggers within the
 * sponsor's cap.
 *
 * One-shot routines (0216) keep their terms, occurrence IDs and history unchanged. A recurring
 * routine is a `routines` row of kind `recurring` that holds only its identity (company, project,
 * employee, title) and its authority (`draft` → `enabled` ⇄ `paused` → `ended` / `cancelled`);
 * every term lives in an immutable `routine_revisions` row and `routines.revision` names the one in
 * force.
 *
 * - `routine_revisions`: instruction, schedule (five-field cron in an IANA zone, or a fixed elapsed
 *   interval from an approved anchor instant), the reviewed fold used once on repeated wall times,
 *   the authority's end, the missed-trigger rule (default skip), fresh or continuing session
 *   context (latest or pinned revision boundary), per-occurrence and cumulative caps, and who
 *   wrote it (a person, or an agent's run as a reviewable proposal). Approval (sponsor, role,
 *   preview basis and the exact preview) is written once: at insert by a person, or later by the
 *   person who activates an agent's draft. Positive caps need an owner (CHECK).
 * - `routine_schedules`: the locked cursor. Every instant at or before `cursor_at` is accounted
 *   for (fired, skipped, denied or recorded in a skipped interval); the cursor only moves forward.
 * - `routine_occurrences` (0216) materializes each `(routine, revision, due_at)` once; at most one
 *   occurrence of a routine is scheduled at a time (partial unique index). The occurrence records
 *   the session revision used for continuing context.
 * - `routine_schedule_events`: append-only authority history (proposed, approved, revised, paused,
 *   resumed, ended, cancelled) and skipped intervals (missed or paused instants, with count and
 *   range), written in the transaction that moves the cursor.
 * - `routine_spend_bound(run)`: the per-occurrence term admission applies to a routine's run: the
 *   one-shot's bound, or the lowest of the revision's per-occurrence cap and its cumulative cap
 *   less every other occurrence's admitted, outstanding and settled spend.
 * - `auth.routine_session_revision`: whether a person (still) may read a conversation of the
 *   routine's project, and its current revision. Sessions are private, so the service principal
 *   rechecks the sponsor's access through this function before each continuing occurrence.
 */

-- ------------------------------------------------------------------ routines: kind and authority
ALTER TABLE routines DROP CONSTRAINT routines_kind_check;
ALTER TABLE routines DROP CONSTRAINT routines_revision_check;
ALTER TABLE routines DROP CONSTRAINT routines_state_check;
ALTER TABLE routines
  ALTER COLUMN instruction DROP NOT NULL,
  ALTER COLUMN local_time DROP NOT NULL,
  ALTER COLUMN time_zone DROP NOT NULL,
  ALTER COLUMN utc_offset_seconds DROP NOT NULL,
  ALTER COLUMN due_at DROP NOT NULL,
  ALTER COLUMN expires_at DROP NOT NULL,
  ALTER COLUMN preview_basis DROP NOT NULL,
  ALTER COLUMN approved_preview DROP NOT NULL,
  ALTER COLUMN sponsor_id DROP NOT NULL,
  ALTER COLUMN sponsor_role DROP NOT NULL,
  ADD COLUMN proposed_by_run_id uuid,
  ADD CONSTRAINT routines_kind_check CHECK (kind IN ('one_shot','recurring')),
  ADD CONSTRAINT routines_revision_check CHECK (revision >= 1 AND (kind = 'recurring' OR revision = 1)),
  ADD CONSTRAINT routines_state_check CHECK (
    (kind = 'one_shot' AND state IN ('enabled','consumed','ended','cancelled'))
    OR (kind = 'recurring' AND state IN ('draft','enabled','paused','ended','cancelled'))),
  -- A one-shot keeps every 0216 term; a recurring routine keeps none of them (see revisions).
  ADD CONSTRAINT routines_oneshot_terms CHECK (kind = 'recurring' OR num_nulls(instruction, local_time,
    time_zone, utc_offset_seconds, due_at, expires_at, preview_basis, approved_preview, sponsor_id,
    sponsor_role) = 0),
  ADD CONSTRAINT routines_recurring_terms CHECK (kind = 'one_shot' OR (num_nonnulls(instruction,
    local_time, time_zone, utc_offset_seconds, due_at, expires_at, preview_basis, approved_preview,
    sponsor_id, sponsor_role, fold) = 0 AND spend_limit_micros = 0 AND missed_trigger = 'skip'
    AND context_kind = 'fresh')),
  ADD CONSTRAINT routines_proposal_kind CHECK (proposed_by_run_id IS NULL OR kind = 'recurring'),
  -- NOT VALID: the column is new (all NULL), so there is nothing to validate; new rows are checked.
  ADD CONSTRAINT routines_proposed_by_run
    FOREIGN KEY (tenant_id, company_id, proposed_by_run_id) REFERENCES agent_runs (tenant_id, company_id, id)
    NOT VALID;

-- One-shot rows behave exactly as in 0216. A recurring row keeps its identity; its revision moves
-- forward one at a time (only while enabled or paused), and its authority moves along
-- draft → enabled ⇄ paused → ended | cancelled.
CREATE OR REPLACE FUNCTION routine_terms_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.project_id, NEW.agent_id, NEW.kind,
      NEW.title, NEW.instruction, NEW.context_kind, NEW.local_time, NEW.time_zone,
      NEW.utc_offset_seconds, NEW.fold, NEW.due_at, NEW.expires_at, NEW.spend_limit_micros,
      NEW.missed_trigger, NEW.preview_basis, NEW.approved_preview, NEW.sponsor_id,
      NEW.sponsor_role, NEW.created_at, NEW.proposed_by_run_id)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.company_id, OLD.project_id, OLD.agent_id, OLD.kind,
      OLD.title, OLD.instruction, OLD.context_kind, OLD.local_time, OLD.time_zone,
      OLD.utc_offset_seconds, OLD.fold, OLD.due_at, OLD.expires_at, OLD.spend_limit_micros,
      OLD.missed_trigger, OLD.preview_basis, OLD.approved_preview, OLD.sponsor_id,
      OLD.sponsor_role, OLD.created_at, OLD.proposed_by_run_id) THEN
    RAISE EXCEPTION 'a routine keeps its approved terms' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.kind = 'one_shot' THEN
    IF NEW.revision IS DISTINCT FROM OLD.revision THEN
      RAISE EXCEPTION 'a routine keeps its approved terms' USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.state <> 'enabled' THEN
      RAISE EXCEPTION 'a % routine is final', OLD.state USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF OLD.state IN ('ended','cancelled') THEN
      RAISE EXCEPTION 'a % routine is final', OLD.state USING ERRCODE = 'check_violation';
    END IF;
    IF NOT ((OLD.state = 'draft' AND NEW.state IN ('enabled','cancelled'))
            OR (OLD.state IN ('enabled','paused')
                AND NEW.state IN ('enabled','paused','ended','cancelled'))) THEN
      RAISE EXCEPTION 'a % recurring routine cannot become %', OLD.state, NEW.state
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.revision <> OLD.revision
       AND NOT (NEW.revision = OLD.revision + 1 AND OLD.state IN ('enabled','paused')
                AND NEW.state = OLD.state) THEN
      RAISE EXCEPTION 'a recurring routine is revised one revision at a time while enabled or paused'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  NEW.version := OLD.version + 1;
  RETURN NEW;
END $$;

-- ------------------------------------------------------------------ revisions
CREATE TABLE routine_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  routine_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  instruction text NOT NULL CHECK (length(instruction) BETWEEN 1 AND 8000),
  schedule_kind text NOT NULL CHECK (schedule_kind IN ('cron','interval')),
  cron text CHECK (length(cron) BETWEEN 9 AND 120 AND cron ~ '^[0-9*/,-]+( [0-9*/,-]+){4}$'),
  interval_seconds integer CHECK (interval_seconds BETWEEN 900 AND 7948800),
  anchor_local timestamp,
  anchor_at timestamptz,
  anchor_offset_seconds integer CHECK (anchor_offset_seconds BETWEEN -86400 AND 86400),
  time_zone text NOT NULL CHECK (length(time_zone) BETWEEN 1 AND 64),
  -- The reviewed choice for a wall time the zone's clock shows twice (used once per instant).
  fold text NOT NULL DEFAULT 'earlier' CHECK (fold IN ('earlier','later')),
  ends_at timestamptz NOT NULL,
  missed_trigger text NOT NULL DEFAULT 'skip' CHECK (missed_trigger IN ('skip','catch_up_once')),
  context_kind text NOT NULL DEFAULT 'fresh' CHECK (context_kind IN ('fresh','continuing')),
  -- A conversation id, not a foreign key: sessions are purged under their own retention, and the
  -- routine's record keeps naming the one it was authorized to continue.
  context_session_id uuid,
  context_boundary text CHECK (context_boundary IN ('latest','pinned')),
  context_pinned_revision integer CHECK (context_pinned_revision >= 0),
  occurrence_cap_micros bigint NOT NULL DEFAULT 0 CHECK (occurrence_cap_micros BETWEEN 0 AND 1000000),
  cumulative_cap_micros bigint NOT NULL DEFAULT 0 CHECK (cumulative_cap_micros BETWEEN 0 AND 100000000),
  created_by uuid,
  proposed_by_run_id uuid,
  proposed_by_agent_id uuid,
  sponsor_id uuid,
  sponsor_role text CHECK (sponsor_role IN ('owner','admin','member')),
  preview_basis text CHECK (preview_basis ~ '^sha256:[0-9a-f]{64}$'),
  approved_preview jsonb CHECK (jsonb_typeof(approved_preview) = 'object'),
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, routine_id, revision),
  CHECK ((schedule_kind = 'cron') = (cron IS NOT NULL)),
  CHECK ((schedule_kind = 'interval') = (num_nonnulls(interval_seconds, anchor_local, anchor_at,
    anchor_offset_seconds) = 4)),
  CHECK (schedule_kind = 'interval' OR num_nonnulls(interval_seconds, anchor_local, anchor_at,
    anchor_offset_seconds) = 0),
  CHECK ((context_kind = 'continuing') = (context_session_id IS NOT NULL AND context_boundary IS NOT NULL)),
  CHECK ((context_boundary = 'pinned') = (context_pinned_revision IS NOT NULL)),
  CHECK (cumulative_cap_micros >= occurrence_cap_micros),
  CHECK (ends_at > created_at),
  CHECK (anchor_at IS NULL OR ends_at > anchor_at),
  CHECK (num_nulls(sponsor_id, sponsor_role, preview_basis, approved_preview, approved_at) IN (0, 5)),
  -- Written by a person, or proposed by an agent's run (never both).
  CHECK ((created_by IS NULL) = (proposed_by_run_id IS NOT NULL)),
  CHECK ((proposed_by_run_id IS NULL) = (proposed_by_agent_id IS NULL)),
  -- A person's revision is approved as it is written; only a proposal waits for approval.
  CHECK (created_by IS NULL OR approved_at IS NOT NULL),
  CONSTRAINT routine_revisions_owner_spend CHECK (approved_at IS NULL OR sponsor_role = 'owner'
    OR (occurrence_cap_micros = 0 AND cumulative_cap_micros = 0)),
  FOREIGN KEY (tenant_id, company_id, routine_id) REFERENCES routines (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, sponsor_id) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, company_id, proposed_by_run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, proposed_by_agent_id) REFERENCES agents (tenant_id, company_id, id)
);

-- Terms never change; a proposal's approval is written once.
CREATE FUNCTION routine_revision_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW) - ARRAY['sponsor_id','sponsor_role','preview_basis','approved_preview','approved_at'])
     IS DISTINCT FROM
     (to_jsonb(OLD) - ARRAY['sponsor_id','sponsor_role','preview_basis','approved_preview','approved_at']) THEN
    RAISE EXCEPTION 'a routine revision keeps its terms' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.approved_at IS NOT NULL THEN
    RAISE EXCEPTION 'a routine revision is approved once' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER routine_revisions_guard BEFORE UPDATE ON routine_revisions
  FOR EACH ROW EXECUTE FUNCTION routine_revision_guard();
CREATE TRIGGER routine_revisions_no_delete BEFORE DELETE ON routine_revisions
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ the schedule cursor
CREATE TABLE routine_schedules (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  routine_id uuid NOT NULL,
  cursor_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, routine_id),
  FOREIGN KEY (tenant_id, company_id, routine_id) REFERENCES routines (tenant_id, company_id, id)
);
CREATE FUNCTION routine_schedule_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.tenant_id, NEW.company_id, NEW.routine_id) IS DISTINCT FROM
     (OLD.tenant_id, OLD.company_id, OLD.routine_id) THEN
    RAISE EXCEPTION 'a schedule keeps its routine' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.cursor_at < OLD.cursor_at THEN
    RAISE EXCEPTION 'a schedule cursor only moves forward' USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END $$;
CREATE TRIGGER routine_schedules_guard BEFORE UPDATE ON routine_schedules
  FOR EACH ROW EXECUTE FUNCTION routine_schedule_guard();
CREATE TRIGGER routine_schedules_no_delete BEFORE DELETE ON routine_schedules
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ occurrences
ALTER TABLE routine_occurrences
  ADD COLUMN context_session_id uuid,
  ADD COLUMN context_session_revision integer CHECK (context_session_revision >= 0),
  ADD CONSTRAINT routine_occurrences_context_pair
    CHECK ((context_session_id IS NULL) = (context_session_revision IS NULL)),
  ADD CONSTRAINT routine_occurrences_context_fired
    CHECK (context_session_id IS NULL OR state = 'fired');
-- At most one occurrence of a routine waits at a time.
CREATE UNIQUE INDEX routine_occurrences_one_scheduled
  ON routine_occurrences (tenant_id, routine_id) WHERE state = 'scheduled';
CREATE INDEX routine_occurrences_ledger_idx
  ON routine_occurrences (tenant_id, routine_id, due_at DESC, id DESC);

-- ------------------------------------------------------------------ authority history
CREATE TABLE routine_schedule_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  routine_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  kind text NOT NULL CHECK (kind IN ('proposed','approved','revised','paused','resumed','ended',
                                     'cancelled','skipped_interval')),
  actor_type text NOT NULL CHECK (actor_type IN ('human','service')),
  actor_id uuid NOT NULL,
  run_id uuid,
  reason_code text CHECK (reason_code ~ '^[a-z_]{1,64}$'),
  reason text CHECK (length(reason) BETWEEN 1 AND 1000),
  skipped_count integer CHECK (skipped_count > 0),
  skipped_from timestamptz,
  skipped_through timestamptz,
  catch_up_due_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((kind = 'skipped_interval') = (skipped_count IS NOT NULL AND skipped_from IS NOT NULL
                                        AND skipped_through IS NOT NULL)),
  CHECK (skipped_through IS NULL OR skipped_through >= skipped_from),
  FOREIGN KEY (tenant_id, company_id, routine_id) REFERENCES routines (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, actor_id) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id)
);
CREATE INDEX routine_schedule_events_idx
  ON routine_schedule_events (tenant_id, routine_id, created_at, id);
CREATE TRIGGER routine_schedule_events_immutable BEFORE UPDATE OR DELETE
  ON routine_schedule_events FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ RLS
ALTER TABLE routine_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE routine_revisions FORCE ROW LEVEL SECURITY;
ALTER TABLE routine_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE routine_schedules FORCE ROW LEVEL SECURITY;
ALTER TABLE routine_schedule_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE routine_schedule_events FORCE ROW LEVEL SECURITY;
REVOKE ALL ON routine_revisions, routine_schedules, routine_schedule_events
  FROM PUBLIC, app_runtime, aicos_worker;

-- A person who may start runs creates an enabled recurring routine; the service principal records
-- an agent's proposal as a draft. Neither carries one-shot terms (CHECK above).
CREATE POLICY routines_insert_recurring ON routines FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND kind = 'recurring' AND revision = 1
              AND ((state = 'enabled' AND proposed_by_run_id IS NULL
                    AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member'))
                   OR (state = 'draft' AND proposed_by_run_id IS NOT NULL
                       AND (SELECT auth.membership_role(auth.current_tenant_id())) = 'service')));
-- People approve, pause, resume, revise and cancel (in their own name); the service principal
-- ends an enabled or paused routine. Each WITH CHECK names its own role (permissive policies OR).
CREATE POLICY routines_recurring_human ON routines FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND kind = 'recurring'
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member')
         AND state IN ('draft','enabled','paused'))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND kind = 'recurring'
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member')
              AND (state IN ('enabled','paused')
                   OR (state = 'cancelled' AND cancelled_by = auth.current_user_id())));
CREATE POLICY routines_recurring_service ON routines FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND kind = 'recurring'
         AND (SELECT auth.membership_role(auth.current_tenant_id())) = 'service'
         AND state IN ('enabled','paused'))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND kind = 'recurring' AND state = 'ended'
              AND (SELECT auth.membership_role(auth.current_tenant_id())) = 'service');
GRANT INSERT (kind, state, proposed_by_run_id) ON routines TO app_runtime;
GRANT UPDATE (revision) ON routines TO app_runtime;

CREATE POLICY routine_revisions_read ON routine_revisions FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY routine_revisions_insert_human ON routine_revisions FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member')
              AND created_by = auth.current_user_id() AND sponsor_id = auth.current_user_id()
              AND sponsor_role = (SELECT auth.membership_role(auth.current_tenant_id())));
CREATE POLICY routine_revisions_insert_proposal ON routine_revisions FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) = 'service'
              AND proposed_by_run_id IS NOT NULL AND approved_at IS NULL);
CREATE POLICY routine_revisions_approve ON routine_revisions FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND approved_at IS NULL
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member'))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND sponsor_id = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member')
              AND sponsor_role = (SELECT auth.membership_role(auth.current_tenant_id())));
GRANT SELECT, INSERT (tenant_id, company_id, routine_id, revision, instruction, schedule_kind, cron,
  interval_seconds, anchor_local, anchor_at, anchor_offset_seconds, time_zone, fold, ends_at,
  missed_trigger, context_kind, context_session_id, context_boundary, context_pinned_revision,
  occurrence_cap_micros, cumulative_cap_micros, created_by, proposed_by_run_id, proposed_by_agent_id,
  sponsor_id, sponsor_role, preview_basis, approved_preview, approved_at) ON routine_revisions TO app_runtime;
GRANT UPDATE (sponsor_id, sponsor_role, preview_basis, approved_preview, approved_at)
  ON routine_revisions TO app_runtime;

CREATE POLICY routine_schedules_read ON routine_schedules FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY routine_schedules_insert ON routine_schedules FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member','service'));
CREATE POLICY routine_schedules_update ON routine_schedules FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id()
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member','service'))
  WITH CHECK (tenant_id = auth.current_tenant_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member','service'));
GRANT SELECT, INSERT (tenant_id, company_id, routine_id, cursor_at) ON routine_schedules TO app_runtime;
GRANT UPDATE (cursor_at) ON routine_schedules TO app_runtime;

CREATE POLICY routine_schedule_events_read ON routine_schedule_events FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY routine_schedule_events_insert ON routine_schedule_events FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND actor_id = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member','service')
              AND actor_type = CASE WHEN (SELECT auth.membership_role(auth.current_tenant_id())) = 'service'
                                    THEN 'service' ELSE 'human' END);
GRANT SELECT, INSERT (tenant_id, company_id, routine_id, revision, kind, actor_type, actor_id, run_id,
  reason_code, reason, skipped_count, skipped_from, skipped_through, catch_up_due_at)
  ON routine_schedule_events TO app_runtime;

-- A recurring routine's next occurrence is materialized by the person enabling it or by the
-- service principal advancing the cursor, for the revision in force, while it is enabled.
CREATE POLICY routine_occurrences_insert_recurring ON routine_occurrences FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND state = 'scheduled'
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member','service')
              AND EXISTS (SELECT 1 FROM routines r WHERE r.tenant_id = routine_occurrences.tenant_id
                            AND r.id = routine_occurrences.routine_id AND r.kind = 'recurring'
                            AND r.state = 'enabled'
                            AND r.revision = routine_occurrences.routine_revision));
GRANT UPDATE (context_session_id, context_session_revision) ON routine_occurrences TO app_runtime;

-- ------------------------------------------------------------------ spend bound at admission
-- plpgsql: a SQL-language body would be rewritten under the migration's row_security = off.
CREATE FUNCTION routine_spend_bound(p_run uuid) RETURNS bigint
  LANGUAGE plpgsql STABLE SET search_path = public, pg_temp
AS $$ BEGIN RETURN (
  SELECT CASE WHEN r.kind = 'one_shot' THEN r.spend_limit_micros
    ELSE least(v.occurrence_cap_micros, greatest(v.cumulative_cap_micros - coalesce((
      SELECT sum(CASE
          WHEN s.state = 'admitted' THEN greatest(s.reserved_micros, s.settled_micros + s.outstanding_micros)
          WHEN s.state = 'reconciliation_required' THEN s.settled_micros + s.outstanding_micros
          ELSE s.settled_micros END)
        FROM routine_occurrences o2
        JOIN admission_requests q ON q.tenant_id = o2.tenant_id AND q.run_id = o2.run_id
        JOIN admission_reservations s ON s.tenant_id = q.tenant_id AND s.request_id = q.id
             AND s.resource_kind = 'spend'
       WHERE o2.tenant_id = o.tenant_id AND o2.routine_id = o.routine_id AND o2.run_id <> p_run), 0), 0))
    END
    FROM routine_occurrences o
    JOIN routines r ON r.tenant_id = o.tenant_id AND r.id = o.routine_id
    LEFT JOIN routine_revisions v ON v.tenant_id = o.tenant_id AND v.routine_id = o.routine_id
         AND v.revision = o.routine_revision
   WHERE o.run_id = p_run);
END $$;
GRANT EXECUTE ON FUNCTION routine_spend_bound(uuid) TO app_runtime;

-- ------------------------------------------------------------------ continuing context access
CREATE POLICY cowork_sessions_routine_context ON cowork_sessions FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'routine-context');
CREATE POLICY cowork_session_participants_routine_context ON cowork_session_participants
  FOR SELECT TO aicos_owner USING (current_setting('app.definer', true) = 'routine-context');
CREATE POLICY cowork_session_deletions_routine_context ON cowork_session_deletions
  FOR SELECT TO aicos_owner USING (current_setting('app.definer', true) = 'routine-context');

-- The current revision of a conversation of the project that `p_user` owns or participates in and
-- that is not deleted; NULL otherwise. Only the person themselves or the tenant's service principal
-- may ask, so nobody probes another person's private conversations.
CREATE FUNCTION auth.routine_session_revision(p_session uuid, p_project uuid, p_user uuid)
  RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_revision integer;
BEGIN
  IF p_user IS DISTINCT FROM auth.current_user_id()
     AND auth.membership_role(auth.current_tenant_id()) IS DISTINCT FROM 'service' THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('app.definer', 'routine-context', true);
  SELECT s.revision INTO v_revision FROM public.cowork_sessions s
   WHERE s.tenant_id = auth.current_tenant_id() AND s.id = p_session AND s.project_id = p_project
     AND NOT EXISTS (SELECT 1 FROM public.cowork_session_deletions d
                      WHERE d.tenant_id = s.tenant_id AND d.session_id = s.id)
     AND (s.owner_id = p_user
          OR EXISTS (SELECT 1 FROM public.cowork_session_participants pa
                      WHERE pa.tenant_id = s.tenant_id AND pa.session_id = s.id
                        AND pa.user_id = p_user));
  PERFORM set_config('app.definer', '', true);
  RETURN v_revision;
END $$;
REVOKE ALL ON FUNCTION auth.routine_session_revision(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.routine_session_revision(uuid, uuid, uuid) TO app_runtime;
