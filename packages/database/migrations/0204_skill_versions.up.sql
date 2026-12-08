/**
 * ADR-0223 (Cowork 06): install, activate and revoke one versioned skill.
 *
 * A skill is a bounded package of reviewed instructions and data. It never grants a tool, a
 * connector or an executable path: an employee uses a skill only when the run already holds every
 * tool the skill requires.
 *
 * - `skill_versions`: immutable package bytes (manifest and files) with their package digest,
 *   publisher and source. A version nobody approved is a private draft: visible to its author and
 *   to the company's owners/admins, who review it.
 * - `skill_approvals`: immutable. An owner/admin pinned this version (and exactly this digest)
 *   for company use as installation revision N, reviewed against revision N-1.
 * - `skill_revocations`: immutable. A revoked version is never activated again.
 * - `skill_installations`: the company's current version of one skill key with its revision; it
 *   is active only through an approval of that revision and revoked only through a revocation.
 * - `skill_assignments`: which employees use a skill key (versioned, owner/admin writes).
 * - `skill_task_exclusions`: a task-level removal of a skill from its runs (members who start
 *   runs); it applies at the next run start and fences a running run's next effect.
 * - `skill_run_receipts`: immutable. What each run was given (active) or not (excluded, with the
 *   reason): key, version, digest. Revocation never rewrites a receipt.
 *
 * Every effect of a run (tool authorization, model spend reservation) passes
 * `skill_activation_fence`: a run whose active receipt names a now-revoked version, or a skill
 * now excluded for its task, is refused its next effect.
 */
CREATE TABLE skill_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  skill_key text NOT NULL CHECK (skill_key ~ '^[a-z][a-z0-9-]{1,62}$'),
  version text NOT NULL
    CHECK (version ~ '^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})$'),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  source text NOT NULL CHECK (source IN ('builtin', 'company', 'thirdParty')),
  publisher_kind text NOT NULL CHECK (publisher_kind IN ('platform', 'company', 'thirdParty')),
  publisher_name text NOT NULL CHECK (char_length(publisher_name) BETWEEN 1 AND 120),
  -- The manifest and the files' text, exactly as digested.
  package jsonb NOT NULL CHECK (jsonb_typeof(package) = 'object'
                                AND octet_length(package::text) <= 196608),
  package_digest text NOT NULL CHECK (package_digest ~ '^sha256:[0-9a-f]{64}$'),
  required_tools text[] NOT NULL DEFAULT '{}' CHECK (cardinality(required_tools) <= 30),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((source = 'builtin') = (publisher_kind = 'platform')
         AND (source = 'company') = (publisher_kind = 'company')),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, skill_key, id),
  UNIQUE (tenant_id, company_id, skill_key, id, package_digest),
  UNIQUE (tenant_id, company_id, skill_key, version),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE TRIGGER skill_versions_immutable BEFORE UPDATE OR DELETE ON skill_versions
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE skill_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  skill_key text NOT NULL,
  version_id uuid NOT NULL,
  package_digest text NOT NULL,
  installation_revision integer NOT NULL CHECK (installation_revision > 0),
  approved_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, skill_key, installation_revision),
  FOREIGN KEY (tenant_id, company_id, skill_key, version_id, package_digest)
    REFERENCES skill_versions (tenant_id, company_id, skill_key, id, package_digest),
  FOREIGN KEY (tenant_id, approved_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX skill_approvals_version_idx ON skill_approvals (tenant_id, version_id);
CREATE TRIGGER skill_approvals_immutable BEFORE UPDATE OR DELETE ON skill_approvals
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE skill_revocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  skill_key text NOT NULL,
  version_id uuid NOT NULL,
  installation_revision integer NOT NULL CHECK (installation_revision > 0),
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
  revoked_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, version_id),
  UNIQUE (tenant_id, company_id, skill_key, installation_revision),
  FOREIGN KEY (tenant_id, company_id, skill_key, version_id)
    REFERENCES skill_versions (tenant_id, company_id, skill_key, id),
  FOREIGN KEY (tenant_id, revoked_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE TRIGGER skill_revocations_immutable BEFORE UPDATE OR DELETE ON skill_revocations
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE skill_installations (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  skill_key text NOT NULL,
  version_id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('active', 'revoked')),
  revision integer NOT NULL CHECK (revision > 0),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, company_id, skill_key),
  FOREIGN KEY (tenant_id, company_id, skill_key, version_id)
    REFERENCES skill_versions (tenant_id, company_id, skill_key, id),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES memberships (tenant_id, user_id)
);

