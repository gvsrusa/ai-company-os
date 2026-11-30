SELECT k.id, k.title, c.id AS company_id, c.name AS company_name,
          p.id AS project_id, p.name AS project_name,
          NULL::uuid AS application_id, NULL::text AS application_name,
          NULL::uuid AS repository_id, NULL::text AS repository_name, k.updated_at AS ts, k.description, k.acceptance_criteria
        FROM tasks k
        JOIN projects p ON p.tenant_id = k.tenant_id AND p.id = k.project_id
        JOIN companies c ON c.tenant_id = k.tenant_id AND c.id = k.company_id
        CROSS JOIN f
        WHERE k.tenant_id = f.tenant
          AND (f.identifier IS NULL OR (f.identifier = 'id' AND k.id = f.record_id))
          AND (f.project IS NULL OR k.project_id=f.project)
