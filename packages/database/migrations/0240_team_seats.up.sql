/**
 * ADR-0230 addendum (Cowork 17c): a team over one applied plan, with stable seats, reasoning
 * generations and per-seat controls.
 *
 * - `teams`: one active team per applied plan. It names the shared workspace (task records only
 *   at this revision) and a `roster_revision`, the compare-and-set token for every roster edit
 *   (adding, re-assigning, promoting or removing a seat). UNIQUE (objective, client request id)
 *   makes a replayed setup return the original team.
 * - `team_seats`: each seat maps to exactly one assignment (`draft_id`, key, created task) of the
 *   team's plan and names the AI employee holding it. Several seats may name the same employee;
 *   a seat id, never the employee, is the selection key. One non-removed seat per assignment and
 *   exactly one non-removed leader per active team (checked at commit). A seat is
 *   `active`, `paused` (no new work is admitted for its assignment; work in flight finishes) or
 *   `removed` (terminal). `reasoning_generation` starts at 1; a reset increments it and records
 *   when the new generation began. `version` changes on every seat change (`If-Match`).
 * - `team_seat_controls`: insert-only receipts of wake, retry, pause, resume and reset, with the
 *   generation before and after, the run a wake superseded and the run a wake or retry started.
 *   UNIQUE (seat, client request id) makes a retried control return its receipt.
 * - `team_seat_run_status(tenant, run)`: whether an implementing run of a seated assignment was
 *   superseded (it predates the seat's current generation, or a wake replaced it) or belongs to a
 *   removed seat. `team_seat_fence(tenant, run)` (SECURITY DEFINER) raises for those inside
 *   `run_effect_fence()`, after the 17b delegation fence, so late work, tools and callbacks of a
 *   superseded generation have no effect. Nothing here releases a reservation: a removal or pause
 *   leaves outstanding reservations to settlement and reconciliation.
 * - A paused or removed seat holds back admission of a delegation from or to its assignment
 *   (`team_assignments_seat_hold`), and staged results or aggregate selections from a superseded
 *   run are refused (`team_assignment_results_seat_check`, `team_assignment_reviews_seat_check`).
 */

