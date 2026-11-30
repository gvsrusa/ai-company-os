SELECT json_build_object('id',s.id,'companyId',s.company_id,'kind',s.kind,'origin',s.origin,'sourceId',s.source_id,
 'repositoryId',s.repository_id,'externalId',s.external_id,'severity',s.severity,'applicationId',s.application_id,
 'environment',s.environment,'title',s.title,'details',s.details,'url',s.url,
 'receivedAt',to_char(s.received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'status',s.status,'taskId',s.task_id,'reportedBy',s.reported_by,'closedAt',to_char(s.closed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'closedBy',s.closed_by,'resolution',s.resolution,'closingChangeRecordId',s.closing_change_record_id,'previousSignalId',s.previous_signal_id,'version',s.version
)::text FROM signals s
