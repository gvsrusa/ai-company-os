import { sql, type Kysely } from 'kysely';

/**
 * Private outbound-only worker pools (PRD RUN-012). ADR-0035.
 *
 * - worker_pools: company-scoped pools. Each has a generated Temporal task queue
 *   (`pool-<uuid>`) and a pool token stored only as its SHA-256 digest. Revocation is terminal.
 *   Members never read the digest (column grants).
 * - agents.worker_pool_id / agent_runs.worker_pool_id: an agent may run its model, workspace and
 *   sandbox activities on one pool of its company; the run records the pool it was queued for.
 * - auth.worker_pool_heartbeat: the only way to find a pool by its token. A flag-gated definer
 *   function (ADR-0025) that matches the digest of an active pool, records last_seen_at and the
 *   reported version, and returns the pool's id, tenant and task queue.
 * - The run-bound worker reads its own run's pool (status, queue, last seen) and nothing else.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE TABLE worker_pools (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  task_queue text NOT NULL UNIQUE CHECK (task_queue ~ '^pool-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  token_sha256 text NOT NULL UNIQUE CHECK (token_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  last_seen_at timestamptz,
  last_version text CHECK (length(last_version) BETWEEN 1 AND 100),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by uuid,
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  CHECK ((status = 'revoked') = (revoked_at IS NOT NULL AND revoked_by IS NOT NULL))
);
-- Revocation is terminal, and a pool keeps its company, queue and token digest.
CREATE FUNCTION worker_pool_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.tenant_id, NEW.company_id, NEW.task_queue, NEW.token_sha256, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM (OLD.tenant_id, OLD.company_id, OLD.task_queue, OLD.token_sha256, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'a worker pool keeps its company, queue and token' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'revoked' AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'a revoked worker pool cannot change' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER worker_pools_guard BEFORE UPDATE ON worker_pools FOR EACH ROW EXECUTE FUNCTION worker_pool_guard();
CREATE TRIGGER worker_pools_no_delete BEFORE DELETE ON worker_pools FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- Validating the new foreign keys reads the referencing tables as the owner, which FORCE RLS
-- would hide; relaxed for the owner inside this migration's transaction only (as in 0015).
ALTER TABLE agents NO FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs NO FORCE ROW LEVEL SECURITY;
ALTER TABLE agents ADD COLUMN worker_pool_id uuid,
  ADD CONSTRAINT agents_worker_pool_fk FOREIGN KEY (tenant_id, company_id, worker_pool_id)
    REFERENCES worker_pools (tenant_id, company_id, id);
GRANT UPDATE (worker_pool_id) ON agents TO app_runtime;
ALTER TABLE agent_runs ADD COLUMN worker_pool_id uuid,
  ADD CONSTRAINT agent_runs_worker_pool_fk FOREIGN KEY (tenant_id, company_id, worker_pool_id)
    REFERENCES worker_pools (tenant_id, company_id, id);
ALTER TABLE agents FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs FORCE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------ RLS: members
ALTER TABLE worker_pools ENABLE ROW LEVEL SECURITY;
ALTER TABLE worker_pools FORCE ROW LEVEL SECURITY;
CREATE POLICY worker_pools_runtime ON worker_pools FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
REVOKE ALL ON worker_pools FROM PUBLIC, app_runtime, aicos_worker;
-- The token digest is written once and never read back by the API role.
GRANT SELECT (id, tenant_id, company_id, name, task_queue, status, last_seen_at, last_version,
              created_by, created_at, revoked_at, revoked_by) ON worker_pools TO app_runtime;
GRANT INSERT (tenant_id, company_id, name, task_queue, token_sha256, created_by) ON worker_pools TO app_runtime;
GRANT UPDATE (status, revoked_at, revoked_by) ON worker_pools TO app_runtime;

-- ------------------------------------------------------------------ RLS: worker (its run's pool)
CREATE POLICY worker_pools_worker ON worker_pools FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND id = (SELECT r.worker_pool_id FROM agent_runs r WHERE r.id = auth.current_run_id()));
GRANT SELECT (id, tenant_id, company_id, task_queue, status, last_seen_at) ON worker_pools TO aicos_worker;

-- ------------------------------------------------------------------ heartbeat (pool token)
CREATE POLICY worker_pools_heartbeat_read ON worker_pools FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'pool-heartbeat');
CREATE POLICY worker_pools_heartbeat ON worker_pools FOR UPDATE TO aicos_owner
  USING (current_setting('app.definer', true) = 'pool-heartbeat' AND status = 'active')
  WITH CHECK (current_setting('app.definer', true) = 'pool-heartbeat' AND status = 'active');
CREATE FUNCTION auth.worker_pool_heartbeat(p_token_sha256 text, p_version text)
  RETURNS TABLE (pool_id uuid, tenant_id uuid, company_id uuid, task_queue text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_token_sha256 !~ '^sha256:[0-9a-f]{64}$' OR length(p_version) NOT BETWEEN 1 AND 100 THEN
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'pool-heartbeat', true);
  RETURN QUERY
    UPDATE public.worker_pools p SET last_seen_at = now(), last_version = p_version
    WHERE p.token_sha256 = p_token_sha256 AND p.status = 'active'
    RETURNING p.id, p.tenant_id, p.company_id, p.task_queue;
  PERFORM set_config('app.definer', '', true);
END $$;
REVOKE ALL ON FUNCTION auth.worker_pool_heartbeat(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.worker_pool_heartbeat(text, text) TO app_runtime;
`.execute(db);
}
