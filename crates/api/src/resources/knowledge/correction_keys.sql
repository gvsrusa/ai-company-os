identities AS (
    SELECT id::text||CASE WHEN status='invalidated' THEN ':invalidated'
        ELSE ':superseded:'||head_id::text||':'||CASE WHEN head_status='invalidated' THEN '1' ELSE '0' END END AS identity FROM corrections
), keys AS (
    SELECT DISTINCT left(encode(sha256(convert_to('aicos.run-knowledge-correction.v1:'||identity,'UTF8')),'hex'),16) AS key FROM identities
)
