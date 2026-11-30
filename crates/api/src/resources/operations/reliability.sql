WITH severities AS (
  SELECT * FROM unnest(ARRAY['critical','high','medium','low','info']) WITH ORDINALITY s(name,idx)
), counts AS (
  SELECT s.name,s.idx,count(*) FILTER(WHERE sig.kind='incident') AS incidents,
         count(*) FILTER(WHERE sig.kind='vulnerability') AS vulnerabilities
    FROM severities s LEFT JOIN signals sig ON sig.status='open' AND sig.severity=s.name GROUP BY s.name,s.idx
), closed AS (
  SELECT count(*) AS n,avg(extract(epoch FROM closed_at-received_at))::float8 AS seconds
    FROM signals WHERE kind='incident' AND status='closed' AND closed_at >= $1
), changes AS (
  SELECT count(*) AS implemented,count(*) FILTER(WHERE status='rolled_back') AS rolled_back
    FROM change_records WHERE implemented_at >= $1
), attestations AS (
  SELECT company_id,subject,max(expires_at) AS expires FROM policy_attestations GROUP BY company_id,subject
), overdue AS (
  SELECT c.id,c.name,s.subject,s.idx,a.expires FROM companies c
  CROSS JOIN unnest(ARRAY['approval_policy','execution_policy','access_grants','worker_pools']) WITH ORDINALITY s(subject,idx)
  LEFT JOIN attestations a ON a.company_id=c.id AND a.subject=s.subject
  WHERE a.expires IS NULL OR date_trunc('milliseconds',a.expires) <= $2
)
SELECT json_build_object('windowDays',30,
  'openIncidentsBySeverity',(SELECT json_object_agg(name,incidents ORDER BY idx) FROM counts),
  'openVulnerabilitiesBySeverity',(SELECT json_object_agg(name,vulnerabilities ORDER BY idx) FROM counts),
  'untriagedSignals',(SELECT count(*) FROM signals WHERE status='open' AND application_id IS NULL),
  'mttrSeconds',floor(closed.seconds+0.5),'incidentsClosed',closed.n,
  'changeFailureRate',changes.rolled_back::float8/nullif(changes.implemented,0),'changesImplemented',changes.implemented,'changesRolledBack',changes.rolled_back,
  'overdueAttestations',coalesce((SELECT json_agg(json_build_object('companyId',id,'companyName',name,'subject',subject,
    'lastExpiredAt',to_char(expires AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) ORDER BY name,id,idx) FROM overdue),'[]'::json)
)::text FROM closed,changes
