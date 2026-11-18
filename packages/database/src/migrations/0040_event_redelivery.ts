import { sql, type Kysely } from 'kysely';

/**
 * Redelivery of dead-lettered events (INT-012 follow-up; ADR-0048).
 *
 * - event_deliveries.round: every delivery attempt belongs to a round. Round 1 is the original
 *   delivery; a person may start a new round for a (subscription, event) only after the latest
 *   round dead-lettered. Each round has up to 8 attempts with the same backoff.
 * - event_redeliveries: one immutable row per requested round (who asked and when). The insert is
 *   checked here, not only in the API: the subscription must be active, the round must follow the
 *   latest recorded round, and that round must have dead-lettered.
 * - After the insert a definer trigger puts the outbox event back in the relay's queue (published
 *   cleared, due now). It touches only that one event of the inserting tenant; nothing else can
 *   reach the outbox through it.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE event_deliveries ADD COLUMN round integer NOT NULL DEFAULT 1 CHECK (round BETWEEN 1 AND 20);
ALTER TABLE event_deliveries DROP CONSTRAINT event_deliveries_tenant_id_event_id_subscription_id_attempt_key;
ALTER TABLE event_deliveries ADD CONSTRAINT event_deliveries_round_attempt_key
  UNIQUE (tenant_id, event_id, subscription_id, round, attempt);

CREATE TABLE event_redeliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  subscription_id uuid NOT NULL,
  event_id uuid NOT NULL,
  round integer NOT NULL CHECK (round BETWEEN 2 AND 20),
  requested_by uuid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, event_id, subscription_id, round),
  FOREIGN KEY (tenant_id, company_id, subscription_id) REFERENCES event_subscriptions (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, event_id) REFERENCES outbox_events (tenant_id, id)
);
CREATE TRIGGER event_redeliveries_immutable BEFORE UPDATE OR DELETE ON event_redeliveries
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- A new round only for an active subscription, directly after a dead-lettered round.
CREATE FUNCTION event_redelivery_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_latest integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM event_subscriptions s
                  WHERE s.tenant_id = NEW.tenant_id AND s.company_id = NEW.company_id
                    AND s.id = NEW.subscription_id AND s.status = 'active') THEN
    RAISE EXCEPTION 'only an active subscription can be redelivered to' USING ERRCODE = 'check_violation';
  END IF;
  SELECT max(d.round) INTO v_latest FROM event_deliveries d
   WHERE d.tenant_id = NEW.tenant_id AND d.event_id = NEW.event_id
     AND d.subscription_id = NEW.subscription_id;
  IF v_latest IS NULL OR NEW.round <> v_latest + 1 OR NOT EXISTS (
      SELECT 1 FROM event_deliveries d
       WHERE d.tenant_id = NEW.tenant_id AND d.event_id = NEW.event_id
         AND d.subscription_id = NEW.subscription_id AND d.round = v_latest
         AND d.outcome = 'dead_lettered') THEN
    RAISE EXCEPTION 'a redelivery follows a dead-lettered round' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION event_redelivery_guard() FROM PUBLIC;
CREATE TRIGGER event_redeliveries_guard BEFORE INSERT ON event_redeliveries
  FOR EACH ROW EXECUTE FUNCTION event_redelivery_guard();

-- Queues the one event again for the relay (definer: members cannot update the outbox).
CREATE POLICY outbox_events_redeliver_read ON outbox_events FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'event-redelivery');
CREATE POLICY outbox_events_redeliver ON outbox_events FOR UPDATE TO aicos_owner
  USING (current_setting('app.definer', true) = 'event-redelivery')
  WITH CHECK (current_setting('app.definer', true) = 'event-redelivery');
CREATE FUNCTION event_redelivery_queue() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM set_config('app.definer', 'event-redelivery', true);
  UPDATE public.outbox_events o
     SET published_at = NULL,
         next_attempt_at = CASE WHEN o.published_at IS NULL THEN LEAST(o.next_attempt_at, now()) ELSE now() END
   WHERE o.tenant_id = NEW.tenant_id AND o.id = NEW.event_id;
  PERFORM set_config('app.definer', '', true);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION event_redelivery_queue() FROM PUBLIC;
CREATE TRIGGER event_redeliveries_queue AFTER INSERT ON event_redeliveries
  FOR EACH ROW EXECUTE FUNCTION event_redelivery_queue();

ALTER TABLE event_redeliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_redeliveries FORCE ROW LEVEL SECURITY;
REVOKE ALL ON event_redeliveries FROM PUBLIC, app_runtime, aicos_worker;
CREATE POLICY event_redeliveries_runtime ON event_redeliveries FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
-- People request redeliveries for themselves; the relay's service principal never does.
CREATE POLICY event_redeliveries_request ON event_redeliveries FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND requested_by = auth.current_user_id()
              AND (SELECT auth.current_user_kind()) = 'human');
GRANT SELECT ON event_redeliveries TO app_runtime;
GRANT INSERT (tenant_id, company_id, subscription_id, event_id, round, requested_by)
  ON event_redeliveries TO app_runtime;
`.execute(db);
}