CREATE TABLE teams (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  objective_id uuid NOT NULL,
  draft_id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  workspace text NOT NULL DEFAULT 'task_records' CHECK (workspace IN ('task_records')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
  roster_revision integer NOT NULL DEFAULT 1 CHECK (roster_revision > 0),
  client_request_id text NOT NULL CHECK (client_request_id ~ '^[A-Za-z0-9._:-]{8,128}$'),
  request_digest text NOT NULL CHECK (request_digest ~ '^sha256:[0-9a-f]{64}$'),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  closed_by uuid,
  closed_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, id, draft_id),
  CONSTRAINT team_request UNIQUE (tenant_id, objective_id, client_request_id),
  CHECK ((status = 'closed') = (closed_at IS NOT NULL AND closed_by IS NOT NULL)),
  FOREIGN KEY (tenant_id, company_id, draft_id) REFERENCES plan_drafts (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, objective_id) REFERENCES objectives (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, closed_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE UNIQUE INDEX teams_one_active_per_plan ON teams (tenant_id, draft_id) WHERE status = 'active';
CREATE INDEX teams_objective ON teams (tenant_id, objective_id, created_at DESC);

CREATE TABLE team_seats (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  team_id uuid NOT NULL,
  draft_id uuid NOT NULL,
  assignment_key text NOT NULL,
  task_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('leader', 'member')),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'paused', 'removed')),
  reasoning_generation integer NOT NULL DEFAULT 1 CHECK (reasoning_generation > 0),
  generation_started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  last_control_id uuid,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  paused_by uuid,
  paused_at timestamptz,
  removed_by uuid,
  removed_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, team_id, id),
  CHECK ((state = 'paused') = (paused_at IS NOT NULL AND paused_by IS NOT NULL)),
  CHECK ((state = 'removed') = (removed_at IS NOT NULL AND removed_by IS NOT NULL)),
  FOREIGN KEY (tenant_id, team_id, draft_id) REFERENCES teams (tenant_id, id, draft_id),
  FOREIGN KEY (tenant_id, company_id, team_id) REFERENCES teams (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, draft_id, assignment_key) REFERENCES plan_draft_tasks (tenant_id, draft_id, key),
  FOREIGN KEY (tenant_id, company_id, project_id, task_id)
    REFERENCES tasks (tenant_id, company_id, project_id, id),
  FOREIGN KEY (tenant_id, company_id, agent_id) REFERENCES agents (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, paused_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, removed_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE UNIQUE INDEX team_seats_one_per_assignment
  ON team_seats (tenant_id, team_id, assignment_key) WHERE state <> 'removed';
CREATE INDEX team_seats_task ON team_seats (tenant_id, task_id, created_at DESC);

CREATE TABLE team_seat_controls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  team_id uuid NOT NULL,
  seat_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('wake', 'retry', 'pause', 'resume', 'reset')),
  client_request_id text NOT NULL CHECK (client_request_id ~ '^[A-Za-z0-9._:-]{8,128}$'),
  request_digest text NOT NULL CHECK (request_digest ~ '^sha256:[0-9a-f]{64}$'),
  generation_before integer NOT NULL CHECK (generation_before > 0),
  generation_after integer NOT NULL CHECK (generation_after > 0),
  superseded_run_id uuid,
  started_run_id uuid,
  note text CHECK (char_length(note) BETWEEN 1 AND 1000),
  requested_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  CONSTRAINT team_seat_control_request UNIQUE (tenant_id, seat_id, client_request_id),
  CHECK (generation_after = generation_before + CASE WHEN kind = 'reset' THEN 1 ELSE 0 END),
  CHECK (started_run_id IS NULL OR kind IN ('wake', 'retry')),
  CHECK (kind NOT IN ('wake', 'retry') OR started_run_id IS NOT NULL),
  CHECK (superseded_run_id IS NULL OR kind IN ('wake', 'reset')),
  FOREIGN KEY (tenant_id, team_id, seat_id) REFERENCES team_seats (tenant_id, team_id, id),
  FOREIGN KEY (tenant_id, company_id, seat_id) REFERENCES team_seats (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, superseded_run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, started_run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, requested_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX team_seat_controls_seat ON team_seat_controls (tenant_id, seat_id, created_at DESC);
CREATE INDEX team_seat_controls_superseded ON team_seat_controls (tenant_id, superseded_run_id)
  WHERE superseded_run_id IS NOT NULL;

-- Who may change a team's roster or a seat: an owner or admin, or a person who acts for the
-- team's leader assignment (`team_mail_steward`). Controls are also open to a steward of the
-- seat's own assignment.
CREATE FUNCTION team_roster_authority(t uuid, team uuid) RETURNS boolean
  LANGUAGE plpgsql STABLE SET search_path = public, pg_temp
  AS $$ BEGIN
    RETURN auth.membership_role(t) IN ('owner', 'admin')
        OR (auth.membership_role(t) = 'member' AND EXISTS (
              SELECT 1 FROM team_seats s
               WHERE s.tenant_id = t AND s.team_id = team AND s.role = 'leader'
                 AND s.state <> 'removed' AND team_mail_steward(t, s.task_id)));
  END $$;
REVOKE ALL ON FUNCTION team_roster_authority(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION team_roster_authority(uuid, uuid) TO app_runtime;

-- A team is set up over an applied plan of its objective by an owner, admin or member acting as
-- themselves; its terms never change, its roster revision only advances by one, and it closes once.
CREATE FUNCTION team_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.created_by IS DISTINCT FROM auth.current_user_id()
       OR auth.membership_role(NEW.tenant_id) NOT IN ('owner', 'admin', 'member') THEN
      RAISE EXCEPTION 'a team is set up by the authenticated owner, admin or member'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM plan_drafts d
       WHERE d.tenant_id = NEW.tenant_id AND d.company_id = NEW.company_id AND d.id = NEW.draft_id
         AND d.status = 'applied' AND d.objective_id = NEW.objective_id
         AND d.project_id = NEW.project_id
    ) THEN
      RAISE EXCEPTION 'a team works over one applied plan of its objective'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status <> 'active' OR NEW.roster_revision <> 1 OR NEW.closed_at IS NOT NULL THEN
      RAISE EXCEPTION 'a team starts active at roster revision 1' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.project_id, NEW.objective_id, NEW.draft_id,
      NEW.workspace, NEW.client_request_id, NEW.request_digest, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.company_id, OLD.project_id, OLD.objective_id, OLD.draft_id,
      OLD.workspace, OLD.client_request_id, OLD.request_digest, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'a team''s plan and workspace never change' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'closed' THEN
    RAISE EXCEPTION 'a closed team does not change' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.roster_revision <> OLD.roster_revision + 1 THEN
    RAISE EXCEPTION 'every team change advances the roster revision by one'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT team_roster_authority(OLD.tenant_id, OLD.id) THEN
    RAISE EXCEPTION 'only an owner, an admin or a steward of the leader changes the team'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'closed' AND NEW.closed_by IS DISTINCT FROM auth.current_user_id() THEN
    RAISE EXCEPTION 'the person closing a team is the authenticated person'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION team_check() FROM PUBLIC;
CREATE TRIGGER teams_check BEFORE INSERT OR UPDATE ON teams
  FOR EACH ROW EXECUTE FUNCTION team_check();
CREATE TRIGGER teams_no_delete BEFORE DELETE ON teams
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- A seat names an assignment the team's plan created and an employee of the company that is not
-- retired. Its assignment and team never change. Its state moves active <-> paused and to removed
-- (terminal); a reset advances the generation by one with a new start time; every change
-- advances the version. Roster changes come from roster authority; pause, resume and reset also
-- from a steward of the seat's assignment.
CREATE FUNCTION team_seat_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
DECLARE
  v_team record;
  v_roster boolean;
BEGIN
  SELECT t.* INTO v_team FROM teams t WHERE t.tenant_id = NEW.tenant_id AND t.id = NEW.team_id;
  IF v_team.id IS NULL OR v_team.status <> 'active' THEN
    RAISE EXCEPTION 'seats change only in an active team' USING ERRCODE = 'check_violation';
  END IF;
  v_roster := team_roster_authority(NEW.tenant_id, NEW.team_id);
  IF NOT EXISTS (SELECT 1 FROM plan_draft_tasks k
                  WHERE k.tenant_id = NEW.tenant_id AND k.draft_id = NEW.draft_id
                    AND k.key = NEW.assignment_key AND k.created_task_id = NEW.task_id) THEN
    RAISE EXCEPTION 'a seat maps to an assignment its team''s plan created'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (TG_OP = 'INSERT' OR NEW.agent_id IS DISTINCT FROM OLD.agent_id) AND NOT EXISTS (
    SELECT 1 FROM agents a WHERE a.tenant_id = NEW.tenant_id AND a.company_id = NEW.company_id
       AND a.id = NEW.agent_id AND a.status <> 'retired'
  ) THEN
    RAISE EXCEPTION 'a seat is held by an AI employee of the company that is not retired'
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NOT v_roster AND NOT (NEW.role = 'leader' AND v_team.created_by = auth.current_user_id()
                             AND team_mail_steward(NEW.tenant_id, NEW.task_id)
                             AND NOT EXISTS (SELECT 1 FROM team_seats s
                                              WHERE s.tenant_id = NEW.tenant_id
                                                AND s.team_id = NEW.team_id)) THEN
      RAISE EXCEPTION 'only an owner, an admin or a steward of the leader seats the team'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.created_by IS DISTINCT FROM auth.current_user_id() OR NEW.state <> 'active'
       OR NEW.reasoning_generation <> 1 OR NEW.version <> 1 OR NEW.last_control_id IS NOT NULL THEN
      RAISE EXCEPTION 'a seat starts active at generation 1, seated by the authenticated person'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.project_id, NEW.team_id, NEW.draft_id,
      NEW.assignment_key, NEW.task_id, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.company_id, OLD.project_id, OLD.team_id, OLD.draft_id,
      OLD.assignment_key, OLD.task_id, OLD.created_by, OLD.created_at)
     OR NEW.version <> OLD.version THEN
    RAISE EXCEPTION 'a seat''s team and assignment never change' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state = 'removed' THEN
    RAISE EXCEPTION 'a removed seat does not change' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.role IS DISTINCT FROM OLD.role OR NEW.agent_id IS DISTINCT FROM OLD.agent_id
      OR NEW.state = 'removed') AND NOT v_roster THEN
    RAISE EXCEPTION 'only an owner, an admin or a steward of the leader changes the roster'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT (v_roster OR team_mail_steward(OLD.tenant_id, OLD.task_id)) THEN
    RAISE EXCEPTION 'only a person who acts for the seat''s assignment controls it'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state THEN
    IF NOT ((OLD.state = 'active' AND NEW.state IN ('paused', 'removed'))
         OR (OLD.state = 'paused' AND NEW.state IN ('active', 'removed'))) THEN
      RAISE EXCEPTION 'a seat cannot move from % to %', OLD.state, NEW.state
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.state = 'paused' AND NEW.paused_by IS DISTINCT FROM auth.current_user_id() THEN
      RAISE EXCEPTION 'the person pausing a seat is the authenticated person'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.state = 'removed' AND NEW.removed_by IS DISTINCT FROM auth.current_user_id() THEN
      RAISE EXCEPTION 'the person removing a seat is the authenticated person'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.reasoning_generation IS DISTINCT FROM OLD.reasoning_generation
     OR NEW.generation_started_at IS DISTINCT FROM OLD.generation_started_at THEN
    IF NEW.reasoning_generation <> OLD.reasoning_generation + 1
       OR NEW.generation_started_at <= OLD.generation_started_at THEN
      RAISE EXCEPTION 'a reset starts exactly the next reasoning generation'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  NEW.version := OLD.version + 1;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION team_seat_check() FROM PUBLIC;
