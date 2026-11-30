-- Rank operations per path. Inherited files come first and retain their position after edits.
WITH versions AS (
    SELECT path,sha256,artifact_id::text AS artifact,deleted,0 AS phase,ordinal AS position,NULL::int AS seq,source_seq
    FROM run_file_start_files WHERE run_id=$1::text::uuid
    UNION ALL
    SELECT payload->>'path',
           CASE WHEN payload->>'tool'='workspace_delete' THEN payload->>'previous' ELSE payload->>'sha256' END,
           payload->>'artifactId',payload->>'tool'='workspace_delete',1,seq,seq,seq
    FROM run_events WHERE run_id=$1::text::uuid AND seq<=$2 AND type='TOOL_SUCCEEDED'
        AND payload->>'tool' IN ('workspace_write','workspace_edit','workspace_delete')
), ranked AS (
    SELECT *,first_value(phase) OVER path_order AS first_phase,
        first_value(position) OVER path_order AS first_position,
        row_number() OVER (PARTITION BY path ORDER BY phase DESC,position DESC) AS newest,
        count(*) OVER (PARTITION BY path) AS writes
    FROM versions WINDOW path_order AS (PARTITION BY path ORDER BY phase,position)
)
SELECT a.id::text AS artifact_id,v.path,v.sha256,v.seq,v.source_seq,v.writes,v.deleted,octet_length(a.bytes) AS bytes,
       a.sha256=v.sha256 AND 'sha256:'||encode(sha256(a.bytes),'hex')=v.sha256 AS verified
FROM ranked v LEFT JOIN artifacts a ON a.run_id=$1::text::uuid AND a.kind='file_content' AND NOT v.deleted
    AND a.id=CASE WHEN v.artifact ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN v.artifact::uuid END
WHERE v.newest=1 ORDER BY v.first_phase,v.first_position
