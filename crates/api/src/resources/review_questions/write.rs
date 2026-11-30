use super::*;
use crate::tenants::issue;

const ENDED: &str = "The review this question was asked in has ended or changed hands.";
const RETURNED: &str =
    "This question was returned to the reviewer to ask someone else. Nothing was recorded.";
const INELIGIBLE: &str =
    "Only an active owner, admin or member of this organization can be asked about evidence.";
fn closed(status: &str) -> Problem {
    Problem::ReviewConflict(
        "review_question_closed",
        match status {
            "answered" => "This question was already answered.",
            "withdrawn" => "The reviewer withdrew this question.",
            _ => ENDED,
        },
    )
}
fn checked(e: sqlx::Error) -> Problem {
    if e.as_database_error()
        .is_some_and(|d| d.is_check_violation())
    {
        closed("ended")
    } else {
        e.into()
    }
}
fn same_review(data: &Value, rev: &Review, ask: bool) -> Result<(), Problem> {
    if data["reviewTransitionId"].as_str() == rev.transition.as_deref() {
        return Ok(());
    }
    Err(Problem::ReviewChanged(
        match (ask, rev.transition.is_none()) {
            (true, true) => "The review this question was written in has ended. Nothing was sent.",
            (true, false) => {
                "The task entered a new review since this form was opened. Reload the task to ask in the current review; nothing was sent."
            }
            (false, true) => {
                "The review this question was asked in has ended. Nothing was changed."
            }
            (false, false) => {
                "The task entered a new review since this form was opened. Reload the task; nothing was changed."
            }
        },
    ))
}
async fn teammate(ctx: &mut TenantScope, assignee: &str) -> Result<(), Problem> {
    if assignee.eq_ignore_ascii_case(&ctx.user) {
        return Err(Problem::ReviewTeammate(
            "Ask a teammate other than yourself.",
        ));
    }
    let active:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM memberships WHERE user_id=$1::text::uuid AND state='active' AND role IN ('owner','admin','member'))")
        .bind(assignee).fetch_one(&mut *ctx.tx).await?;
    if active {
        Ok(())
    } else {
        Err(Problem::ReviewTeammate(INELIGIBLE))
    }
}
async fn citation(ctx: &mut TenantScope, task: &str, data: &Value) -> Result<(), Problem> {
    if let Some(run) = data["runId"].as_str() {
        let found:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM agent_runs WHERE id=$1::text::uuid AND task_id=$2::text::uuid)")
            .bind(run).bind(task).fetch_one(&mut *ctx.tx).await?;
        if !found {
            return Err(Problem::MissingFields(
                "The cited run is not a run of this task.",
                json!([issue("runId", "Not a run of this task.")]),
            ));
        }
    } else {
        let found:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM evidence_records WHERE id=$1::text::uuid AND (
           (subject_type='task' AND subject_id=$2::text::uuid) OR (subject_type='run' AND subject_id IN (SELECT id FROM agent_runs WHERE task_id=$2::text::uuid))
           OR (subject_type='pull_request' AND subject_id IN (SELECT id FROM pull_requests WHERE task_id=$2::text::uuid))))")
            .bind(data["evidenceId"].as_str()).bind(task).fetch_one(&mut *ctx.tx).await?;
        if !found {
            return Err(Problem::MissingFields(
                "Cited evidence must be recorded for this task, its runs or its pull requests.",
                json!([issue(
                    "evidenceId",
                    "Not evidence of this task, its runs or its pull requests."
                )]),
            ));
        }
    }
    Ok(())
}
async fn insert(
    ctx: &mut TenantScope,
    task: &str,
    rev: &Review,
    data: &Value,
    old: Option<&str>,
) -> Result<String, Problem> {
    sqlx::query_scalar("INSERT INTO task_review_questions(tenant_id,company_id,task_id,review_transition_id,reviewer_user_id,assignee_user_id,run_id,evidence_id,question,replaces_question_id)
        VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6::text::uuid,$7::text::uuid,$8::text::uuid,$9,$10::text::uuid) RETURNING id::text")
        .bind(&ctx.tenant).bind(&rev.company).bind(task).bind(&rev.transition).bind(&ctx.user).bind(data["assigneeUserId"].as_str())
        .bind(data["runId"].as_str()).bind(data["evidenceId"].as_str()).bind(data["question"].as_str()).bind(old)
        .fetch_one(&mut *ctx.tx).await.map_err(|e|{
            if let Some(err)=e.as_database_error(){
                if err.is_unique_violation(){return Problem::ResourceConflict(if old.is_some(){"This teammate already has an open question about that record in this review. Nothing was changed."}else{"This teammate already has an open question about that record in this review."});}
                if err.is_check_violation(){return Problem::PreconditionFailed(if old.is_some(){"The review or the teammate changed while you asked. Reload the task; nothing was changed."}else{"The review or the teammate changed while you asked. Reload the task; nothing was recorded."},None);}
            }e.into()
        })
}

