/**
 * Planning runs may use the founder's stored model credential (ADR-0067).
 *
 * The run-bound worker (aicos_worker, app.run_id = plan_drafts.planning_run_id) may read — and
 * record the use of — exactly one kind of secret: the one named by the `vault:` credential of a
 * company model endpoint that one of the draft's recorded routes names, while that draft is
 * still generating. Nothing else of the company's secret store is visible to a planning run
 * (unlike an agent run, which sees its company's secrets), no other company's or tenant's, and
 * nothing at all once the draft is ready or failed.
 *
 * Routes are matched exactly (`openai-compatible:<alias>:<model>`; aliases contain no `:`), never
 * with LIKE, so no character of an alias acts as a wildcard. Column grants are those of 0031.
 */
CREATE POLICY tenant_secrets_worker_planning_read ON tenant_secrets FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id() AND EXISTS (
    SELECT 1
      FROM plan_drafts d
      JOIN model_endpoints e ON e.tenant_id = d.tenant_id AND e.company_id = d.company_id
     CROSS JOIN LATERAL unnest(d.model_routes) AS mr(route)
     WHERE d.planning_run_id = auth.current_run_id()
       AND d.tenant_id = tenant_secrets.tenant_id
       AND d.company_id = tenant_secrets.company_id
       AND d.status = 'generating'
       AND split_part(mr.route, ':', 1) = 'openai-compatible'
       AND split_part(mr.route, ':', 2) = e.alias
       AND e.credential_ref = 'vault:' || tenant_secrets.name));
CREATE POLICY tenant_secrets_worker_planning_used ON tenant_secrets FOR UPDATE TO aicos_worker
  USING (tenant_id = auth.current_tenant_id() AND EXISTS (
    SELECT 1
      FROM plan_drafts d
      JOIN model_endpoints e ON e.tenant_id = d.tenant_id AND e.company_id = d.company_id
     CROSS JOIN LATERAL unnest(d.model_routes) AS mr(route)
     WHERE d.planning_run_id = auth.current_run_id()
       AND d.tenant_id = tenant_secrets.tenant_id
       AND d.company_id = tenant_secrets.company_id
       AND d.status = 'generating'
       AND split_part(mr.route, ':', 1) = 'openai-compatible'
       AND split_part(mr.route, ':', 2) = e.alias
       AND e.credential_ref = 'vault:' || tenant_secrets.name)) WITH CHECK (tenant_id = auth.current_tenant_id() AND EXISTS (
    SELECT 1
      FROM plan_drafts d
      JOIN model_endpoints e ON e.tenant_id = d.tenant_id AND e.company_id = d.company_id
     CROSS JOIN LATERAL unnest(d.model_routes) AS mr(route)
     WHERE d.planning_run_id = auth.current_run_id()
       AND d.tenant_id = tenant_secrets.tenant_id
       AND d.company_id = tenant_secrets.company_id
       AND d.status = 'generating'
       AND split_part(mr.route, ':', 1) = 'openai-compatible'
       AND split_part(mr.route, ':', 2) = e.alias
       AND e.credential_ref = 'vault:' || tenant_secrets.name));
