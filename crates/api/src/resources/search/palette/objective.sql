SELECT o.id, o.title, c.id AS company_id, c.name AS company_name,
          NULL::uuid AS project_id, NULL::text AS project_name,
          NULL::uuid AS application_id, NULL::text AS application_name,
          NULL::uuid AS repository_id, NULL::text AS repository_name, o.updated_at AS ts
        FROM objectives o JOIN companies c ON c.tenant_id = o.tenant_id AND c.id = o.company_id
        CROSS JOIN f
        WHERE o.tenant_id = f.tenant
          AND (f.identifier IS NULL OR (f.identifier = 'id' AND o.id = f.record_id))
