SELECT json_build_object(
    'id', c.id, 'linkId', c.link_id, 'taskId', c.task_id, 'reason', c.reason,
    'local', c.local_snapshot, 'external', c.external_snapshot, 'status', c.status,
    'resolution', c.resolution, 'resolvedBy', c.resolved_by,
    'resolvedAt', to_char(c.resolved_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'detectedBy', c.detected_by,
    'detectedAt', to_char(c.detected_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'version', c.version
)::text FROM tracker_conflicts c WHERE c.link_id=$1::text::uuid ORDER BY c.detected_at DESC LIMIT 100
