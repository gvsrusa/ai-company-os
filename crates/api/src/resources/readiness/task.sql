SELECT company_id::text,project_id::text,version,state,repository_id::text,design_brief_id IS NOT NULL AS brief FROM tasks WHERE id=$1::text::uuid
