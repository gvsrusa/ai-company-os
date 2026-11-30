SELECT json_build_object(
 'id',id,'companyId',company_id,'kind',kind,'subjectType',subject_type,'subjectId',subject_id,'details',details,
 'detectedAt',to_char(detected_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'lastSeenAt',to_char(last_seen_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'detectedBy',detected_by,
 'resolvedAt',to_char(resolved_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'resolvedBy',resolved_by,
 'resolution',resolution,'resolutionReason',resolution_reason,'version',version
)::text FROM drift_findings
