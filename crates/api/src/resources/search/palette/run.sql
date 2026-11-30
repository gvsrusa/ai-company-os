SELECT r.id, coalesce(r.brief_snapshot->>'title', k.title) AS title,
          c.id AS company_id, c.name AS company_name, p.id AS project_id, p.name AS project_name,
          NULL::uuid AS application_id, NULL::text AS application_name,
          NULL::uuid AS repository_id, NULL::text AS repository_name,
          coalesce(r.ended_at, r.started_at, r.created_at) AS ts,
          r.brief_snapshot->>'title' AS brief_title, k.id AS task_id, k.title AS task_title,
          r.state, r.outcome, r.agent_id, a.name AS agent_name,
          r.created_at, r.started_at, r.ended_at,
          CASE WHEN f.identifier='id' OR lower(r.brief_snapshot->>'title')=lower(f.q) OR lower(k.title)=lower(f.q) THEN 0
               WHEN r.brief_snapshot->>'title' ILIKE f.prefix OR k.title ILIKE f.prefix THEN 1 ELSE 2 END AS tier
        FROM agent_runs r
        JOIN tasks k ON k.tenant_id = r.tenant_id AND k.id = r.task_id
        JOIN projects p ON p.tenant_id = r.tenant_id AND p.id = r.project_id
        JOIN companies c ON c.tenant_id = r.tenant_id AND c.id = r.company_id
        JOIN agents a ON a.tenant_id = r.tenant_id AND a.id = r.agent_id

        CROSS JOIN f WHERE r.tenant_id=f.tenant AND (f.project IS NULL OR r.project_id=f.project) AND (f.status IS NULL OR r.state=f.status)
          AND CASE WHEN f.identifier='id' THEN r.id=f.record_id ELSE (r.brief_snapshot->>'title' ILIKE f.pattern OR k.title ILIKE f.pattern) END
