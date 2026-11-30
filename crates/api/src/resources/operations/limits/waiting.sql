SELECT
      (SELECT count(*)::int FROM agent_runs a
        WHERE a.project_id = $1::text::uuid AND a.execution_route = 'ledger' AND a.state = 'queued') AS runs,
      (SELECT count(*)::int FROM plan_drafts d
        WHERE d.project_id = $1::text::uuid AND d.execution_route = 'ledger' AND d.status = 'generating') AS plans
