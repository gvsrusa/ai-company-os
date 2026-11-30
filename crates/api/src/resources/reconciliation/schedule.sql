SELECT json_build_object(
 'companyId',c.id,'configured',s.id IS NOT NULL,'intervalMinutes',coalesce(s.interval_minutes,60),
 'enabled',coalesce(s.enabled,false),'nextRunAt',CASE WHEN s.enabled THEN to_char(s.next_run_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
 'lastRunAt',to_char(s.last_run_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'version',coalesce(s.version,0)
)::text FROM companies c LEFT JOIN reconciliation_schedules s ON s.company_id=c.id WHERE c.id=$1::text::uuid
