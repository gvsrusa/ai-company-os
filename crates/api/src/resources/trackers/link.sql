SELECT json_build_object(
    'id', l.id, 'companyId', l.company_id, 'taskId', l.task_id, 'provider', l.provider,
    'repositoryId', l.repository_id, 'issueNumber', l.issue_number, 'issueUrl', l.issue_url,
    'conflictPolicy', l.conflict_policy, 'needsSync', l.needs_sync,
    'lastSyncedAt', to_char(l.last_synced_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'lastSyncStatus', l.last_sync_status, 'lastSyncError', l.last_sync_error,
    'externalUpdatedAt', to_char(l.external_updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'localVersionSynced', l.local_version_synced, 'trackerText', l.tracker_text_at IS NOT NULL,
    'openConflictId', (SELECT id FROM tracker_conflicts WHERE link_id=l.id AND status='open' LIMIT 1),
    'createdBy', l.created_by, 'version', l.version,
    'createdAt', to_char(l.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)::text
FROM tracker_links l WHERE l.task_id=$1::text::uuid
