/**
 * ADR-0230 addendum (Cowork 17b): bounded child work delegated within a leader assignment's
 * parent mandate, staged shared-file results against exact bases, an independent aggregate
 * review of pinned results, and run-authenticated agent senders for team mail.
 *
 * - Agent senders (17a follow-up): `team_mail_envelopes.sender_run_id` names the sender
 *   assignment's live run. The API resolves it from the authenticated run envelope; the acting
 *   person recorded is the sponsor of the run's active mandate, which is the parent authority.
 *   Only the tenant's service principal inserts such an envelope, and the trigger re-checks the
 *   run, its task, mandate and sponsor. A caller never supplies the sender.
 * - `team_assignments`: one delegation from a leader assignment to another assignment (the child)
 *   of the same applied plan, bound to the leader's active mandate (parent authority and spend
 *   envelope) and its sponsor. Proposed by a steward of the leader or by the leader's live run;
 *   approved or rejected, then separately admitted (which reserves the child's cap inside the
 *   parent envelope), then bound to exactly one child run. `generation` is the compare-and-set
 *   token and changes on every transition. UNIQUE (draft, leader, client request id) makes a
 *   replayed proposal return the original; UNIQUE child run means one child per assignment.
 * - `team_assignment_fence(tenant, run)` runs inside `run_effect_fence()`: a child run whose
 *   assignment ended (removed, parent stopped, expired), passed its expiry, or whose parent
 *   mandate was revoked or expired has no further effect.
 * - `team_assignment_results`: insert-only staged successors of a shared file: the path, the
 *   exact base digest it was made against (none for a new file) and the verified bytes the child
 *   run produced. Two results for the same path and base from the same leader conflict until a
 *   `team_assignment_resolutions` row (insert-only, final) chooses one.
 * - `team_assignment_result_opens`: who opened which pinned result's bytes (first time only).
 * - `team_assignment_reviews`: insert-only aggregate decisions with an immutable selection of
 *   result digests, the leader's criteria and the resolved conflicts. The reviewer is an active
 *   owner, admin or member who is not the author (parent sponsor), a proposer, a submitter or a
 *   steward of the leader, and who opened every selected result.
 */

-- 1. Agent senders for team mail.
ALTER TABLE team_mail_envelopes ADD COLUMN sender_run_id uuid;
-- Validating the new constraints scans existing rows as the owner, outside tenant policies.
ALTER TABLE team_mail_envelopes NO FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs NO FORCE ROW LEVEL SECURITY;
ALTER TABLE team_mail_envelopes ADD CONSTRAINT team_mail_envelopes_sender_run
  FOREIGN KEY (tenant_id, company_id, sender_run_id) REFERENCES agent_runs (tenant_id, company_id, id);
ALTER TABLE team_mail_envelopes ADD CONSTRAINT team_mail_agent_sender_mandate
  CHECK (sender_run_id IS NULL OR authority_kind = 'mandate');
ALTER TABLE team_mail_envelopes FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs FORCE ROW LEVEL SECURITY;
GRANT INSERT (sender_run_id) ON team_mail_envelopes TO app_runtime;

