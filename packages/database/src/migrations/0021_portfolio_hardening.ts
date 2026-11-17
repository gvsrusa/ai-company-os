import { sql, type Kysely } from 'kysely';

/**
 * Portfolio hardening after review (ADR-0039 "Fix round 1"):
 *
 * - Fails clearly unless pg_trgm lives in the private `extensions` schema (an existing
 *   installation elsewhere would make `CREATE EXTENSION IF NOT EXISTS ... WITH SCHEMA extensions`
 *   in 0020 a silent no-op and `extensions.similarity` would not exist).
 * - capability_decisions: `consolidation_released` (the primary was cancelled, expired or
 *   rejected; the request is driven on its own again) and `delivery_not_applicable` (the primary's
 *   delivered version is not published for this request's environment; it stays unpublished).
 *   Both name the primary in `related_request_id`.
 * - interface_version_guard: `deprecated → deprecated` is refused too (a deprecation is recorded
 *   once; retire or leave it).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
DO $$
DECLARE ns text;
BEGIN
  SELECT n.nspname INTO ns FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
   WHERE e.extname = 'pg_trgm';
  IF ns IS DISTINCT FROM 'extensions' THEN
    RAISE EXCEPTION 'pg_trgm must be installed in schema "extensions" (found: %). Move it with ALTER EXTENSION pg_trgm SET SCHEMA extensions.', coalesce(ns, 'not installed');
  END IF;
END $$;

ALTER TABLE capability_decisions DROP CONSTRAINT capability_decisions_kind_check;
ALTER TABLE capability_decisions DROP CONSTRAINT capability_decisions_consolidated_shape;
ALTER TABLE capability_decisions
  ADD CONSTRAINT capability_decisions_kind_check CHECK (kind IN ('submitted','triage','accepted','rejected',
    'needs_clarification','clarified','alternative_proposed','provider_started','provider_review','provider_rework',
    'published','consumer_integration','consumer_failed','verified_closed','cancelled','escalated','contract_changed',
    'scheduled','consolidated','consolidation_released','delivery_not_applicable')),
  ADD CONSTRAINT capability_decisions_consolidated_shape CHECK (
    (kind IN ('consolidated','consolidation_released','delivery_not_applicable')) = (related_request_id IS NOT NULL));

CREATE OR REPLACE FUNCTION interface_version_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_lifecycle constant text[] := ARRAY['lifecycle','deprecated_at','sunset_date','replacement_version_id','retired_at','lifecycle_version'];
  v_order constant text[] := ARRAY['active','deprecated','retired'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'interface_versions rows are immutable' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (to_jsonb(NEW) - v_lifecycle) IS DISTINCT FROM (to_jsonb(OLD) - v_lifecycle) THEN
    RAISE EXCEPTION 'interface_versions rows are immutable' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.lifecycle = 'retired' THEN
    RAISE EXCEPTION 'a retired interface version cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF array_position(v_order, NEW.lifecycle) <> array_position(v_order, OLD.lifecycle) + 1 THEN
    RAISE EXCEPTION 'illegal interface version lifecycle transition % > %', OLD.lifecycle, NEW.lifecycle
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.lifecycle = 'retired' AND (NEW.deprecated_at, NEW.sunset_date, NEW.replacement_version_id)
     IS DISTINCT FROM (OLD.deprecated_at, OLD.sunset_date, OLD.replacement_version_id) THEN
    RAISE EXCEPTION 'retirement keeps the deprecation record' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.replacement_version_id IS NOT NULL AND EXISTS (SELECT 1 FROM interface_versions r
       WHERE r.id = NEW.replacement_version_id AND r.tenant_id = NEW.tenant_id AND r.lifecycle <> 'active') THEN
    RAISE EXCEPTION 'the replacement must be an active version' USING ERRCODE = 'check_violation';
  END IF;
  NEW.lifecycle_version := OLD.lifecycle_version + 1;
  RETURN NEW;
END $$;
`.execute(db);
}
