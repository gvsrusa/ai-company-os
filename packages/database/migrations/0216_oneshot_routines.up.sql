/**
 * ADR-0231 (Cowork 19a): authorize one scheduled occurrence and inspect its disposition.
 *
 * - `routines`: one person's approved one-shot routine. The approved terms (project, employee,
 *   instruction, fresh context, local time with IANA zone and the resolved UTC instant, the
 *   explicit DST fold, expiry, spend bound, missed-trigger rule and the preview basis digest
 *   with the exact preview the sponsor approved) never change: `routine_terms_guard` refuses
 *   any edit of them. Revision 1 is the only revision of a one-shot (19b adds revisions).
 *   Authority state: `enabled` until the occurrence is decided, then `consumed` (it fired) or
 *   `ended` (skipped, denied or expired); `cancelled` by a person before it fired. A positive
 *   spend bound is approved only by an owner (`routines_owner_spend`), never above $1.
 * - `routine_occurrences`: the one stable due occurrence of a routine revision. UNIQUE
 *   (routine, revision, due instant) and UNIQUE task / run: one occurrence creates at most one
 *   task and one intended run. Leased by `auth.claim_routine_occurrences` (the platform claim
 *   pattern); decided once by the tenant's service principal in the same transaction that
 *   creates the task, its run and the run's durable dispatch, and consumes the routine. A
 *   scheduler that dies before that commit leaves the claim to expire; the next claim recovers
 *   the same occurrence. People may only cancel a still-scheduled occurrence.
 * - `routine_occurrence_events`: append-only history of one routine (approved, deferred, fired,
 *   skipped, denied, expired, cancelled) with who or what decided it and why.
 *
 * Spend: the run is unattended (its dispatch is created by the service principal), so the
 * admission claim (ADR-0221) reserves its envelope; the routine's bound caps the per-occurrence
 * term there, so a $0 routine runs free calls only and is never held for budget.
 */
ALTER TABLE tasks NO FORCE ROW LEVEL SECURITY;
ALTER TABLE tasks DROP CONSTRAINT tasks_source_check;
ALTER TABLE tasks ADD CONSTRAINT tasks_source_check
  CHECK (source IN ('human','capability_request','change_proposal','incident','tracker','blueprint',
                    'plan_draft','routine'));
ALTER TABLE tasks FORCE ROW LEVEL SECURITY;

CREATE TABLE routines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  kind text NOT NULL DEFAULT 'one_shot' CHECK (kind = 'one_shot'),
  revision integer NOT NULL DEFAULT 1 CHECK (revision = 1),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  instruction text NOT NULL CHECK (length(instruction) BETWEEN 1 AND 8000),
  context_kind text NOT NULL DEFAULT 'fresh' CHECK (context_kind = 'fresh'),
  local_time timestamp NOT NULL,
  time_zone text NOT NULL CHECK (length(time_zone) BETWEEN 1 AND 64),
  utc_offset_seconds integer NOT NULL CHECK (utc_offset_seconds BETWEEN -86400 AND 86400),
  fold text CHECK (fold IN ('earlier','later')),
  due_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  spend_limit_micros bigint NOT NULL DEFAULT 0 CHECK (spend_limit_micros BETWEEN 0 AND 1000000),
  missed_trigger text NOT NULL DEFAULT 'skip' CHECK (missed_trigger IN ('skip','catch_up_once')),
  preview_basis text NOT NULL CHECK (preview_basis ~ '^sha256:[0-9a-f]{64}$'),
  approved_preview jsonb NOT NULL CHECK (jsonb_typeof(approved_preview) = 'object'),
  sponsor_id uuid NOT NULL,
  sponsor_role text NOT NULL CHECK (sponsor_role IN ('owner','admin','member')),
  state text NOT NULL DEFAULT 'enabled' CHECK (state IN ('enabled','consumed','ended','cancelled')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  cancelled_by uuid,
  cancelled_at timestamptz,
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, company_id, id),
  CHECK (due_at > created_at - interval '1 minute' AND due_at <= created_at + interval '366 days'),
  CHECK (expires_at > due_at AND expires_at <= due_at + interval '7 days'),
  CONSTRAINT routines_owner_spend CHECK (spend_limit_micros = 0 OR sponsor_role = 'owner'),
  CHECK ((state = 'cancelled') = (cancelled_by IS NOT NULL AND cancelled_at IS NOT NULL)),
  CHECK ((state IN ('consumed','ended')) = (closed_at IS NOT NULL)),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, agent_id) REFERENCES agents (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, sponsor_id) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, cancelled_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX routines_company_idx ON routines (tenant_id, company_id, created_at DESC, id DESC);