async fn record_asked(
    ctx: &mut TenantScope,
    id: &RequestId,
    task: &str,
    key: &str,
    rev: &Review,
    data: &Value,
    old: Option<&str>,
) -> Result<(), Problem> {
    let mut metadata = json!({"questionId":key,"reviewTransitionId":rev.transition,"assigneeUserId":data["assigneeUserId"],"runId":data["runId"],"evidenceId":data["evidenceId"]});
    if let Some(old) = old {
        metadata["replacesQuestionId"] = json!(old);
    }
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: task,
        kind: "task",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "task.review_question_asked",
        "TaskReviewQuestionAsked",
        metadata,
        json!({"id":key,"taskId":task,"assigneeUserId":data["assigneeUserId"]}),
    )
    .await
}

async fn question(ctx: &mut TenantScope, key: &str, review: &Review) -> Result<Value, Problem> {
    views(ctx, key, review.transition.as_deref(), true)
        .await?
        .pop()
        .ok_or(Problem::Missing)
}
async fn asked(
    ctx: &mut TenantScope,
    id: &RequestId,
    task: &str,
    data: &Value,
) -> Result<Value, Problem> {
    let rev = review(ctx, task, true).await?;
    same_review(data, &rev, true)?;
    if !rev.named {
        return Err(Problem::ForbiddenDetail(
            "Only the named reviewer of a task in review asks a teammate about its evidence.",
        ));
    }
    teammate(
        ctx,
        data["assigneeUserId"].as_str().ok_or(Problem::Internal)?,
    )
    .await?;
    citation(ctx, task, data).await?;
    let key = insert(ctx, task, &rev, data, None).await?;
    record_asked(ctx, id, task, &key, &rev, data, None).await?;
    question(ctx, &key, &rev).await
}

async fn seen(
    ctx: &mut TenantScope,
    key: &str,
    task: &str,
    rev: &Review,
    q: &Value,
) -> Result<Value, Problem> {
    if q["status"] == "open" {
        return Err(Problem::ResourceConflict(
            "This question has not been answered yet.",
        ));
    }
    if q["status"] != "answered" {
        return Err(closed(q["status"].as_str().unwrap_or_default()));
    }
    if !rev.named || q["reviewTransitionId"].as_str() != rev.transition.as_deref() {
        return Err(Problem::ReviewConflict(
            "review_question_closed",
            "The review this answer belongs to has ended or changed hands. Nothing was marked.",
        ));
    }
    sqlx::query(
        "INSERT INTO task_review_answer_reads(tenant_id,company_id,task_id,question_id,user_id)
       VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid)
       ON CONFLICT(tenant_id,question_id,user_id) DO NOTHING",
    )
    .bind(&ctx.tenant)
    .bind(&rev.company)
    .bind(task)
    .bind(key)
    .bind(&ctx.user)
    .execute(&mut *ctx.tx)
    .await
    .map_err(checked)?;
    let timestamp:String=sqlx::query_scalar(r#"SELECT to_char(seen_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM task_review_answer_reads
       WHERE question_id=$1::text::uuid AND user_id=$2::text::uuid"#).bind(key).bind(&ctx.user).fetch_one(&mut *ctx.tx).await?;
    Ok(json!({"questionId":key,"seenAt":timestamp}))
}

