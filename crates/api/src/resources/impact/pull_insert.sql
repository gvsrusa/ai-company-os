INSERT INTO pull_request_impact_checks
  (tenant_id,company_id,pull_request_id,application_id,head_sha,status,compatibility,
   results,version_results,environments,coverage_note,requested_by)
VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7,
        $8::text::jsonb,$9::text::jsonb,$10,$11,$12::text::uuid)
RETURNING id::text