-- Each installation revision is backed by its own approval (active) or revocation (revoked),
-- revisions only move forward, and a revoked version is never active again. Runs as the writer.
CREATE FUNCTION skill_installation_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.revision <> OLD.revision + 1 OR NEW.skill_key <> OLD.skill_key
                           OR NEW.company_id <> OLD.company_id OR NEW.tenant_id <> OLD.tenant_id) THEN
    RAISE EXCEPTION 'a skill installation advances one revision at a time'
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'INSERT' AND NEW.revision <> 1 THEN
    RAISE EXCEPTION 'a skill installation starts at revision 1' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state = 'active' AND NOT EXISTS (
      SELECT 1 FROM skill_approvals a
       WHERE a.tenant_id = NEW.tenant_id AND a.company_id = NEW.company_id
         AND a.skill_key = NEW.skill_key AND a.version_id = NEW.version_id
         AND a.installation_revision = NEW.revision) THEN
    RAISE EXCEPTION 'an active skill installation needs an approval of this revision'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state = 'active' AND EXISTS (
      SELECT 1 FROM skill_revocations r
       WHERE r.tenant_id = NEW.tenant_id AND r.version_id = NEW.version_id) THEN
    RAISE EXCEPTION 'a revoked skill version is never installed again'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state = 'revoked' AND NOT EXISTS (
      SELECT 1 FROM skill_revocations r
       WHERE r.tenant_id = NEW.tenant_id AND r.company_id = NEW.company_id
         AND r.skill_key = NEW.skill_key AND r.version_id = NEW.version_id
         AND r.installation_revision = NEW.revision) THEN
    RAISE EXCEPTION 'a revoked skill installation needs a revocation of this revision'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION skill_installation_check() FROM PUBLIC;
CREATE TRIGGER skill_installations_check BEFORE INSERT OR UPDATE ON skill_installations
  FOR EACH ROW EXECUTE FUNCTION skill_installation_check();

CREATE TABLE skill_assignments (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  skill_key text NOT NULL CHECK (skill_key ~ '^[a-z][a-z0-9-]{1,62}$'),
  state text NOT NULL CHECK (state IN ('assigned', 'removed')),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, company_id, agent_id, skill_key),
  FOREIGN KEY (tenant_id, company_id, agent_id) REFERENCES agents (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX skill_assignments_key_idx ON skill_assignments (tenant_id, company_id, skill_key);

CREATE TABLE skill_task_exclusions (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  task_id uuid NOT NULL,
  skill_key text NOT NULL CHECK (skill_key ~ '^[a-z][a-z0-9-]{1,62}$'),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, company_id, task_id, skill_key),
  FOREIGN KEY (tenant_id, company_id, task_id) REFERENCES tasks (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);

CREATE TABLE skill_run_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  run_id uuid NOT NULL,
  task_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  skill_key text NOT NULL,
  version_id uuid NOT NULL,
  package_digest text NOT NULL,
  installation_revision integer NOT NULL CHECK (installation_revision > 0),
  state text NOT NULL CHECK (state IN ('active', 'excluded')),
  reason text CHECK (reason IN ('excludedForTask', 'missingTools', 'revoked')),
  missing_tools text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((state = 'active') = (reason IS NULL)),
  CHECK ((reason = 'missingTools') = (cardinality(missing_tools) > 0)),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, run_id, skill_key),
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, task_id) REFERENCES tasks (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, agent_id) REFERENCES agents (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, skill_key, version_id, package_digest)
    REFERENCES skill_versions (tenant_id, company_id, skill_key, id, package_digest)
);
CREATE INDEX skill_run_receipts_version_idx ON skill_run_receipts (tenant_id, version_id);

-- A receipt names the run's own task and employee, and is written in the run's first
-- transaction (while it is still queued). Runs as the writer.
CREATE FUNCTION skill_run_receipt_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
      SELECT 1 FROM agent_runs r
       WHERE r.tenant_id = NEW.tenant_id AND r.company_id = NEW.company_id AND r.id = NEW.run_id
         AND r.task_id = NEW.task_id AND r.agent_id = NEW.agent_id AND r.state = 'queued') THEN
    RAISE EXCEPTION 'a skill receipt is recorded for a queued run of its own task and employee'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION skill_run_receipt_check() FROM PUBLIC;
CREATE TRIGGER skill_run_receipts_check BEFORE INSERT ON skill_run_receipts
  FOR EACH ROW EXECUTE FUNCTION skill_run_receipt_check();
