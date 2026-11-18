import { sql, type Kysely } from 'kysely';

/**
 * Recurring signals (OPS-004; ADR-0041 amendment).
 *
 * A closed signal stays closed. When its external alert reappears open (the same origin, sender
 * scope and external id, received after the prior one was closed), the delivery is recorded as a
 * NEW signal whose `previous_signal_id` names the prior one; it is never silently reopened.
 *
 * - previous_signal_id: composite FK within the company, set at insert and immutable. A signal has
 *   at most one recurrence (UNIQUE), so concurrent deliveries of a reappearing alert record it
 *   once; the dedupe indexes now cover first occurrences only.
 * - signal_recurrence_guard: the prior signal is closed, has the same origin, source/repository,
 *   company, kind and external id, and was closed before this one was received.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE signals NO FORCE ROW LEVEL SECURITY;
ALTER TABLE signals ADD COLUMN previous_signal_id uuid;
ALTER TABLE signals ADD CONSTRAINT signals_previous_fk
  FOREIGN KEY (tenant_id, company_id, previous_signal_id) REFERENCES signals (tenant_id, company_id, id);
ALTER TABLE signals ADD CONSTRAINT signals_previous_needs_external_id
  CHECK (previous_signal_id IS NULL OR external_id IS NOT NULL);
ALTER TABLE signals FORCE ROW LEVEL SECURITY;
CREATE UNIQUE INDEX signals_one_recurrence ON signals (tenant_id, previous_signal_id)
  WHERE previous_signal_id IS NOT NULL;

DROP INDEX signals_source_dedupe;
DROP INDEX signals_repository_dedupe;
DROP INDEX signals_api_dedupe;
CREATE UNIQUE INDEX signals_source_dedupe ON signals (tenant_id, source_id, external_id)
  WHERE origin = 'webhook' AND previous_signal_id IS NULL;
CREATE UNIQUE INDEX signals_repository_dedupe ON signals (tenant_id, repository_id, external_id)
  WHERE origin = 'github_dependabot' AND previous_signal_id IS NULL;
CREATE UNIQUE INDEX signals_api_dedupe ON signals (tenant_id, company_id, external_id)
  WHERE origin = 'api' AND external_id IS NOT NULL AND previous_signal_id IS NULL;
CREATE INDEX signals_external_idx ON signals (tenant_id, external_id, received_at DESC)
  WHERE external_id IS NOT NULL;

CREATE FUNCTION signal_recurrence_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.previous_signal_id IS NULL THEN RETURN NEW; END IF;
  IF NOT EXISTS (
      SELECT 1 FROM signals p
       WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id AND p.id = NEW.previous_signal_id
         AND p.status = 'closed' AND p.closed_at <= NEW.received_at
         AND p.origin = NEW.origin AND p.kind = NEW.kind AND p.external_id = NEW.external_id
         AND p.source_id IS NOT DISTINCT FROM NEW.source_id
         AND p.repository_id IS NOT DISTINCT FROM NEW.repository_id) THEN
    RAISE EXCEPTION 'a recurrence names a closed signal of the same alert, closed before it was received'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER signals_recurrence_guard BEFORE INSERT ON signals
  FOR EACH ROW EXECUTE FUNCTION signal_recurrence_guard();

-- The signal guard also keeps previous_signal_id (set once, at insert).
CREATE OR REPLACE FUNCTION signal_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.kind, NEW.origin, NEW.source_id, NEW.repository_id,
      NEW.external_id, NEW.severity, NEW.title, NEW.details, NEW.url, NEW.received_at, NEW.reported_by,
      NEW.created_at, NEW.previous_signal_id)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.kind, OLD.origin, OLD.source_id,
      OLD.repository_id, OLD.external_id, OLD.severity, OLD.title, OLD.details, OLD.url, OLD.received_at,
      OLD.reported_by, OLD.created_at, OLD.previous_signal_id) THEN
    RAISE EXCEPTION 'a signal keeps what was reported' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'closed' THEN
    RAISE EXCEPTION 'a closed signal cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.application_id IS DISTINCT FROM OLD.application_id AND OLD.application_id IS NOT NULL THEN
    RAISE EXCEPTION 'a signal''s application is set once' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.task_id IS DISTINCT FROM OLD.task_id AND OLD.task_id IS NOT NULL THEN
    RAISE EXCEPTION 'a signal''s remediation task is set once' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'closed' THEN
    IF NEW.closed_by IS DISTINCT FROM auth.current_user_id() THEN
      RAISE EXCEPTION 'the person closing a signal is the person in context' USING ERRCODE = 'check_violation';
    END IF;
    -- A change record named at closing is a verified remediation of this signal with evidence;
    -- an incident closes only with one (OPS-005).
    IF NEW.closing_change_record_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM change_records r WHERE r.id = NEW.closing_change_record_id
           AND r.tenant_id = NEW.tenant_id AND r.signal_id = NEW.id AND r.status = 'verified'
           AND r.task_id = NEW.task_id
           AND EXISTS (SELECT 1 FROM evidence_records e WHERE e.tenant_id = r.tenant_id
                         AND e.subject_type = 'change_record' AND e.subject_id = r.id)) THEN
      RAISE EXCEPTION 'the closing change record is not a verified remediation of this signal'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.kind = 'incident' AND NEW.closing_change_record_id IS NULL THEN
      RAISE EXCEPTION 'an incident closes only with a verified change record' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.closing_change_record_id IS NOT NULL THEN
    RAISE EXCEPTION 'a closing change record is named only when closing' USING ERRCODE = 'check_violation';
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
`.execute(db);
}
