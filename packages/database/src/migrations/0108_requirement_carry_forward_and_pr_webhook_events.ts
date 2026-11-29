import { sql, type Kysely } from 'kysely';

/**
 * ADR-0121.
 *
 * 1. requirement_carry_forwards: a person's decision that chosen unstarted tasks, linked to a
 *    replaced requirement, realize its agreed successor too. One immutable row per decision:
 *    the project, the predecessor and successor with the versions seen, the task ids and the
 *    person. The service adds a successor link per task in the same transaction; the
 *    predecessor's links stay. At insert (trigger): the successor replaces the predecessor
 *    (requirements.replaces_id), both are in the project, the successor is agreed and the
 *    predecessor replaced, each at the recorded version; every task is named once, is in the
 *    project, is proposed or ready, is linked to the predecessor and not yet to the successor,
 *    has no run, no active run intent and no acceptance receipt.
 * 2. pull_request_webhook_events: a verified GitHub `pull_request` delivery reporting that a
 *    tracked pull request was closed or reopened, kept as a report, apart from the refreshed
 *    observation (pull_requests.state, pull_request_state_changes) that review and merge
 *    controls read. Written only by auth.record_pull_request_event (SECURITY DEFINER), for a
 *    delivery already recorded for that connection with a matching summary, bound to the
 *    connection, repository, pull request number and delivery id. Never changes pull_requests.
 *
 * Only new tables and functions: existing rows are unaffected.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- ------------------------------------------------------------------ carry forward (ADR-0121 §1)
CREATE TABLE requirement_carry_forwards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  predecessor_id uuid NOT NULL,
  predecessor_version integer NOT NULL CHECK (predecessor_version > 0),
  successor_id uuid NOT NULL,
  successor_version integer NOT NULL CHECK (successor_version > 0),
  task_ids uuid[] NOT NULL CHECK (cardinality(task_ids) BETWEEN 1 AND 100),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  CHECK (predecessor_id <> successor_id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, predecessor_id) REFERENCES requirements (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, successor_id) REFERENCES requirements (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX requirement_carry_forwards_successor
  ON requirement_carry_forwards (tenant_id, successor_id, created_at, id);

CREATE FUNCTION requirement_carry_forward_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s record; p record;
BEGIN
  SELECT project_id, status, version, replaces_id INTO s FROM requirements
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.successor_id;
  SELECT project_id, status, supersession, version INTO p FROM requirements
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.predecessor_id;
  IF s.replaces_id IS DISTINCT FROM NEW.predecessor_id OR s.status IS DISTINCT FROM 'agreed'
     OR s.version IS DISTINCT FROM NEW.successor_version
     OR s.project_id IS DISTINCT FROM NEW.project_id
     OR p.status IS DISTINCT FROM 'superseded' OR p.supersession IS DISTINCT FROM 'replaced'
     OR p.version IS DISTINCT FROM NEW.predecessor_version
     OR p.project_id IS DISTINCT FROM NEW.project_id THEN
    RAISE EXCEPTION 'a carry forward names the agreed successor of a replaced requirement, as they are'
      USING ERRCODE = 'check_violation';
  END IF;
  IF cardinality(NEW.task_ids) <> (SELECT count(DISTINCT x) FROM unnest(NEW.task_ids) x)
     OR EXISTS (
       SELECT 1 FROM unnest(NEW.task_ids) x
        WHERE NOT EXISTS (
                SELECT 1 FROM tasks t
                 WHERE t.tenant_id = NEW.tenant_id AND t.company_id = NEW.company_id AND t.id = x
                   AND t.project_id = NEW.project_id AND t.state IN ('proposed','ready'))
           OR NOT EXISTS (
                SELECT 1 FROM requirement_links l
                 WHERE l.tenant_id = NEW.tenant_id AND l.requirement_id = NEW.predecessor_id
                   AND l.subject_type = 'task' AND l.subject_id = x)
           OR EXISTS (
                SELECT 1 FROM requirement_links l
                 WHERE l.tenant_id = NEW.tenant_id AND l.requirement_id = NEW.successor_id
                   AND l.subject_type = 'task' AND l.subject_id = x)
           OR EXISTS (SELECT 1 FROM agent_runs r WHERE r.tenant_id = NEW.tenant_id AND r.task_id = x)
           OR EXISTS (SELECT 1 FROM task_run_intents i
                       WHERE i.tenant_id = NEW.tenant_id AND i.task_id = x AND i.state = 'active')
           OR EXISTS (SELECT 1 FROM task_acceptance_receipts a
                       WHERE a.tenant_id = NEW.tenant_id AND a.task_id = x)) THEN
    RAISE EXCEPTION 'a carry forward names unstarted tasks of the project linked to the predecessor, each once'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.created_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER requirement_carry_forwards_guard BEFORE INSERT ON requirement_carry_forwards
  FOR EACH ROW EXECUTE FUNCTION requirement_carry_forward_guard();
CREATE TRIGGER requirement_carry_forwards_immutable BEFORE UPDATE OR DELETE ON requirement_carry_forwards
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE requirement_carry_forwards ENABLE ROW LEVEL SECURITY;
ALTER TABLE requirement_carry_forwards FORCE ROW LEVEL SECURITY;
CREATE POLICY requirement_carry_forwards_read ON requirement_carry_forwards
  FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY requirement_carry_forwards_insert ON requirement_carry_forwards
  FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member'));
REVOKE ALL ON requirement_carry_forwards FROM PUBLIC, app_runtime;
GRANT SELECT, INSERT ON requirement_carry_forwards TO app_runtime;

-- ------------------------------------------------------------------ webhook reports (ADR-0121 §2)
CREATE TABLE pull_request_webhook_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  pull_request_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  repository_id uuid NOT NULL,
  delivery_id text NOT NULL,
  number integer NOT NULL CHECK (number > 0),
  action text NOT NULL CHECK (action IN ('closed','reopened')),
  reported_merged boolean,
  sender_login text CHECK (sender_login ~ '^[A-Za-z0-9-]{1,39}(\\[bot\\])?$'),
  reported_at timestamptz,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (action = 'closed' OR reported_merged IS NULL),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, connection_id, delivery_id, pull_request_id),
  FOREIGN KEY (tenant_id, company_id, pull_request_id) REFERENCES pull_requests (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, connection_id) REFERENCES connections (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, repository_id) REFERENCES repositories (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, connection_id, delivery_id)
    REFERENCES webhook_deliveries (tenant_id, connection_id, delivery_id)
);
CREATE TRIGGER pull_request_webhook_events_immutable BEFORE UPDATE OR DELETE ON pull_request_webhook_events
  FOR EACH ROW EXECUTE FUNCTION immutable_row();
CREATE INDEX pull_request_webhook_events_company_time_idx
  ON pull_request_webhook_events (tenant_id, company_id, received_at, id);
CREATE INDEX pull_request_webhook_events_pr_idx
  ON pull_request_webhook_events (tenant_id, pull_request_id, received_at);

ALTER TABLE pull_request_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE pull_request_webhook_events FORCE ROW LEVEL SECURITY;
CREATE POLICY pull_request_webhook_events_runtime ON pull_request_webhook_events
  FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY pull_request_webhook_events_definer ON pull_request_webhook_events
  FOR INSERT TO aicos_owner WITH CHECK (current_setting('app.definer', true) = 'webhook');
CREATE POLICY pull_request_webhook_events_definer_read ON pull_request_webhook_events
  FOR SELECT TO aicos_owner USING (current_setting('app.definer', true) = 'webhook');
REVOKE ALL ON pull_request_webhook_events FROM PUBLIC, app_runtime;
GRANT SELECT ON pull_request_webhook_events TO app_runtime;

-- Runs only for a delivery already recorded (and signature-verified) by auth.record_webhook for
-- this connection whose summary names the same action, repository and number. Records one
-- report per tracked pull request of that repository and number; touches nothing else.
CREATE FUNCTION auth.record_pull_request_event(p_connection uuid, p_delivery text,
    p_repo_full_name text, p_repo_id text, p_pr_number integer, p_action text, p_merged boolean,
    p_sender text, p_reported_at timestamptz)
  RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_count integer := 0;
BEGIN
  PERFORM set_config('app.definer', 'webhook', true);
  IF p_action IN ('closed','reopened') AND EXISTS (
       SELECT 1 FROM public.webhook_deliveries d
        WHERE d.connection_id = p_connection AND d.delivery_id = p_delivery
          AND d.event = 'pull_request' AND d.summary->>'action' = p_action
          AND d.summary->>'prNumber' = p_pr_number::text
          AND lower(d.summary->>'repository') = lower(p_repo_full_name)) THEN
    INSERT INTO public.pull_request_webhook_events
      (tenant_id, company_id, pull_request_id, connection_id, repository_id, delivery_id, number,
       action, reported_merged, sender_login, reported_at)
    SELECT pr.tenant_id, pr.company_id, pr.id, c.id, r.id, p_delivery, pr.number, p_action,
           CASE WHEN p_action = 'closed' THEN p_merged END, p_sender, p_reported_at
      FROM public.pull_requests pr
      JOIN public.repositories r ON r.id = pr.repository_id AND r.tenant_id = pr.tenant_id
      JOIN public.connections c ON c.id = r.connection_id AND c.tenant_id = r.tenant_id
     WHERE c.id = p_connection AND c.status = 'active' AND c.company_id = pr.company_id
       AND lower(r.owner_name || '/' || r.repo_name) = lower(p_repo_full_name)
       AND (r.provider_repo_id IS NULL OR p_repo_id IS NULL OR r.provider_repo_id = p_repo_id)
       AND pr.number = p_pr_number
    ON CONFLICT (tenant_id, connection_id, delivery_id, pull_request_id) DO NOTHING;
    GET DIAGNOSTICS v_count = ROW_COUNT;
  END IF;
  PERFORM set_config('app.definer', '', true);
  RETURN v_count;
END $$;
REVOKE ALL ON FUNCTION auth.record_pull_request_event(uuid, text, text, text, integer, text, boolean, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.record_pull_request_event(uuid, text, text, text, integer, text, boolean, text, timestamptz) TO app_runtime;
`.execute(db);
}
