SELECT json_build_object(
 'kind',kind,'id',id,'companyId',company_id,'title',title,'detail',detail,'state',state,'requestedBy',by,
 'requestedAt',to_char(at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'canDecide',can_decide,
 'subject',json_build_object('interfaceId',interface_id,'applicationId',app_id,'taskId',task_id)
)::text FROM decisions
