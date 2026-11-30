SELECT p.id, p.name AS title, c.id AS company_id, c.name AS company_name,
          p.id AS project_id, p.name AS project_name,
          NULL::uuid AS application_id, NULL::text AS application_name,
          NULL::uuid AS repository_id, NULL::text AS repository_name, p.updated_at AS ts
        FROM projects p JOIN companies c ON c.tenant_id = p.tenant_id AND c.id = p.company_id
        CROSS JOIN f
        WHERE p.tenant_id = f.tenant
          AND (f.identifier IS NULL OR (f.identifier = 'id' AND p.id = f.record_id))
