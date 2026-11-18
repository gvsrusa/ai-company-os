import { sql, type Kysely } from 'kysely';

/**
 * Quality-aware routing from human review outcomes (PRD RUN-009, ADR-0034 amendment).
 *
 * model_quality_stats: one immutable row per run whose task a person reviewed, attributed to the
 * route that served the run's final model step. `accepted` is a positive signal, `rework`
 * (in_review -> ready) a negative one. Written by the API in the transition's own transaction
 * (no worker write), read for `observed` routing within the same company only. At most one
 * outcome per run, so a run is never counted twice.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE TABLE model_quality_stats (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  run_id uuid NOT NULL,
  route text NOT NULL CHECK (route ~ '^[a-z0-9-]+:[A-Za-z0-9._:/-]{1,100}$'),
  outcome text NOT NULL CHECK (outcome IN ('accepted','rework')),
  reviewed_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, run_id),
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id)
);
CREATE INDEX model_quality_stats_route_idx ON model_quality_stats (tenant_id, company_id, route, created_at DESC);
CREATE TRIGGER model_quality_stats_immutable BEFORE UPDATE OR DELETE ON model_quality_stats FOR EACH ROW EXECUTE FUNCTION immutable_row();
ALTER TABLE model_quality_stats ENABLE ROW LEVEL SECURITY;
ALTER TABLE model_quality_stats FORCE ROW LEVEL SECURITY;
CREATE POLICY model_quality_stats_runtime ON model_quality_stats FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
REVOKE ALL ON model_quality_stats FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT ON model_quality_stats TO app_runtime;
`.execute(db);
}
