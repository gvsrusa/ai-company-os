WITH f AS NOT MATERIALIZED (
    SELECT $1::text::uuid AS tenant, $2::text AS q, $3::text AS prefix, $4::text AS pattern,
           $5::text AS identifier, $6::text AS value, $7::text::uuid AS project,
           $8::text AS status, $9::integer AS number, $10::text AS owner, $11::text AS repo,
           $12::boolean AS restricted,
           CASE WHEN $5='id' THEN $6::text::uuid END AS record_id
)
