import { sql, type Kysely } from 'kysely';

/**
 * Task 5 review fixes (ADR-0041 and ADR-0042 amendments).
 *
 * - signals.closed_upstream: a Dependabot signal closed by a complete upstream read (its alert is
 *   no longer open on GitHub). Only such a signal can recur from Dependabot: a signal a person
 *   closed while the alert stayed open upstream is not "reappearing", so the next read is a
 *   duplicate of it. Existing upstream closes are backfilled from their recorded resolution.
 * - signal_recurrence_guard also requires closed_upstream for Dependabot priors.
 * - tracker_links.sync_failures: consecutive failed scheduled syncs, for a growing back-off.
 *   Like the lease it is bookkeeping. tracker_link_guard again bumps the version on every update
 *   (a no-op PATCH included) except one that changes only the scheduler's bookkeeping.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE signals NO FORCE ROW LEVEL SECURITY;
ALTER TABLE signals ADD COLUMN closed_upstream boolean NOT NULL DEFAULT false;
ALTER TABLE signals ADD CONSTRAINT signals_closed_upstream_scope
  CHECK (NOT closed_upstream OR (status = 'closed' AND origin = 'github_dependabot'));
-- Backfill: closed signals cannot change (signal_guard), so the guard is off for this statement.
ALTER TABLE signals DISABLE TRIGGER signals_guard;
UPDATE signals SET closed_upstream = true
 WHERE origin = 'github_dependabot' AND status = 'closed'
   AND resolution = 'No longer open on GitHub (fixed or dismissed upstream).';
ALTER TABLE signals ENABLE TRIGGER signals_guard;
ALTER TABLE signals FORCE ROW LEVEL SECURITY;
GRANT UPDATE (closed_upstream) ON signals TO app_runtime;

CREATE OR REPLACE FUNCTION signal_recurrence_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.previous_signal_id IS NULL THEN RETURN NEW; END IF;
  IF NOT EXISTS (
      SELECT 1 FROM signals p
       WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id AND p.id = NEW.previous_signal_id
         AND p.status = 'closed' AND p.closed_at <= NEW.received_at
         AND p.origin = NEW.origin AND p.kind = NEW.kind AND p.external_id = NEW.external_id
         AND p.source_id IS NOT DISTINCT FROM NEW.source_id
         AND p.repository_id IS NOT DISTINCT FROM NEW.repository_id
         AND (p.origin <> 'github_dependabot' OR p.closed_upstream)) THEN
    RAISE EXCEPTION 'a recurrence names a closed signal of the same alert, closed before it was received'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

ALTER TABLE tracker_links NO FORCE ROW LEVEL SECURITY;
ALTER TABLE tracker_links ADD COLUMN sync_failures integer NOT NULL DEFAULT 0 CHECK (sync_failures >= 0);
ALTER TABLE tracker_links FORCE ROW LEVEL SECURITY;
GRANT UPDATE (sync_failures) ON tracker_links TO app_runtime;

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
  -- Only the scheduler's bookkeeping changed (lease, failure count): not a new version.
  IF (NEW.sync_claim_token, NEW.sync_claimed_until, NEW.sync_failures)
       IS DISTINCT FROM (OLD.sync_claim_token, OLD.sync_claimed_until, OLD.sync_failures)
     AND (NEW.conflict_policy, NEW.needs_sync, NEW.last_synced_at, NEW.external_updated_at,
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
`.execute(db);
}