CREATE TRIGGER team_seats_check BEFORE INSERT OR UPDATE ON team_seats
  FOR EACH ROW EXECUTE FUNCTION team_seat_check();
CREATE TRIGGER team_seats_no_delete BEFORE DELETE ON team_seats
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- At commit, an active team has exactly one non-removed leader seat. Checked at commit so a
-- promotion can seat the new leader before the previous one becomes a member.
CREATE FUNCTION team_leader_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
DECLARE v_team uuid :=
  (to_jsonb(NEW) ->> CASE WHEN TG_TABLE_NAME = 'teams' THEN 'id' ELSE 'team_id' END)::uuid;
BEGIN
  IF EXISTS (SELECT 1 FROM teams t WHERE t.tenant_id = NEW.tenant_id AND t.id = v_team
                AND t.status = 'active')
     AND (SELECT count(*) FROM team_seats s
           WHERE s.tenant_id = NEW.tenant_id AND s.team_id = v_team
             AND s.role = 'leader' AND s.state <> 'removed') <> 1 THEN
    RAISE EXCEPTION 'an active team has exactly one leader seat' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION team_leader_check() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER teams_leader AFTER INSERT OR UPDATE ON teams
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION team_leader_check();
CREATE CONSTRAINT TRIGGER team_seats_leader AFTER INSERT OR UPDATE ON team_seats
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION team_leader_check();

