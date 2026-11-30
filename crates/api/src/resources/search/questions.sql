WITH matches AS (
 SELECT q.id,q.tenant_id,q.task_id,q.company_id,q.question,q.answer,q.status,q.end_reason,q.created_at,q.answered_at,q.ended_at,
     q.review_transition_id,q.replaces_question_id,q.return_reason IS NOT NULL AS returned,t.title AS task_title,t.state AS task_state,p.id AS project_id,p.name AS project_name,c.name AS company_name,
     q.question ILIKE $2 AS in_question,coalesce(q.answer ILIKE $2,false) AS in_answer,x.created_at AS review_started
 FROM task_review_questions q
 JOIN tasks t ON t.id=q.task_id AND t.tenant_id=q.tenant_id
 JOIN projects p ON p.id=t.project_id AND p.tenant_id=t.tenant_id
 JOIN companies c ON c.id=q.company_id AND c.tenant_id=q.tenant_id
 JOIN task_transitions x ON x.id=q.review_transition_id AND x.tenant_id=q.tenant_id
 WHERE q.tenant_id=$1::text::uuid AND (q.question ILIKE $2 OR q.answer ILIKE $2)
   AND ($3::text IS NULL OR t.project_id=$3::text::uuid) AND ($4::text IS NULL OR q.status=$4)
   AND ($5::text IS NULL OR (q.created_at,q.id)<($5::text::timestamptz,$6::text::uuid))
 ORDER BY q.created_at DESC,q.id DESC LIMIT $7
)
SELECT json_build_object('ts',m.created_at::text,'id',m.id)::text AS pos,
 CASE WHEN m.in_question THEN m.question ELSE m.answer END AS matched_text,
 json_build_object('questionId',m.id,'taskId',m.task_id,'taskTitle',m.task_title,'projectId',m.project_id,
   'projectName',m.project_name,'companyId',m.company_id,'companyName',m.company_name,
   'matched',CASE WHEN m.in_question AND m.in_answer THEN 'both' WHEN m.in_question THEN 'question' ELSE 'answer' END,
   'excerpt','','status',m.status,'endReason',m.end_reason,
   'askedAt',to_char(m.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
   'answeredAt',to_char(m.answered_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
   'endedAt',to_char(m.ended_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
   'reviewTransitionId',m.review_transition_id,'reviewStartedAt',to_char(m.review_started AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
   'current',(m.task_state='in_review' AND task_review_transition(m.tenant_id,m.task_id)=m.review_transition_id),
   'replacesQuestionId',m.replaces_question_id,'replacedByQuestionId',(SELECT id FROM task_review_questions s WHERE s.tenant_id=m.tenant_id AND s.replaces_question_id=m.id),
   'returned',m.returned)::text AS doc
FROM matches m ORDER BY m.created_at DESC,m.id DESC
