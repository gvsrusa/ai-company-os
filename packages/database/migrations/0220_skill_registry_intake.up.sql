/**
 * ADR-0234 (Cowork 25): import a digest-pinned public skill through local review.
 *
 * A registry import is a 06b intake (migration 0209) whose source is an operator-approved,
 * read-only public registry. The API downloads exactly one listed version, verifies the bytes
 * against the digest the registry lists for it, and passes them through the same normalization
 * and manifest verification as an uploaded ZIP. Staging lifetime (24 h), selection of the reviewed
 * local digest, approval, installation and revocation are 0209/0204's records, unchanged. A
 * registry publisher name or reputation score is recorded as a claim with its source; it supplies
 * no local approval.
 *
 * - `skill_intakes.source_kind` gains `registry`.
 * - `skill_registry_provenance`: immutable. One per registry intake, linked to its single intake
 *   item: registry identity, package and version, publisher claim, the digest the registry
 *   listed (an upstream claim), the digest computed locally over the downloaded bytes (equal to
 *   the claim, or nothing was stored), the local normalized package digest (null when the package
 *   was rejected), the optional reputation value with its source and observation time, and when
 *   it was observed.
 * - `skill_registry_latest_digest`: the digest most recently observed for one registry version in
 *   the caller's company, across every member's imports (content-free). A selection of a
 *   registry item whose version has since been observed with other bytes is refused: changed
 *   bytes need a fresh review.
 */
ALTER TABLE skill_intakes DROP CONSTRAINT skill_intakes_source_kind_check;
ALTER TABLE skill_intakes ADD CONSTRAINT skill_intakes_source_kind_check
  CHECK (source_kind IN ('folder', 'parent', 'zip', 'skillMd', 'registry'));

CREATE TABLE skill_registry_provenance (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  intake_id uuid NOT NULL,
  item_id uuid NOT NULL,
  registry_id text NOT NULL CHECK (registry_id ~ '^[a-z][a-z0-9-]{1,62}$'),
  registry_origin text NOT NULL CHECK (char_length(registry_origin) BETWEEN 1 AND 300),
  package_name text NOT NULL CHECK (package_name ~ '^[a-z0-9][a-z0-9._-]{0,99}$'),
  version text NOT NULL CHECK (version ~ '^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$'),
  publisher_claim text NOT NULL CHECK (char_length(publisher_claim) BETWEEN 1 AND 120),
  -- What the registry listed for this version (a claim) and what was computed here.
  upstream_digest text NOT NULL CHECK (upstream_digest ~ '^sha256:[0-9a-f]{64}$'),
  download_digest text NOT NULL CHECK (download_digest ~ '^sha256:[0-9a-f]{64}$'),
  download_bytes integer NOT NULL CHECK (download_bytes BETWEEN 1 AND 524288),
  -- The local normalized package digest of the intake item (null when it was rejected).
  package_digest text CHECK (package_digest ~ '^sha256:[0-9a-f]{64}$'),
  published_at timestamptz,
  reputation_value numeric CHECK (reputation_value >= 0 AND reputation_value <= 1000000),
  reputation_source text CHECK (char_length(reputation_source) BETWEEN 1 AND 120),
  reputation_observed_at timestamptz,
  observed_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  -- Only a verified download is ever recorded.
  CHECK (download_digest = upstream_digest),
  CHECK ((reputation_value IS NULL) = (reputation_source IS NULL)
         AND (reputation_value IS NULL) = (reputation_observed_at IS NULL)),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, intake_id),
  UNIQUE (tenant_id, item_id),
  FOREIGN KEY (tenant_id, company_id, intake_id, item_id)
    REFERENCES skill_intake_items (tenant_id, company_id, intake_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX skill_registry_provenance_locator_idx
  ON skill_registry_provenance (tenant_id, company_id, registry_id, package_name, version, observed_at);
CREATE TRIGGER skill_registry_provenance_immutable BEFORE UPDATE OR DELETE ON skill_registry_provenance
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- Provenance names a registry intake of its own author and that intake's item, with the item's
-- exact local digest. Runs as the writer.
CREATE FUNCTION skill_registry_provenance_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
      SELECT 1 FROM skill_intakes s
        JOIN skill_intake_items i ON i.tenant_id = s.tenant_id AND i.intake_id = s.id
       WHERE s.tenant_id = NEW.tenant_id AND s.company_id = NEW.company_id AND s.id = NEW.intake_id
         AND i.id = NEW.item_id AND s.source_kind = 'registry' AND s.publisher_kind = 'thirdParty'
         AND s.created_by = NEW.created_by
         AND i.package_digest IS NOT DISTINCT FROM NEW.package_digest) THEN
    RAISE EXCEPTION 'registry provenance names its own registry intake item and its exact digest'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION skill_registry_provenance_check() FROM PUBLIC;
