/**
 * ADR-0199: knowledge provenance edges, quarantine of a knowledge item version, and read-only
 * reflection proposals (tasks 4b, R9).
 *
 * - `knowledge_derivations`: source-version edges. A derived item version (an acceptance summary
 *   or a promoted reflection) names each item version it was built from: the versions the
 *   accepted task's runs received (knowledge receipts), or the versions a promoted proposal
 *   cites. Written only in the transaction that creates the derived version. Immutable.
 * - `knowledge_quarantines`: an owner or admin quarantines one item version with a reason. The
 *   version and, transitively through the edges, every version derived from it are withheld:
 *   `knowledge_withheld(tenant, item)` is true for them. Immutable (no release in this slice);
 *   nothing else is changed or deleted, so receipts and audit history stay intact.
 * - Fresh retrieval (the shared search query, used by the API and by the agents'
 *   knowledge_search) excludes withheld versions.
 * - Exposure: `run_effect_fence` now also refuses, with
 *   `run_effect_refused: knowledge_quarantined: …`, any further effect (model call, pool job,
 *   tool call, publication) of a run that received a withheld version. A run that received only
 *   clean versions proceeds. The check runs under a shared tenant lock that a quarantine takes
 *   exclusively, so an effect authorized concurrently with a quarantine commits first or is
 *   refused.
 * - `knowledge_reflection_proposals` + `knowledge_reflection_citations`: a summary proposed
 *   from a finished run, citing the item versions the run received. It stays out of shared
 *   knowledge until a person promotes it; promotion re-checks that no cited version is withheld
 *   and writes a new item with derivation edges. Proposals are written by people through the
 *   API (no model writes them).
 * - Visibility: every new row is readable only while the reader can read the item versions it
 *   names (knowledge_items RLS: restricted versions are owner/admin-only), so restricted ids,
 *   titles and counts stay hidden from other roles.
 * - The worker cannot read quarantines or edges; narrow definers answer for one item or for its
 *   own run (the 0079/0181 pattern: owner policies keyed on `app.definer`).
 */
-- ------------------------------------------------------------------ provenance edges
CREATE TABLE knowledge_derivations (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  derived_item_id uuid NOT NULL,
  source_item_id uuid NOT NULL,
  via text NOT NULL CHECK (via IN ('task_acceptance','reflection')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, derived_item_id, source_item_id),
  CHECK (derived_item_id <> source_item_id),
  FOREIGN KEY (tenant_id, company_id, derived_item_id) REFERENCES knowledge_items (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, source_item_id) REFERENCES knowledge_items (tenant_id, company_id, id)
);
CREATE INDEX knowledge_derivations_source_idx ON knowledge_derivations (tenant_id, source_item_id);
CREATE TRIGGER knowledge_derivations_immutable BEFORE UPDATE OR DELETE ON knowledge_derivations
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE knowledge_derivations ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge_derivations FORCE ROW LEVEL SECURITY;
REVOKE ALL ON knowledge_derivations FROM PUBLIC, app_runtime, aicos_worker;
-- Readable only while both versions are (knowledge_items RLS hides restricted ones).
CREATE POLICY knowledge_derivations_read ON knowledge_derivations FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM knowledge_items k WHERE k.tenant_id = knowledge_derivations.tenant_id
                       AND k.id = knowledge_derivations.derived_item_id)
         AND EXISTS (SELECT 1 FROM knowledge_items k WHERE k.tenant_id = knowledge_derivations.tenant_id
                       AND k.id = knowledge_derivations.source_item_id));
-- Only for a derived version created in this same transaction, by a person who may write knowledge
-- (or the tenant's service principal, which may ingest acceptance summaries).
CREATE POLICY knowledge_derivations_insert ON knowledge_derivations FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member','service')
              AND EXISTS (SELECT 1 FROM knowledge_items k WHERE k.tenant_id = knowledge_derivations.tenant_id
                            AND k.id = knowledge_derivations.derived_item_id AND k.created_at = now())
              AND EXISTS (SELECT 1 FROM knowledge_items k WHERE k.tenant_id = knowledge_derivations.tenant_id
                            AND k.id = knowledge_derivations.source_item_id));
