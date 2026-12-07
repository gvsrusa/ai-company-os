/**
 * ADR-0217: a Cowork plan draft pins the founder's planning intent (the prompt they wrote) and
 * the preview basis they reviewed before "Draft plan": objective, project, employee and policy
 * versions, the execution location, the permitted routes and the planning ceilings.
 *
 * Both are nullable: drafts from before this migration, and drafts created through the objective
 * page without a prompt, keep their original objective/requirement semantics. A draft has both
 * or neither. They are written once, in the transaction that creates the draft and its dispatch,
 * and never change: app_runtime and aicos_worker have no UPDATE privilege on either column, and
 * a separate trigger refuses any change by any role. The existing lifecycle guards of
 * plan_drafts (0046, 0048, 0078, 0131) are left as they are.
 *
 * No table, RLS policy or grant is added: plan_drafts keeps ENABLE + FORCE RLS (tenant AND active
 * member for app_runtime, run-bound for aicos_worker), and app_runtime's table-level INSERT
 * covers the new columns.
 */
ALTER TABLE plan_drafts
  ADD COLUMN cowork_intent text,
  ADD COLUMN preview_basis jsonb;

ALTER TABLE plan_drafts
  ADD CONSTRAINT plan_drafts_cowork_intent_bounds
    CHECK (cowork_intent IS NULL OR char_length(cowork_intent) BETWEEN 1 AND 4000),
  ADD CONSTRAINT plan_drafts_preview_basis_shape
    CHECK (preview_basis IS NULL OR (jsonb_typeof(preview_basis) = 'object'
      AND octet_length(preview_basis::text) <= 16384)),
  ADD CONSTRAINT plan_drafts_cowork_pinned_together
    CHECK ((cowork_intent IS NULL) = (preview_basis IS NULL));

CREATE FUNCTION plan_draft_cowork_intent_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.cowork_intent, NEW.preview_basis) IS DISTINCT FROM (OLD.cowork_intent, OLD.preview_basis) THEN
    RAISE EXCEPTION 'the planning intent and preview basis of a plan draft are pinned when it is created'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION plan_draft_cowork_intent_immutable() FROM PUBLIC;
CREATE TRIGGER plan_drafts_cowork_intent_immutable
  BEFORE UPDATE ON plan_drafts
  FOR EACH ROW EXECUTE FUNCTION plan_draft_cowork_intent_immutable();
