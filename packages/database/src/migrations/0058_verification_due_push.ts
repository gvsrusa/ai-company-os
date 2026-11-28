import { sql, type Kysely } from 'kysely';

/**
 * Browser push for production verification follow-up (ADR-0072, amends ADR-0058).
 *
 * The work queue gains `verification_due`: a live production deployment with an active
 * remediation link awaiting its first post-release check, or whose deciding check relied on a
 * withdrawn link (ADR-0064/0068). A person may opt a browser in to it as its own kind (it is not
 * folded into another opt-in), and its deliveries name the deployment as their record. Only the
 * CHECK constraints of 0045 widen; RLS, grants and the claim function are unchanged.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE push_subscriptions DROP CONSTRAINT push_subscriptions_kinds_check;
ALTER TABLE push_subscriptions ADD CONSTRAINT push_subscriptions_kinds_check CHECK (
  cardinality(kinds) BETWEEN 1 AND 5
  AND kinds <@ ARRAY['approval','task_review','failed_run','blocked_task','verification_due']::text[]);

ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_kind_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_kind_check CHECK (
  kind IN ('approval','task_review','failed_run','blocked_task','verification_due'));

ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_record_type_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_record_type_check CHECK (record_type IN
  ('task','change_proposal','access_grant','capability_request','approval_request','deployment'));
-- A verification follow-up is about a deployment, and only it is.
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_verification_record_check CHECK (
  (kind = 'verification_due') = (record_type = 'deployment'));
`.execute(db);
}
