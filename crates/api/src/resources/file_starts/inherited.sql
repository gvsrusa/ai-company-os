SELECT json_build_object('sourceRunId',s.source_run_id,'terminalSeq',s.source_terminal_seq,'terminalType',s.source_terminal_type,
    'baseSha',s.base_sha,'manifestDigest',s.manifest_digest,'createdAt',to_char(s.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'files',coalesce((SELECT json_agg(json_build_object('path',f.path,'sha256',f.sha256,'bytes',f.size_bytes,
        'deleted',CASE WHEN f.deleted THEN true END,'sourceSeq',f.source_seq,'editedAfter',coalesce(e.edits,0)) ORDER BY f.ordinal)
      FROM run_file_start_files f LEFT JOIN (
          SELECT payload->>'path' AS path,count(*) AS edits FROM run_events WHERE run_id=s.run_id AND type='TOOL_SUCCEEDED'
            AND payload->>'tool' IN ('workspace_write','workspace_edit','workspace_delete') GROUP BY 1
      ) e ON e.path=f.path WHERE f.run_id=s.run_id),'[]'::json))::text
FROM run_file_starts s WHERE s.run_id=$1::text::uuid
