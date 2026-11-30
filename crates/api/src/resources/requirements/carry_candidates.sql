SELECT t.id,t.title,t.description,t.acceptance_criteria,t.state,t.project_id,l.created_at,l.id AS link_id,
       CASE WHEN t.project_id<>s.project_id THEN 'other_project'
            WHEN t.state NOT IN ('proposed','ready') OR EXISTS(
                SELECT 1 FROM task_acceptance_receipts a WHERE a.task_id=t.id) THEN 'task_state'
            WHEN EXISTS(SELECT 1 FROM agent_runs r WHERE r.task_id=t.id) THEN 'has_run'
            WHEN EXISTS(SELECT 1 FROM task_run_intents i WHERE i.task_id=t.id AND i.state='active')
                 THEN 'launch_authorized'
            ELSE 'eligible' END AS eligibility
FROM requirements s JOIN requirement_links l ON l.requirement_id=s.replaces_id AND l.subject_type='task'
JOIN tasks t ON t.id=l.subject_id
WHERE s.id=$1::text::uuid AND NOT EXISTS (
    SELECT 1 FROM requirement_links k WHERE k.requirement_id=s.id AND k.subject_type='task' AND k.subject_id=t.id
)