CREATE TRIGGER skill_registry_provenance_check BEFORE INSERT ON skill_registry_provenance
  FOR EACH ROW EXECUTE FUNCTION skill_registry_provenance_check();

ALTER TABLE skill_registry_provenance ENABLE ROW LEVEL SECURITY;
ALTER TABLE skill_registry_provenance FORCE ROW LEVEL SECURITY;

-- Visible exactly when its intake is (the author's and the reviewers').
CREATE POLICY skill_registry_provenance_read ON skill_registry_provenance FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM skill_intakes s
                      WHERE s.tenant_id = skill_registry_provenance.tenant_id
                        AND s.id = skill_registry_provenance.intake_id));
CREATE POLICY skill_registry_provenance_insert ON skill_registry_provenance FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner', 'admin', 'member')
              AND EXISTS (SELECT 1 FROM skill_intakes s
                           WHERE s.tenant_id = skill_registry_provenance.tenant_id
                             AND s.id = skill_registry_provenance.intake_id
                             AND s.created_by = auth.current_user_id()));

REVOKE ALL ON skill_registry_provenance FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT,
  INSERT (tenant_id, company_id, intake_id, item_id, registry_id, registry_origin, package_name,
          version, publisher_claim, upstream_digest, download_digest, download_bytes,
          package_digest, published_at, reputation_value, reputation_source,
          reputation_observed_at, created_by)
  ON skill_registry_provenance TO app_runtime;

-- ------------------------------------------------------------------ latest observed bytes
CREATE POLICY skill_registry_provenance_latest ON skill_registry_provenance FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'skill-registry-latest'
         AND tenant_id = auth.current_tenant_id());

-- The download digest most recently observed for one registry version in one company of the
-- caller's tenant, by any member (content-free: a digest only). Null when never observed or when
-- the caller is not an active member.
CREATE FUNCTION skill_registry_latest_digest(p_company uuid, p_registry text, p_package text,
                                             p_version text) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text; v_out text;
BEGIN
  IF auth.current_tenant_id() IS NULL OR NOT auth.is_active_member() THEN
    RETURN NULL;
  END IF;
  v_prev := coalesce(current_setting('app.definer', true), '');
  PERFORM set_config('app.definer', 'skill-registry-latest', true);
  SELECT p.download_digest INTO v_out
    FROM public.skill_registry_provenance p
   WHERE p.tenant_id = auth.current_tenant_id() AND p.company_id = p_company
     AND p.registry_id = p_registry AND p.package_name = p_package AND p.version = p_version
   ORDER BY p.observed_at DESC, p.id DESC LIMIT 1;
  PERFORM set_config('app.definer', v_prev, true);
  RETURN v_out;
END $$;
REVOKE ALL ON FUNCTION skill_registry_latest_digest(uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION skill_registry_latest_digest(uuid, text, text, text) TO app_runtime;

-- A selection of a registry item installs only bytes that are still the latest observed for
-- that version: if a later import saw other bytes, the earlier review no longer stands.
CREATE FUNCTION skill_registry_selection_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
DECLARE v_p record; v_latest text;
BEGIN
  SELECT company_id, registry_id, package_name, version, download_digest INTO v_p
    FROM skill_registry_provenance
   WHERE tenant_id = NEW.tenant_id AND item_id = NEW.item_id;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  v_latest := skill_registry_latest_digest(v_p.company_id, v_p.registry_id, v_p.package_name,
                                           v_p.version);
  IF v_latest IS DISTINCT FROM v_p.download_digest THEN
    RAISE EXCEPTION 'skill_upstream_changed: the registry has since served other bytes for this version'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION skill_registry_selection_check() FROM PUBLIC;
CREATE TRIGGER skill_intake_selections_registry_check BEFORE INSERT ON skill_intake_selections
  FOR EACH ROW EXECUTE FUNCTION skill_registry_selection_check();
