/**
 * ADR-0222 (Cowork 05b): manage an installed assistant and its picker defaults.
 *
 * An installed assistant is an existing employee (`agents`); its status and version stay the
 * authority for active/paused eligibility. This migration adds:
 *
 * - `assistant_settings`: the company-shared presentation of one employee (approved avatar or
 *   one emoji, bounded prompt suggestions, picker position) with its own revision. Owners and
 *   admins (agent.manage) write it; every active member reads it.
 * - `assistant_orders`: one order revision per company, so a reorder or a duplicate from a stale
 *   tab is refused instead of silently interleaving.
 * - `assistant_lineage`: the immutable edge from a duplicate to the installed source employee and
 *   the exact revision (employee version, settings revision, instructions digest and any template
 *   lineage) it was copied from. A duplicate is its own employee: it never reuses the template's
 *   unique blueprint key (its blueprint columns stay NULL), and the trigger refuses an edge that
 *   does not match the source's real revision at the time of the copy.
 * - `assistant_picker_defaults`: one person's remembered model / permission / reasoning choices
 *   for one employee in one destination (the company, or one of its projects). Rows are visible
 *   and writable only by that person. `fixed` carries a value; `lastUsed` carries none and is
 *   resolved from the last values recorded after an authorized use.
 *
 * Existing employees receive a deterministic display order (creation time, then id) and no
 * preference row: the absence of a row means the safe defaults (last used model, ask before each
 * tool use, last used reasoning) that are revalidated at use.
 */
CREATE FUNCTION assistant_suggestions_valid(s text[]) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
  AS $$ SELECT cardinality(s) <= 6
           AND NOT EXISTS (SELECT 1 FROM unnest(s) x
                            WHERE x IS NULL OR char_length(x) NOT BETWEEN 1 AND 500
                               OR x ~ '^\s' OR x ~ '\s$') $$;
REVOKE ALL ON FUNCTION assistant_suggestions_valid(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION assistant_suggestions_valid(text[]) TO app_runtime;

CREATE TABLE assistant_orders (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, company_id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES memberships (tenant_id, user_id)
);

CREATE TABLE assistant_settings (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  avatar text NOT NULL DEFAULT 'initials' CHECK (avatar IN ('initials', 'chip', 'spark', 'eye')),
  emoji text CHECK (emoji IS NULL OR (char_length(emoji) BETWEEN 1 AND 8
                                      AND octet_length(emoji) <= 32 AND emoji !~ '[\x01-\x7F\s]')),
  suggestions text[] NOT NULL DEFAULT '{}' CHECK (assistant_suggestions_valid(suggestions)),
  -- NULL: not placed yet (shown after the placed ones, oldest first).
  position integer CHECK (position >= 0),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, company_id, agent_id),
  FOREIGN KEY (tenant_id, company_id, agent_id) REFERENCES agents (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES memberships (tenant_id, user_id),
  CONSTRAINT assistant_settings_position UNIQUE (tenant_id, company_id, position)
    DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE assistant_lineage (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  source_agent_id uuid NOT NULL,
  source_agent_version integer NOT NULL CHECK (source_agent_version > 0),
  source_settings_revision integer NOT NULL CHECK (source_settings_revision >= 0),
  source_instructions_digest text NOT NULL
    CHECK (source_instructions_digest ~ '^sha256:[0-9a-f]{64}$'),
  source_blueprint_version_id uuid,
  source_blueprint_key text,
  duplicated_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, agent_id),
  CHECK (agent_id <> source_agent_id),
  CHECK ((source_blueprint_version_id IS NULL) = (source_blueprint_key IS NULL)),
  FOREIGN KEY (tenant_id, company_id, agent_id) REFERENCES agents (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, source_agent_id) REFERENCES agents (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, source_blueprint_version_id) REFERENCES blueprint_versions (tenant_id, id),
  FOREIGN KEY (tenant_id, duplicated_by) REFERENCES memberships (tenant_id, user_id)
);

-- The edge must name the source's real revision and the duplicate must hold no template key.
-- Runs as the inserting role: under RLS a row it cannot see fails the check.
CREATE FUNCTION assistant_lineage_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM agents s
     WHERE s.tenant_id = NEW.tenant_id AND s.company_id = NEW.company_id AND s.id = NEW.source_agent_id
       AND s.version = NEW.source_agent_version
       AND s.instructions_digest = NEW.source_instructions_digest
       AND s.blueprint_version_id IS NOT DISTINCT FROM NEW.source_blueprint_version_id
       AND s.blueprint_key IS NOT DISTINCT FROM NEW.source_blueprint_key
  ) THEN
    RAISE EXCEPTION 'an assistant lineage edge must name the source''s current revision'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM agents d
     WHERE d.tenant_id = NEW.tenant_id AND d.company_id = NEW.company_id AND d.id = NEW.agent_id
       AND d.blueprint_key IS NULL AND d.blueprint_version_id IS NULL
  ) THEN
    RAISE EXCEPTION 'a duplicate assistant never holds a template key'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION assistant_lineage_check() FROM PUBLIC;
CREATE TRIGGER assistant_lineage_check BEFORE INSERT ON assistant_lineage
  FOR EACH ROW EXECUTE FUNCTION assistant_lineage_check();
CREATE TRIGGER assistant_lineage_immutable BEFORE UPDATE OR DELETE ON assistant_lineage
  FOR EACH ROW EXECUTE FUNCTION immutable_row();
