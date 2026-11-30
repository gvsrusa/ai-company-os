WITH edit AS (SELECT $2::text::jsonb AS e)
UPDATE plan_draft_tasks t SET
    title=coalesce(e->>'title',t.title),
    description=coalesce(e->>'description',t.description),
    acceptance_criteria=coalesce(e->'acceptanceCriteria',t.acceptance_criteria),
    depends_on=CASE WHEN e ? 'dependsOn' THEN ARRAY(
        SELECT dep FROM jsonb_array_elements_text(e->'dependsOn') WITH ORDINALITY x(dep,pos)
        GROUP BY dep ORDER BY min(pos)
    ) ELSE t.depends_on END,
    selected=coalesce((e->>'selected')::boolean,t.selected),
    requirement_ids=CASE WHEN e ? 'requirementIds' THEN ARRAY(
        SELECT value::uuid FROM jsonb_array_elements_text(e->'requirementIds') WITH ORDINALITY x(value,pos) ORDER BY pos
    ) ELSE t.requirement_ids END
FROM edit WHERE t.draft_id=$1::text::uuid AND t.key=e->>'key'
