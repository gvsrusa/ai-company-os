INSERT INTO task_acceptance_receipts(tenant_id,company_id,task_id,transition_id,source,task_version,task_title,
    task_description,acceptance_criteria,reviewer_id,review_basis,reason,reviewed_run_id,evidence_basis,
    pr_selection,pull_request_id,pr_number,pr_url,pr_head_sha,pr_checks_status,pr_checks_head_sha,pr_observation_sha256)
SELECT $1::text::uuid,(t->>'companyId')::uuid,(t->>'id')::uuid,$3::text::uuid,'review',(t->>'version')::int,
    t->>'title',t->>'description',t->'acceptanceCriteria',$4::text::uuid,$5,$6,$7::text::uuid,$8,
    $9,(p->>'id')::uuid,(p->>'number')::int,p->>'url',p->>'headSha',p->>'checksStatus',p->>'checksHeadSha',p->>'checksObservationSha256'
FROM (VALUES($2::text::jsonb,$10::text::jsonb)) source(t,p)
