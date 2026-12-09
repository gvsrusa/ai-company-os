CREATE OR REPLACE FUNCTION comparison_publication_guard() RETURNS trigger LANGUAGE plpgsql
  SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.kind = 'publication' THEN
    PERFORM public.comparison_publication_fence(NEW.tenant_id, NEW.run_id);
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION comparison_evidence_guard() RETURNS trigger LANGUAGE plpgsql
  SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM public.comparison_publication_fence(NEW.tenant_id, NEW.run_id);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION comparison_evidence_guard() FROM PUBLIC;

DROP TRIGGER task_publication_evidence_comparison ON task_publication_evidence;
CREATE TRIGGER task_publication_evidence_comparison BEFORE INSERT ON task_publication_evidence
  FOR EACH ROW EXECUTE FUNCTION comparison_evidence_guard();
