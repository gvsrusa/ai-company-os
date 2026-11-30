SELECT json_build_object(
 'id',id,'companyId',company_id,'scheduleId',schedule_id,'trigger',trigger,'actorType',actor_type,'actorId',actor_id,
 'status',status,'counts',counts,'failures',failures,'startedAt',to_char(started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'finishedAt',to_char(finished_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)::text FROM reconciliation_runs WHERE company_id=$1::text::uuid ORDER BY finished_at DESC,id LIMIT 50
