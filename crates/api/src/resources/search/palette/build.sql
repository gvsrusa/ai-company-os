SELECT b.id,
          a.name || ' · ' || left(b.revision, 12) || ' · '
            || coalesce(b.name, CASE b.source WHEN 'github_actions' THEN 'GitHub Actions'
                                              WHEN 'manual' THEN 'Manual' ELSE 'API' END)
            || coalesce(', attempt ' || b.run_attempt, '')
            || ' · build ' || left(b.id::text, 8) AS title,
          c.id AS company_id, c.name AS company_name,
          p.id AS project_id, p.name AS project_name,
          a.id AS application_id, a.name AS application_name,
          b.repository_id, g.owner_name || '/' || g.repo_name AS repository_name, b.updated_at AS ts
        FROM builds b
        JOIN applications a ON a.tenant_id = b.tenant_id AND a.id = b.application_id
        JOIN companies c ON c.tenant_id = b.tenant_id AND c.id = b.company_id
        JOIN repositories g ON g.tenant_id = b.tenant_id AND g.id = b.repository_id
        LEFT JOIN projects p ON p.tenant_id = a.tenant_id AND p.id = a.owning_project_id
        CROSS JOIN f
        WHERE b.tenant_id = f.tenant
          AND (f.identifier IS NULL OR (f.identifier = 'id' AND b.id = f.record_id) OR (f.identifier = 'revision' AND b.revision = f.value) OR (f.identifier = 'digest' AND EXISTS (SELECT 1 FROM artifacts_built x WHERE x.tenant_id=b.tenant_id AND x.build_id=b.id AND x.digest=f.value)))