CREATE OR REPLACE FUNCTION team_mail_envelope_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.sender_run_id IS NULL AND NEW.acting_user_id IS DISTINCT FROM auth.current_user_id() THEN
    RAISE EXCEPTION 'team mail is sent by the authenticated person' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.sender_run_id IS NOT NULL
     AND auth.membership_role(auth.current_tenant_id()) IS DISTINCT FROM 'service' THEN
    RAISE EXCEPTION 'an agent sender is resolved by the platform from its authenticated run'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM plan_drafts d
     WHERE d.tenant_id = NEW.tenant_id AND d.company_id = NEW.company_id AND d.id = NEW.draft_id
       AND d.status = 'applied' AND d.objective_id = NEW.objective_id
       AND d.project_id = NEW.project_id
  ) THEN
    RAISE EXCEPTION 'team mail is addressed within one applied plan' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM plan_draft_tasks k
                  WHERE k.tenant_id = NEW.tenant_id AND k.draft_id = NEW.draft_id
                    AND k.key = NEW.sender_key AND k.created_task_id = NEW.sender_task_id)
     OR NOT EXISTS (SELECT 1 FROM plan_draft_tasks k
                  WHERE k.tenant_id = NEW.tenant_id AND k.draft_id = NEW.draft_id
                    AND k.key = NEW.recipient_key AND k.created_task_id = NEW.recipient_task_id) THEN
    RAISE EXCEPTION 'sender and recipient are assignments the plan created'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM memberships m
     WHERE m.tenant_id = NEW.tenant_id AND m.user_id = NEW.acting_user_id AND m.state = 'active'
       AND m.role IN ('owner', 'admin', 'member') AND m.version = NEW.acting_membership_version
  ) THEN
    RAISE EXCEPTION 'the acting person''s membership revision is not current'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.sender_run_id IS NULL THEN
    IF NOT team_mail_steward(NEW.tenant_id, NEW.sender_task_id) THEN
      RAISE EXCEPTION 'the acting person does not act for the sender assignment'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.authority_mandate_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM run_mandates m
       WHERE m.tenant_id = NEW.tenant_id AND m.id = NEW.authority_mandate_id
         AND m.task_id = NEW.sender_task_id AND m.sponsor_id = NEW.acting_user_id
         AND m.status = 'active' AND m.expires_at > now()
    ) THEN
      RAISE EXCEPTION 'the parent mandate is not the acting person''s active mandate for the sender'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NOT EXISTS (
    SELECT 1 FROM agent_runs r
      JOIN run_mandates m ON m.tenant_id = r.tenant_id AND m.id = r.mandate_id
     WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.sender_run_id
       AND r.task_id = NEW.sender_task_id AND r.review_of_run_id IS NULL
       AND r.state IN ('queued', 'running') AND r.agent_id IS NOT DISTINCT FROM NEW.sender_agent_id
       AND m.id = NEW.authority_mandate_id AND m.task_id = NEW.sender_task_id
       AND m.sponsor_id = NEW.acting_user_id AND m.status = 'active' AND m.expires_at > now()
  ) THEN
    RAISE EXCEPTION 'an agent sender is the sender assignment''s live run under its sponsor''s active mandate'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION team_mail_attachment_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
DECLARE
  sender uuid;
BEGIN
  SELECT e.sender_task_id INTO sender FROM team_mail_envelopes e
   WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.envelope_id
     AND (e.acting_user_id = auth.current_user_id()
          OR (e.sender_run_id IS NOT NULL
              AND auth.membership_role(auth.current_tenant_id()) = 'service'));
  IF sender IS NULL THEN
    RAISE EXCEPTION 'only the sender attaches to an envelope' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM agent_runs r
      JOIN artifacts a ON a.tenant_id = r.tenant_id AND a.run_id = r.id
     WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.source_run_id AND r.task_id = sender
       AND a.id = NEW.artifact_id AND a.sha256 = NEW.digest AND a.size_bytes = NEW.size_bytes
       AND a.content_type = NEW.content_type
       AND 'sha256:' || encode(sha256(a.bytes), 'hex') = NEW.digest
  ) THEN
    RAISE EXCEPTION 'an attachment is verified bytes a run of the sender''s task produced'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.kind = 'run_file' AND NOT EXISTS (
    SELECT 1 FROM run_events ev
     WHERE ev.tenant_id = NEW.tenant_id AND ev.run_id = NEW.source_run_id AND ev.seq = NEW.event_seq
       AND ev.type = 'TOOL_SUCCEEDED'
       AND ev.payload->>'tool' IN ('workspace_write', 'workspace_edit')
       AND ev.payload->>'artifactId' = NEW.artifact_id::text
       AND ev.payload->>'sha256' = NEW.digest AND ev.payload->>'path' = NEW.path
  ) THEN
    RAISE EXCEPTION 'a run-file reference names the run''s recorded write'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

DROP POLICY team_mail_envelopes_read ON team_mail_envelopes;
CREATE POLICY team_mail_envelopes_read ON team_mail_envelopes FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (acting_user_id = auth.current_user_id()
              OR team_mail_steward(tenant_id, recipient_task_id)
              OR (sender_run_id IS NOT NULL
                  AND (SELECT auth.membership_role(auth.current_tenant_id())) = 'service')));
DROP POLICY team_mail_envelopes_insert ON team_mail_envelopes;
CREATE POLICY team_mail_envelopes_insert ON team_mail_envelopes FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (acting_user_id = auth.current_user_id()
                   OR (sender_run_id IS NOT NULL
                       AND (SELECT auth.membership_role(auth.current_tenant_id())) = 'service')));
DROP POLICY team_mail_deliveries_insert ON team_mail_deliveries;
CREATE POLICY team_mail_deliveries_insert ON team_mail_deliveries FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND EXISTS (SELECT 1 FROM team_mail_envelopes e
                           WHERE e.tenant_id = team_mail_deliveries.tenant_id
                             AND e.id = team_mail_deliveries.envelope_id
                             AND (e.acting_user_id = auth.current_user_id()
                                  OR e.sender_run_id IS NOT NULL)));

