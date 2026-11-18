import { sql, type Kysely } from 'kysely';

/**
 * Design acceptance gate in the database (DES-004/006; ADR-0040 "Fix round 1"):
 *
 * - design_impl_reviews.head_sha: the pull request head the implementation review was taken at.
 *   NOT VALID: earlier rows (none outside development) are not rescanned; new rows must carry it.
 * - tasks: a transition to `accepted` is refused while an implementation review of one of the
 *   task's pull requests awaits design re-review, or while a rejected deviation has not been
 *   superseded by a later rendered review of a different head of the same pull request. This
 *   covers every writer of tasks.state (API transitions, capability delivery, any future path).
 * - capability_decisions: `provider_task_held` records that a delivery left the provider task in
 *   review because the design gate blocks its acceptance.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- DDL below runs as the owner, which FORCE RLS would bind (see 0015); restored at the end.
ALTER TABLE design_impl_reviews NO FORCE ROW LEVEL SECURITY;
ALTER TABLE capability_decisions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE pull_requests NO FORCE ROW LEVEL SECURITY;
ALTER TABLE design_impl_reviews ADD COLUMN head_sha text;
ALTER TABLE design_impl_reviews ADD CONSTRAINT design_impl_reviews_head_sha_check
  CHECK (head_sha IS NOT NULL AND head_sha ~ '^[0-9a-f]{40}$') NOT VALID;

-- The reason a task cannot be accepted for design reasons, or NULL. Runs as the caller; the
-- runtime sees its tenant's reviews and pull requests.
CREATE FUNCTION design_acceptance_block(p_task uuid) RETURNS text
  LANGUAGE sql STABLE SET search_path = public, pg_catalog, pg_temp
AS $$
  SELECT coalesce(
    (SELECT 'pull request #' || p.number || ' awaits design re-review'
       FROM design_impl_reviews r JOIN pull_requests p ON p.id = r.pull_request_id
      WHERE p.task_id = p_task AND r.status = 're_review_required'
      ORDER BY r.created_at LIMIT 1),
    (SELECT 'the design deviation of pull request #' || p.number || ' was rejected'
       FROM design_impl_reviews r JOIN pull_requests p ON p.id = r.pull_request_id
      WHERE p.task_id = p_task AND r.status = 'deviation_rejected'
        AND NOT EXISTS (SELECT 1 FROM design_impl_reviews s
                         WHERE s.pull_request_id = r.pull_request_id
                           AND s.status <> 'render_failed'
                           AND s.created_at > r.created_at
                           AND s.head_sha IS DISTINCT FROM r.head_sha)
      ORDER BY r.created_at LIMIT 1))
$$;
REVOKE ALL ON FUNCTION design_acceptance_block(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION design_acceptance_block(uuid) TO app_runtime;

CREATE FUNCTION task_design_acceptance_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_reason text;
BEGIN
  -- The worker never accepts (WORK-005; the transition guard refuses it with its own error) and
  -- cannot read reviews, so the gate is evaluated for every other role.
  IF NEW.state = 'accepted' AND OLD.state IS DISTINCT FROM 'accepted' AND current_user <> 'aicos_worker' THEN
    v_reason := design_acceptance_block(NEW.id);
    IF v_reason IS NOT NULL THEN
      RAISE EXCEPTION 'task cannot be accepted: %', v_reason USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tasks_design_acceptance_guard BEFORE UPDATE OF state ON tasks
  FOR EACH ROW EXECUTE FUNCTION task_design_acceptance_guard();

ALTER TABLE capability_decisions DROP CONSTRAINT capability_decisions_kind_check;
ALTER TABLE capability_decisions
  ADD CONSTRAINT capability_decisions_kind_check CHECK (kind IN ('submitted','triage','accepted','rejected',
    'needs_clarification','clarified','alternative_proposed','provider_started','provider_review','provider_rework',
    'published','consumer_integration','consumer_failed','verified_closed','cancelled','escalated','contract_changed',
    'scheduled','consolidated','consolidation_released','delivery_not_applicable','provider_task_held')) NOT VALID;

ALTER TABLE design_impl_reviews FORCE ROW LEVEL SECURITY;
ALTER TABLE capability_decisions FORCE ROW LEVEL SECURITY;
ALTER TABLE pull_requests FORCE ROW LEVEL SECURITY;
`.execute(db);
}
