import { sql, type Kysely } from 'kysely';

/**
 * ADR-0131.
 *
 * - `task_acceptance_receipts.task_description`: an acceptance receipt freezes the task
 *   description the reviewer accepted, as it read in the acceptance transaction (the reviewed
 *   version; `''` when the task had none). NULL only on receipts written before this migration,
 *   which never captured it: nothing is backfilled from the live task, so a rebuilt summary of
 *   such an acceptance keeps saying it is omitted.
 * - At insert (trigger), a receipt must carry the description and it must be exactly the task's
 *   description in that transaction (the task row the acceptance moved; an acceptance never
 *   edits the description). The receipt stays immutable (0064).
 * - An index for reading follow-up creations (task_follow_ups, 0113) by company and time, as the
 *   company "Changes since" feed does.
 *
 * Existing rows are unchanged (the new column is NULL on them); the CHECK is validated as the
 * owner with row security relaxed for this migration's transaction only (as in 0064/0067).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE task_acceptance_receipts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE task_acceptance_receipts
  ADD COLUMN task_description text CHECK (length(task_description) <= 10000);
ALTER TABLE task_acceptance_receipts FORCE ROW LEVEL SECURITY;

CREATE FUNCTION task_acceptance_receipt_description_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.task_description IS NULL OR NEW.task_description IS DISTINCT FROM (
       SELECT t.description FROM tasks t
        WHERE t.tenant_id = NEW.tenant_id AND t.company_id = NEW.company_id AND t.id = NEW.task_id) THEN
    RAISE EXCEPTION 'a receipt records the task description as the acceptance saw it'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
-- Fires after task_acceptance_receipts_check (triggers run in name order).
CREATE TRIGGER task_acceptance_receipts_description BEFORE INSERT ON task_acceptance_receipts
  FOR EACH ROW EXECUTE FUNCTION task_acceptance_receipt_description_check();

-- The company "Changes since" feed reads follow-up creations by company and time (ADR-0131).
CREATE INDEX task_follow_ups_company_time ON task_follow_ups (tenant_id, company_id, created_at, id);
`.execute(db);
}