-- 2. Delegated child work.
CREATE TABLE team_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  objective_id uuid NOT NULL,
  draft_id uuid NOT NULL,
  leader_key text NOT NULL,
  leader_task_id uuid NOT NULL,
  child_key text NOT NULL,
  child_task_id uuid NOT NULL,
  parent_mandate_id uuid NOT NULL,
  sponsor_id uuid NOT NULL,
  parent_run_id uuid,
  proposed_by uuid NOT NULL,
  client_request_id text NOT NULL CHECK (client_request_id ~ '^[A-Za-z0-9._:-]{8,128}$'),
  request_digest text NOT NULL CHECK (request_digest ~ '^sha256:[0-9a-f]{64}$'),
  scope_summary text NOT NULL CHECK (char_length(scope_summary) BETWEEN 1 AND 2000),
  scope_paths text[] NOT NULL DEFAULT '{}' CHECK (cardinality(scope_paths) <= 20),
  cap_micros bigint NOT NULL CHECK (cap_micros > 0),
  expires_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'proposed'
    CHECK (status IN ('proposed', 'approved', 'rejected', 'admitted', 'ended')),
  generation integer NOT NULL DEFAULT 1 CHECK (generation > 0),
  reviewed_by uuid,
  reviewed_at timestamptz,
  review_note text CHECK (char_length(review_note) BETWEEN 1 AND 1000),
  admitted_by uuid,
  admitted_at timestamptz,
  reserved_micros bigint CHECK (reserved_micros > 0),
  child_run_id uuid,
  bound_at timestamptz,
  ended_by uuid,
  ended_at timestamptz,
  end_reason text CHECK (end_reason IN ('removed', 'parent_stopped', 'expired', 'run_finished')),
  end_note text CHECK (char_length(end_note) BETWEEN 1 AND 1000),
  settled_micros bigint CHECK (settled_micros >= 0),
  ambiguous_micros bigint CHECK (ambiguous_micros >= 0),
  settled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, id, draft_id, leader_key),
  CONSTRAINT team_assignment_request UNIQUE (tenant_id, draft_id, leader_key, client_request_id),
  CONSTRAINT team_assignment_child_run UNIQUE (tenant_id, child_run_id),
  CHECK (leader_key <> child_key),
  CHECK (expires_at > created_at),
  CHECK ((admitted_at IS NULL) = (reserved_micros IS NULL AND admitted_by IS NULL)),
  CHECK (status <> 'admitted' OR admitted_at IS NOT NULL),
  CHECK ((status = 'ended') = (ended_at IS NOT NULL AND end_reason IS NOT NULL)),
  CHECK ((child_run_id IS NULL) = (bound_at IS NULL)),
  CHECK (child_run_id IS NULL OR admitted_at IS NOT NULL),
  CHECK ((settled_at IS NULL) = (settled_micros IS NULL AND ambiguous_micros IS NULL)),
  CHECK (settled_at IS NULL OR status = 'ended'),
  FOREIGN KEY (tenant_id, company_id, draft_id) REFERENCES plan_drafts (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, objective_id) REFERENCES objectives (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, draft_id, leader_key) REFERENCES plan_draft_tasks (tenant_id, draft_id, key),
  FOREIGN KEY (tenant_id, draft_id, child_key) REFERENCES plan_draft_tasks (tenant_id, draft_id, key),
  FOREIGN KEY (tenant_id, company_id, project_id, leader_task_id)
    REFERENCES tasks (tenant_id, company_id, project_id, id),
  FOREIGN KEY (tenant_id, company_id, project_id, child_task_id)
    REFERENCES tasks (tenant_id, company_id, project_id, id),
  FOREIGN KEY (tenant_id, company_id, parent_mandate_id)
    REFERENCES run_mandates (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, parent_run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, child_run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, sponsor_id) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, proposed_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, reviewed_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, admitted_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, ended_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX team_assignments_leader ON team_assignments (tenant_id, draft_id, leader_key, created_at);
CREATE INDEX team_assignments_mandate ON team_assignments (tenant_id, parent_mandate_id);