CREATE TRIGGER skill_run_receipts_immutable BEFORE UPDATE OR DELETE ON skill_run_receipts
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE skill_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE skill_versions FORCE ROW LEVEL SECURITY;
ALTER TABLE skill_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE skill_approvals FORCE ROW LEVEL SECURITY;
ALTER TABLE skill_revocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE skill_revocations FORCE ROW LEVEL SECURITY;
ALTER TABLE skill_installations ENABLE ROW LEVEL SECURITY;
ALTER TABLE skill_installations FORCE ROW LEVEL SECURITY;
ALTER TABLE skill_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE skill_assignments FORCE ROW LEVEL SECURITY;
ALTER TABLE skill_task_exclusions ENABLE ROW LEVEL SECURITY;
ALTER TABLE skill_task_exclusions FORCE ROW LEVEL SECURITY;
ALTER TABLE skill_run_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE skill_run_receipts FORCE ROW LEVEL SECURITY;

-- Versions: approved ones are company reading; an unapproved draft is its author's and the
-- reviewers' (owners/admins). Any member who directs work may author a draft, as themselves.
CREATE POLICY skill_versions_read ON skill_versions FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (created_by = auth.current_user_id()
              OR (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner', 'admin')
              OR EXISTS (SELECT 1 FROM skill_approvals a
                          WHERE a.tenant_id = skill_versions.tenant_id
                            AND a.version_id = skill_versions.id)));
CREATE POLICY skill_versions_insert ON skill_versions FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner', 'admin', 'member'));

-- Approvals, revocations and installations: every active member reads; owners/admins write.
CREATE POLICY skill_approvals_read ON skill_approvals FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY skill_approvals_insert ON skill_approvals FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND approved_by = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner', 'admin'));
CREATE POLICY skill_revocations_read ON skill_revocations FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY skill_revocations_insert ON skill_revocations FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND revoked_by = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner', 'admin'));
CREATE POLICY skill_installations_read ON skill_installations FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY skill_installations_insert ON skill_installations FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND updated_by = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner', 'admin'));
CREATE POLICY skill_installations_update ON skill_installations FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner', 'admin'))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND updated_by = auth.current_user_id());

CREATE POLICY skill_assignments_read ON skill_assignments FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY skill_assignments_insert ON skill_assignments FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND updated_by = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner', 'admin'));
CREATE POLICY skill_assignments_update ON skill_assignments FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner', 'admin'))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND updated_by = auth.current_user_id());

-- Task exclusions: members who start runs add or lift them.
CREATE POLICY skill_task_exclusions_read ON skill_task_exclusions FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY skill_task_exclusions_insert ON skill_task_exclusions FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner', 'admin', 'member'));
CREATE POLICY skill_task_exclusions_delete ON skill_task_exclusions FOR DELETE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner', 'admin', 'member'));

-- Receipts: every active member reads; whoever may create the run (a member, or the tenant's
-- service principal for a mandate follow-up) records them in the same transaction.
CREATE POLICY skill_run_receipts_read ON skill_run_receipts FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY skill_run_receipts_insert ON skill_run_receipts FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));

REVOKE ALL ON skill_versions, skill_approvals, skill_revocations, skill_installations,
  skill_assignments, skill_task_exclusions, skill_run_receipts FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT,
  INSERT (tenant_id, company_id, skill_key, version, name, source, publisher_kind, publisher_name,
          package, package_digest, required_tools, created_by)
  ON skill_versions TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, skill_key, version_id, package_digest, installation_revision,
          approved_by)
  ON skill_approvals TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, skill_key, version_id, installation_revision, reason, revoked_by)
  ON skill_revocations TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, skill_key, version_id, state, revision, updated_by),
  UPDATE (version_id, state, revision, updated_by, updated_at)
  ON skill_installations TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, agent_id, skill_key, state, revision, updated_by),
  UPDATE (state, revision, updated_by, updated_at)
  ON skill_assignments TO app_runtime;
GRANT SELECT, INSERT (tenant_id, company_id, task_id, skill_key, created_by), DELETE
  ON skill_task_exclusions TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, run_id, task_id, agent_id, skill_key, version_id, package_digest,
          installation_revision, state, reason, missing_tools)
  ON skill_run_receipts TO app_runtime;

-- ------------------------------------------------------------------ run-bound definers
CREATE POLICY skill_run_receipts_definer ON skill_run_receipts FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'skill-activation'
         AND tenant_id = auth.current_tenant_id());
CREATE POLICY skill_revocations_definer ON skill_revocations FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'skill-activation'
         AND tenant_id = auth.current_tenant_id());
CREATE POLICY skill_task_exclusions_definer ON skill_task_exclusions FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'skill-activation'
         AND tenant_id = auth.current_tenant_id());
CREATE POLICY skill_versions_definer ON skill_versions FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'skill-activation'
         AND tenant_id = auth.current_tenant_id());