async fn redirect(
    ctx: &mut TenantScope,
    id: &RequestId,
    q: &Value,
    rev: &Review,
    mut data: Value,
) -> Result<Value, Problem> {
    if !rev.named || q["reviewTransitionId"].as_str() != rev.transition.as_deref() {
        return Err(Problem::ForbiddenDetail(
            "Only the reviewer who asked asks someone else instead.",
        ));
    }
    if q["returned"].is_null() && q["stranded"].is_null() {
        return Err(Problem::ReviewConflict(
            "review_question_not_stranded",
            "The teammate asked can still answer this question and has not returned it. Withdraw it first if you want someone else; nothing was changed.",
        ));
    }
    let assignee = data["assigneeUserId"].as_str().ok_or(Problem::Internal)?;
    if assignee.eq_ignore_ascii_case(q["assigneeUserId"].as_str().ok_or(Problem::Internal)?) {
        return Err(Problem::ReviewTeammate(if q["returned"].is_null() {
            "Choose someone other than the teammate who can no longer answer."
        } else {
            "Choose someone other than the teammate who returned this question."
        }));
    }
    teammate(ctx, assignee).await?;
    let task = q["taskId"].as_str().ok_or(Problem::Internal)?;
    let old = q["id"].as_str().ok_or(Problem::Internal)?;
    sqlx::query("UPDATE task_review_questions SET status='withdrawn' WHERE id=$1::text::uuid")
        .bind(old)
        .execute(&mut *ctx.tx)
        .await
        .map_err(checked)?;
    data["question"] = q["question"].clone();
    let field = if q["cited"]["type"] == "run" {
        "runId"
    } else {
        "evidenceId"
    };
    data[field] = q["cited"]["id"].clone();
    let new = insert(ctx, task, rev, &data, Some(old)).await?;
    change::Change{tenant:&ctx.tenant,user:&ctx.user,id,key:task,kind:"task",version:1}.record(&mut ctx.tx,"task.review_question_redirected","TaskReviewQuestionWithdrawn",
        json!({"questionId":old,"successorId":new,"reviewTransitionId":rev.transition,"fromUserId":q["assigneeUserId"],"toUserId":data["assigneeUserId"]}),
        json!({"id":old,"taskId":task,"assigneeUserId":q["assigneeUserId"]})).await?;
    record_asked(ctx, id, task, &new, rev, &data, Some(old)).await?;
    question(ctx, &new, rev).await
}

