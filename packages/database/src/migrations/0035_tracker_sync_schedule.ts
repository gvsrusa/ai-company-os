import { sql, type Kysely } from 'kysely';

/**
 * Scheduled tracker sync (WORK-003, INT-006; ADR-0042 amendment, ADR-0037 pattern).
 *
 * - tracker_links gains the scheduler's lease (sync_claim_token, sync_claimed_until). The lease is
 *   bookkeeping: changing only it is not a new version, so it never invalidates a person's ETag.
 * - auth.claim_tracker_syncs is the only cross-tenant read: it leases flagged links
 *   (`needs_sync`, no conflict waiting for a person, not leased) with FOR UPDATE SKIP LOCKED and
 *   returns ids; each sync then runs as the tenant's service principal under RLS, re-checking
 *   the claim token. A lease left in place after a failure is the retry back-off.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE tracker_links NO FORCE ROW LEVEL SECURITY;
ALTER TABLE tracker_links
  ADD COLUMN sync_claim_token uuid,
  ADD COLUMN sync_claimed_until timestamptz,
  ADD CONSTRAINT tracker_links_sync_claim_pair CHECK ((sync_claim_token IS NULL) = (sync_claimed_until IS NULL));
ALTER TABLE tracker_links FORCE ROW LEVEL SECURITY;
CREATE INDEX tracker_links_sync_due_idx ON tracker_links (sync_claimed_until) WHERE needs_sync;

CREATE OR REPLACE FUNCTION tracker_link_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.task_id, NEW.provider, NEW.repository_id,
      NEW.issue_number, NEW.issue_url, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.task_id, OLD.provider,
      OLD.repository_id, OLD.issue_number, OLD.issue_url, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'a tracker link keeps its task and issue' USING ERRCODE = 'check_violation';
  END IF;
  -- Once issue text entered the task, the task's text stays marked as untrusted.
  IF OLD.tracker_text_at IS NOT NULL AND NEW.tracker_text_at IS DISTINCT FROM OLD.tracker_text_at THEN
    RAISE EXCEPTION 'issue text stays marked once copied into the task' USING ERRCODE = 'check_violation';
  END IF;
  -- The scheduler's lease alone is bookkeeping, not a new version.
  IF (NEW.conflict_policy, NEW.needs_sync, NEW.last_synced_at, NEW.external_updated_at,
      NEW.local_version_synced, NEW.last_sync_status, NEW.last_sync_error, NEW.tracker_text_at)
     IS NOT DISTINCT FROM (OLD.conflict_policy, OLD.needs_sync, OLD.last_synced_at, OLD.external_updated_at,
      OLD.local_version_synced, OLD.last_sync_status, OLD.last_sync_error, OLD.tracker_text_at) THEN
    NEW.version := OLD.version;
    NEW.updated_at := OLD.updated_at;
    RETURN NEW;
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END $$;

GRANT UPDATE (sync_claim_token, sync_claimed_until) ON tracker_links TO app_runtime;

-- ------------------------------------------------------------------ cross-tenant claim
CREATE POLICY tracker_links_sync_claim_read ON tracker_links FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'tracker-sync-claim');
CREATE POLICY tracker_links_sync_claim ON tracker_links FOR UPDATE TO aicos_owner
  USING (current_setting('app.definer', true) = 'tracker-sync-claim' AND needs_sync)
  WITH CHECK (current_setting('app.definer', true) = 'tracker-sync-claim' AND needs_sync);
CREATE FUNCTION auth.claim_tracker_syncs(p_limit integer, p_lease_seconds integer)
  RETURNS TABLE (tenant_id uuid, company_id uuid, link_id uuid, claim_token uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_token uuid := gen_random_uuid();
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 OR p_lease_seconds IS NULL
     OR p_lease_seconds NOT BETWEEN 60 AND 3600 THEN
    RAISE EXCEPTION 'claim between 1 and 50 links for 60 to 3600 seconds' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM set_config('app.definer', 'tracker-sync-claim', true);
  RETURN QUERY
    WITH due AS (
      SELECT l.id FROM public.tracker_links l
       WHERE l.needs_sync AND l.last_sync_status IS DISTINCT FROM 'conflict'
         AND (l.sync_claimed_until IS NULL OR l.sync_claimed_until < now())
       ORDER BY l.updated_at
       LIMIT p_limit
       FOR UPDATE SKIP LOCKED
    )
    UPDATE public.tracker_links l
       SET sync_claim_token = v_token, sync_claimed_until = now() + make_interval(secs => p_lease_seconds)
      FROM due WHERE l.id = due.id
    RETURNING l.tenant_id, l.company_id, l.id, v_token;
  PERFORM set_config('app.definer', '', true);
END $$;
REVOKE ALL ON FUNCTION auth.claim_tracker_syncs(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.claim_tracker_syncs(integer, integer) TO app_runtime;
`.execute(db);
}
