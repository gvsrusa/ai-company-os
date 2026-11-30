-- Limit publication candidates as in the original inspector. Page boundaries use every event,
-- even when there are gaps in the sequence numbers.
WITH events AS MATERIALIZED (
    SELECT seq,type,row_number() OVER (ORDER BY seq)::int AS position
      FROM run_events WHERE tenant_id=$1::text::uuid AND run_id=$2::text::uuid
), publications AS (
    SELECT * FROM events WHERE type IN ('PR_OPENED','PUBLICATION_CONFLICT') ORDER BY seq LIMIT 200
)
SELECT p.seq,p.type,e.payload::text,p.position,coalesce(boundary.seq,-1) AS page_after
  FROM publications p
  JOIN run_events e ON e.tenant_id=$1::text::uuid AND e.run_id=$2::text::uuid AND e.seq=p.seq
  LEFT JOIN events boundary ON boundary.position=((p.position-1)/500)*500
 ORDER BY p.seq
