SELECT l.id, g.owner_name || '/' || g.repo_name || '#' || l.issue_number AS title,
          c.id AS company_id, c.name AS company_name, p.id AS project_id, p.name AS project_name,
          a.id AS application_id, a.name AS application_name,
          g.id AS repository_id, g.owner_name || '/' || g.repo_name AS repository_name,
          l.updated_at AS ts, l.issue_number AS number, l.issue_url AS url,
          l.last_sync_status AS sync_status, l.last_synced_at, l.needs_sync,
          k.id AS task_id, k.title AS task_title, oc.id AS open_conflict_id, 0 AS tier
        FROM tracker_links l
        JOIN repositories g ON g.tenant_id = l.tenant_id AND g.company_id = l.company_id
          AND g.id = l.repository_id
        JOIN tasks k ON k.tenant_id = l.tenant_id AND k.company_id = l.company_id
          AND k.id = l.task_id
        JOIN projects p ON p.tenant_id = k.tenant_id AND p.id = k.project_id
        JOIN companies c ON c.tenant_id = l.tenant_id AND c.id = l.company_id
        LEFT JOIN applications a ON a.tenant_id = g.tenant_id AND a.id = g.application_id
        LEFT JOIN tracker_conflicts oc ON oc.tenant_id = l.tenant_id
          AND oc.company_id = l.company_id AND oc.link_id = l.id AND oc.status = 'open'
        CROSS JOIN f WHERE l.tenant_id=f.tenant AND (f.project IS NULL OR k.project_id=f.project)
          AND CASE WHEN f.identifier='id' THEN l.id=f.record_id
              WHEN f.number IS NOT NULL THEN l.issue_number=f.number AND (f.owner IS NULL OR (lower(g.owner_name)=f.owner AND lower(g.repo_name)=f.repo))
              ELSE false END
