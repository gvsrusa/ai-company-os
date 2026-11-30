SELECT a.id, a.name AS title, c.id AS company_id, c.name AS company_name,
          p.id AS project_id, p.name AS project_name,
          a.id AS application_id, a.name AS application_name,
          NULL::uuid AS repository_id, NULL::text AS repository_name, a.updated_at AS ts
        FROM applications a
        JOIN companies c ON c.tenant_id = a.tenant_id AND c.id = a.company_id
        LEFT JOIN projects p ON p.tenant_id = a.tenant_id AND p.id = a.owning_project_id
        CROSS JOIN f
        WHERE a.tenant_id = f.tenant
          AND (f.identifier IS NULL OR (f.identifier = 'id' AND a.id = f.record_id))
