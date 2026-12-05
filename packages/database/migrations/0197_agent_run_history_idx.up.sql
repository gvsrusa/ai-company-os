/**
 * ADR-0216: an AI employee's run history across projects (GET /v1/agents/{agentId}/runs) pages
 * by (created_at, id) descending within the tenant and sums totals over the same rows. No table
 * or policy changes: agent_runs keeps its ENABLE + FORCE RLS (tenant AND active member).
 */
CREATE INDEX agent_runs_agent_history_idx ON agent_runs (tenant_id, agent_id, created_at DESC, id DESC);