-- A proposal names two assignments of one applied plan, the leader's active mandate and its
-- sponsor, a cap and expiry inside that mandate, and a real proposer: a steward of the leader
-- acting as themselves, or the leader's live run under that mandate (inserted by the platform).
CREATE FUNCTION team_assignment_insert_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
DECLARE m record;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM plan_drafts d
     WHERE d.tenant_id = NEW.tenant_id AND d.company_id = NEW.company_id AND d.id = NEW.draft_id
       AND d.status = 'applied' AND d.objective_id = NEW.objective_id AND d.project_id = NEW.project_id
  ) OR NOT EXISTS (SELECT 1 FROM plan_draft_tasks k
                    WHERE k.tenant_id = NEW.tenant_id AND k.draft_id = NEW.draft_id
                      AND k.key = NEW.leader_key AND k.created_task_id = NEW.leader_task_id)
    OR NOT EXISTS (SELECT 1 FROM plan_draft_tasks k
                    WHERE k.tenant_id = NEW.tenant_id AND k.draft_id = NEW.draft_id
                      AND k.key = NEW.child_key AND k.created_task_id = NEW.child_task_id) THEN
    RAISE EXCEPTION 'a delegation joins two assignments of one applied plan'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT x.* INTO m FROM run_mandates x
   WHERE x.tenant_id = NEW.tenant_id AND x.id = NEW.parent_mandate_id;
  IF m.id IS NULL OR m.task_id <> NEW.leader_task_id OR m.sponsor_id <> NEW.sponsor_id
     OR m.status <> 'active' OR m.expires_at <= now() THEN
    RAISE EXCEPTION 'a delegation works under the leader''s active mandate and its sponsor'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.expires_at > m.expires_at OR NEW.cap_micros > m.budget_micros - m.review_share_micros THEN
    RAISE EXCEPTION 'a delegation stays inside the parent mandate''s expiry and budget'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status <> 'proposed' OR NEW.generation <> 1 OR NEW.admitted_at IS NOT NULL
     OR NEW.child_run_id IS NOT NULL OR NEW.reviewed_at IS NOT NULL OR NEW.ended_at IS NOT NULL THEN
    RAISE EXCEPTION 'a delegation starts as a proposal' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.parent_run_id IS NULL THEN
    IF NEW.proposed_by IS DISTINCT FROM auth.current_user_id()
       OR NOT team_mail_steward(NEW.tenant_id, NEW.leader_task_id) THEN
      RAISE EXCEPTION 'only a person who acts for the leader proposes its delegation'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF auth.membership_role(auth.current_tenant_id()) IS DISTINCT FROM 'service'
     OR NEW.proposed_by <> NEW.sponsor_id OR NOT EXISTS (
       SELECT 1 FROM agent_runs r
        WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.parent_run_id
          AND r.task_id = NEW.leader_task_id AND r.mandate_id = NEW.parent_mandate_id
          AND r.review_of_run_id IS NULL AND r.state IN ('queued', 'running')) THEN
    RAISE EXCEPTION 'an agent proposal comes from the leader''s live run under its mandate'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION team_assignment_insert_check() FROM PUBLIC;
CREATE TRIGGER team_assignments_insert_check BEFORE INSERT ON team_assignments
  FOR EACH ROW EXECUTE FUNCTION team_assignment_insert_check();

