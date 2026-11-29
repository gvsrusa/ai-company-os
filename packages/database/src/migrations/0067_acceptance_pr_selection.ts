import { sql, type Kysely } from 'kysely';

/**
 * Acceptance bound to the pull request observation the reviewer saw (ADR-0080).
 *
 * - `task_acceptance_receipts.pr_selection` says how the receipt's pull request was chosen:
 *   `reviewed` — the reviewer named it, with the head and CI observation on their screen, and the
 *   acceptance checked both were still current; `none_reviewed` — the reviewer stated that they
 *   reviewed no pull request (the receipt then has none); `not_stated` — no statement (an older
 *   client, or the capability-delivery workflow): the pull request is the latest one, as before.
 *   NULL only on receipts written before this migration; the insert trigger now requires it.
 * - `pr_observation_sha256`: the digest of the pull request's head and CI read as frozen (the
 *   same digest the API shows on the pull request), whenever the receipt has a pull request.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- Validating the new checks reads the table as the owner, which FORCE RLS would hide; relaxed
-- for the owner inside this migration's transaction only (as in 0064).
ALTER TABLE task_acceptance_receipts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE task_acceptance_receipts
  ADD COLUMN pr_selection text CHECK (pr_selection IN ('reviewed','none_reviewed','not_stated')),
  ADD COLUMN pr_observation_sha256 text CHECK (pr_observation_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  ADD CONSTRAINT task_acceptance_receipts_pr_selection_shape CHECK (
    (pr_observation_sha256 IS NULL OR pull_request_id IS NOT NULL)
    AND (pr_selection IS DISTINCT FROM 'reviewed'
         OR (pull_request_id IS NOT NULL AND pr_observation_sha256 IS NOT NULL AND source = 'review'))
    AND (pr_selection IS DISTINCT FROM 'none_reviewed'
         OR (pull_request_id IS NULL AND source = 'review')));
ALTER TABLE task_acceptance_receipts FORCE ROW LEVEL SECURITY;

-- A receipt belongs to an acceptance by the same person, recorded in the same transaction, and
-- (from 0067) says how its pull request was chosen.
CREATE OR REPLACE FUNCTION task_acceptance_receipt_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM task_transitions t
                  WHERE t.tenant_id = NEW.tenant_id AND t.id = NEW.transition_id
                    AND t.task_id = NEW.task_id AND t.from_state = 'in_review'
                    AND t.to_state = 'accepted' AND t.actor_type = 'human'
                    AND t.actor_id = NEW.reviewer_id
                    AND t.reviewed_run_id IS NOT DISTINCT FROM NEW.reviewed_run_id
                    -- now() is the transaction's start: only a transition of this transaction.
                    AND t.created_at = now()) THEN
    RAISE EXCEPTION 'a receipt records an acceptance made by its reviewer in this transaction'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.pr_selection IS NULL THEN
    RAISE EXCEPTION 'a receipt states how its pull request was chosen'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
`.execute(db);
}
