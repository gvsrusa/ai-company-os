import { sql, type Kysely } from 'kysely';

/**
 * ADR-0126.
 *
 * 1. requirement_decisions: one immutable row per person's decision about a requirement:
 *    `agreed` (draft → agreed), `replaced` (superseded, with the successor it created) or
 *    `dropped` (superseded, nothing replaces it), with the person, the versions before and after
 *    and, for a supersession, the reason they gave. The service writes it in the transaction
 *    that makes the change; at insert (trigger) the requirement must be in that state at that
 *    version, in that project, with that reason and successor. At most one agreement and one
 *    supersession per requirement. Readable by active members: the company "Changes since" feed
 *    reads it (the audit trail is only readable by owners, admins and auditors).
 *    Backfill: from the audit trail (`requirement.updated` to agreed, `requirement.superseded`
 *    with how), with the original actor, time and versions. A supersession recorded before its
 *    reason was kept has a null reason; one whose kind was never recorded is not backfilled.
 * 2. task_follow_ups: a person's decision to create a fresh backlog task on an agreed successor
 *    for a task of the replaced requirement that can no longer be carried forward (it ran, is
 *    authorized to run, or is past ready). One immutable row per new task: the new task, the
 *    predecessor task it follows, both requirements, the successor's version and the person.
 *    At insert (trigger): the successor replaces the predecessor and is agreed at that version,
 *    the predecessor was replaced, all in one project; the predecessor task is linked to the
 *    predecessor and not to the successor and cannot be carried forward; the new task is a
 *    proposed, never-run task of the project already linked to the successor. One follow-up per
 *    predecessor task per successor.
 *
 * New tables only; the backfill reads existing rows and changes none.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- ------------------------------------------------------------------ decisions (ADR-0126 §1)
CREATE TABLE requirement_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  requirement_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('agreed','replaced','dropped')),
  from_version integer CHECK (from_version > 0),
  to_version integer NOT NULL CHECK (to_version > 0),
  successor_id uuid,
  reason text CHECK (char_length(reason) <= 4000),
  actor_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  CHECK ((kind = 'replaced') = (successor_id IS NOT NULL)),
  CHECK (kind <> 'agreed' OR reason IS NULL),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, requirement_id) REFERENCES requirements (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, successor_id) REFERENCES requirements (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, actor_id) REFERENCES memberships (tenant_id, user_id)
);
CREATE UNIQUE INDEX requirement_decisions_one_agreement
  ON requirement_decisions (tenant_id, requirement_id) WHERE kind = 'agreed';
CREATE UNIQUE INDEX requirement_decisions_one_supersession
  ON requirement_decisions (tenant_id, requirement_id) WHERE kind <> 'agreed';
CREATE INDEX requirement_decisions_company_time
  ON requirement_decisions (tenant_id, company_id, created_at, id);

-- Backfill from the audit trail, as the owner: row security is relaxed for this migration's
-- transaction only and restored below.
ALTER TABLE requirements NO FORCE ROW LEVEL SECURITY;
ALTER TABLE audit_events NO FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships NO FORCE ROW LEVEL SECURITY;
INSERT INTO requirement_decisions (tenant_id, company_id, project_id, requirement_id, kind,
                                   from_version, to_version, successor_id, reason, actor_id, created_at)
SELECT DISTINCT ON (r.id)
       r.tenant_id, r.company_id, r.project_id, r.id, 'agreed',
       (a.event_metadata->>'fromVersion')::int, (a.event_metadata->>'toVersion')::int,
       NULL::uuid, NULL::text, a.actor_id, a.created_at
  FROM audit_events a
  JOIN requirements r ON r.tenant_id = a.tenant_id AND r.id = a.resource_id
 WHERE a.action = 'requirement.updated' AND a.resource_type = 'requirement'
   AND a.actor_type = 'human'
   AND a.event_metadata->>'status' = 'agreed'
   AND (a.event_metadata->>'toVersion') ~ '^[0-9]{1,9}$'
   AND (a.event_metadata->>'fromVersion') ~ '^[0-9]{1,9}$'
   AND r.status IN ('agreed','superseded')
   AND EXISTS (SELECT 1 FROM memberships m WHERE m.tenant_id = a.tenant_id AND m.user_id = a.actor_id)
 ORDER BY r.id, a.created_at, a.id;
INSERT INTO requirement_decisions (tenant_id, company_id, project_id, requirement_id, kind,
                                   from_version, to_version, successor_id, reason, actor_id, created_at)
SELECT DISTINCT ON (r.id)
       r.tenant_id, r.company_id, r.project_id, r.id, r.supersession,
       CASE WHEN (a.event_metadata->>'fromVersion') ~ '^[0-9]{1,9}$'
            THEN (a.event_metadata->>'fromVersion')::int END,
       CASE WHEN (a.event_metadata->>'toVersion') ~ '^[0-9]{1,9}$'
            THEN (a.event_metadata->>'toVersion')::int ELSE r.version END,
       CASE WHEN r.supersession = 'replaced' THEN s.id END,
       left(r.supersession_reason, 4000), a.actor_id, a.created_at
  FROM audit_events a
  JOIN requirements r ON r.tenant_id = a.tenant_id AND r.id = a.resource_id
  LEFT JOIN requirements s ON s.tenant_id = r.tenant_id AND s.replaces_id = r.id
 WHERE a.action = 'requirement.superseded' AND a.resource_type = 'requirement'
   AND a.actor_type = 'human'
   AND r.status = 'superseded' AND r.supersession IN ('replaced','dropped')
   AND (r.supersession = 'dropped' OR s.id IS NOT NULL)
   AND EXISTS (SELECT 1 FROM memberships m WHERE m.tenant_id = a.tenant_id AND m.user_id = a.actor_id)
 ORDER BY r.id, a.created_at, a.id;
ALTER TABLE requirements FORCE ROW LEVEL SECURITY;
ALTER TABLE audit_events FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;

CREATE FUNCTION requirement_decision_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r record;
BEGIN
  SELECT project_id, status, supersession, supersession_reason, version INTO r FROM requirements
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.requirement_id;
  IF r.project_id IS DISTINCT FROM NEW.project_id OR r.version IS DISTINCT FROM NEW.to_version
     OR (NEW.kind = 'agreed' AND r.status IS DISTINCT FROM 'agreed')
     OR (NEW.kind <> 'agreed' AND (r.status IS DISTINCT FROM 'superseded'
                                   OR r.supersession IS DISTINCT FROM NEW.kind
                                   OR r.supersession_reason IS DISTINCT FROM NEW.reason))
     OR (NEW.kind = 'replaced' AND NOT EXISTS (
           SELECT 1 FROM requirements s
            WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.successor_id
              AND s.replaces_id = NEW.requirement_id)) THEN
    RAISE EXCEPTION 'a requirement decision records the requirement as it now is'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.created_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER requirement_decisions_guard BEFORE INSERT ON requirement_decisions
  FOR EACH ROW EXECUTE FUNCTION requirement_decision_guard();
CREATE TRIGGER requirement_decisions_immutable BEFORE UPDATE OR DELETE ON requirement_decisions
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE requirement_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE requirement_decisions FORCE ROW LEVEL SECURITY;
CREATE POLICY requirement_decisions_read ON requirement_decisions
  FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY requirement_decisions_insert ON requirement_decisions
  FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND actor_id = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member'));
REVOKE ALL ON requirement_decisions FROM PUBLIC, app_runtime;
GRANT SELECT, INSERT ON requirement_decisions TO app_runtime;

-- ------------------------------------------------------------------ follow-ups (ADR-0126 §2)
CREATE TABLE task_follow_ups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  task_id uuid NOT NULL,
  predecessor_task_id uuid NOT NULL,
  requirement_id uuid NOT NULL,
  requirement_version integer NOT NULL CHECK (requirement_version > 0),
  predecessor_requirement_id uuid NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, task_id),
  UNIQUE (tenant_id, requirement_id, predecessor_task_id),
  CHECK (task_id <> predecessor_task_id),
  CHECK (requirement_id <> predecessor_requirement_id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, task_id) REFERENCES tasks (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, predecessor_task_id) REFERENCES tasks (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, requirement_id) REFERENCES requirements (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, predecessor_requirement_id) REFERENCES requirements (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX task_follow_ups_predecessor ON task_follow_ups (tenant_id, predecessor_task_id);

CREATE FUNCTION task_follow_up_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s record; p record; o record; n record;
BEGIN
  SELECT project_id, status, version, replaces_id INTO s FROM requirements
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.requirement_id;
  SELECT project_id, status, supersession INTO p FROM requirements
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.predecessor_requirement_id;
  IF s.replaces_id IS DISTINCT FROM NEW.predecessor_requirement_id
     OR s.status IS DISTINCT FROM 'agreed' OR s.version IS DISTINCT FROM NEW.requirement_version
     OR s.project_id IS DISTINCT FROM NEW.project_id
     OR p.status IS DISTINCT FROM 'superseded' OR p.supersession IS DISTINCT FROM 'replaced'
     OR p.project_id IS DISTINCT FROM NEW.project_id THEN
    RAISE EXCEPTION 'a follow-up names the agreed successor of a replaced requirement, as it is'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT project_id, state INTO o FROM tasks
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.predecessor_task_id;
  IF o.project_id IS DISTINCT FROM NEW.project_id
     OR NOT EXISTS (SELECT 1 FROM requirement_links l
                     WHERE l.tenant_id = NEW.tenant_id AND l.requirement_id = NEW.predecessor_requirement_id
                       AND l.subject_type = 'task' AND l.subject_id = NEW.predecessor_task_id)
     OR EXISTS (SELECT 1 FROM requirement_links l
                 WHERE l.tenant_id = NEW.tenant_id AND l.requirement_id = NEW.requirement_id
                   AND l.subject_type = 'task' AND l.subject_id = NEW.predecessor_task_id)
     -- Only a task that can no longer be carried forward is followed up.
     OR (o.state IN ('proposed','ready')
         AND NOT EXISTS (SELECT 1 FROM agent_runs r
                          WHERE r.tenant_id = NEW.tenant_id AND r.task_id = NEW.predecessor_task_id)
         AND NOT EXISTS (SELECT 1 FROM task_run_intents i
                          WHERE i.tenant_id = NEW.tenant_id AND i.task_id = NEW.predecessor_task_id
                            AND i.state = 'active')
         AND NOT EXISTS (SELECT 1 FROM task_acceptance_receipts a
                          WHERE a.tenant_id = NEW.tenant_id AND a.task_id = NEW.predecessor_task_id)) THEN
    RAISE EXCEPTION 'a follow-up follows a task of the project linked to the predecessor that cannot be carried forward'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT project_id, state INTO n FROM tasks
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.task_id;
  IF n.project_id IS DISTINCT FROM NEW.project_id OR n.state IS DISTINCT FROM 'proposed'
     OR EXISTS (SELECT 1 FROM agent_runs r WHERE r.tenant_id = NEW.tenant_id AND r.task_id = NEW.task_id)
     OR NOT EXISTS (SELECT 1 FROM requirement_links l
                     WHERE l.tenant_id = NEW.tenant_id AND l.requirement_id = NEW.requirement_id
                       AND l.subject_type = 'task' AND l.subject_id = NEW.task_id) THEN
    RAISE EXCEPTION 'a follow-up is a new, unrun task of the project linked to the successor'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.created_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER task_follow_ups_guard BEFORE INSERT ON task_follow_ups
  FOR EACH ROW EXECUTE FUNCTION task_follow_up_guard();
CREATE TRIGGER task_follow_ups_immutable BEFORE UPDATE OR DELETE ON task_follow_ups
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE task_follow_ups ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_follow_ups FORCE ROW LEVEL SECURITY;
CREATE POLICY task_follow_ups_read ON task_follow_ups
  FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY task_follow_ups_insert ON task_follow_ups
  FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member'));
REVOKE ALL ON task_follow_ups FROM PUBLIC, app_runtime;
GRANT SELECT, INSERT ON task_follow_ups TO app_runtime;
`.execute(db);
}
