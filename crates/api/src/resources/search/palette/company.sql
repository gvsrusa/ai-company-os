SELECT c.id, c.name AS title, c.id AS company_id, c.name AS company_name,
          NULL::uuid AS project_id, NULL::text AS project_name,
          NULL::uuid AS application_id, NULL::text AS application_name,
          NULL::uuid AS repository_id, NULL::text AS repository_name, c.updated_at AS ts
        FROM companies c CROSS JOIN f
        WHERE c.tenant_id = f.tenant
          AND (f.identifier IS NULL OR (f.identifier = 'id' AND c.id = f.record_id))
