import { sql, type Kysely } from 'kysely';

/**
 * When a run's outcome first became unknown (ADR-0104).
 *
 * `run_outcome_checks.unknown_since` is the database's: a trigger sets it when a check enters
 * `unknown` (on insert or from another state) to the observation's `last_checked_at` (or now),
 * keeps it while rechecks stay `unknown`, keeps it when an owner closes the run (`abandoned`),
 * and clears it once the outcome is anything else (a healthy observation, a recovery, a run that
 * ended by itself). Nobody writes it directly: whatever a writer sets is replaced. It is not part
 * of the observation revision (ADR-0097), so the owner's closure confirmation is unaffected.
 *
 * Existing rows: unknown checks recorded before this migration keep `unknown_since` NULL (when
 * they first became unknown was never recorded, and is not guessed); every other row is NULL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE run_outcome_checks ADD COLUMN unknown_since timestamptz;

CREATE FUNCTION run_outcome_check_unknown_since() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state = 'unknown' THEN
    IF TG_OP = 'INSERT' OR OLD.state <> 'unknown' THEN
      NEW.unknown_since := coalesce(NEW.last_checked_at, now());
    ELSE
      NEW.unknown_since := OLD.unknown_since;
    END IF;
  ELSIF NEW.state = 'abandoned' AND TG_OP = 'UPDATE' THEN
    NEW.unknown_since := OLD.unknown_since;
  ELSE
    NEW.unknown_since := NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER run_outcome_checks_unknown_since BEFORE INSERT OR UPDATE ON run_outcome_checks
  FOR EACH ROW EXECUTE FUNCTION run_outcome_check_unknown_since();
`.execute(db);
}