-- A control receipt is recorded by the authenticated person for a seat of an active team, with
-- the seat's generation; a started run is a run of the seat's assignment by its employee.
CREATE FUNCTION team_seat_control_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
DECLARE v_seat record;
BEGIN
  SELECT s.* INTO v_seat FROM team_seats s WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.seat_id;
  IF NEW.requested_by IS DISTINCT FROM auth.current_user_id() THEN
    RAISE EXCEPTION 'a control is requested by the authenticated person'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_seat.id IS NULL OR v_seat.state = 'removed'
     OR NEW.generation_after <> v_seat.reasoning_generation THEN
    RAISE EXCEPTION 'a control is recorded against the seat''s current generation'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.started_run_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM agent_runs r
     WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.started_run_id AND r.task_id = v_seat.task_id
       AND r.agent_id = v_seat.agent_id AND r.review_of_run_id IS NULL
       AND r.created_at >= v_seat.generation_started_at
  ) THEN
    RAISE EXCEPTION 'a started run is a run of the seat''s assignment in its current generation'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.superseded_run_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM agent_runs r
     WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.superseded_run_id AND r.task_id = v_seat.task_id
  ) THEN
    RAISE EXCEPTION 'a superseded run is a run of the seat''s assignment'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION team_seat_control_check() FROM PUBLIC;
