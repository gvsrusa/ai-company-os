 WHERE x.project_id=$1::text::uuid AND x.state IN ('held','ambiguous') AND x.reserved_micros>0
   AND ($2::text IS NULL OR x.month=$2::text::date)
   AND ($3::text IS NULL OR x.state=$3)
   AND ($4::text IS NULL OR (x.created_at,x.id)>($4::text::timestamptz,$5::text::uuid))
 ORDER BY x.created_at,x.id
 LIMIT $6
