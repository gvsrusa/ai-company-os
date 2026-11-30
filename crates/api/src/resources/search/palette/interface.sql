SELECT i.id, i.name AS title, c.id AS company_id, c.name AS company_name,
          NULL::uuid AS project_id, NULL::text AS project_name,
          a.id AS application_id, a.name AS application_name,
          NULL::uuid AS repository_id, NULL::text AS repository_name, i.created_at AS ts
        FROM interfaces i
        JOIN applications a ON a.tenant_id = i.tenant_id AND a.id = i.application_id
        JOIN companies c ON c.tenant_id = i.tenant_id AND c.id = i.company_id
        CROSS JOIN f
        WHERE i.tenant_id = f.tenant
          AND (f.identifier IS NULL OR (f.identifier = 'id' AND i.id = f.record_id))