CREATE FUNCTION routine_terms_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.project_id, NEW.agent_id, NEW.kind, NEW.revision,
      NEW.title, NEW.instruction, NEW.context_kind, NEW.local_time, NEW.time_zone,
      NEW.utc_offset_seconds, NEW.fold, NEW.due_at, NEW.expires_at, NEW.spend_limit_micros,
      NEW.missed_trigger, NEW.preview_basis, NEW.approved_preview, NEW.sponsor_id,
      NEW.sponsor_role, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.company_id, OLD.project_id, OLD.agent_id, OLD.kind, OLD.revision,
      OLD.title, OLD.instruction, OLD.context_kind, OLD.local_time, OLD.time_zone,
      OLD.utc_offset_seconds, OLD.fold, OLD.due_at, OLD.expires_at, OLD.spend_limit_micros,
      OLD.missed_trigger, OLD.preview_basis, OLD.approved_preview, OLD.sponsor_id,
      OLD.sponsor_role, OLD.created_at) THEN
    RAISE EXCEPTION 'a routine keeps its approved terms' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state <> 'enabled' THEN
    RAISE EXCEPTION 'a % routine is final', OLD.state USING ERRCODE = 'check_violation';
  END IF;
  NEW.version := OLD.version + 1;
  RETURN NEW;
END $$;
CREATE TRIGGER routines_terms_guard BEFORE UPDATE ON routines
  FOR EACH ROW EXECUTE FUNCTION routine_terms_guard();
CREATE TRIGGER routines_no_delete BEFORE DELETE ON routines
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE routine_occurrences (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  routine_id uuid NOT NULL,
  routine_revision integer NOT NULL CHECK (routine_revision > 0),
  due_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'scheduled'
    CHECK (state IN ('scheduled','fired','skipped','denied','expired','cancelled')),
  claim_token uuid,
  claimed_until timestamptz,
  claim_count integer NOT NULL DEFAULT 0 CHECK (claim_count >= 0),
  late boolean NOT NULL DEFAULT false,
  task_id uuid,
  run_id uuid,
  reason_code text CHECK (reason_code ~ '^[a-z_]{1,64}$'),
  reason text CHECK (length(reason) BETWEEN 1 AND 1000),
  decided_by uuid,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, company_id, id),
  -- One stable occurrence per routine revision and due instant.
  UNIQUE (tenant_id, routine_id, routine_revision, due_at),
  -- One occurrence creates at most one task and one intended run.
  UNIQUE (tenant_id, task_id),
  UNIQUE (tenant_id, run_id),
  CHECK ((state = 'fired') = (task_id IS NOT NULL AND run_id IS NOT NULL)),
  CHECK ((state IN ('skipped','denied','expired','cancelled')) = (reason_code IS NOT NULL AND reason IS NOT NULL)),
  CHECK ((state = 'scheduled') = (decided_at IS NULL)),
  CHECK (NOT late OR state = 'fired'),
  FOREIGN KEY (tenant_id, company_id, routine_id) REFERENCES routines (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, task_id) REFERENCES tasks (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, decided_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX routine_occurrences_due_idx ON routine_occurrences (due_at) WHERE state = 'scheduled';

CREATE FUNCTION routine_occurrence_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.routine_id, NEW.routine_revision, NEW.due_at,
      NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.company_id, OLD.routine_id, OLD.routine_revision, OLD.due_at,
      OLD.created_at) THEN
    RAISE EXCEPTION 'an occurrence keeps its identity' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state <> 'scheduled' THEN
    RAISE EXCEPTION 'a % occurrence is final', OLD.state USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER routine_occurrences_guard BEFORE UPDATE ON routine_occurrences
  FOR EACH ROW EXECUTE FUNCTION routine_occurrence_guard();
CREATE TRIGGER routine_occurrences_no_delete BEFORE DELETE ON routine_occurrences
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE routine_occurrence_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  routine_id uuid NOT NULL,
  occurrence_id uuid NOT NULL,
  kind text NOT NULL
    CHECK (kind IN ('approved','deferred','fired','skipped','denied','expired','cancelled')),
  actor_type text NOT NULL CHECK (actor_type IN ('human','service')),
  actor_id uuid NOT NULL,
  reason_code text CHECK (reason_code ~ '^[a-z_]{1,64}$'),
  reason text CHECK (length(reason) BETWEEN 1 AND 1000),
  attempt integer NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, company_id, routine_id) REFERENCES routines (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, occurrence_id)
    REFERENCES routine_occurrences (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, actor_id) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX routine_occurrence_events_idx
  ON routine_occurrence_events (tenant_id, routine_id, created_at, id);
CREATE TRIGGER routine_occurrence_events_immutable BEFORE UPDATE OR DELETE
  ON routine_occurrence_events FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ RLS
ALTER TABLE routines ENABLE ROW LEVEL SECURITY;
ALTER TABLE routines FORCE ROW LEVEL SECURITY;
ALTER TABLE routine_occurrences ENABLE ROW LEVEL SECURITY;
ALTER TABLE routine_occurrences FORCE ROW LEVEL SECURITY;
ALTER TABLE routine_occurrence_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE routine_occurrence_events FORCE ROW LEVEL SECURITY;
REVOKE ALL ON routines, routine_occurrences, routine_occurrence_events
  FROM PUBLIC, app_runtime, aicos_worker;

