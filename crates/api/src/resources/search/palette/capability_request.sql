SELECT cr.id, cr.title, c.id AS company_id, c.name AS company_name,
          rp.id AS project_id, rp.name AS project_name,
          NULL::uuid AS application_id, NULL::text AS application_name,
          NULL::uuid AS repository_id, NULL::text AS repository_name, cr.updated_at AS ts,
          cr.state, cr.requested_outcome, pp.id AS provider_project_id,
          pp.name AS provider_project_name, cr.consolidated_into_id, CASE WHEN f.identifier='id' OR lower(cr.title)=lower(f.q) THEN 0 WHEN cr.title ILIKE f.prefix THEN 1 WHEN cr.title ILIKE f.pattern THEN 2 ELSE 3 END AS tier
        FROM capability_requests cr
        JOIN companies c ON c.tenant_id = cr.tenant_id AND c.id = cr.company_id
        JOIN projects rp ON rp.tenant_id = cr.tenant_id AND rp.id = cr.requester_project_id
        JOIN projects pp ON pp.tenant_id = cr.tenant_id AND pp.id = cr.provider_project_id
        CROSS JOIN f WHERE cr.tenant_id=f.tenant AND (f.project IS NULL OR f.project IN (cr.requester_project_id,cr.provider_project_id))
          AND CASE WHEN f.identifier='id' THEN cr.id=f.record_id ELSE cr.title ILIKE f.pattern OR cr.requested_outcome ILIKE f.pattern END