GRANT SELECT, INSERT (tenant_id, company_id, derived_item_id, source_item_id, via)
  ON knowledge_derivations TO app_runtime;

-- ------------------------------------------------------------------ quarantine
CREATE TABLE knowledge_quarantines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  knowledge_item_id uuid NOT NULL,
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 1000),
  quarantined_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, knowledge_item_id),
  FOREIGN KEY (tenant_id, company_id, knowledge_item_id) REFERENCES knowledge_items (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, quarantined_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX knowledge_quarantines_company_idx ON knowledge_quarantines (tenant_id, company_id, created_at DESC);
CREATE TRIGGER knowledge_quarantines_immutable BEFORE UPDATE OR DELETE ON knowledge_quarantines
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE knowledge_quarantines ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge_quarantines FORCE ROW LEVEL SECURITY;
REVOKE ALL ON knowledge_quarantines FROM PUBLIC, app_runtime, aicos_worker;
CREATE POLICY knowledge_quarantines_read ON knowledge_quarantines FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM knowledge_items k WHERE k.tenant_id = knowledge_quarantines.tenant_id
                       AND k.id = knowledge_quarantines.knowledge_item_id));
CREATE POLICY knowledge_quarantines_insert ON knowledge_quarantines FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')
              AND quarantined_by = auth.current_user_id()
              AND EXISTS (SELECT 1 FROM knowledge_items k WHERE k.tenant_id = knowledge_quarantines.tenant_id
                            AND k.id = knowledge_quarantines.knowledge_item_id));
GRANT SELECT, INSERT (tenant_id, company_id, knowledge_item_id, reason, quarantined_by)
  ON knowledge_quarantines TO app_runtime;

-- ------------------------------------------------------------------ reflection proposals
CREATE TABLE knowledge_reflection_proposals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  run_id uuid NOT NULL,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  body text NOT NULL CHECK (length(body) >= 1 AND octet_length(body) <= 51200),
  classification text NOT NULL DEFAULT 'internal'
    CHECK (classification IN ('public','internal','confidential','restricted')),
  state text NOT NULL DEFAULT 'proposed' CHECK (state IN ('proposed','promoted','rejected')),
  created_by uuid NOT NULL,
  decided_by uuid,
  decided_at timestamptz,
  decision_reason text CHECK (length(decision_reason) BETWEEN 1 AND 1000),
  promoted_item_id uuid,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, decided_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, company_id, promoted_item_id) REFERENCES knowledge_items (tenant_id, company_id, id),
  CHECK ((state = 'proposed') = (decided_at IS NULL AND decided_by IS NULL)),
  CHECK ((state = 'promoted') = (promoted_item_id IS NOT NULL))
);
CREATE INDEX knowledge_reflection_proposals_company_idx
  ON knowledge_reflection_proposals (tenant_id, company_id, created_at DESC, id);
CREATE TRIGGER knowledge_reflection_proposals_versioned BEFORE UPDATE ON knowledge_reflection_proposals
  FOR EACH ROW EXECUTE FUNCTION versioned_row_guard();
CREATE FUNCTION knowledge_reflection_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state <> 'proposed' THEN
    RAISE EXCEPTION 'a % reflection proposal is decided', OLD.state USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.company_id, NEW.run_id, NEW.title, NEW.body, NEW.classification, NEW.created_by)
     IS DISTINCT FROM (OLD.company_id, OLD.run_id, OLD.title, OLD.body, OLD.classification, OLD.created_by) THEN
    RAISE EXCEPTION 'a reflection proposal''s content is immutable' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION knowledge_reflection_guard() FROM PUBLIC;
CREATE TRIGGER knowledge_reflection_proposals_guard BEFORE UPDATE ON knowledge_reflection_proposals
  FOR EACH ROW EXECUTE FUNCTION knowledge_reflection_guard();
