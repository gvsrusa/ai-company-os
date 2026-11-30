CASE WHEN NOT EXISTS (
    SELECT 1 FROM memberships m WHERE m.tenant_id=t.tenant_id AND m.user_id=$2::text::uuid AND m.state='active' AND m.role=ANY($3)
) THEN NULL
WHEN t.reviewer_user_id IS NOT NULL THEN CASE WHEN t.reviewer_user_id=$2::text::uuid THEN 'named_reviewer' END
WHEN t.created_by IS DISTINCT FROM $2::text::uuid THEN 'reviewer'
WHEN NOT EXISTS (
    SELECT 1 FROM memberships m WHERE m.tenant_id=t.tenant_id AND m.user_id<>$2::text::uuid AND m.state='active' AND m.role=ANY($3)
) THEN 'sole_reviewer' END
