SELECT r.id, r.statement AS title, c.id AS company_id, c.name AS company_name,
          p.id AS project_id, p.name AS project_name,
          NULL::uuid AS application_id, NULL::text AS application_name,
          NULL::uuid AS repository_id, NULL::text AS repository_name, r.updated_at AS ts,
          r.key, r.status, CASE WHEN f.identifier='id' OR r.seq=f.number THEN 0 WHEN lower(r.statement)=lower(f.q) THEN 1 WHEN r.statement ILIKE f.prefix THEN 2 ELSE 3 END AS tier
        FROM requirements r
        JOIN projects p ON p.tenant_id = r.tenant_id AND p.company_id = r.company_id
          AND p.id = r.project_id
        JOIN companies c ON c.tenant_id = r.tenant_id AND c.id = r.company_id
        CROSS JOIN f WHERE r.tenant_id=f.tenant AND (f.project IS NULL OR r.project_id=f.project)
          AND (f.status IS NULL OR r.status=f.status)
          AND CASE WHEN f.identifier='id' THEN r.id=f.record_id ELSE
              r.seq=f.number OR (r.status<>'superseded' AND r.statement ILIKE f.pattern) END
