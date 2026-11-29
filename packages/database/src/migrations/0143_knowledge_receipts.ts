import { sql, type Kysely } from 'kysely';

/**
 * ADR-0160: knowledge receipts. One row per item version a `knowledge_search` call returned to
 * a run, written in the same transaction as the call's TOOL_SUCCEEDED event: the run, the
 * event's sequence (one call), the result position (1-10), the immutable item-version id and
 * the version's freshness at retrieval. References only: no title, body or excerpt is copied.
 *
 * - The success event must exist first (composite FK to run_events), so a receipt never stands
 *   without its committed event, and a rolled-back call leaves neither.
 * - The worker writes only its own run's receipts, for a knowledge_search success event of that
 *   run, of an item version it can read (its run's company, never restricted). Rows are
 *   immutable.
 * - Members read receipts only for item versions they can read (knowledge_items RLS, so
 *   restricted versions stay owner/admin-only); a restricting successor is applied by the reads.
 * - Successful knowledge_search events recorded before this migration carry no receipts; new
 *   ones carry a `knowledgeReceipts` marker in their payload. A partial index lets the knowledge
 *   page count a company's earlier, unrecorded searches without walking every event.
 *
 * New table and an index only: existing rows are not changed.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE TABLE knowledge_receipts (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  run_id uuid NOT NULL,
  event_seq integer NOT NULL CHECK (event_seq >= 0),
  position smallint NOT NULL CHECK (position BETWEEN 1 AND 10),
  knowledge_item_id uuid NOT NULL,
  item_status text NOT NULL CHECK (item_status IN ('current','stale')),
  age_days integer NOT NULL CHECK (age_days >= 0),
  expired boolean NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, run_id, event_seq, position),
  UNIQUE (tenant_id, run_id, event_seq, knowledge_item_id),
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, run_id, event_seq) REFERENCES run_events (tenant_id, run_id, seq),
  FOREIGN KEY (tenant_id, company_id, knowledge_item_id)
    REFERENCES knowledge_items (tenant_id, company_id, id)
);
CREATE INDEX knowledge_receipts_item_idx
  ON knowledge_receipts (tenant_id, knowledge_item_id, received_at DESC, run_id);
CREATE TRIGGER knowledge_receipts_immutable BEFORE UPDATE OR DELETE ON knowledge_receipts
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE knowledge_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge_receipts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON knowledge_receipts FROM PUBLIC, app_runtime, aicos_worker;

-- ------------------------------------------------------------------ RLS: members (read only)
-- The item subquery runs under knowledge_items RLS: a version the reader cannot read hides
-- its receipts too.
CREATE POLICY knowledge_receipts_read ON knowledge_receipts FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM knowledge_items k
                      WHERE k.tenant_id = knowledge_receipts.tenant_id
                        AND k.id = knowledge_receipts.knowledge_item_id));
GRANT SELECT ON knowledge_receipts TO app_runtime;

-- ------------------------------------------------------------------ RLS: the run's worker
CREATE POLICY knowledge_receipts_worker_read ON knowledge_receipts FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id() AND run_id = auth.current_run_id());
CREATE POLICY knowledge_receipts_worker_insert ON knowledge_receipts FOR INSERT TO aicos_worker
  WITH CHECK (tenant_id = auth.current_tenant_id() AND run_id = auth.current_run_id()
              AND company_id = (SELECT r.company_id FROM agent_runs r WHERE r.id = auth.current_run_id())
              AND EXISTS (SELECT 1 FROM run_events e
                           WHERE e.tenant_id = knowledge_receipts.tenant_id
                             AND e.run_id = knowledge_receipts.run_id
                             AND e.seq = knowledge_receipts.event_seq
                             AND e.type = 'TOOL_SUCCEEDED'
                             AND e.payload->>'tool' = 'knowledge_search')
              AND EXISTS (SELECT 1 FROM knowledge_items k
                           WHERE k.tenant_id = knowledge_receipts.tenant_id
                             AND k.id = knowledge_receipts.knowledge_item_id));
GRANT SELECT, INSERT ON knowledge_receipts TO aicos_worker;

-- Successful knowledge_search calls per company (receipt history: recorded or not).
CREATE INDEX run_events_knowledge_search_idx ON run_events (tenant_id, company_id)
  WHERE type = 'TOOL_SUCCEEDED' AND payload->>'tool' = 'knowledge_search';
`.execute(db);
}
