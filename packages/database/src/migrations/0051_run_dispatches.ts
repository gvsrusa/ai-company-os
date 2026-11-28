import { sql, type Kysely } from 'kysely';

/**
 * Durable run dispatch (ADR-0065).
 *
 * A run is committed (queued) and then handed to its deterministic workflow `agent-run-<id>`
 * after commit. A crash between the two left the run queued forever and the run intent that
 * started it (ADR-0056/0061) bound and in flight forever.
 *
 * - `run_dispatches`: one row per run, written in the run-creation transaction (pending). The
 *   API's after-commit dispatch settles it; a leased reconciler picks up only stragglers (pending
 *   past `due_at`). `started` and `refused` are final; scope never changes (guard trigger); rows
 *   are never deleted.
 * - `intent_id`: the run intent the run was started on, settled from the confirmed hand-off
 *   (consumed when started, failed when refused), exactly once.
 * - `cause`: what cleared the intent's last blocker, for the intent's settlement audit.
 * - Leases are taken by the definer `auth.claim_pending_run_dispatches` (FOR UPDATE SKIP
 *   LOCKED, ids only); each record is then handled as its tenant's service principal under RLS.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE TABLE run_dispatches (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  task_id uuid NOT NULL,
  run_id uuid NOT NULL,
  workflow_id text NOT NULL,
  intent_id uuid,
  cause jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(cause) = 'object' AND octet_length(cause::text) <= 2000),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','started','refused')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error text CHECK (length(last_error) <= 2000),
  -- The after-commit dispatch has until then; afterwards the reconciler may take it over.
  due_at timestamptz NOT NULL DEFAULT now() + interval '30 seconds',
  claim_token uuid,
  claimed_until timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  PRIMARY KEY (tenant_id, run_id),
  UNIQUE (run_id),
  FOREIGN KEY (tenant_id, company_id, task_id, run_id)
    REFERENCES agent_runs (tenant_id, company_id, task_id, id),
  FOREIGN KEY (tenant_id, company_id, intent_id) REFERENCES task_run_intents (tenant_id, company_id, id),
  CHECK (workflow_id = 'agent-run-' || run_id::text),
  CHECK ((state = 'pending') = (settled_at IS NULL))
);
CREATE UNIQUE INDEX run_dispatches_one_per_intent ON run_dispatches (tenant_id, intent_id)
  WHERE intent_id IS NOT NULL;
CREATE INDEX run_dispatches_pending_idx ON run_dispatches (due_at) WHERE state = 'pending';

CREATE FUNCTION run_dispatch_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.tenant_id, NEW.company_id, NEW.task_id, NEW.run_id, NEW.workflow_id, NEW.intent_id, NEW.cause,
      NEW.created_by, NEW.created_at)
     IS DISTINCT FROM (OLD.tenant_id, OLD.company_id, OLD.task_id, OLD.run_id, OLD.workflow_id,
      OLD.intent_id, OLD.cause, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'a run dispatch keeps its scope' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state <> 'pending' THEN
    RAISE EXCEPTION 'a % run dispatch is final', OLD.state USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER run_dispatches_guard BEFORE UPDATE ON run_dispatches
  FOR EACH ROW EXECUTE FUNCTION run_dispatch_guard();
CREATE TRIGGER run_dispatches_no_delete BEFORE DELETE ON run_dispatches
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE run_dispatches ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_dispatches FORCE ROW LEVEL SECURITY;
CREATE POLICY run_dispatches_read ON run_dispatches FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
-- Written with the run, by the person (or clearance) whose transaction created it.
CREATE POLICY run_dispatches_insert ON run_dispatches FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id() AND state = 'pending');
-- Settled by whoever dispatched after commit, or by the tenant's service principal (reconciler).
CREATE POLICY run_dispatches_update ON run_dispatches FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()) AND state = 'pending')
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
REVOKE ALL ON run_dispatches FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT ON run_dispatches TO app_runtime;
GRANT UPDATE (state, attempts, last_error, due_at, settled_at) ON run_dispatches TO app_runtime;

-- Cross-tenant lease of overdue dispatches (same pattern as stranded plan drafts, 0048).
CREATE POLICY run_dispatches_claim_read ON run_dispatches FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'run-dispatch-claim');
CREATE POLICY run_dispatches_claim ON run_dispatches FOR UPDATE TO aicos_owner
  USING (current_setting('app.definer', true) = 'run-dispatch-claim' AND state = 'pending')
  WITH CHECK (current_setting('app.definer', true) = 'run-dispatch-claim' AND state = 'pending');

CREATE FUNCTION auth.claim_pending_run_dispatches(p_limit integer, p_lease_seconds integer)
  RETURNS TABLE (tenant_id uuid, run_id uuid, claim_token uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_token uuid := gen_random_uuid();
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR p_lease_seconds IS NULL
     OR p_lease_seconds NOT BETWEEN 10 AND 3600 THEN
    RAISE EXCEPTION 'claim between 1 and 100 dispatches for 10 to 3600 seconds' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM set_config('app.definer', 'run-dispatch-claim', true);
  RETURN QUERY
    WITH due AS (
      SELECT d.tenant_id, d.run_id FROM public.run_dispatches d
       WHERE d.state = 'pending' AND d.due_at < now()
         AND (d.claimed_until IS NULL OR d.claimed_until < now())
       ORDER BY d.due_at
       LIMIT p_limit
       FOR UPDATE SKIP LOCKED
    )
    UPDATE public.run_dispatches d
       SET claim_token = v_token,
           claimed_until = now() + make_interval(secs => p_lease_seconds)
      FROM due WHERE d.tenant_id = due.tenant_id AND d.run_id = due.run_id
    RETURNING d.tenant_id, d.run_id, v_token;
  PERFORM set_config('app.definer', '', true);
END $$;
REVOKE ALL ON FUNCTION auth.claim_pending_run_dispatches(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.claim_pending_run_dispatches(integer, integer) TO app_runtime;
`.execute(db);
}
