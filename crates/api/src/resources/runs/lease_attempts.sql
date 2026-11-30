-- Use the transaction's clock, to the same millisecond precision exposed to clients.
WITH attempts AS (
    SELECT a.*, j.attempts AS latest, j.status,
           CASE WHEN a.ended_as IS NULL AND a.attempt=j.attempts
                THEN coalesce(j.lease_expires_at,a.granted_until) ELSE a.granted_until END AS until
      FROM pool_job_attempts a
      JOIN pool_jobs j ON j.tenant_id=a.tenant_id AND j.id=a.job_id
     WHERE a.tenant_id=$1::text::uuid AND a.run_id=$2::text::uuid
), states AS (
    SELECT a.*,
           CASE WHEN ended_as='lease_ran_out' THEN 'ran_out'
                WHEN ended_as IS NOT NULL THEN ended_as
                WHEN attempt=latest AND status='leased' AND
                     date_trunc('milliseconds',until)>date_trunc('milliseconds',now()) THEN 'held'
                ELSE 'ran_out' END AS lease
      FROM attempts a
)
SELECT a.job_id::text, a.attempt, a.renewals, a.lease,
       to_char(a.leased_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS leased_at,
       to_char(a.granted_until AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS granted_until,
       to_char(a.last_renewed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_renewed_at,
       to_char(coalesce(a.ended_at, CASE WHEN lease='ran_out' THEN until END) AT TIME ZONE 'UTC',
               'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ended_at,
       r.reason, r.mutations::text, r.worker_version, r.lease_held_at_receipt,
       to_char(r.received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS received_at,
       to_char(r.confirmed_until AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS confirmed_until
  FROM states a LEFT JOIN pool_job_stop_reports r USING (tenant_id,job_id,attempt)
 ORDER BY a.job_id,a.attempt
