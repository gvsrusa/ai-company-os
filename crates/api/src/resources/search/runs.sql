WITH candidates AS (
    SELECT r.id,r.tenant_id,r.state,r.outcome,r.created_at,r.started_at,r.ended_at,
           r.brief_snapshot->>'title' AS brief_title,t.id AS task_id,t.title AS task_title,
           p.id AS project_id,p.name AS project,c.id AS company_id,c.name AS company,a.id AS agent_id,a.name AS agent,
           coalesce(r.ended_at,r.started_at,r.created_at) AS ts,
           CASE WHEN $2='' OR lower(r.brief_snapshot->>'title')=lower($2) OR lower(t.title)=lower($2) THEN 0
                WHEN r.brief_snapshot->>'title' ILIKE $3 OR t.title ILIKE $3 THEN 1 ELSE 2 END AS tier
    FROM agent_runs r JOIN tasks t ON t.tenant_id=r.tenant_id AND t.id=r.task_id
    JOIN projects p ON p.tenant_id=r.tenant_id AND p.id=r.project_id
    JOIN companies c ON c.tenant_id=r.tenant_id AND c.id=r.company_id
    JOIN agents a ON a.tenant_id=r.tenant_id AND a.id=r.agent_id
    WHERE r.tenant_id=$1::text::uuid AND ($5::text IS NULL OR p.id=$5::text::uuid)
      AND ($6::text IS NULL OR r.state=$6)
      AND ($2='' OR r.brief_snapshot->>'title' ILIKE $4 OR t.title ILIKE $4)
), classified AS (
    SELECT r.*,te.seq AS stop_seq,
           CASE WHEN r.state<>'failed' THEN NULL
                WHEN te.type IS NULL OR te.type NOT IN ('RUN_FAILED','BUDGET_EXHAUSTED') THEN 'unavailable'
                WHEN jsonb_typeof(te.payload->'repeatedRefusal')='object' THEN 'repeatedRefusal'
                WHEN jsonb_typeof(te.payload->'tokenLimit')='number' THEN 'tokenLimit'
                WHEN jsonb_typeof(te.payload->'jobTooLarge')='object' THEN 'jobTooLarge'
                WHEN jsonb_typeof(te.payload->'incompleteAnswer')='string' THEN 'incompleteAnswer'
                WHEN jsonb_typeof(te.payload->'repeatedRead')='object' THEN 'repeatedRead'
                WHEN dv.type='REPOSITORY_CHANGE_MISSING' THEN 'repositoryChangeMissing'
                WHEN dv.type='PUBLICATION_WITHHELD' THEN 'publicationWithheld' ELSE 'unavailable' END AS cause,
           CASE WHEN te.type='RUN_FAILED' THEN te.payload->'repeatedRefusal' END AS refusal,
           CASE WHEN te.type IN ('RUN_FAILED','BUDGET_EXHAUSTED') THEN te.payload->'repeatedRead' END AS repeated_read,
           dv.seq AS decided_seq,dv.payload->'baseSha' AS decided_base,dv.payload->'paths' AS decided_paths,
           dv.payload->'report'->'outcome' AS decided_outcome,dv.payload->'revision' AS decided_revision,
           tv.seq AS test_seq,
           CASE WHEN tv.seq IS NULL THEN 'none' WHEN tv.payload->'report'->>'outcome'=ANY($14::text[])
                THEN tv.payload->'report'->>'outcome' ELSE 'unreadable_report' END AS test_result,
           CASE WHEN jsonb_typeof(tv.payload->'revision')='string' THEN tv.payload->>'revision' END AS test_revision
    FROM candidates r
    LEFT JOIN LATERAL (
        SELECT seq,type,payload FROM run_events WHERE tenant_id=r.tenant_id AND run_id=r.id AND r.state='failed'
          AND type IN ('RUN_COMPLETED','RUN_FAILED','RUN_CANCELLED','BUDGET_EXHAUSTED') ORDER BY seq DESC LIMIT 1
    ) te ON true
    LEFT JOIN LATERAL (
        SELECT seq,type,payload FROM run_events e WHERE tenant_id=r.tenant_id AND run_id=r.id AND seq<te.seq AND te.type='RUN_FAILED'
        AND ((e.type='REPOSITORY_CHANGE_MISSING' AND e.payload->>'correction'='none'
              AND jsonb_typeof(te.payload->'repositoryChangeMissing'->'seq')='number'
              AND seq=CASE WHEN te.payload->'repositoryChangeMissing'->>'seq' ~ '^[0-9]{1,9}$' THEN (te.payload->'repositoryChangeMissing'->>'seq')::int END)
          OR (e.type='PUBLICATION_WITHHELD' AND jsonb_typeof(te.payload->'publicationWithheld'->'seq')='number'
              AND seq=CASE WHEN te.payload->'publicationWithheld'->>'seq' ~ '^[0-9]{1,9}$' THEN (te.payload->'publicationWithheld'->>'seq')::int END))
        ORDER BY seq DESC LIMIT 1
    ) dv ON true
    LEFT JOIN LATERAL (
        SELECT seq,payload FROM run_events WHERE tenant_id=r.tenant_id AND run_id=r.id AND type='SANDBOX_EXECUTED'
          AND payload->>'purpose'='pre-publish verification' ORDER BY seq DESC LIMIT 1
    ) tv ON true
), page AS (
    SELECT * FROM classified WHERE ($7::text IS NULL OR cause=$7) AND ($8::text IS NULL OR test_result=$8)
      AND ($9::int IS NULL OR tier>$9 OR (tier=$9 AND (ts,id)<($10::text::timestamptz,$11::text::uuid)))
    ORDER BY tier,ts DESC,id DESC LIMIT $12
)
SELECT json_build_object('v',1,'tier',tier,'ts',ts::text,'id',id)::text AS pos,
       json_build_object(
         'kind','run','id',id,'title','Run of '||coalesce(brief_title,task_title),
         'match',CASE WHEN $2='' THEN 'state' WHEN tier=0 THEN 'exact' WHEN tier=1 THEN 'prefix' ELSE 'contains' END,
         'identifier',NULL,'context',json_build_object('companyId',company_id,'companyName',company,'projectId',project_id,
             'projectName',project,'applicationId',NULL,'applicationName',NULL,'repositoryId',NULL,'repositoryName',NULL),
         'knowledge',NULL,'requirement',NULL,'pullRequest',NULL,'taskMatch',NULL,'capabilityRequest',NULL,
         'run',json_build_object('state',state,'outcome',outcome,'taskId',task_id,'taskTitle',task_title,
             'titleSource',CASE WHEN brief_title IS NULL THEN 'task' ELSE 'brief' END,'agentId',agent_id,'agentName',agent,
             'queuedAt',to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'startedAt',to_char(started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'endedAt',to_char(ended_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
         'planDraft',NULL,'signal',NULL,'issue',NULL,'updatedAt',to_char(ts AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
       )::text AS doc,
       json_build_object('cause',cause,'terminal',stop_seq,'decided',decided_seq,'base',decided_base,'paths',decided_paths,
         'outcome',decided_outcome,'revision',decided_revision,'refusal',CASE WHEN cause='repeatedRefusal' AND jsonb_typeof(refusal)='object'
             THEN json_build_object('tool',refusal->'tool','code',refusal->'code') END,
         'read',CASE WHEN cause='repeatedRead' AND jsonb_typeof(repeated_read)='object' THEN json_build_object('path',repeated_read->'path') END,'seqs',cites.seqs,
         'test',test_result,'report',test_seq,'testRevision',test_revision,'places',positions.places)::text AS detail
FROM page
CROSS JOIN LATERAL (
    SELECT coalesce(array_agg(n ORDER BY first),'{}'::int[]) AS seqs FROM (
        SELECT n::int,min(ord) AS first FROM (
            SELECT CASE WHEN jsonb_typeof(v)='number' THEN (v#>>'{}')::numeric END AS n,ord
            FROM jsonb_array_elements(CASE WHEN cause='repeatedRefusal' AND jsonb_typeof(refusal->'seqs')='array' THEN refusal->'seqs'
                                           WHEN cause='repeatedRead' AND jsonb_typeof(repeated_read->'seqs')='array' THEN repeated_read->'seqs'
                                           ELSE '[]'::jsonb END) WITH ORDINALITY refs(v,ord)
        ) numbers WHERE n BETWEEN 0 AND 2147483647 AND trunc(n)=n GROUP BY n ORDER BY min(ord) LIMIT 10
    ) first_citations
) cites
CROSS JOIN LATERAL (
    SELECT json_object_agg(e.seq,json_build_object('seq',e.seq,'position',pos.n,'pageAfter',
           CASE WHEN pos.n<=$13 THEN -1 ELSE (SELECT seq FROM run_events WHERE tenant_id=page.tenant_id AND run_id=page.id
               ORDER BY seq OFFSET ((pos.n-1)/$13)*$13-1 LIMIT 1) END)) AS places
    FROM run_events e CROSS JOIN LATERAL (SELECT count(*)::int AS n FROM run_events x
         WHERE x.tenant_id=page.tenant_id AND x.run_id=page.id AND x.seq<=e.seq) pos
    WHERE e.tenant_id=page.tenant_id AND e.run_id=page.id AND e.seq=ANY(cites.seqs||ARRAY[stop_seq,decided_seq,test_seq])
) positions
ORDER BY tier,ts DESC,id DESC