-- Terms never change. Transitions: proposed -> approved | rejected | ended; approved -> admitted
-- | ended; admitted -> ended; a run is bound once while admitted; an ended delegation is settled
-- once. Decisions are the parent sponsor's or an owner's/admin's; binding is also open to a
-- steward of the child. Every change advances the generation.
CREATE FUNCTION team_assignment_guard() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
DECLARE
  v_role text := auth.membership_role(auth.current_tenant_id());
  v_authority boolean;
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.project_id, NEW.objective_id, NEW.draft_id,
      NEW.leader_key, NEW.leader_task_id, NEW.child_key, NEW.child_task_id, NEW.parent_mandate_id,
      NEW.sponsor_id, NEW.parent_run_id, NEW.proposed_by, NEW.client_request_id, NEW.request_digest,
      NEW.scope_summary, NEW.scope_paths, NEW.cap_micros, NEW.expires_at, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.company_id, OLD.project_id, OLD.objective_id, OLD.draft_id,
      OLD.leader_key, OLD.leader_task_id, OLD.child_key, OLD.child_task_id, OLD.parent_mandate_id,
      OLD.sponsor_id, OLD.parent_run_id, OLD.proposed_by, OLD.client_request_id, OLD.request_digest,
      OLD.scope_summary, OLD.scope_paths, OLD.cap_micros, OLD.expires_at, OLD.created_at)
     OR NEW.generation <> OLD.generation THEN
    RAISE EXCEPTION 'a delegation''s terms never change' USING ERRCODE = 'check_violation';
  END IF;
  v_authority := OLD.sponsor_id = auth.current_user_id() OR v_role IN ('owner', 'admin');
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT v_authority THEN
      RAISE EXCEPTION 'only the parent sponsor or an owner or admin decides a delegation'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT ((OLD.status = 'proposed' AND NEW.status IN ('approved', 'rejected', 'ended'))
         OR (OLD.status = 'approved' AND NEW.status IN ('admitted', 'ended'))
         OR (OLD.status = 'admitted' AND NEW.status = 'ended')) THEN
      RAISE EXCEPTION 'a delegation cannot move from % to %', OLD.status, NEW.status
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status IN ('approved', 'rejected') AND NEW.reviewed_by IS DISTINCT FROM auth.current_user_id() THEN
      RAISE EXCEPTION 'the reviewer is the authenticated person' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status = 'admitted' AND (NEW.admitted_by IS DISTINCT FROM auth.current_user_id()
       OR NEW.reserved_micros IS DISTINCT FROM OLD.cap_micros OR NOT EXISTS (
         SELECT 1 FROM run_mandates x WHERE x.tenant_id = OLD.tenant_id AND x.id = OLD.parent_mandate_id
            AND x.status = 'active' AND x.expires_at > now()) OR OLD.expires_at <= now()) THEN
      RAISE EXCEPTION 'admission reserves the cap under the active parent mandate'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status = 'ended' AND NEW.ended_by IS DISTINCT FROM auth.current_user_id() THEN
      RAISE EXCEPTION 'the person ending a delegation is the authenticated person'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.child_run_id IS DISTINCT FROM OLD.child_run_id THEN
    IF OLD.child_run_id IS NOT NULL OR OLD.status <> 'admitted' THEN
      RAISE EXCEPTION 'one child run is bound, once, to an admitted delegation'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT (v_authority OR team_mail_steward(OLD.tenant_id, OLD.child_task_id)) OR NOT EXISTS (
      SELECT 1 FROM agent_runs r
       WHERE r.tenant_id = OLD.tenant_id AND r.id = NEW.child_run_id AND r.task_id = OLD.child_task_id
         AND r.review_of_run_id IS NULL AND r.created_at >= OLD.admitted_at) THEN
      RAISE EXCEPTION 'the child run is a run of the child assignment started after admission, bound by its steward'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.settled_at IS DISTINCT FROM OLD.settled_at THEN
    IF OLD.settled_at IS NOT NULL OR OLD.status <> 'ended' OR NOT v_authority THEN
      RAISE EXCEPTION 'an ended delegation is settled once, by its sponsor or an owner or admin'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    RAISE EXCEPTION 'nothing about the delegation changed' USING ERRCODE = 'check_violation';
  END IF;
  NEW.generation := OLD.generation + 1;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION team_assignment_guard() FROM PUBLIC;
CREATE TRIGGER team_assignments_guard BEFORE UPDATE ON team_assignments
  FOR EACH ROW EXECUTE FUNCTION team_assignment_guard();
