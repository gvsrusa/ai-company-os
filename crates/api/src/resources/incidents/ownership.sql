SELECT json_build_object('applicationId',a.id,'applicationName',a.name,'lifecycleState',a.lifecycle_state,
 'owningProjectId',a.owning_project_id,'owningProjectName',p.name,'departmentId',d.id,'departmentName',d.name,
 'managerUserId',d.manager_user_id,'onCallUserId',a.on_call_user_id,
 'openSignals',(SELECT count(*)::int FROM signals s WHERE s.application_id=a.id AND s.status='open'),'version',a.version)::text
 FROM applications a JOIN projects p ON p.id=a.owning_project_id LEFT JOIN departments d ON d.id=a.owning_department_id
 WHERE a.company_id=$1::text::uuid AND ($2::text IS NULL OR a.id=$2::text::uuid) ORDER BY a.name
