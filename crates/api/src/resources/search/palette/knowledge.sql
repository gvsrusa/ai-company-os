SELECT k.id, k.title, c.id AS company_id, c.name AS company_name,
          p.id AS project_id, p.name AS project_name,
          a.id AS application_id, a.name AS application_name,
          NULL::uuid AS repository_id, NULL::text AS repository_name, k.updated_at AS ts,
          k.kind, k.status, k.source_type, k.source_uri, k.source_revision, k.captured_at,
          k.valid_until, CASE WHEN f.identifier IS NOT NULL OR lower(k.title)=lower(f.q) THEN 0 WHEN k.title ILIKE f.prefix THEN 1 ELSE 2 END AS tier,
          k.origin_task_id, k.origin_transition_id, ot.title AS origin_task_title
        FROM knowledge_items k
        JOIN companies c ON c.tenant_id = k.tenant_id AND c.id = k.company_id
        LEFT JOIN tasks ot ON k.source_type = 'task_completion'
          AND ot.tenant_id = k.tenant_id AND ot.company_id = k.company_id AND ot.id = k.origin_task_id
        LEFT JOIN projects p ON k.scope_type = 'project'
          AND p.tenant_id = k.tenant_id AND p.id = k.scope_id
        LEFT JOIN applications a ON k.scope_type = 'application'
          AND a.tenant_id = k.tenant_id AND a.id = k.scope_id
        CROSS JOIN f WHERE k.tenant_id=f.tenant AND k.status IN ('current','stale')
          AND (f.project IS NULL OR (k.scope_type='project' AND k.scope_id=f.project))
          AND (f.restricted OR k.classification<>'restricted')
          AND CASE WHEN f.identifier='id' THEN k.id=f.record_id
              ELSE k.title ILIKE f.pattern OR k.search @@ websearch_to_tsquery('english',f.q) END