CREATE TRIGGER team_assignments_no_delete BEFORE DELETE ON team_assignments
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- 3. Staged results, resolutions, opens and aggregate reviews (insert-only).
CREATE TABLE team_assignment_results (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  assignment_id uuid NOT NULL,
  generation integer NOT NULL CHECK (generation > 0),
  draft_id uuid NOT NULL,
  leader_key text NOT NULL,
  path text NOT NULL CHECK (char_length(path) BETWEEN 1 AND 1000),
  base_digest text CHECK (base_digest ~ '^sha256:[0-9a-f]{64}$'),
  artifact_id uuid NOT NULL,
  source_run_id uuid NOT NULL,
  digest text NOT NULL CHECK (digest ~ '^sha256:[0-9a-f]{64}$'),
  size_bytes integer NOT NULL CHECK (size_bytes >= 0),
  content_type text NOT NULL,
  submitted_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  CONSTRAINT team_assignment_result_once UNIQUE (tenant_id, assignment_id, path, digest),
  CHECK (base_digest IS NULL OR base_digest <> digest),
  FOREIGN KEY (tenant_id, company_id, assignment_id)
    REFERENCES team_assignments (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, assignment_id, draft_id, leader_key)
    REFERENCES team_assignments (tenant_id, id, draft_id, leader_key),
  FOREIGN KEY (tenant_id, company_id, artifact_id) REFERENCES artifacts (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, source_run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, submitted_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX team_assignment_results_leader
  ON team_assignment_results (tenant_id, draft_id, leader_key, path);

-- A result is submitted by a steward of the child, while the delegation is admitted, unexpired
-- and its parent active, from the bound child run's verified bytes, inside the permitted paths.
CREATE FUNCTION team_assignment_result_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
DECLARE a record;
BEGIN
  SELECT x.* INTO a FROM team_assignments x
   WHERE x.tenant_id = NEW.tenant_id AND x.id = NEW.assignment_id;
  IF NEW.submitted_by IS DISTINCT FROM auth.current_user_id()
     OR NOT team_mail_steward(a.tenant_id, a.child_task_id) THEN
    RAISE EXCEPTION 'a result is submitted by a person who acts for the child'
      USING ERRCODE = 'check_violation';
  END IF;
  IF a.status <> 'admitted' OR a.child_run_id IS NULL OR a.expires_at <= now()
     OR NEW.generation <> a.generation OR NEW.source_run_id <> a.child_run_id
     OR NOT EXISTS (SELECT 1 FROM run_mandates m WHERE m.tenant_id = a.tenant_id
                     AND m.id = a.parent_mandate_id AND m.status = 'active' AND m.expires_at > now()) THEN
    RAISE EXCEPTION 'results are staged by the bound child run of a live delegation'
      USING ERRCODE = 'check_violation';
  END IF;
  IF cardinality(a.scope_paths) > 0 AND NOT EXISTS (
    SELECT 1 FROM unnest(a.scope_paths) p
     WHERE NEW.path = p OR left(NEW.path, char_length(p) + 1) = p || '/'
  ) THEN
    RAISE EXCEPTION 'the result is outside the delegation''s permitted paths'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM artifacts f
     WHERE f.tenant_id = NEW.tenant_id AND f.id = NEW.artifact_id AND f.run_id = NEW.source_run_id
       AND f.sha256 = NEW.digest AND f.size_bytes = NEW.size_bytes AND f.content_type = NEW.content_type
       AND 'sha256:' || encode(sha256(f.bytes), 'hex') = NEW.digest
  ) THEN
    RAISE EXCEPTION 'a result is verified bytes the child run produced' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION team_assignment_result_check() FROM PUBLIC;
CREATE TRIGGER team_assignment_results_check BEFORE INSERT ON team_assignment_results
  FOR EACH ROW EXECUTE FUNCTION team_assignment_result_check();
CREATE TRIGGER team_assignment_results_immutable BEFORE UPDATE OR DELETE ON team_assignment_results
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE team_assignment_resolutions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  draft_id uuid NOT NULL,
  leader_key text NOT NULL,
  path text NOT NULL CHECK (char_length(path) BETWEEN 1 AND 1000),
  base_digest text CHECK (base_digest ~ '^sha256:[0-9a-f]{64}$'),
  chosen_result_id uuid NOT NULL,
  resolved_by uuid NOT NULL,
  note text CHECK (char_length(note) BETWEEN 1 AND 1000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, chosen_result_id)
    REFERENCES team_assignment_results (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, draft_id, leader_key) REFERENCES plan_draft_tasks (tenant_id, draft_id, key),
  FOREIGN KEY (tenant_id, resolved_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE UNIQUE INDEX team_assignment_resolution_once ON team_assignment_resolutions
  (tenant_id, draft_id, leader_key, path, coalesce(base_digest, ''));

-- The parent sponsor (of a delegation of this leader) or an owner or admin chooses one of the
-- staged results for exactly this path and base.
CREATE FUNCTION team_assignment_resolution_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.resolved_by IS DISTINCT FROM auth.current_user_id() OR NOT EXISTS (
    SELECT 1 FROM team_assignment_results r
      JOIN team_assignments a ON a.tenant_id = r.tenant_id AND a.id = r.assignment_id
     WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.chosen_result_id
       AND r.draft_id = NEW.draft_id AND r.leader_key = NEW.leader_key AND r.path = NEW.path
       AND r.base_digest IS NOT DISTINCT FROM NEW.base_digest
       AND (a.sponsor_id = auth.current_user_id()
            OR auth.membership_role(auth.current_tenant_id()) IN ('owner', 'admin'))
  ) THEN
    RAISE EXCEPTION 'the parent sponsor or an owner or admin chooses one staged result for that base'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION team_assignment_resolution_check() FROM PUBLIC;
CREATE TRIGGER team_assignment_resolutions_check BEFORE INSERT ON team_assignment_resolutions
  FOR EACH ROW EXECUTE FUNCTION team_assignment_resolution_check();
CREATE TRIGGER team_assignment_resolutions_immutable
  BEFORE UPDATE OR DELETE ON team_assignment_resolutions
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE team_assignment_result_opens (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  result_id uuid NOT NULL,
  opened_by uuid NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, result_id, opened_by),
  FOREIGN KEY (tenant_id, company_id, result_id)
    REFERENCES team_assignment_results (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, opened_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE TRIGGER team_assignment_result_opens_immutable
  BEFORE UPDATE OR DELETE ON team_assignment_result_opens
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE team_assignment_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  objective_id uuid NOT NULL,
  draft_id uuid NOT NULL,
  leader_key text NOT NULL,
  leader_task_id uuid NOT NULL,
  author_id uuid NOT NULL,
  reviewer_id uuid NOT NULL,
  decision text NOT NULL CHECK (decision IN ('accepted', 'returned')),
  note text NOT NULL CHECK (char_length(note) BETWEEN 1 AND 2000),
  selection jsonb NOT NULL CHECK (jsonb_typeof(selection) = 'array'
                                  AND jsonb_array_length(selection) BETWEEN 1 AND 50),
  criteria jsonb NOT NULL CHECK (jsonb_typeof(criteria) = 'array'),
  conflicts jsonb NOT NULL CHECK (jsonb_typeof(conflicts) = 'array'),
  selection_digest text NOT NULL CHECK (selection_digest ~ '^sha256:[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  CHECK (author_id <> reviewer_id),
  FOREIGN KEY (tenant_id, company_id, objective_id) REFERENCES objectives (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, draft_id) REFERENCES plan_drafts (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, draft_id, leader_key) REFERENCES plan_draft_tasks (tenant_id, draft_id, key),
  FOREIGN KEY (tenant_id, author_id) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, reviewer_id) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX team_assignment_reviews_leader
  ON team_assignment_reviews (tenant_id, draft_id, leader_key, created_at DESC);

-- The reviewer is the authenticated active owner, admin or member; independent of the work
-- (not its author, a proposer, a submitter or a steward of the leader); and opened every
-- selected result. Every selected result belongs to a delegation of this leader.
CREATE FUNCTION team_assignment_review_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.reviewer_id IS DISTINCT FROM auth.current_user_id()
     OR auth.membership_role(auth.current_tenant_id()) NOT IN ('owner', 'admin', 'member') THEN
    RAISE EXCEPTION 'the reviewer is the authenticated owner, admin or member'
      USING ERRCODE = 'check_violation';
  END IF;
  IF team_mail_steward(NEW.tenant_id, NEW.leader_task_id) OR EXISTS (
    SELECT 1 FROM team_assignments a
     WHERE a.tenant_id = NEW.tenant_id AND a.draft_id = NEW.draft_id AND a.leader_key = NEW.leader_key
       AND (a.sponsor_id = NEW.reviewer_id OR a.proposed_by = NEW.reviewer_id)
  ) OR EXISTS (
    SELECT 1 FROM team_assignment_results r
     WHERE r.tenant_id = NEW.tenant_id AND r.draft_id = NEW.draft_id AND r.leader_key = NEW.leader_key
       AND r.submitted_by = NEW.reviewer_id
  ) THEN
    RAISE EXCEPTION 'the aggregate is reviewed by someone independent of the work'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(NEW.selection) s
     WHERE NOT EXISTS (
       SELECT 1 FROM team_assignment_results r
         JOIN team_assignment_result_opens o
           ON o.tenant_id = r.tenant_id AND o.result_id = r.id AND o.opened_by = NEW.reviewer_id
        WHERE r.tenant_id = NEW.tenant_id AND r.id = (s->>'resultId')::uuid
          AND r.draft_id = NEW.draft_id AND r.leader_key = NEW.leader_key
          AND r.digest = s->>'digest')
  ) THEN
    RAISE EXCEPTION 'every selected result is a pinned result of this leader the reviewer opened'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION team_assignment_review_check() FROM PUBLIC;
CREATE TRIGGER team_assignment_reviews_check BEFORE INSERT ON team_assignment_reviews
  FOR EACH ROW EXECUTE FUNCTION team_assignment_review_check();
CREATE TRIGGER team_assignment_reviews_immutable BEFORE UPDATE OR DELETE ON team_assignment_reviews
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE team_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_assignments FORCE ROW LEVEL SECURITY;
ALTER TABLE team_assignment_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_assignment_results FORCE ROW LEVEL SECURITY;
ALTER TABLE team_assignment_resolutions ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_assignment_resolutions FORCE ROW LEVEL SECURITY;
ALTER TABLE team_assignment_result_opens ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_assignment_result_opens FORCE ROW LEVEL SECURITY;
ALTER TABLE team_assignment_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_assignment_reviews FORCE ROW LEVEL SECURITY;

-- Delegation records are visible to every active member of the tenant (as the team board is);
-- result bytes are served only through the API's authorized read.
CREATE POLICY team_assignments_read ON team_assignments FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY team_assignments_insert ON team_assignments FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (proposed_by = auth.current_user_id()
                   OR (parent_run_id IS NOT NULL
                       AND (SELECT auth.membership_role(auth.current_tenant_id())) = 'service')));
CREATE POLICY team_assignments_update ON team_assignments FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (sponsor_id = auth.current_user_id()
              OR (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner', 'admin')
              OR team_mail_steward(tenant_id, child_task_id)))
  WITH CHECK (tenant_id = auth.current_tenant_id());
CREATE POLICY team_assignment_results_read ON team_assignment_results FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY team_assignment_results_insert ON team_assignment_results FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND submitted_by = auth.current_user_id());
CREATE POLICY team_assignment_resolutions_read ON team_assignment_resolutions FOR SELECT
  TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY team_assignment_resolutions_insert ON team_assignment_resolutions FOR INSERT
  TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND resolved_by = auth.current_user_id());
