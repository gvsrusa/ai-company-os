SELECT json_build_object('id',r.id,'conceptId',r.concept_id,'reviewerId',r.reviewer_id,
    'decision',r.decision,'notes',r.notes,'createdAt',to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)::text FROM design_reviews r
