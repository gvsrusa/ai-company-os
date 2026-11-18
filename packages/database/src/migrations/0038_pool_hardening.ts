import { sql, type Kysely } from 'kysely';

/**
 * Private pool hardening (RUN-012; ADR-0046 amendment).
 *
 * - auth.worker_pool_lease records the pool as seen at most once per 5 seconds (or when its
 *   version changes): a 20-second long-poll polls the database every 500 ms and no longer writes
 *   the pool row on every poll. The lease endpoint still records the pool as seen once per
 *   request (auth.worker_pool_heartbeat) before it polls.
 * - The run-bound worker (aicos_worker) no longer holds UPDATE on pool_jobs.lease_id and
 *   pool_jobs.retryable: only the pool-token definers set a lease or a pool's retry verdict, so
 *   the platform worker cannot forge either.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE OR REPLACE FUNCTION auth.worker_pool_lease(p_token_sha256 text, p_version text)
  RETURNS TABLE (pool_id uuid, job_id uuid, lease_id uuid, kind text, input jsonb, attempt integer,
                 lease_expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_pool uuid;
  v_tenant uuid;
BEGIN
  IF p_token_sha256 !~ '^sha256:[0-9a-f]{64}$' OR length(p_version) NOT BETWEEN 1 AND 100 THEN
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'pool-jobs', true);
  SELECT p.id, p.tenant_id INTO v_pool, v_tenant FROM public.worker_pools p
   WHERE p.token_sha256 = p_token_sha256 AND p.status = 'active';
  IF v_pool IS NULL THEN
    PERFORM set_config('app.definer', '', true);
    RETURN;
  END IF;
  -- Seen, at most once per 5 seconds: a long-poll (a database poll every 500 ms) does not
  -- rewrite the pool row on every poll. A changed version is recorded at once.
  PERFORM set_config('app.definer', 'pool-heartbeat', true);
  UPDATE public.worker_pools p SET last_seen_at = now(), last_version = p_version
   WHERE p.id = v_pool AND p.status = 'active'
     AND (p.last_seen_at IS NULL OR p.last_seen_at < now() - interval '5 seconds'
          OR p.last_version IS DISTINCT FROM p_version);
  PERFORM set_config('app.definer', 'pool-jobs', true);
  UPDATE public.pool_jobs j
     SET status = 'expired', lease_expires_at = NULL, finished_at = now(),
         error_type = 'PoolJobExpired',
         error_message = 'the private worker pool leased the job 3 times without returning a result'
   WHERE j.tenant_id = v_tenant AND j.pool_id = v_pool AND j.status = 'leased'
     AND j.lease_expires_at <= now() AND j.attempts >= 3;
  RETURN QUERY
    UPDATE public.pool_jobs j
       SET status = 'leased', attempts = j.attempts + 1, lease_id = gen_random_uuid(),
           lease_expires_at = now() + interval '60 seconds', leased_at = now()
     WHERE j.id = (SELECT c.id FROM public.pool_jobs c
                    WHERE c.tenant_id = v_tenant AND c.pool_id = v_pool
                      AND (c.status = 'queued'
                           OR (c.status = 'leased' AND c.lease_expires_at <= now() AND c.attempts < 3))
                    ORDER BY c.created_at, c.id
                    LIMIT 1
                    FOR UPDATE SKIP LOCKED)
    RETURNING v_pool, j.id, j.lease_id, j.kind, j.input, j.attempts, j.lease_expires_at;
  IF NOT FOUND THEN
    RETURN QUERY SELECT v_pool, NULL::uuid, NULL::uuid, NULL::text, NULL::jsonb, NULL::integer,
                        NULL::timestamptz;
  END IF;
  PERFORM set_config('app.definer', '', true);
END $$;

REVOKE UPDATE (lease_id, retryable) ON pool_jobs FROM aicos_worker;
`.execute(db);
}
