WITH links AS (
    SELECT * FROM requirement_links WHERE requirement_id=$1::text::uuid
), linked_tasks AS (
    SELECT t.*, l.id AS link_id, l.created_at AS linked_at
    FROM links l JOIN tasks t ON t.id=l.subject_id WHERE l.subject_type='task'
), runs AS (
    SELECT id,task_id FROM agent_runs WHERE task_id IN (SELECT id FROM linked_tasks)
), pulls AS (
    SELECT p.*,l.id AS link_id FROM pull_requests p
    LEFT JOIN links l ON l.subject_type='pull_request' AND l.subject_id=p.id
    WHERE l.id IS NOT NULL OR p.task_id IN (SELECT id FROM linked_tasks)
), evidence AS (
    SELECT e.*,l.id AS link_id FROM evidence_records e
    LEFT JOIN links l ON l.subject_type='evidence' AND l.subject_id=e.id
    WHERE l.id IS NOT NULL OR e.subject_id IN (
        SELECT id FROM linked_tasks UNION ALL SELECT id FROM runs UNION ALL SELECT id FROM pulls
    )
)
SELECT
