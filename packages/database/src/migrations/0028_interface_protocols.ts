import { sql, type Kysely } from 'kysely';

/**
 * Interface protocols (PRD LIF-011; ADR-0044).
 *
 * - `interfaces.protocol` admits `asyncapi` (AsyncAPI 2.0–2.6 / 3.0 JSON documents) and
 *   `json_schema_event` (one JSON Schema Draft 2020-12 event payload) besides `openapi`.
 *   Existing interfaces keep the column default `openapi` (nothing to backfill: the column has
 *   been NOT NULL DEFAULT 'openapi' since 0003).
 * - The protocol is immutable: every published version, grant and dependency of an interface is
 *   interpreted under one protocol. `app_runtime` never had UPDATE on the column; a trigger also
 *   refuses the change for every other role.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE interfaces DROP CONSTRAINT interfaces_protocol_check;
ALTER TABLE interfaces ADD CONSTRAINT interfaces_protocol_check
  CHECK (protocol IN ('openapi', 'asyncapi', 'json_schema_event'));

CREATE FUNCTION interface_protocol_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.protocol IS DISTINCT FROM OLD.protocol THEN
    RAISE EXCEPTION 'the protocol of an interface cannot change' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION interface_protocol_immutable() FROM PUBLIC;
CREATE TRIGGER interfaces_protocol_immutable BEFORE UPDATE OF protocol ON interfaces
  FOR EACH ROW EXECUTE FUNCTION interface_protocol_immutable();
`.execute(db);
}
