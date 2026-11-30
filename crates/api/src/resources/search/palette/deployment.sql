SELECT d.id,
          a.name || ' · ' || d.environment || ' · ' || left(d.revision, 12) AS title,
          c.id AS company_id, c.name AS company_name,
          NULL::uuid AS project_id, NULL::text AS project_name,
          a.id AS application_id, a.name AS application_name,
          d.repository_id, g.owner_name || '/' || g.repo_name AS repository_name, d.updated_at AS ts
        FROM deployments d
        JOIN applications a ON a.tenant_id = d.tenant_id AND a.id = d.application_id
        JOIN companies c ON c.tenant_id = d.tenant_id AND c.id = d.company_id
        JOIN repositories g ON g.tenant_id = d.tenant_id AND g.id = d.repository_id
        CROSS JOIN f
        WHERE d.tenant_id = f.tenant
          AND (f.identifier IS NULL OR (f.identifier = 'id' AND d.id = f.record_id) OR (f.identifier = 'revision' AND d.revision = f.value) OR (f.identifier = 'digest' AND d.artifact_digest = f.value))
