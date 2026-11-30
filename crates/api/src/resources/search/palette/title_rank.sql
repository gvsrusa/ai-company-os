SELECT b.*, CASE WHEN f.identifier IS NOT NULL OR lower(b.title)=lower(f.q) THEN 0 WHEN b.title ILIKE f.prefix THEN 1 ELSE 2 END AS tier
             FROM b CROSS JOIN f WHERE f.identifier IS NOT NULL OR b.title ILIKE f.pattern