CREATE TRIGGER team_seat_controls_check BEFORE INSERT ON team_seat_controls
  FOR EACH ROW EXECUTE FUNCTION team_seat_control_check();
CREATE TRIGGER team_seat_controls_immutable BEFORE UPDATE OR DELETE ON team_seat_controls
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE teams ENABLE ROW LEVEL SECURITY;
ALTER TABLE teams FORCE ROW LEVEL SECURITY;
ALTER TABLE team_seats ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_seats FORCE ROW LEVEL SECURITY;
ALTER TABLE team_seat_controls ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_seat_controls FORCE ROW LEVEL SECURITY;

-- Teams, seats and control receipts are visible to every active member of the tenant (as the
-- team board is); mailbox contents and approval decisions stay behind their own policies.
CREATE POLICY teams_read ON teams FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY teams_insert ON teams FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id());
CREATE POLICY teams_update ON teams FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND team_roster_authority(tenant_id, id))
  WITH CHECK (tenant_id = auth.current_tenant_id());
CREATE POLICY team_seats_read ON team_seats FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY team_seats_insert ON team_seats FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id());
CREATE POLICY team_seats_update ON team_seats FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (team_roster_authority(tenant_id, team_id) OR team_mail_steward(tenant_id, task_id)))
  WITH CHECK (tenant_id = auth.current_tenant_id());
CREATE POLICY team_seat_controls_read ON team_seat_controls FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY team_seat_controls_insert ON team_seat_controls FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND requested_by = auth.current_user_id());

REVOKE ALL ON teams, team_seats, team_seat_controls FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT,
  INSERT (tenant_id, company_id, project_id, objective_id, draft_id, name, workspace,
          client_request_id, request_digest, created_by),
  UPDATE (name, status, roster_revision, closed_by, closed_at)
  ON teams TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, project_id, team_id, draft_id, assignment_key, task_id, agent_id,
          role, created_by),
  UPDATE (agent_id, role, state, reasoning_generation, generation_started_at, last_control_id,
          paused_by, paused_at, removed_by, removed_at)
  ON team_seats TO app_runtime;
GRANT SELECT,
  INSERT (id, tenant_id, company_id, team_id, seat_id, kind, client_request_id, request_digest,
          generation_before, generation_after, superseded_run_id, started_run_id, note, requested_by)
  ON team_seat_controls TO app_runtime;

-- Whether an implementing run of a seated assignment may still act: NULL when it may (or the
-- run is not seated), 'superseded' when it predates its seat's current reasoning generation or a
-- wake replaced it, 'removed' when its seat was removed after it started. The latest seat of the
-- run's assignment in an active team decides.
CREATE FUNCTION team_seat_run_status(p_tenant uuid, p_run uuid) RETURNS text
  LANGUAGE plpgsql STABLE SET search_path = public, pg_temp
