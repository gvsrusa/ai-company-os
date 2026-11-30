WITH ranked AS (
 SELECT r.*, CASE WHEN $2='' OR r.seq=$4 THEN 0 WHEN lower(r.statement)=lower($2) THEN 1 WHEN r.statement ILIKE $5 THEN 2 ELSE 3 END AS tier
 FROM requirements r WHERE project_id=$1::text::uuid AND ($3::text IS NULL OR status=$3)
 AND CASE WHEN $2='' THEN ($3::text IS NOT NULL OR status<>'superseded')
     ELSE (r.seq=$4 OR (status<>'superseded' AND r.statement ILIKE $6)) END
)
SELECT json_build_object('v',1,'tier',x.tier,'seq',x.seq)::text AS pos,json_build_object('id',x.id,'projectId',x.project_id,'key',x.key,'statement',x.statement,'status',x.status,'version',x.version,
 'match',CASE WHEN $2='' THEN 'listed' WHEN tier=0 THEN 'key' WHEN tier=1 THEN 'exact' WHEN tier=2 THEN 'prefix' ELSE 'contains' END,
 'updatedAt',to_char(x.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text AS doc
FROM ranked x WHERE $7::int IS NULL OR x.tier>$7 OR (x.tier=$7 AND x.seq<$8::bigint)
ORDER BY x.tier,x.seq DESC LIMIT $9