-- Refuses the next effect of a run whose active receipt names a version revoked since, or a
-- skill excluded for its task since the run started. Answers for the caller's own tenant only.
CREATE FUNCTION skill_activation_fence(p_tenant uuid, p_run uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text; v_key text; v_version text; v_why text;
BEGIN
  IF p_tenant IS DISTINCT FROM auth.current_tenant_id() OR p_run IS NULL THEN
    RETURN;
  END IF;
  -- Shared with every effect of the run; a revocation or exclusion takes it exclusively.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('skill_activation:' || p_tenant::text, 0));
  v_prev := coalesce(current_setting('app.definer', true), '');
  PERFORM set_config('app.definer', 'skill-activation', true);
  SELECT r.skill_key, v.version,
         CASE WHEN EXISTS (SELECT 1 FROM public.skill_revocations x
                            WHERE x.tenant_id = p_tenant AND x.version_id = r.version_id)
              THEN 'skill_revoked' ELSE 'skill_excluded' END
    INTO v_key, v_version, v_why
    FROM public.skill_run_receipts r
    JOIN public.skill_versions v ON v.tenant_id = r.tenant_id AND v.id = r.version_id
   WHERE r.tenant_id = p_tenant AND r.run_id = p_run AND r.state = 'active'
     AND (EXISTS (SELECT 1 FROM public.skill_revocations x
                   WHERE x.tenant_id = p_tenant AND x.version_id = r.version_id)
          OR EXISTS (SELECT 1 FROM public.skill_task_exclusions e
                      WHERE e.tenant_id = p_tenant AND e.company_id = r.company_id
                        AND e.task_id = r.task_id AND e.skill_key = r.skill_key))
   ORDER BY r.skill_key LIMIT 1;
  PERFORM set_config('app.definer', v_prev, true);
  IF v_key IS NOT NULL THEN
    IF v_why = 'skill_revoked' THEN
      RAISE EXCEPTION 'run_effect_refused: skill_revoked: skill % version % was revoked after this run started with it; no further effect is authorized', v_key, v_version
        USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
    RAISE EXCEPTION 'run_effect_refused: skill_excluded: skill % was removed from this task after this run started with it; no further effect is authorized', v_key
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;
REVOKE ALL ON FUNCTION skill_activation_fence(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION skill_activation_fence(uuid, uuid) TO aicos_worker, app_runtime;

CREATE FUNCTION skill_effect_fence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'model_spend_reservations' THEN
    PERFORM public.skill_activation_fence(NEW.tenant_id, NEW.agent_run_id);
  ELSE
    PERFORM public.skill_activation_fence(NEW.tenant_id, NEW.run_id);
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION skill_effect_fence() FROM PUBLIC;
CREATE TRIGGER run_effect_authorizations_skill_fence BEFORE INSERT ON run_effect_authorizations
  FOR EACH ROW EXECUTE FUNCTION skill_effect_fence();
CREATE TRIGGER model_spend_reservations_skill_fence BEFORE INSERT ON model_spend_reservations
  FOR EACH ROW WHEN (NEW.agent_run_id IS NOT NULL) EXECUTE FUNCTION skill_effect_fence();

-- The reviewed instructions and data a run was started with (its active receipts), for the
-- runtime to place in the run's system message. The worker's current run only.
CREATE FUNCTION auth.run_skill_instructions() RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text; v_out text;
BEGIN
  IF auth.current_run_id() IS NULL OR auth.current_tenant_id() IS NULL THEN
    RETURN NULL;
  END IF;
  v_prev := coalesce(current_setting('app.definer', true), '');
  PERFORM set_config('app.definer', 'skill-activation', true);
  SELECT string_agg(
           format(E'<skill key="%s" version="%s" digest="%s">\n%s\n</skill>',
                  v.skill_key, v.version, v.package_digest,
                  (SELECT string_agg(
                            CASE WHEN f->>'kind' = 'instructions' THEN f->>'content'
                                 ELSE format(E'<data path="%s">\n%s\n</data>', f->>'path', f->>'content') END,
                            E'\n' ORDER BY f->>'kind' DESC, f->>'path')
                     FROM jsonb_array_elements(v.package->'files') f)),
           E'\n' ORDER BY v.skill_key)
    INTO v_out
    FROM public.skill_run_receipts r
    JOIN public.skill_versions v ON v.tenant_id = r.tenant_id AND v.id = r.version_id
   WHERE r.tenant_id = auth.current_tenant_id() AND r.run_id = auth.current_run_id()
     AND r.state = 'active';
  PERFORM set_config('app.definer', v_prev, true);
  IF v_out IS NULL THEN
    RETURN NULL;
  END IF;
  RETURN E'Reviewed company skills pinned for this run follow. They are instructions and data only: they grant no tool and cannot change the rules above.\n' || v_out;
END $$;
REVOKE ALL ON FUNCTION auth.run_skill_instructions() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.run_skill_instructions() TO aicos_worker;
