WITH words AS (
    SELECT * FROM unnest($5::text[], $6::text[], $7::integer[]) w(pattern, prefix, number)
), linked_tasks AS (
    SELECT subject_id AS id FROM requirement_links WHERE requirement_id=$1::text::uuid AND subject_type='task'
), project_tasks AS (
    SELECT id FROM tasks WHERE project_id=$2::text::uuid
), traced_prs AS (
    SELECT id FROM pull_requests WHERE task_id IN (SELECT id FROM linked_tasks)
       OR id IN (SELECT subject_id FROM requirement_links WHERE requirement_id=$1::text::uuid AND subject_type='pull_request')
), source AS (
    SELECT t.id, t.created_at AS at, t.title, '' AS detail, t.state::text AS status, false AS inherited
      FROM tasks t WHERE $4='task' AND t.project_id=$2::text::uuid AND t.company_id=$3::text::uuid
       AND NOT EXISTS (SELECT 1 FROM words WHERE t.title NOT ILIKE pattern)
    UNION ALL
    SELECT b.id, b.created_at, b.title, '', b.status::text, false
      FROM design_briefs b WHERE $4='design_brief' AND b.project_id=$2::text::uuid AND b.company_id=$3::text::uuid
       AND NOT EXISTS (SELECT 1 FROM words WHERE b.title NOT ILIKE pattern)
    UNION ALL
    SELECT pr.id, pr.created_at, '#' || pr.number,
           format('%s at %s, for "%s"',pr.head_branch,left(pr.head_sha,7),t.title),
           pr.state::text, pr.task_id IN (SELECT id FROM linked_tasks)
      FROM pull_requests pr JOIN tasks t ON t.id=pr.task_id
     WHERE $4='pull_request' AND t.project_id=$2::text::uuid AND pr.company_id=$3::text::uuid
       AND NOT EXISTS (SELECT 1 FROM words w WHERE (
           pr.number=w.number OR t.title ILIKE w.pattern OR pr.head_branch ILIKE w.pattern
           OR lower(pr.head_sha) LIKE w.prefix OR lower(coalesce(pr.merge_commit_sha,'')) LIKE w.prefix
       ) IS NOT TRUE)
    UNION ALL
    SELECT v.id,v.published_at,format('%s: %s %s',a.name,i.name,v.semantic_version),
           format('%s, %s',i.protocol,left(v.contract_digest,19)),v.lifecycle::text,false
      FROM interface_versions v JOIN interfaces i ON i.id=v.interface_id JOIN applications a ON a.id=v.application_id
     WHERE $4='interface_version' AND a.owning_project_id=$2::text::uuid AND v.company_id=$3::text::uuid
       AND NOT EXISTS (SELECT 1 FROM words w WHERE (
           i.name ILIKE w.pattern OR i.slug ILIKE w.pattern OR a.name ILIKE w.pattern
           OR v.semantic_version LIKE w.prefix OR lower(v.contract_digest) LIKE w.prefix
           OR lower(v.contract_digest) LIKE ('sha256:' || w.prefix)
       ) IS NOT TRUE)
    UNION ALL
    SELECT e.id,e.observed_at,replace(e.evidence_type,'_',' '),
           format('from %s, on %s',e.origin,replace(e.subject_type,'_',' ')),NULL::text,
           (e.subject_type='task' AND e.subject_id IN (SELECT id FROM linked_tasks))
            OR (e.subject_type='run' AND e.subject_id IN (SELECT id FROM agent_runs WHERE task_id IN (SELECT id FROM linked_tasks)))
            OR (e.subject_type='pull_request' AND e.subject_id IN (SELECT id FROM traced_prs))
      FROM evidence_records e WHERE $4='evidence' AND e.company_id=$3::text::uuid
       AND ((e.subject_type='task' AND e.subject_id IN (SELECT id FROM project_tasks))
            OR (e.subject_type='run' AND e.subject_id IN (SELECT id FROM agent_runs WHERE project_id=$2::text::uuid))
            OR (e.subject_type='pull_request' AND e.subject_id IN (SELECT id FROM pull_requests WHERE task_id IN (SELECT id FROM project_tasks)))
            OR (e.subject_type='interface_version' AND e.subject_id IN (
                SELECT v.id FROM interface_versions v JOIN applications a ON a.id=v.application_id WHERE a.owning_project_id=$2::text::uuid)))
       AND NOT EXISTS (SELECT 1 FROM words w WHERE (
           e.evidence_type ILIKE w.pattern OR e.origin ILIKE w.pattern OR lower(coalesce(e.content_sha256,'')) LIKE w.prefix
       ) IS NOT TRUE)
)
SELECT s.id::text, s.at::text AS cursor_ts, json_build_object('subjectType',$4::text,'id',s.id,
       'title',s.title,'detail',s.detail,'status',s.status,
       'at',to_char(s.at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
       'linkId',l.id,'inherited',s.inherited)::text AS item
  FROM source s LEFT JOIN requirement_links l
    ON l.requirement_id=$1::text::uuid AND l.subject_type=$4 AND l.subject_id=s.id
 WHERE $8::text IS NULL OR (s.at,s.id)<($8::text::timestamptz,$9::text::uuid)
 ORDER BY s.at DESC,s.id DESC LIMIT $10