CREATE TRIGGER knowledge_reflection_proposals_no_delete BEFORE DELETE ON knowledge_reflection_proposals
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE knowledge_reflection_citations (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  proposal_id uuid NOT NULL,
  knowledge_item_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, proposal_id, knowledge_item_id),
  FOREIGN KEY (tenant_id, company_id, proposal_id) REFERENCES knowledge_reflection_proposals (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, knowledge_item_id) REFERENCES knowledge_items (tenant_id, company_id, id)
);
CREATE INDEX knowledge_reflection_citations_item_idx ON knowledge_reflection_citations (tenant_id, knowledge_item_id);
CREATE TRIGGER knowledge_reflection_citations_immutable BEFORE UPDATE OR DELETE ON knowledge_reflection_citations
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE knowledge_reflection_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge_reflection_proposals FORCE ROW LEVEL SECURITY;
ALTER TABLE knowledge_reflection_citations ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge_reflection_citations FORCE ROW LEVEL SECURITY;
REVOKE ALL ON knowledge_reflection_proposals, knowledge_reflection_citations FROM PUBLIC, app_runtime, aicos_worker;
-- A restricted proposal is owner/admin-only, like a restricted item.
CREATE POLICY knowledge_reflection_proposals_runtime ON knowledge_reflection_proposals FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (classification <> 'restricted'
              OR (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member')
              AND (classification <> 'restricted'
                   OR (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')));
GRANT SELECT, INSERT (tenant_id, company_id, run_id, title, body, classification, created_by)
  ON knowledge_reflection_proposals TO app_runtime;
GRANT UPDATE (state, decided_by, decided_at, decision_reason, promoted_item_id)
  ON knowledge_reflection_proposals TO app_runtime;
CREATE POLICY knowledge_reflection_citations_read ON knowledge_reflection_citations FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM knowledge_reflection_proposals p WHERE p.tenant_id = knowledge_reflection_citations.tenant_id
                       AND p.id = knowledge_reflection_citations.proposal_id)
         AND EXISTS (SELECT 1 FROM knowledge_items k WHERE k.tenant_id = knowledge_reflection_citations.tenant_id
                       AND k.id = knowledge_reflection_citations.knowledge_item_id));
CREATE POLICY knowledge_reflection_citations_insert ON knowledge_reflection_citations FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member')
              AND EXISTS (SELECT 1 FROM knowledge_reflection_proposals p WHERE p.tenant_id = knowledge_reflection_citations.tenant_id
                            AND p.id = knowledge_reflection_citations.proposal_id AND p.state = 'proposed'
                            AND p.created_at = now())
              AND EXISTS (SELECT 1 FROM knowledge_items k WHERE k.tenant_id = knowledge_reflection_citations.tenant_id
                            AND k.id = knowledge_reflection_citations.knowledge_item_id));
GRANT SELECT, INSERT (tenant_id, company_id, proposal_id, knowledge_item_id)
  ON knowledge_reflection_citations TO app_runtime;

-- ------------------------------------------------------------------ withheld closure (definers)
CREATE POLICY knowledge_quarantines_definer ON knowledge_quarantines FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'knowledge-quarantine'
         AND tenant_id = auth.current_tenant_id());
CREATE POLICY knowledge_derivations_definer ON knowledge_derivations FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'knowledge-quarantine'
         AND tenant_id = auth.current_tenant_id());
CREATE POLICY knowledge_receipts_quarantine_definer ON knowledge_receipts FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'knowledge-quarantine'
         AND tenant_id = auth.current_tenant_id());

