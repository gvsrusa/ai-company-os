import { sql, type Kysely } from 'kysely';

/**
 * Review handoff push and push retries (ADR-0109).
 *
 * - `tasks.reviewer_assigned_version` / `reviewer_assigned_at`: the task version at which, and
 *   the transaction time when, the current reviewer was named (NULL with no reviewer). The
 *   database's: a trigger sets them whenever `reviewer_user_id` changes (to the new row
 *   version, `OLD.version + 1`, the same value `versioned_row_guard` gives it) and keeps them
 *   otherwise, so an edit that leaves the reviewer alone (a title change, saving the same
 *   reviewer again) never makes a new assignment. Whatever a writer sets is replaced. A task
 *   inserted with a reviewer has version 1. Existing rows keep NULL: when their reviewer was
 *   named was never recorded and is not guessed (no handoff episode exists for them). A
 *   handoff is an assignment made after the task's current entry into review (ADR-0109).
 * - `push_deliveries.attempts` / `not_before`: an explicit transient rejection (429, 503) keeps
 *   the same claimed row pending with its subscription, episode and created_at (the freshness
 *   window); `attempts` counts HTTP attempts made and `not_before` is when the next claim may
 *   take it. The claim function skips rows not yet due. Existing rows: 0 attempts, due now.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE tasks ADD COLUMN reviewer_assigned_version integer
  CHECK (reviewer_assigned_version IS NULL OR reviewer_assigned_version > 0);
ALTER TABLE tasks ADD COLUMN reviewer_assigned_at timestamptz;
ALTER TABLE tasks ADD CONSTRAINT tasks_reviewer_assignment_check CHECK (
  (reviewer_assigned_version IS NULL) = (reviewer_assigned_at IS NULL)
  AND (reviewer_assigned_version IS NULL OR reviewer_user_id IS NOT NULL));

CREATE FUNCTION task_reviewer_assignment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.reviewer_assigned_version := CASE WHEN NEW.reviewer_user_id IS NOT NULL THEN 1 END;
    NEW.reviewer_assigned_at := CASE WHEN NEW.reviewer_user_id IS NOT NULL THEN now() END;
  ELSIF NEW.reviewer_user_id IS DISTINCT FROM OLD.reviewer_user_id THEN
    -- The version this update gives the row (versioned_row_guard: OLD.version + 1).
    NEW.reviewer_assigned_version := CASE WHEN NEW.reviewer_user_id IS NOT NULL
                                          THEN OLD.version + 1 END;
    NEW.reviewer_assigned_at := CASE WHEN NEW.reviewer_user_id IS NOT NULL THEN now() END;
  ELSE
    NEW.reviewer_assigned_version := OLD.reviewer_assigned_version;
    NEW.reviewer_assigned_at := OLD.reviewer_assigned_at;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tasks_reviewer_assignment BEFORE INSERT OR UPDATE ON tasks
  FOR EACH ROW EXECUTE FUNCTION task_reviewer_assignment();

ALTER TABLE push_deliveries ADD COLUMN attempts integer NOT NULL DEFAULT 0
  CHECK (attempts BETWEEN 0 AND 20);
ALTER TABLE push_deliveries ADD COLUMN not_before timestamptz;
GRANT UPDATE (attempts, not_before) ON push_deliveries TO app_runtime;

CREATE OR REPLACE FUNCTION auth.claim_push_deliveries(p_limit integer, p_lease_seconds integer)
  RETURNS TABLE (tenant_id uuid, delivery_id uuid, claim_token uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_token uuid := gen_random_uuid();
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR p_lease_seconds IS NULL
     OR p_lease_seconds NOT BETWEEN 10 AND 600 THEN
    RAISE EXCEPTION 'claim between 1 and 100 deliveries for 10 to 600 seconds' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM set_config('app.definer', 'push-claim', true);
  RETURN QUERY
    WITH due AS (
      SELECT d.id FROM public.push_deliveries d
       WHERE d.status = 'pending'
         AND (d.claimed_until IS NULL OR d.claimed_until < now())
         AND (d.not_before IS NULL OR d.not_before <= now())
       ORDER BY d.created_at
       LIMIT p_limit
       FOR UPDATE SKIP LOCKED
    )
    UPDATE public.push_deliveries d
       SET claim_token = v_token, claimed_until = now() + make_interval(secs => p_lease_seconds)
      FROM due WHERE d.id = due.id
    RETURNING d.tenant_id, d.id, v_token;
  PERFORM set_config('app.definer', '', true);
END $$;
REVOKE ALL ON FUNCTION auth.claim_push_deliveries(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.claim_push_deliveries(integer, integer) TO app_runtime;
`.execute(db);
}