AS $$
DECLARE v record;
BEGIN
  SELECT s.id, s.state, s.reasoning_generation, s.generation_started_at, s.removed_at,
         r.created_at AS run_created
    INTO v
    FROM agent_runs r
    JOIN team_seats s ON s.tenant_id = r.tenant_id AND s.task_id = r.task_id
    JOIN teams t ON t.tenant_id = s.tenant_id AND t.id = s.team_id AND t.status = 'active'
   WHERE r.tenant_id = p_tenant AND r.id = p_run AND r.review_of_run_id IS NULL
   ORDER BY s.created_at DESC, s.id DESC
   LIMIT 1;
  IF v.id IS NULL THEN
    RETURN NULL;
  END IF;
  IF v.state = 'removed' AND v.run_created < v.removed_at THEN
    RETURN 'removed';
  END IF;
  IF EXISTS (SELECT 1 FROM team_seat_controls c
              WHERE c.tenant_id = p_tenant AND c.seat_id = v.id AND c.superseded_run_id = p_run) THEN
    RETURN 'superseded';
  END IF;
  IF v.reasoning_generation > 1 AND v.run_created < v.generation_started_at THEN
    RETURN 'superseded';
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION team_seat_run_status(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION team_seat_run_status(uuid, uuid) TO app_runtime;

-- The generation fence, read as the owner under narrowly scoped definer policies.
CREATE POLICY teams_seat_fence ON teams FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'team-seat-fence'
         AND tenant_id = auth.current_tenant_id());
CREATE POLICY team_seats_seat_fence ON team_seats FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'team-seat-fence'
         AND tenant_id = auth.current_tenant_id());
CREATE POLICY team_seat_controls_seat_fence ON team_seat_controls FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'team-seat-fence'
         AND tenant_id = auth.current_tenant_id());
CREATE POLICY agent_runs_seat_fence ON agent_runs FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'team-seat-fence'
         AND tenant_id = auth.current_tenant_id());
