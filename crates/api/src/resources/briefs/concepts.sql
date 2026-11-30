SELECT json_build_object(
 'id',c.id,'briefId',c.brief_id,'title',c.title,'rationale',c.rationale,
 'prototypeArtifactId',c.prototype_artifact_id,'authorType',c.author_type,'authorId',c.author_id,
 'runId',c.run_id,'renderStatus',c.render_status,'renders',coalesce((
  SELECT json_agg(json_build_object(
     'viewport',r.viewport,'width',r.width,'height',r.height,
     'screenshotArtifactId',r.screenshot_artifact_id,'a11yCritical',r.a11y_critical,
     'a11ySerious',r.a11y_serious,'a11yViolations',r.a11y_violations,'renderer',r.renderer,
     'designSystemVersionId',r.design_system_version_id,
     'createdAt',to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
   ) ORDER BY r.viewport) FROM design_renders r WHERE r.concept_id=c.id),'[]'),
 'createdAt',to_char(c.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)::text FROM design_concepts c
