SELECT json_build_object(
  'id',r.id,'briefId',r.brief_id,'conceptId',r.concept_id,'pullRequestId',r.pull_request_id,
  'headSha',r.head_sha,'htmlArtifactId',r.html_artifact_id,'status',r.status,
  'deviationScore',r.deviation_score,'threshold',r.threshold,'newBlockingA11y',r.new_blocking_a11y,
  'failureReason',r.failure_reason,'designSystemVersionId',r.design_system_version_id,
  'requestedBy',r.requested_by,'decidedBy',r.decided_by,'decisionNotes',r.decision_notes,
  'decidedAt',to_char(r.decided_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'renders',coalesce((SELECT json_agg(json_build_object(
    'viewport',x.viewport,'width',x.width,'height',x.height,
    'screenshotArtifactId',x.screenshot_artifact_id,'conceptScreenshotArtifactId',x.concept_screenshot_artifact_id,
    'deviation',x.deviation,'differingPixels',x.differing_pixels,'totalPixels',x.total_pixels,
    'a11yCritical',x.a11y_critical,'a11ySerious',x.a11y_serious,'newBlocking',x.new_blocking
  ) ORDER BY x.viewport) FROM design_impl_renders x WHERE x.review_id=r.id),'[]'),
  'version',r.version,'createdAt',to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)::text FROM design_impl_reviews r
