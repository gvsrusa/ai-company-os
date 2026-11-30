SELECT b.*, LEAST(b.objective_tier, coalesce(b.task_tier, 3)) AS tier FROM (
        SELECT d.id, 'Plan: ' || d.objective_title AS title,
               c.id AS company_id, c.name AS company_name, p.id AS project_id, p.name AS project_name,
               NULL::uuid AS application_id, NULL::text AS application_name,
               NULL::uuid AS repository_id, NULL::text AS repository_name, d.updated_at AS ts,
               d.objective_id, o.title AS objective_title, d.status, d.planner_name, d.created_at,
               d.retry_of, n.id AS replaced_by,
               (SELECT count(*)::int FROM plan_draft_tasks t
                 WHERE t.tenant_id = d.tenant_id AND t.draft_id = d.id) AS task_count,
               m.title AS task_title, m.tier AS task_tier,
               CASE WHEN f.identifier IS NOT NULL THEN 0 ELSE LEAST(CASE WHEN lower(o.title)=lower(f.q) THEN 0 WHEN o.title ILIKE f.prefix THEN 1 WHEN o.title ILIKE f.pattern THEN 2 ELSE 3 END,CASE WHEN lower(d.objective_title)=lower(f.q) THEN 0 WHEN d.objective_title ILIKE f.prefix THEN 1 WHEN d.objective_title ILIKE f.pattern THEN 2 ELSE 3 END) END AS objective_tier
          FROM plan_drafts d
          JOIN objectives o ON o.tenant_id = d.tenant_id AND o.id = d.objective_id
          JOIN projects p ON p.tenant_id = d.tenant_id AND p.id = d.project_id
          JOIN companies c ON c.tenant_id = d.tenant_id AND c.id = d.company_id
          LEFT JOIN plan_drafts n ON n.tenant_id = d.tenant_id AND n.retry_of = d.id
          CROSS JOIN f
          LEFT JOIN LATERAL (
            SELECT t.title, CASE WHEN lower(t.title)=lower(f.q) THEN 0 WHEN t.title ILIKE f.prefix THEN 1 WHEN t.title ILIKE f.pattern THEN 2 ELSE 3 END AS tier
              FROM plan_draft_tasks t
             WHERE f.identifier IS NULL
               AND t.tenant_id = d.tenant_id AND t.draft_id = d.id
               AND t.title ILIKE f.pattern
             ORDER BY 2, t.position LIMIT 1) m ON true

         WHERE d.tenant_id=f.tenant AND CASE WHEN f.identifier='id' THEN d.id=f.record_id ELSE o.title ILIKE f.pattern OR d.objective_title ILIKE f.pattern OR m.title IS NOT NULL END
      ) b
