SELECT json_build_object('id',c.id,'companyId',c.company_id,'taskId',c.task_id,'signalId',c.signal_id,'summary',c.summary,
 'rollbackPlan',c.rollback_plan,'risk',c.risk,'verificationPlan',c.verification_plan,'status',c.status,
 'approvalRequestId',c.approval_request_id,'approvedBy',c.approved_by,'approvedAt',to_char(c.approved_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'implementedBy',c.implemented_by,'implementedAt',to_char(c.implemented_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'verifiedBy',c.verified_by,'verifiedAt',to_char(c.verified_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'rolledBackBy',c.rolled_back_by,'rolledBackAt',to_char(c.rolled_back_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'rollbackReason',c.rollback_reason,'rollbackDeploymentId',c.rollback_deployment_id,
 'evidenceIds',ARRAY(SELECT e.id FROM evidence_records e WHERE e.subject_type='change_record' AND e.subject_id=c.id ORDER BY e.observed_at),
 'createdBy',c.created_by,'version',c.version,'createdAt',to_char(c.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)::text FROM change_records c