async fn amend(
    ctx: &mut TenantScope,
    id: &RequestId,
    key: &str,
    data: Value,
    action: Action,
) -> Result<Value, Problem> {
    let task: String = sqlx::query_scalar(
        "SELECT task_id::text FROM task_review_questions WHERE id=$1::text::uuid",
    )
    .bind(key)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let rev = review(ctx, &task, true).await?;
    // The read policy includes all active members. A row-level lock is visible only to the two participants.
    let locked =
        sqlx::query("SELECT id FROM task_review_questions WHERE id=$1::text::uuid FOR UPDATE")
            .bind(key)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .is_some();
    let q = question(ctx, key, &rev).await?;
    let status = q["status"].as_str().ok_or(Problem::Internal)?;
    let (actor, denial) = match action {
        Action::Return => (
            "assigneeUserId",
            "Only the teammate who was asked returns this question to its reviewer.",
        ),
        Action::Answer => (
            "assigneeUserId",
            "Only the teammate who was asked answers this question.",
        ),
        Action::Seen => (
            "reviewerUserId",
            "Only the reviewer who asked marks its answer seen.",
        ),
        Action::Withdraw => (
            "reviewerUserId",
            "Only the reviewer who asked withdraws this question.",
        ),
        Action::Redirect => (
            "reviewerUserId",
            "Only the reviewer who asked asks someone else instead.",
        ),
        Action::Ask => return Err(Problem::Internal),
    };
    if matches!(action, Action::Answer | Action::Withdraw) && status != "open" {
        return Err(closed(status));
    }
    if q[actor] != ctx.user {
        return Err(Problem::ForbiddenDetail(denial));
    }
    if !locked {
        return Err(Problem::ForbiddenDetail(denial));
    }
    if matches!(action, Action::Seen) {
        return seen(ctx, key, &task, &rev, &q).await;
    }
    if matches!(action, Action::Redirect | Action::Return) {
        same_review(&data, &rev, false)?;
    }
    if status != "open" {
        return Err(closed(status));
    }
    if matches!(action, Action::Redirect) {
        return redirect(ctx, id, &q, &rev, data).await;
    }
    let (sql, value, action, event, recipient) = match action {
        Action::Answer => {
            if !q["returned"].is_null() {
                return Err(Problem::ReviewConflict(
                    "review_question_returned",
                    RETURNED,
                ));
            }
            (
                "UPDATE task_review_questions SET status='answered',answer=$2 WHERE id=$1::text::uuid",
                data["answer"].as_str(),
                "task.review_question_answered",
                "TaskReviewQuestionAnswered",
                "reviewerUserId",
            )
        }
        Action::Withdraw => (
            "UPDATE task_review_questions SET status='withdrawn' WHERE id=$1::text::uuid",
            None,
            "task.review_question_withdrawn",
            "TaskReviewQuestionWithdrawn",
            "assigneeUserId",
        ),
        Action::Return => {
            if q["reviewTransitionId"].as_str() != rev.transition.as_deref() {
                return Err(closed("ended"));
            }
            if !q["returned"].is_null() {
                return Err(Problem::ReviewConflict(
                    "review_question_returned",
                    "You already returned this question to the reviewer.",
                ));
            }
            (
                "UPDATE task_review_questions SET return_reason=$2 WHERE id=$1::text::uuid",
                data["reason"].as_str(),
                "task.review_question_returned",
                "TaskReviewQuestionReturned",
                "reviewerUserId",
            )
        }
        _ => return Err(Problem::Internal),
    };
    let mut query = sqlx::query(sql).bind(key);
    if let Some(v) = value {
        query = query.bind(v);
    }
    query.execute(&mut *ctx.tx).await.map_err(checked)?;
    let mut payload = json!({"id":key,"taskId":task});
    payload[recipient] = q[recipient].clone();
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &task,
        kind: "task",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        action,
        event,
        json!({"questionId":key,"reviewTransitionId":q["reviewTransitionId"]}),
        payload,
    )
    .await?;
    question(ctx, key, &rev).await
}

pub(super) async fn handle(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
    action: Action,
) -> Result<Response, Problem> {
    let access = if matches!(action, Action::Return | Action::Answer) {
        "task.write"
    } else {
        "task.review"
    };
    let mut ctx = scope(app, req.headers(), None, access).await?;
    let key = uuid_param(
        if matches!(action, Action::Ask) {
            "taskId"
        } else {
            "questionId"
        },
        key,
    )?;
    let data = fields::parse(&req, action)?;
    let dto = if matches!(action, Action::Ask) {
        asked(&mut ctx, id, &key, &data).await?
    } else {
        amend(&mut ctx, id, &key, data, action).await?
    };
    ctx.tx.commit().await?;
    let code = if matches!(action, Action::Ask | Action::Redirect) {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((code, Entity(dto)).into_response())
}
