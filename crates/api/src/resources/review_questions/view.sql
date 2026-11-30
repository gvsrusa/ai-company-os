SELECT json_build_object(
 'id',q.id,'taskId',q.task_id,'reviewTransitionId',q.review_transition_id,
 'reviewerUserId',q.reviewer_user_id,'assigneeUserId',q.assignee_user_id,
 'cited',CASE WHEN q.run_id IS NOT NULL THEN json_build_object('type','run','id',q.run_id)
     ELSE json_build_object('type','evidence','id',coalesce(q.evidence_id::text,''),'evidenceType',coalesce(e.evidence_type,'evidence')) END,
 'question',q.question,'status',q.status,'answer',q.answer,
 'answeredAt',to_char(q.answered_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'endReason',q.end_reason,
 'endedAt',to_char(q.ended_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'createdAt',to_char(q.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'current',coalesce(q.review_transition_id=$2::text::uuid,false),
 'stranded',CASE WHEN q.status='open' AND q.review_transition_id=$2::text::uuid THEN
    CASE WHEN m.state IN ('suspended','invited') THEN m.state WHEN m.state IS DISTINCT FROM 'active' THEN 'not_a_member'
         WHEN m.role NOT IN ('owner','admin','member') THEN 'role_cannot_answer' END END,
 'replacesQuestionId',q.replaces_question_id,'replacedByQuestionId',s.id,
 'returned',CASE WHEN q.return_reason IS NOT NULL AND q.returned_at IS NOT NULL THEN json_build_object(
    'reason',q.return_reason,'returnedAt',to_char(q.returned_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) END
)::text FROM task_review_questions q
LEFT JOIN task_review_questions s ON s.replaces_question_id=q.id
LEFT JOIN evidence_records e ON e.id=q.evidence_id
LEFT JOIN memberships m ON m.tenant_id=q.tenant_id AND m.user_id=q.assignee_user_id