CREATE POLICY routines_read ON routines FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
-- Only a person who may start runs approves a routine, only in their own name, and only an owner
-- approves positive unattended spend.
CREATE POLICY routines_insert ON routines FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND sponsor_id = auth.current_user_id() AND state = 'enabled'
              AND sponsor_role = (SELECT auth.membership_role(auth.current_tenant_id()))
              AND sponsor_role IN ('owner','admin','member'));
-- A person cancels an enabled routine in their own name (the API allows the sponsor, an owner
-- or an admin); the service principal closes it when its occurrence is decided.
CREATE POLICY routines_cancel ON routines FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member')
         AND state = 'enabled')
  WITH CHECK (tenant_id = auth.current_tenant_id() AND state = 'cancelled'
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member')
              AND cancelled_by = auth.current_user_id());
-- Permissive policies OR their WITH CHECK clauses too, so each one names its own role.
CREATE POLICY routines_close ON routines FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id()
         AND (SELECT auth.membership_role(auth.current_tenant_id())) = 'service' AND state = 'enabled')
  WITH CHECK (tenant_id = auth.current_tenant_id() AND state IN ('consumed','ended')
              AND (SELECT auth.membership_role(auth.current_tenant_id())) = 'service');

CREATE POLICY routine_occurrences_read ON routine_occurrences FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY routine_occurrences_insert ON routine_occurrences FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND state = 'scheduled'
              AND EXISTS (SELECT 1 FROM routines r WHERE r.tenant_id = routine_occurrences.tenant_id
                            AND r.id = routine_occurrences.routine_id
                            AND r.sponsor_id = auth.current_user_id()
                            AND r.due_at = routine_occurrences.due_at
                            AND r.revision = routine_occurrences.routine_revision));
CREATE POLICY routine_occurrences_cancel ON routine_occurrences FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member')
         AND state = 'scheduled')
  WITH CHECK (tenant_id = auth.current_tenant_id() AND state = 'cancelled'
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member')
              AND decided_by = auth.current_user_id() AND task_id IS NULL AND run_id IS NULL);
CREATE POLICY routine_occurrences_decide ON routine_occurrences FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id()
         AND (SELECT auth.membership_role(auth.current_tenant_id())) = 'service'
         AND state = 'scheduled')
  WITH CHECK (tenant_id = auth.current_tenant_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) = 'service');

CREATE POLICY routine_occurrence_events_read ON routine_occurrence_events FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY routine_occurrence_events_insert ON routine_occurrence_events FOR INSERT
  TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND actor_id = auth.current_user_id());

GRANT SELECT, INSERT (tenant_id, company_id, project_id, agent_id, title, instruction, local_time,
  time_zone, utc_offset_seconds, fold, due_at, expires_at, spend_limit_micros, missed_trigger,
  preview_basis, approved_preview, sponsor_id, sponsor_role) ON routines TO app_runtime;
GRANT UPDATE (state, cancelled_by, cancelled_at, closed_at) ON routines TO app_runtime;
GRANT SELECT, INSERT (tenant_id, company_id, routine_id, routine_revision, due_at)
  ON routine_occurrences TO app_runtime;
GRANT UPDATE (state, claim_token, claimed_until, late, task_id, run_id, reason_code, reason,
  decided_by, decided_at) ON routine_occurrences TO app_runtime;
GRANT SELECT, INSERT (tenant_id, company_id, routine_id, occurrence_id, kind, actor_type, actor_id,
  reason_code, reason, attempt) ON routine_occurrence_events TO app_runtime;

-- ------------------------------------------------------------------ claims
-- The platform claim pattern: lease due, still-scheduled occurrences across tenants; the tenant's
-- service principal decides each one under its own RLS. Nothing about the routine is read here.
CREATE POLICY routine_occurrences_claim ON routine_occurrences FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'routine-claim')
  WITH CHECK (current_setting('app.definer', true) = 'routine-claim');

CREATE FUNCTION auth.claim_routine_occurrences(p_limit integer, p_lease_seconds integer)
  RETURNS TABLE (tenant_id uuid, occurrence_id uuid, claim_token uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_token uuid := gen_random_uuid();
BEGIN
  PERFORM set_config('app.definer', 'routine-claim', true);
  RETURN QUERY
  UPDATE public.routine_occurrences o SET claim_token = v_token,
         claimed_until = clock_timestamp() + make_interval(secs => greatest(p_lease_seconds, 1)),
         claim_count = o.claim_count + 1
   WHERE o.id IN (SELECT k.id FROM public.routine_occurrences k
                   WHERE k.state = 'scheduled' AND k.due_at <= clock_timestamp()
                     AND (k.claimed_until IS NULL OR k.claimed_until < clock_timestamp())
                   ORDER BY k.due_at, k.id LIMIT greatest(least(p_limit, 100), 1)
                   FOR UPDATE SKIP LOCKED)
  RETURNING o.tenant_id, o.id, v_token;
  PERFORM set_config('app.definer', '', true);
END $$;
REVOKE ALL ON FUNCTION auth.claim_routine_occurrences(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.claim_routine_occurrences(integer, integer) TO app_runtime;
