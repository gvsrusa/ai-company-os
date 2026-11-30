SELECT m.user_id::text FROM tasks t JOIN memberships m ON m.tenant_id=t.tenant_id
WHERE t.id=$1::text::uuid AND m.state='active' AND m.role=ANY($2)
AND CASE WHEN t.reviewer_user_id IS NOT NULL THEN t.reviewer_user_id=m.user_id
         WHEN t.created_by IS DISTINCT FROM m.user_id THEN true
         ELSE NOT EXISTS (SELECT 1 FROM memberships o WHERE o.tenant_id=t.tenant_id AND o.user_id<>m.user_id
                          AND o.state='active' AND o.role=ANY($2)) END
ORDER BY m.joined_at,m.user_id
