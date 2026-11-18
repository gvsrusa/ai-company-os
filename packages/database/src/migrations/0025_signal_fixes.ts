import { sql, type Kysely } from 'kysely';

/**
 * Fix round for 0024 (ADR-0041):
 *
 * - security_alert_syncs gains `partial`: a Dependabot read cut short (page cap, a failed later
 *   page, an unfollowable link) records what was read and closes nothing, so a truncated list is
 *   never mistaken for "every other alert was fixed upstream".
 * - A change record links a signal only when it belongs to that signal's remediation task, so an
 *   untriaged signal (no task) cannot be linked; a signal closes only with a change record of its
 *   own task.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- ------------------------------------------------------------------ partial Dependabot reads
DO $do$
DECLARE c text;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
            WHERE conrelid = 'public.security_alert_syncs'::regclass AND contype = 'c'
              AND pg_get_constraintdef(oid) LIKE '%outcome%'
  LOOP
    EXECUTE format('ALTER TABLE security_alert_syncs DROP CONSTRAINT %I', c);
  END LOOP;
END $do$;
ALTER TABLE security_alert_syncs
  ADD CONSTRAINT security_alert_syncs_outcome CHECK (outcome IN ('synced','partial','not_enabled','failed')),
  -- Counts only from what GitHub answered; "not enabled" and failures are never zero alerts.
  ADD CONSTRAINT security_alert_syncs_counts CHECK (
    (outcome IN ('synced','partial')) = (open_alerts IS NOT NULL)
    AND (outcome IN ('synced','partial')) = (recorded IS NOT NULL)
    AND (outcome IN ('synced','partial')) = (closed IS NOT NULL)),
  -- A partial read closes nothing.
  ADD CONSTRAINT security_alert_syncs_partial_closes_nothing CHECK (outcome <> 'partial' OR closed = 0),
  ADD CONSTRAINT security_alert_syncs_detail CHECK (outcome = 'synced' OR detail IS NOT NULL);

-- ------------------------------------------------------------------ change record ↔ signal task
CREATE OR REPLACE FUNCTION change_record_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  pair text;
  v_target jsonb;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN
      RAISE EXCEPTION 'a change record starts as a draft' USING ERRCODE = 'check_violation';
    END IF;
    -- A change record of a signal belongs to that signal's remediation task. An untriaged signal
    -- (no task yet) cannot be linked: it is triaged first.
    IF NEW.signal_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM signals s WHERE s.id = NEW.signal_id AND s.tenant_id = NEW.tenant_id
           AND s.task_id = NEW.task_id) THEN
      RAISE EXCEPTION 'a change record links only the signal whose remediation task it belongs to'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.task_id, NEW.signal_id, NEW.summary, NEW.rollback_plan,
      NEW.risk, NEW.verification_plan, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.task_id, OLD.signal_id, OLD.summary,
      OLD.rollback_plan, OLD.risk, OLD.verification_plan, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'a change record keeps its task, plans and risk' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = OLD.status THEN
    RAISE EXCEPTION 'a change record changes only by a transition' USING ERRCODE = 'check_violation';
  END IF;
  pair := OLD.status || '>' || NEW.status;
  IF pair NOT IN ('draft>approved','approved>implemented','implemented>verified',
                  'implemented>rolled_back','verified>rolled_back') THEN
    RAISE EXCEPTION 'illegal change record transition %', pair USING ERRCODE = 'check_violation';
  END IF;
  -- Each step names the person in context and keeps what earlier steps recorded.
  IF (NEW.approval_request_id, NEW.approved_by, NEW.approved_at) IS DISTINCT FROM
     (OLD.approval_request_id, OLD.approved_by, OLD.approved_at) AND pair <> 'draft>approved' THEN
    RAISE EXCEPTION 'the approval is recorded once' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.implemented_by, NEW.implemented_at) IS DISTINCT FROM (OLD.implemented_by, OLD.implemented_at)
     AND pair <> 'approved>implemented' THEN
    RAISE EXCEPTION 'the implementation is recorded once' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.verified_by, NEW.verified_at) IS DISTINCT FROM (OLD.verified_by, OLD.verified_at)
     AND pair <> 'implemented>verified' THEN
    RAISE EXCEPTION 'the verification is recorded once' USING ERRCODE = 'check_violation';
  END IF;
  IF pair = 'draft>approved' THEN
    IF NEW.approved_by IS DISTINCT FROM auth.current_user_id() THEN
      RAISE EXCEPTION 'the approver is the person in context' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.risk = 'high' THEN
      SELECT r.target INTO v_target FROM approval_requests r
       WHERE r.id = NEW.approval_request_id AND r.tenant_id = NEW.tenant_id
         AND r.action = 'change.implement' AND r.status = 'approved';
      IF v_target IS NULL OR v_target->>'changeRecordId' IS DISTINCT FROM NEW.id::text THEN
        RAISE EXCEPTION 'a high-risk change needs an approved change.implement request for it'
          USING ERRCODE = 'check_violation';
      END IF;
    ELSIF NEW.approval_request_id IS NOT NULL THEN
      RAISE EXCEPTION 'only high-risk changes are approved by request' USING ERRCODE = 'check_violation';
    ELSIF NEW.approved_by = NEW.created_by THEN
      -- Separation of duties: the author never approves their own change.
      RAISE EXCEPTION 'the author of a change record cannot approve it' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF pair = 'approved>implemented' THEN
    IF NEW.implemented_by IS DISTINCT FROM auth.current_user_id() THEN
      RAISE EXCEPTION 'the implementer is the person in context' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF pair = 'implemented>verified' THEN
    IF NEW.verified_by IS DISTINCT FROM auth.current_user_id() THEN
      RAISE EXCEPTION 'the verifier is the person in context' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM evidence_records e WHERE e.tenant_id = NEW.tenant_id
                     AND e.subject_type = 'change_record' AND e.subject_id = NEW.id) THEN
      RAISE EXCEPTION 'verification needs at least one evidence record' USING ERRCODE = 'check_violation';
    END IF;
  ELSE -- rolled back
    IF NEW.rolled_back_by IS DISTINCT FROM auth.current_user_id() THEN
      RAISE EXCEPTION 'the person rolling back is the person in context' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.rollback_deployment_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM deployments d WHERE d.id = NEW.rollback_deployment_id AND d.tenant_id = NEW.tenant_id
           AND d.rolls_back_deployment_id IS NOT NULL) THEN
      RAISE EXCEPTION 'the deployment named by a rollback must be a rollback deployment' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION signal_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.kind, NEW.origin, NEW.source_id, NEW.repository_id,
      NEW.external_id, NEW.severity, NEW.title, NEW.details, NEW.url, NEW.received_at, NEW.reported_by,
      NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.kind, OLD.origin, OLD.source_id,
      OLD.repository_id, OLD.external_id, OLD.severity, OLD.title, OLD.details, OLD.url, OLD.received_at,
      OLD.reported_by, OLD.created_at) THEN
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
