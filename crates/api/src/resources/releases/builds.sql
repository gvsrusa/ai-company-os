WHERE CASE WHEN $2 THEN b.id=$1::text::uuid ELSE b.application_id=$1::text::uuid END
ORDER BY b.created_at DESC,b.id DESC LIMIT 100
