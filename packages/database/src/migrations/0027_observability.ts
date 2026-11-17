import { sql, type Kysely } from 'kysely';

/**
 * Operational observability (NFR-008, NFR-011; ADR-0043).
 *
 * - `agent_runs.correlation_id`: the X-Request-Id of the request that queued the run. The worker
 *   records it on everything the run does (audit events, outbox events, run events), so one id
 *   follows a request through its task, run and the approvals the run asks for. Null on runs
 *   queued before this migration (never invented).
 * - `approval_requests.correlation_id`: the request that asked for the action. For a run's
 *   request the database copies the run's id (the inserting role cannot choose another); for a
 *   person's request it is the API request's id.
 * - `auth.component_heartbeats`: last successful pass of the platform loops (outbox relay,
 *   reconciliation scheduler). Platform data only (no tenant data), reachable only through two
 *   definer functions: `auth.record_heartbeat` and `auth.operational_metrics`, which also reports
 *   the outbox backlog as aggregate numbers (count, oldest unpublished event time) across tenants.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE agent_runs ADD COLUMN correlation_id uuid;
ALTER TABLE approval_requests ADD COLUMN correlation_id uuid;

CREATE FUNCTION approval_request_correlation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.run_id IS NOT NULL THEN
    NEW.correlation_id := (SELECT r.correlation_id FROM agent_runs r
                            WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.run_id);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER approval_requests_correlation BEFORE INSERT ON approval_requests
  FOR EACH ROW EXECUTE FUNCTION approval_request_correlation();
REVOKE ALL ON FUNCTION approval_request_correlation() FROM PUBLIC;

-- ------------------------------------------------------------------ platform loop heartbeats
CREATE TABLE auth.component_heartbeats (
  component text PRIMARY KEY CHECK (component IN ('outbox_relay', 'reconciliation_scheduler')),
  last_success_at timestamptz NOT NULL
);
REVOKE ALL ON auth.component_heartbeats FROM PUBLIC, app_runtime, aicos_worker;

CREATE FUNCTION auth.record_heartbeat(p_component text) RETURNS void
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  INSERT INTO auth.component_heartbeats (component, last_success_at) VALUES (p_component, now())
  ON CONFLICT (component) DO UPDATE SET last_success_at = excluded.last_success_at;
$$;

-- Aggregate backlog only: no ids, tenants or payloads leave the function.
CREATE POLICY outbox_events_metrics_read ON outbox_events FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'ops-metrics');
CREATE FUNCTION auth.operational_metrics()
  RETURNS TABLE (outbox_unpublished bigint, outbox_oldest_unpublished_at timestamptz,
                 relay_last_success_at timestamptz, scheduler_last_success_at timestamptz,
                 observed_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM set_config('app.definer', 'ops-metrics', true);
  RETURN QUERY
    SELECT (SELECT count(*) FROM public.outbox_events o WHERE o.published_at IS NULL),
           (SELECT min(o.created_at) FROM public.outbox_events o WHERE o.published_at IS NULL),
           (SELECT h.last_success_at FROM auth.component_heartbeats h WHERE h.component = 'outbox_relay'),
           (SELECT h.last_success_at FROM auth.component_heartbeats h WHERE h.component = 'reconciliation_scheduler'),
           now();
  PERFORM set_config('app.definer', '', true);
END $$;

REVOKE ALL ON FUNCTION auth.record_heartbeat(text), auth.operational_metrics() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.record_heartbeat(text), auth.operational_metrics() TO app_runtime;
`.execute(db);
}
