import { sql, type Kysely } from 'kysely';

/**
 * ADR-0124: an acceptance summary names the exact acceptance it records, and a summary rebuilt
 * after a recorded ingestion failure names that failure.
 *
 * - `knowledge_items.origin_transition_id`: the in_review → accepted transition a
 *   `task_completion` summary records, a transition of the item's own origin task (composite
 *   FK). At most one item per transition (partial unique index), so a rebuild can never write a
 *   second summary of one acceptance, even when two rebuilds race. Items written before this
 *   migration keep NULL (an acceptance whose ingestion failed has no item to backfill).
 * - `knowledge_items.rebuilt_from_failure_id`: the immutable ingestion failure a rebuilt summary
 *   recovers (composite FK); the failure row itself is kept unchanged.
 * - Both are content: the lifecycle guard keeps them immutable like the rest of an item.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- The new FKs' validation reads the tables as the owner, which FORCE RLS would hide; relaxed for
-- the owner inside this migration's transaction only (as in 0064, 0105).
ALTER TABLE knowledge_items NO FORCE ROW LEVEL SECURITY;
ALTER TABLE task_transitions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE knowledge_ingest_failures NO FORCE ROW LEVEL SECURITY;
ALTER TABLE knowledge_items
  ADD COLUMN origin_transition_id uuid,
  ADD COLUMN rebuilt_from_failure_id uuid,
  ADD CONSTRAINT knowledge_origin_transition_of_task
    CHECK (origin_transition_id IS NULL OR origin_task_id IS NOT NULL),
  ADD CONSTRAINT knowledge_rebuilt_names_transition
    CHECK (rebuilt_from_failure_id IS NULL OR origin_transition_id IS NOT NULL),
  ADD CONSTRAINT knowledge_origin_transition_fk
    FOREIGN KEY (tenant_id, company_id, origin_task_id, origin_transition_id)
    REFERENCES task_transitions (tenant_id, company_id, task_id, id),
  ADD CONSTRAINT knowledge_rebuilt_failure_fk
    FOREIGN KEY (tenant_id, company_id, rebuilt_from_failure_id)
    REFERENCES knowledge_ingest_failures (tenant_id, company_id, id);
ALTER TABLE knowledge_items FORCE ROW LEVEL SECURITY;
ALTER TABLE task_transitions FORCE ROW LEVEL SECURITY;
ALTER TABLE knowledge_ingest_failures FORCE ROW LEVEL SECURITY;

CREATE UNIQUE INDEX knowledge_items_origin_transition ON knowledge_items (tenant_id, origin_transition_id)
  WHERE origin_transition_id IS NOT NULL;

-- The origin is content too: immutable like the rest of an item (0012, extended).
CREATE OR REPLACE FUNCTION knowledge_lifecycle_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pair text := OLD.status || '>' || NEW.status;
BEGIN
  IF OLD.status IN ('invalidated','superseded') THEN
    RAISE EXCEPTION 'a % knowledge item is closed', OLD.status USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.company_id, NEW.scope_type, NEW.scope_id, NEW.kind, NEW.title, NEW.body, NEW.source_type,
      NEW.source_uri, NEW.source_revision, NEW.captured_at, NEW.valid_until, NEW.classification,
      NEW.author_type, NEW.author_id, NEW.origin_task_id, NEW.origin_interface_version_id,
      NEW.origin_transition_id, NEW.rebuilt_from_failure_id)
     IS DISTINCT FROM
     (OLD.company_id, OLD.scope_type, OLD.scope_id, OLD.kind, OLD.title, OLD.body, OLD.source_type,
      OLD.source_uri, OLD.source_revision, OLD.captured_at, OLD.valid_until, OLD.classification,
      OLD.author_type, OLD.author_id, OLD.origin_task_id, OLD.origin_interface_version_id,
      OLD.origin_transition_id, OLD.rebuilt_from_failure_id) THEN
    RAISE EXCEPTION 'knowledge content is immutable; supersede the item instead' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status <> OLD.status AND pair NOT IN ('current>stale','stale>current','current>invalidated',
      'stale>invalidated','current>superseded','stale>superseded') THEN
    RAISE EXCEPTION 'illegal knowledge transition %', pair USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
`.execute(db);
}
