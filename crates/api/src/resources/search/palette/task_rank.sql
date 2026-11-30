SELECT b.id,b.title,b.company_id,b.company_name,b.project_id,b.project_name,b.ts,b.description,x.ord AS criterion,x.body AS criterion_text,
               CASE WHEN f.identifier IS NOT NULL OR lower(b.title)=lower(f.q) THEN 0 WHEN b.title ILIKE f.prefix THEN 1 WHEN b.title ILIKE f.pattern THEN 2 WHEN x.ord IS NOT NULL THEN 3 ELSE 4 END AS tier
             FROM b CROSS JOIN f LEFT JOIN LATERAL (SELECT e.ord,e.body FROM jsonb_array_elements_text(b.acceptance_criteria) WITH ORDINALITY e(body,ord)
               WHERE f.identifier IS NULL AND e.body ILIKE f.pattern ORDER BY e.ord LIMIT 1) x ON true
             WHERE f.identifier IS NOT NULL OR b.title ILIKE f.pattern OR x.ord IS NOT NULL OR b.description ILIKE f.pattern
