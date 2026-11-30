SELECT pr.id, g.owner_name || '/' || g.repo_name || '#' || pr.number AS title,
          c.id AS company_id, c.name AS company_name, p.id AS project_id, p.name AS project_name,
          a.id AS application_id, a.name AS application_name,
          g.id AS repository_id, g.owner_name || '/' || g.repo_name AS repository_name,
          pr.observed_at AS ts, pr.number, pr.url, pr.state, pr.checks_status, pr.needs_refresh,
          k.id AS task_id, k.title AS task_title, CASE WHEN f.number IS NOT NULL THEN 0 ELSE CASE WHEN f.identifier IS NOT NULL OR lower(k.title)=lower(f.q) THEN 0 WHEN k.title ILIKE f.prefix THEN 1 ELSE 2 END END AS tier
        FROM pull_requests pr
        JOIN repositories g ON g.tenant_id = pr.tenant_id AND g.company_id = pr.company_id
          AND g.id = pr.repository_id
        JOIN tasks k ON k.tenant_id = pr.tenant_id AND k.company_id = pr.company_id
          AND k.id = pr.task_id
        JOIN projects p ON p.tenant_id = k.tenant_id AND p.id = k.project_id
        JOIN companies c ON c.tenant_id = pr.tenant_id AND c.id = pr.company_id
        LEFT JOIN applications a ON a.tenant_id = g.tenant_id AND a.id = g.application_id
        CROSS JOIN f WHERE pr.tenant_id=f.tenant AND (f.project IS NULL OR k.project_id=f.project)
          AND CASE WHEN f.identifier='id' THEN pr.id=f.record_id
              WHEN f.number IS NOT NULL THEN pr.number=f.number AND (f.owner IS NULL OR (lower(g.owner_name)=f.owner AND lower(g.repo_name)=f.repo))
              ELSE k.title ILIKE f.pattern END