CREATE FUNCTION team_seat_fence(p_tenant uuid, p_run uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text; v_status text;
BEGIN
  IF p_tenant IS DISTINCT FROM auth.current_tenant_id() THEN
    RETURN;
  END IF;
  v_prev := coalesce(current_setting('app.definer', true), '');
  PERFORM set_config('app.definer', 'team-seat-fence', true);
  v_status := public.team_seat_run_status(p_tenant, p_run);
  PERFORM set_config('app.definer', v_prev, true);
  IF v_status = 'superseded' THEN
    RAISE EXCEPTION 'run_effect_refused: team_seat_superseded: this run belongs to a superseded reasoning generation of its team seat; no further effect is authorized'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF v_status = 'removed' THEN
    RAISE EXCEPTION 'run_effect_refused: team_seat_removed: the team seat this run works for was removed; no further effect is authorized'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;
REVOKE ALL ON FUNCTION team_seat_fence(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION team_seat_fence(uuid, uuid) TO aicos_worker, app_runtime;

-- Migration 0224's body (0185 plus the 17b delegation fence), plus the seat-generation fence.
CREATE OR REPLACE FUNCTION run_effect_fence(p_tenant uuid, p_run uuid) RETURNS timestamptz
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_state text; v_cancel timestamptz; v_deadline timestamptz;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('run_effect:' || p_run::text, 0));
  SELECT r.state, r.cancel_requested_at, r.deadline_at INTO v_state, v_cancel, v_deadline
    FROM public.agent_runs r WHERE r.tenant_id = p_tenant AND r.id = p_run;
  -- A run outside the caller's scope: the row's own policy (or the ledger) refuses the insert.
  IF v_state IS NULL THEN
    RETURN NULL;
  END IF;
  IF v_cancel IS NOT NULL THEN
    RAISE EXCEPTION 'run_cancel_requested: cancellation of this run was requested at %; no further effect is authorized', v_cancel
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF v_state NOT IN ('queued','running') THEN
    RAISE EXCEPTION 'run_effect_refused: the run already ended (%); no effect is authorized', v_state
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF v_deadline IS NOT NULL AND clock_timestamp() >= v_deadline THEN
    RAISE EXCEPTION 'run_deadline_passed: the run''s time limit ended at %; no further effect is authorized', v_deadline
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  -- ADR-0202: the fleet stop applies before any tenant-level decision.
  PERFORM public.platform_stop_fence();
  PERFORM public.company_admission_fence(p_tenant, p_run);
  -- ADR-0199 (migration 0182): quarantined knowledge stops exposed runs.
  PERFORM public.knowledge_quarantine_fence(p_tenant, p_run);
  PERFORM public.mandate_fence(p_tenant, p_run);
  -- ADR-0230 (migration 0224): an ended, expired or parent-stopped delegation stops its child.
  PERFORM public.team_assignment_fence(p_tenant, p_run);
  -- ADR-0230 (migration 0240): a superseded seat generation or a removed seat stops its runs.
  PERFORM public.team_seat_fence(p_tenant, p_run);
  RETURN v_deadline;
END $$;

-- A paused or removed seat holds back admission of a delegation from or to its assignment. The
-- seat-hold advisory lock orders this against a concurrent pause (taken in the same order).
CREATE FUNCTION team_assignment_seat_hold() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.status = 'admitted' AND OLD.status IS DISTINCT FROM 'admitted' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('team_seat_task:' || NEW.leader_task_id::text, 0));
    PERFORM pg_advisory_xact_lock(hashtextextended('team_seat_task:' || NEW.child_task_id::text, 0));
    IF EXISTS (
      SELECT 1 FROM team_seats s JOIN teams t ON t.tenant_id = s.tenant_id AND t.id = s.team_id
       WHERE s.tenant_id = NEW.tenant_id AND t.status = 'active' AND t.draft_id = NEW.draft_id
         AND s.assignment_key IN (NEW.leader_key, NEW.child_key) AND s.state = 'paused'
    ) THEN
      RAISE EXCEPTION 'team_seat_paused: a seat of this delegation is paused; nothing is admitted'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION team_assignment_seat_hold() FROM PUBLIC;
CREATE TRIGGER team_assignments_seat_hold BEFORE UPDATE ON team_assignments
  FOR EACH ROW EXECUTE FUNCTION team_assignment_seat_hold();

-- Results staged from, and aggregate selections of, a superseded seat generation are refused.
CREATE FUNCTION team_assignment_result_seat_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF team_seat_run_status(NEW.tenant_id, NEW.source_run_id) IS NOT NULL THEN
    RAISE EXCEPTION 'team_seat_result_superseded: the run that produced this result belongs to a superseded or removed seat'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION team_assignment_result_seat_check() FROM PUBLIC;
CREATE TRIGGER team_assignment_results_seat_check BEFORE INSERT ON team_assignment_results
  FOR EACH ROW EXECUTE FUNCTION team_assignment_result_seat_check();

CREATE FUNCTION team_assignment_review_seat_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(NEW.selection) s
      JOIN team_assignment_results r
        ON r.tenant_id = NEW.tenant_id AND r.id = (s->>'resultId')::uuid
     WHERE team_seat_run_status(r.tenant_id, r.source_run_id) IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'team_seat_result_superseded: a selected result comes from a superseded or removed seat'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION team_assignment_review_seat_check() FROM PUBLIC;
CREATE TRIGGER team_assignment_reviews_seat_check BEFORE INSERT ON team_assignment_reviews
  FOR EACH ROW EXECUTE FUNCTION team_assignment_review_seat_check();