CREATE POLICY team_assignment_result_opens_read ON team_assignment_result_opens FOR SELECT
  TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY team_assignment_result_opens_insert ON team_assignment_result_opens FOR INSERT
  TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND opened_by = auth.current_user_id());
CREATE POLICY team_assignment_reviews_read ON team_assignment_reviews FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY team_assignment_reviews_insert ON team_assignment_reviews FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND reviewer_id = auth.current_user_id());

REVOKE ALL ON team_assignments, team_assignment_results, team_assignment_resolutions,
  team_assignment_result_opens, team_assignment_reviews FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT,
  INSERT (tenant_id, company_id, project_id, objective_id, draft_id, leader_key, leader_task_id,
          child_key, child_task_id, parent_mandate_id, sponsor_id, parent_run_id, proposed_by,
          client_request_id, request_digest, scope_summary, scope_paths, cap_micros, expires_at),
  UPDATE (status, reviewed_by, reviewed_at, review_note, admitted_by, admitted_at, reserved_micros,
          child_run_id, bound_at, ended_by, ended_at, end_reason, end_note, settled_micros,
          ambiguous_micros, settled_at)
  ON team_assignments TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, assignment_id, generation, draft_id, leader_key, path, base_digest,
          artifact_id, source_run_id, digest, size_bytes, content_type, submitted_by)
  ON team_assignment_results TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, draft_id, leader_key, path, base_digest, chosen_result_id,
          resolved_by, note)
  ON team_assignment_resolutions TO app_runtime;
