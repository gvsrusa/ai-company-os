import { sql, type Kysely } from 'kysely';

/**
 * Final-review hardening (PRD completion).
 *
 * - `tracker_links_definer` (0026) was FOR ALL under the shared `app.definer = 'webhook'` value,
 *   so any SECURITY DEFINER webhook path could insert or delete tracker links. It is narrowed to
 *   what `auth.flag_tracker_links` needs: SELECT (its WHERE reads the row) and UPDATE (the flag).
 * - `capability_decisions.kind` admits `consumer_task_held`: a published delivery leaves a
 *   consumer task blocked while another of its dependencies is still open (ORG-003, CAP-005).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
DROP POLICY tracker_links_definer ON tracker_links;
CREATE POLICY tracker_links_definer_read ON tracker_links FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'webhook');
CREATE POLICY tracker_links_definer_flag ON tracker_links FOR UPDATE TO aicos_owner
  USING (current_setting('app.definer', true) = 'webhook')
  WITH CHECK (current_setting('app.definer', true) = 'webhook');

ALTER TABLE capability_decisions DROP CONSTRAINT capability_decisions_kind_check;
ALTER TABLE capability_decisions
  ADD CONSTRAINT capability_decisions_kind_check CHECK (kind IN ('submitted','triage','accepted','rejected',
    'needs_clarification','clarified','alternative_proposed','provider_started','provider_review','provider_rework',
    'published','consumer_integration','consumer_failed','verified_closed','cancelled','escalated','contract_changed',
    'scheduled','consolidated','consolidation_released','delivery_not_applicable','provider_task_held',
    'consumer_task_held'));
`.execute(db);
}