CREATE INDEX assistant_lineage_source_idx
  ON assistant_lineage (tenant_id, company_id, source_agent_id);

CREATE TABLE assistant_picker_defaults (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  user_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  -- NULL: the company as a whole; otherwise one of its projects.
  project_id uuid,
  model_mode text NOT NULL DEFAULT 'lastUsed' CHECK (model_mode IN ('fixed', 'lastUsed')),
  model_value text CHECK (model_value ~ '^[a-z0-9-]+:[A-Za-z0-9._:/-]{1,100}$'),
  permission_mode text NOT NULL DEFAULT 'fixed' CHECK (permission_mode IN ('fixed', 'lastUsed')),
  permission_value text DEFAULT 'ask' CHECK (permission_value IN ('ask', 'autoReadOnly')),
  reasoning_mode text NOT NULL DEFAULT 'lastUsed' CHECK (reasoning_mode IN ('fixed', 'lastUsed')),
  reasoning_value text CHECK (reasoning_value IN ('low', 'medium', 'high')),
  last_model text CHECK (last_model ~ '^[a-z0-9-]+:[A-Za-z0-9._:/-]{1,100}$'),
  last_permission text CHECK (last_permission IN ('ask', 'autoReadOnly')),
  last_reasoning text CHECK (last_reasoning IN ('low', 'medium', 'high')),
  last_used_at timestamptz,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((model_mode = 'fixed') = (model_value IS NOT NULL)),
  CHECK ((permission_mode = 'fixed') = (permission_value IS NOT NULL)),
  CHECK ((reasoning_mode = 'fixed') = (reasoning_value IS NOT NULL)),
  CONSTRAINT assistant_picker_defaults_scope
    UNIQUE NULLS NOT DISTINCT (tenant_id, company_id, user_id, agent_id, project_id),
  FOREIGN KEY (tenant_id, company_id, agent_id) REFERENCES agents (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id)
);

-- Deterministic order for the employees that exist now; later employees are placed when the
-- company's order is next saved (until then they follow, oldest first).
ALTER TABLE agents NO FORCE ROW LEVEL SECURITY;
INSERT INTO assistant_settings (tenant_id, company_id, agent_id, position)
SELECT tenant_id, company_id, id,
       (row_number() OVER (PARTITION BY tenant_id, company_id ORDER BY created_at, id) - 1)::int
  FROM agents WHERE status <> 'retired';
INSERT INTO assistant_orders (tenant_id, company_id)
SELECT DISTINCT tenant_id, company_id FROM assistant_settings;
ALTER TABLE agents FORCE ROW LEVEL SECURITY;

ALTER TABLE assistant_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE assistant_orders FORCE ROW LEVEL SECURITY;
ALTER TABLE assistant_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE assistant_settings FORCE ROW LEVEL SECURITY;
ALTER TABLE assistant_lineage ENABLE ROW LEVEL SECURITY;
ALTER TABLE assistant_lineage FORCE ROW LEVEL SECURITY;
ALTER TABLE assistant_picker_defaults ENABLE ROW LEVEL SECURITY;
ALTER TABLE assistant_picker_defaults FORCE ROW LEVEL SECURITY;

-- Company-shared rows: every active member reads; only active owners/admins write, as themselves.
CREATE POLICY assistant_orders_read ON assistant_orders FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY assistant_orders_insert ON assistant_orders FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND updated_by = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner', 'admin'));
CREATE POLICY assistant_orders_update ON assistant_orders FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner', 'admin'))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND updated_by = auth.current_user_id());

CREATE POLICY assistant_settings_read ON assistant_settings FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY assistant_settings_insert ON assistant_settings FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND updated_by = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner', 'admin'));
CREATE POLICY assistant_settings_update ON assistant_settings FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner', 'admin'))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND updated_by = auth.current_user_id());

CREATE POLICY assistant_lineage_read ON assistant_lineage FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY assistant_lineage_insert ON assistant_lineage FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND duplicated_by = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner', 'admin'));

-- Personal rows: only the person they belong to, while an active member.
CREATE POLICY assistant_picker_defaults_own ON assistant_picker_defaults FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND user_id = auth.current_user_id())
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id());

REVOKE ALL ON assistant_orders, assistant_settings, assistant_lineage, assistant_picker_defaults
  FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT (tenant_id, company_id, revision, updated_by),
  UPDATE (revision, updated_by, updated_at) ON assistant_orders TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, agent_id, avatar, emoji, suggestions, position, revision, updated_by),
  UPDATE (avatar, emoji, suggestions, position, revision, updated_by, updated_at)
  ON assistant_settings TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, agent_id, source_agent_id, source_agent_version,
          source_settings_revision, source_instructions_digest, source_blueprint_version_id,
          source_blueprint_key, duplicated_by)
  ON assistant_lineage TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, user_id, agent_id, project_id, model_mode, model_value,
          permission_mode, permission_value, reasoning_mode, reasoning_value, last_model,
          last_permission, last_reasoning, last_used_at, revision),
  UPDATE (model_mode, model_value, permission_mode, permission_value, reasoning_mode,
          reasoning_value, last_model, last_permission, last_reasoning, last_used_at, revision,
          updated_at)
  ON assistant_picker_defaults TO app_runtime;
