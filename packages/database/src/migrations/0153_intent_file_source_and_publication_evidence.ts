import { sql, type Kysely } from 'kysely';

/**
 * ADR-0170.
 *
 * 1. A run intent may pin an earlier attempt's files (ADR-0161) for the run it starts once the
 *    task is unblocked: `task_run_intents.start_from_*` hold the source run, its terminal event's
 *    sequence, the manifest digest and the base commit the person saw. All four or none (older
 *    intents and clean starts have none). The source is a run of the SAME task (composite FK
 *    with task_id). The columns are written only at insert (no UPDATE grant), so the pin is part
 *    of the authorization's terms. `source_unavailable` is a new failure code: a pin that cannot
 *    be resolved when the last blocker clears fails the intent instead of starting anything else.
 *
 * 2. `task_publication_evidence`: a person attached a verified publication check (ADR-0167) to
 *    the run's task as dated evidence. Each row links the check the person selected, the fresh
 *    comparison made at attachment (both verified, of the same run and publication attempt, at
 *    the same pull request and head), and the one `evidence_records` row (subject the task,
 *    type `publication_observation`) it created. Unique per run, attempt, pull request and head,
 *    so a repeated or concurrent attachment yields the one record. The insert trigger re-checks
 *    every link and refuses while the run has a recorded pull request (or PR_OPENED): the
 *    observation is never a second publication. Append-only.
 *
 * ENABLE + FORCE RLS: tenant + active membership; inserts by owners, admins and members in their
 * own name. FK additions on existing FORCE-RLS tables are validated with FORCE lifted around them.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- ------------------------------------------------------------------ 1. intent file source
ALTER TABLE task_run_intents NO FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs NO FORCE ROW LEVEL SECURITY;
ALTER TABLE task_run_intents
  ADD COLUMN start_from_run_id uuid,
  ADD COLUMN start_from_terminal_seq integer CHECK (start_from_terminal_seq >= 0),
  ADD COLUMN start_from_manifest_digest text
    CHECK (start_from_manifest_digest ~ '^sha256:[0-9a-f]{64}$'),
  ADD COLUMN start_from_base_sha text CHECK (start_from_base_sha ~ '^[0-9a-f]{40}$'),
  ADD CONSTRAINT task_run_intents_start_from_whole CHECK (
    num_nulls(start_from_run_id, start_from_terminal_seq, start_from_manifest_digest,
              start_from_base_sha) IN (0, 4)),
  ADD CONSTRAINT task_run_intents_start_from_run
    FOREIGN KEY (tenant_id, company_id, task_id, start_from_run_id)
    REFERENCES agent_runs (tenant_id, company_id, task_id, id);
ALTER TABLE task_run_intents DROP CONSTRAINT task_run_intents_failure_code_check;
ALTER TABLE task_run_intents ADD CONSTRAINT task_run_intents_failure_code_check
  CHECK (failure_code IN ('expired','task_changed','author_not_allowed','not_ready','source_unavailable'));
ALTER TABLE agent_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE task_run_intents FORCE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------ 2. publication evidence
ALTER TABLE run_publication_checks
  ADD CONSTRAINT run_publication_checks_run_scope_uniq UNIQUE (tenant_id, run_id, id);

ALTER TABLE evidence_records DROP CONSTRAINT evidence_records_evidence_type_check;
ALTER TABLE evidence_records ADD CONSTRAINT evidence_records_evidence_type_check
  CHECK (evidence_type IN ('contract_snapshot','declaration','contract_test','ci_check','pull_request',
    'run_artifact','approval','consumer_test','provider_test','verification','publication_observation'))
  NOT VALID;

CREATE TABLE task_publication_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  task_id uuid NOT NULL,
  run_id uuid NOT NULL,
  authorization_kind text NOT NULL DEFAULT 'publication' CHECK (authorization_kind = 'publication'),
  authorization_seq integer NOT NULL CHECK (authorization_seq >= 0),
  selected_check_id uuid NOT NULL,
  observation_check_id uuid NOT NULL,
  evidence_id uuid NOT NULL,
  repository_id uuid NOT NULL,
  pull_request_number integer NOT NULL CHECK (pull_request_number > 0),
  pull_request_url text NOT NULL CHECK (length(pull_request_url) BETWEEN 1 AND 300),
  head_sha text NOT NULL CHECK (head_sha ~ '^[0-9a-f]{40}$'),
  attached_by uuid NOT NULL,
  attached_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, evidence_id),
  UNIQUE (tenant_id, run_id, authorization_seq, pull_request_number, head_sha),
  FOREIGN KEY (tenant_id, company_id, task_id, run_id)
    REFERENCES agent_runs (tenant_id, company_id, task_id, id),
  FOREIGN KEY (tenant_id, run_id, authorization_kind, authorization_seq)
    REFERENCES run_effect_authorizations (tenant_id, run_id, kind, seq),
  FOREIGN KEY (tenant_id, run_id, selected_check_id)
    REFERENCES run_publication_checks (tenant_id, run_id, id),
  FOREIGN KEY (tenant_id, run_id, observation_check_id)
    REFERENCES run_publication_checks (tenant_id, run_id, id),
  FOREIGN KEY (tenant_id, company_id, evidence_id) REFERENCES evidence_records (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, repository_id) REFERENCES repositories (tenant_id, company_id, id)
);
CREATE INDEX task_publication_evidence_task ON task_publication_evidence (tenant_id, task_id, attached_at DESC);

CREATE FUNCTION task_publication_evidence_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s run_publication_checks; o run_publication_checks; e evidence_records;
BEGIN
  -- Serializes attachments of one run (with each other and with this check of its pull requests).
  PERFORM pg_advisory_xact_lock(hashtextextended('task_publication_evidence:' || NEW.run_id::text, 0));
  NEW.attached_at := clock_timestamp();
  SELECT * INTO s FROM run_publication_checks WHERE tenant_id = NEW.tenant_id AND id = NEW.selected_check_id;
  SELECT * INTO o FROM run_publication_checks WHERE tenant_id = NEW.tenant_id AND id = NEW.observation_check_id;
  SELECT * INTO e FROM evidence_records WHERE tenant_id = NEW.tenant_id AND id = NEW.evidence_id;
  IF s.id IS NULL OR o.id IS NULL OR e.id IS NULL
     OR s.outcome <> 'verified' OR o.outcome <> 'verified'
     OR s.run_id <> NEW.run_id OR o.run_id <> NEW.run_id
     OR s.authorization_seq <> NEW.authorization_seq OR o.authorization_seq <> NEW.authorization_seq
     OR s.repository_id <> NEW.repository_id OR o.repository_id <> NEW.repository_id
     OR s.branch <> o.branch
     OR s.pull_request_number <> NEW.pull_request_number OR o.pull_request_number <> NEW.pull_request_number
     OR o.pull_request_url <> NEW.pull_request_url
     OR s.observed->'pullRequest'->>'headSha' IS DISTINCT FROM NEW.head_sha
     OR o.observed->'pullRequest'->>'headSha' IS DISTINCT FROM NEW.head_sha
     OR s.expected->>'baseSha' IS DISTINCT FROM o.expected->>'baseSha'
     OR s.expected->>'treeSha' IS DISTINCT FROM o.expected->>'treeSha'
     OR s.observed->>'treeSha' IS DISTINCT FROM o.observed->>'treeSha'
     OR s.expected->>'baseBranch' IS DISTINCT FROM o.expected->>'baseBranch'
     OR o.checked_by <> NEW.attached_by OR o.checked_at < s.checked_at
     OR o.checked_at < NEW.attached_at - interval '10 minutes'
     OR e.subject_type <> 'task' OR e.subject_id <> NEW.task_id
     OR e.evidence_type <> 'publication_observation' OR e.verifier_id <> NEW.attached_by THEN
    RAISE EXCEPTION 'task_publication_evidence: the checks, the evidence and the attachment disagree'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM pull_requests p WHERE p.tenant_id = NEW.tenant_id AND p.run_id = NEW.run_id)
     OR EXISTS (SELECT 1 FROM run_events v WHERE v.tenant_id = NEW.tenant_id AND v.run_id = NEW.run_id
                  AND v.type = 'PR_OPENED') THEN
    RAISE EXCEPTION 'task_publication_evidence: the run recorded its pull request'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION task_publication_evidence_check() FROM PUBLIC;
CREATE TRIGGER task_publication_evidence_check BEFORE INSERT ON task_publication_evidence
  FOR EACH ROW EXECUTE FUNCTION task_publication_evidence_check();
-- A pull request recorded for a run takes the same lock, so an attachment racing it either
-- commits first (an earlier dated observation, never a publication) or sees the pull request.
CREATE FUNCTION pull_requests_publication_evidence_lock() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.run_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('task_publication_evidence:' || NEW.run_id::text, 0));
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION pull_requests_publication_evidence_lock() FROM PUBLIC;
CREATE TRIGGER pull_requests_publication_evidence_lock BEFORE INSERT ON pull_requests
  FOR EACH ROW EXECUTE FUNCTION pull_requests_publication_evidence_lock();
CREATE TRIGGER task_publication_evidence_immutable BEFORE UPDATE OR DELETE ON task_publication_evidence
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE task_publication_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_publication_evidence FORCE ROW LEVEL SECURITY;
REVOKE ALL ON task_publication_evidence FROM PUBLIC, app_runtime, aicos_worker;
CREATE POLICY task_publication_evidence_read ON task_publication_evidence FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY task_publication_evidence_insert ON task_publication_evidence FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member')
              AND attached_by = auth.current_user_id());
GRANT SELECT ON task_publication_evidence TO app_runtime;
GRANT INSERT (tenant_id, company_id, task_id, run_id, authorization_seq, selected_check_id,
              observation_check_id, evidence_id, repository_id, pull_request_number,
              pull_request_url, head_sha, attached_by)
  ON task_publication_evidence TO app_runtime;
`.execute(db);
}
