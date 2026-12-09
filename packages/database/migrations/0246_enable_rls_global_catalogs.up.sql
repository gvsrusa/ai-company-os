ALTER TABLE platform_stop_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_stop_decisions FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_stop_decisions_operator ON platform_stop_decisions FOR ALL TO aicos_owner
  USING (true) WITH CHECK (true);

ALTER TABLE artifact_renderer_retirements ENABLE ROW LEVEL SECURITY;
ALTER TABLE artifact_renderer_retirements FORCE ROW LEVEL SECURITY;
CREATE POLICY artifact_renderer_retirements_read ON artifact_renderer_retirements FOR SELECT TO app_runtime
  USING (true);
CREATE POLICY artifact_renderer_retirements_operator ON artifact_renderer_retirements FOR ALL TO aicos_owner
  USING (true) WITH CHECK (true);