GRANT SELECT, INSERT (tenant_id, company_id, result_id, opened_by)
  ON team_assignment_result_opens TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, objective_id, draft_id, leader_key, leader_task_id, author_id,
          reviewer_id, decision, note, selection, criteria, conflicts, selection_digest)
  ON team_assignment_reviews TO app_runtime;

-- 4. The descendant fence: a child run's next effect is refused once its delegation ended,
-- expired, or its parent mandate was revoked or expired.
CREATE POLICY team_assignments_fence ON team_assignments FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'assignment-fence'
         AND tenant_id = auth.current_tenant_id());
CREATE POLICY run_mandates_assignment_fence ON run_mandates FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'assignment-fence'
         AND tenant_id = auth.current_tenant_id());
CREATE FUNCTION team_assignment_fence(p_tenant uuid, p_run uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text; v record;
BEGIN
  IF p_tenant IS DISTINCT FROM auth.current_tenant_id() THEN
    RETURN;
  END IF;
  v_prev := coalesce(current_setting('app.definer', true), '');
  PERFORM set_config('app.definer', 'assignment-fence', true);
  SELECT a.id, a.status, a.end_reason, a.expires_at, m.status AS mandate_status,
         m.expires_at AS mandate_expires
    INTO v
    FROM public.team_assignments a
    JOIN public.run_mandates m ON m.tenant_id = a.tenant_id AND m.id = a.parent_mandate_id
   WHERE a.tenant_id = p_tenant AND a.child_run_id = p_run;
  PERFORM set_config('app.definer', v_prev, true);
  IF v.id IS NULL THEN
    RETURN;
  END IF;
  IF v.status = 'ended' THEN
    RAISE EXCEPTION 'run_effect_refused: team_assignment_inactive: the delegation this child run works under ended (%); no further effect is authorized', v.end_reason
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF clock_timestamp() >= v.expires_at THEN
    RAISE EXCEPTION 'run_effect_refused: team_assignment_inactive: the delegation this child run works under expired at %; no further effect is authorized', v.expires_at
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF v.mandate_status <> 'active' OR clock_timestamp() >= v.mandate_expires THEN
    RAISE EXCEPTION 'run_effect_refused: team_assignment_inactive: the parent mandate of this child run''s delegation stopped; no further effect is authorized'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;
REVOKE ALL ON FUNCTION team_assignment_fence(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION team_assignment_fence(uuid, uuid) TO aicos_worker, app_runtime;

-- Migration 0185's body, plus the descendant fence after the mandate fence.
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
  RETURN v_deadline;
END $$;
