 IS NOT NULL AS can_review,t.updated_at AS since,0 AS tier
 FROM tasks t WHERE t.project_id=$1::text::uuid AND t.state='in_review'
 UNION ALL SELECT 'design_brief',b.id,b.title,NULL,b.created_by,b.created_by<>$2::text::uuid,max(c.created_at),1
 FROM design_briefs b JOIN design_concepts c ON c.brief_id=b.id
 WHERE b.project_id=$1::text::uuid AND b.status='exploring' AND NOT EXISTS(SELECT 1 FROM design_reviews dr WHERE dr.concept_id=c.id)
 GROUP BY b.id
)
SELECT json_build_object('kind',kind,'id',id,'title',title,'reviewerUserId',reviewer_user_id,'createdBy',created_by,
    'canReview',can_review,'since',to_char(since AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text
FROM pending ORDER BY date_trunc('milliseconds',since),tier,since