-- True when this item version, or any version it was (transitively) derived from, is
-- quarantined. Answers one bit for one version of the caller's own tenant; callers filter rows
-- they can already read.
CREATE FUNCTION knowledge_withheld(p_tenant uuid, p_item uuid) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text; v_hit boolean;
BEGIN
  IF p_tenant IS DISTINCT FROM auth.current_tenant_id() OR p_item IS NULL THEN
    RETURN false;
  END IF;
  v_prev := coalesce(current_setting('app.definer', true), '');
  PERFORM set_config('app.definer', 'knowledge-quarantine', true);
  WITH RECURSIVE up(id, depth) AS (
    SELECT p_item, 0
    UNION
    SELECT d.source_item_id, u.depth + 1 FROM up u JOIN public.knowledge_derivations d
      ON d.tenant_id = p_tenant AND d.derived_item_id = u.id
     WHERE u.depth < 64
  )
  SELECT EXISTS (SELECT 1 FROM up JOIN public.knowledge_quarantines q
                   ON q.tenant_id = p_tenant AND q.knowledge_item_id = up.id) INTO v_hit;
  PERFORM set_config('app.definer', v_prev, true);
  RETURN v_hit;
END $$;
REVOKE ALL ON FUNCTION knowledge_withheld(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION knowledge_withheld(uuid, uuid) TO aicos_worker, app_runtime;

-- Refuses the run's next effect when it received a withheld version. Says nothing about which
-- version (it may be restricted, or its reason confidential).
CREATE FUNCTION knowledge_quarantine_fence(p_tenant uuid, p_run uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text; v_hit boolean;
BEGIN
  IF p_tenant IS DISTINCT FROM auth.current_tenant_id() THEN
    RETURN;
  END IF;
  -- Shared with every effect of the tenant; a quarantine takes it exclusively.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('knowledge_quarantine:' || p_tenant::text, 0));
  v_prev := coalesce(current_setting('app.definer', true), '');
  PERFORM set_config('app.definer', 'knowledge-quarantine', true);
  WITH RECURSIVE up(id, depth) AS (
    SELECT DISTINCT r.knowledge_item_id, 0 FROM public.knowledge_receipts r
     WHERE r.tenant_id = p_tenant AND r.run_id = p_run
    UNION
    SELECT d.source_item_id, u.depth + 1 FROM up u JOIN public.knowledge_derivations d
      ON d.tenant_id = p_tenant AND d.derived_item_id = u.id
     WHERE u.depth < 64
  )
  SELECT EXISTS (SELECT 1 FROM up JOIN public.knowledge_quarantines q
                   ON q.tenant_id = p_tenant AND q.knowledge_item_id = up.id) INTO v_hit;
  PERFORM set_config('app.definer', v_prev, true);
  IF v_hit THEN
    RAISE EXCEPTION 'run_effect_refused: knowledge_quarantined: this run received knowledge that was later quarantined; no further effect is authorized'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;
REVOKE ALL ON FUNCTION knowledge_quarantine_fence(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION knowledge_quarantine_fence(uuid, uuid) TO aicos_worker, app_runtime;

CREATE OR REPLACE FUNCTION run_effect_fence(p_tenant uuid, p_run uuid) RETURNS timestamptz
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_state text; v_cancel timestamptz; v_deadline timestamptz;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('run_effect:' || p_run::text, 0));
  SELECT r.state, r.cancel_requested_at, r.deadline_at INTO v_state, v_cancel, v_deadline
    FROM public.agent_runs r WHERE r.tenant_id = p_tenant AND r.id = p_run;
  -- A run outside the caller's scope: the row's own policy (or the ledger) refuses the insert.
  IF v_state IS NULL THEN
    RETURN NULL;
  END IF;
  IF v_cancel IS NOT NULL THEN
    RAISE EXCEPTION 'run_cancel_requested: cancellation of this run was requested at %; no further effect is authorized', v_cancel
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF v_state NOT IN ('queued','running') THEN
    RAISE EXCEPTION 'run_effect_refused: the run already ended (%); no effect is authorized', v_state
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF v_deadline IS NOT NULL AND clock_timestamp() >= v_deadline THEN
    RAISE EXCEPTION 'run_deadline_passed: the run''s time limit ended at %; no further effect is authorized', v_deadline
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  PERFORM public.company_admission_fence(p_tenant, p_run);
  PERFORM public.knowledge_quarantine_fence(p_tenant, p_run);
  RETURN v_deadline;
END $$;
