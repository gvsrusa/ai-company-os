WITH target AS (
    SELECT d.company_id,a.owning_project_id FROM deployments d JOIN applications a ON a.id=d.application_id WHERE d.id=$1::text::uuid
), linked AS (
    SELECT c.task_id FROM deployment_verification_links l
    JOIN change_records c ON c.id=l.change_record_id OR c.signal_id=l.signal_id
    WHERE l.deployment_id=$1::text::uuid AND NOT EXISTS(SELECT 1 FROM deployment_verification_link_withdrawals w WHERE w.link_id=l.id)
)
SELECT json_build_object('id',t.id,'title',t.title,'state',t.state)::text FROM tasks t,target d
WHERE t.company_id=d.company_id AND t.state NOT IN ('accepted','cancelled') AND (t.project_id=d.owning_project_id OR t.id IN (SELECT task_id FROM linked))
    AND NOT (t.id=ANY($2::text[]::uuid[]))
ORDER BY t.updated_at DESC,t.id LIMIT 50
