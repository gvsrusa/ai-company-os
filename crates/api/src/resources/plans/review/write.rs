use super::*;
use crate::resources::write::expected;
use axum::{extract::Request, http::header};

const ELIGIBLE: &str =
    "A plan can only be handed to an active member of this organization who may apply plans.";
const ANSWERED: &str =
    "This question was already answered. Reload to see the answer and who has the plan now.";

enum Action<'a> {
    Handoff {
        to: &'a str,
        note: Option<&'a str>,
    },
    Answer {
        assignment: &'a str,
        text: &'a str,
        to: Option<&'a str>,
    },
}
struct Input<'a> {
    action: Action<'a>,
    revision: i64,
}

fn parse(req: &Request, answer: bool) -> Result<Input<'_>, Problem> {
    let obj = input::object(req)?;
    let mut errors = Vec::new();
    let assignment_name = if answer { "assignmentId" } else { "assigneeId" };
    let subject = uuid(assignment_name, obj.get(assignment_name), &mut errors);
    let (min, msg) = if answer {
        (1, "Too small: expected number to be >=1")
    } else {
        (0, "Too small: expected number to be >=0")
    };
    let revision = input::integer_at_least(
        obj.get("expectedRevision"),
        "expectedRevision",
        min,
        msg,
        &mut errors,
    );
    let action = if answer {
        let text = input::text(obj.get("answer"), "answer", 1, 2000, &mut errors);
        let to = obj
            .get("assigneeId")
            .and_then(|v| uuid("assigneeId", Some(v), &mut errors));
        input::check_keys(
            obj,
            &["assignmentId", "expectedRevision", "answer", "assigneeId"],
            &mut errors,
        );
        subject.zip(text).map(|(assignment, text)| Action::Answer {
            assignment,
            text,
            to,
        })
    } else {
        let note = obj
            .get("note")
            .and_then(|v| input::text(Some(v), "note", 1, 1000, &mut errors));
        input::check_keys(
            obj,
            &["assigneeId", "expectedRevision", "note"],
            &mut errors,
        );
        subject.map(|to| Action::Handoff { to, note })
    };
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(Input {
        action: action.ok_or(Problem::Internal)?,
        revision: revision.ok_or(Problem::Internal)?,
    })
}

async fn eligible(tx: &mut Tx, user: &str) -> Result<bool, Problem> {
    Ok(sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM memberships WHERE user_id=$1::text::uuid AND state='active' AND role IN ('owner','admin','member'))")
        .bind(user).fetch_one(&mut **tx).await?)
}
fn insert_problem(e: sqlx::Error, answer: bool) -> Problem {
    match e.as_database_error() {
        Some(d) if d.is_unique_violation() => Problem::PreconditionFailed(
            if answer {
                "This plan was handed off or answered at the same time. Reload to see who it waits for now; nothing was recorded."
            } else {
                "This plan was handed off at the same time. Reload to see who it waits for now."
            },
            None,
        ),
        Some(d) if d.is_check_violation() => Problem::PlanReviewerIneligible(ELIGIBLE),
        _ => e.into(),
    }
}
pub(in crate::resources::plans) async fn handoff(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    submit(&app, &id, &key, req, false)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
pub(in crate::resources::plans) async fn answer(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    submit(&app, &id, &key, req, true)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn submit(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
    answer: bool,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let key = uuid_param("draftId", key)?;
    let expected = expected(req.headers())?;
    let input = parse(&req, answer)?;
    let d = locked(&mut ctx.tx, &key).await?;
    if let Action::Answer { assignment, .. } = input.action {
        let answered:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM plan_review_answers x JOIN plan_review_assignments q ON
            q.tenant_id=x.tenant_id AND q.draft_id=x.draft_id AND q.revision=x.question_revision WHERE x.draft_id=$1::text::uuid AND q.id=$2::text::uuid)")
            .bind(&key).bind(assignment).fetch_one(&mut *ctx.tx).await?;
        if answered {
            return Err(Problem::ResourceConflict(ANSWERED));
        }
    }
    let status: &str = d.try_get("status")?;
    if status != "ready" {
        return Err(Problem::LifecycleConflict(if answer {
            format!(
                "Only a ready plan's question can be answered; this one is {status}. Nothing was recorded."
            )
        } else {
            format!("Only a ready plan can be handed off for review; this one is {status}.")
        }));
    }
    let version: i32 = d.try_get("version")?;
    if i64::from(version) != expected {
        return Err(Problem::PlanVersionChanged(
            if answer {
                format!(
                    "This plan changed since you reviewed it (version {expected}, now {version}). Review it again before answering; nothing was recorded."
                )
            } else {
                format!(
                    "This plan changed since you opened it (version {expected}, now {version}). Review it again before handing it off."
                )
            },
            Some(version),
        ));
    }
    let r = Route::load(&mut ctx.tx, &key).await?;
    let matches = match &input.action {
        Action::Handoff { .. } => true,
        Action::Answer { assignment, .. } => {
            r.row.try_get::<Option<&str>, _>("assignment_id")? == Some(*assignment)
        }
    };
    if !matches || i64::from(r.revision) != input.revision {
        return Err(Problem::PreconditionFailed(
            if answer {
                "This plan was handed off since you opened it. Reload to see who it waits for now; nothing was recorded."
            } else {
                "This plan was handed off since you opened it. Reload to see who it waits for now."
            },
            None,
        ));
    }
    let mine = r.recipient.as_deref() == Some(&ctx.user);
    let (to, note) = match &input.action {
        Action::Handoff { to, note } => {
            if !mine && !matches!(ctx.role.as_str(), "owner" | "admin") {
                return Err(Problem::ForbiddenDetail(
                    "Only the person this plan waits for hands it off; owners and admins may hand off any ready plan.",
                ));
            }
            if r.recipient.as_deref() == Some(*to) {
                return Err(Problem::PlanReviewerIneligible(
                    "This plan already waits for that teammate.",
                ));
            }
            (*to, *note)
        }
        Action::Answer { to, .. } => {
            if !mine || r.routing != "assignee" {
                return Err(Problem::ForbiddenDetail(
                    "Only the teammate this plan was handed to answers its question.",
                ));
            }
            if r.row.try_get::<Option<&str>, _>("note")?.is_none() {
                return Err(Problem::ResourceConflict(
                    "This handoff carries no question to answer.",
                ));
            }
            let back = r.back(&ctx.user)?;
            if let Some(who) = back
                && eligible(&mut ctx.tx, who).await?
            {
                if to.is_some_and(|to| to != who) {
                    return Err(Problem::PlanReviewerIneligible(
                        "An answer returns the plan to the reviewer who handed it to you.",
                    ));
                }
                (who, None)
            } else {
                let who=to.ok_or(Problem::PlanReviewerIneligible("The reviewer who handed you this plan can no longer apply plans here. Choose a teammate to return it to."))?;
                if who == ctx.user {
                    return Err(Problem::PlanReviewerIneligible(
                        "Choose a teammate other than yourself.",
                    ));
                }
                (who, None)
            }
        }
    };
    if !eligible(&mut ctx.tx, to).await? {
        return Err(Problem::PlanReviewerIneligible(ELIGIBLE));
    }
    let next = r.revision + 1;
    let company: &str = d.try_get("company_id")?;
    let assignment_id:String=sqlx::query_scalar("INSERT INTO plan_review_assignments(tenant_id,company_id,draft_id,draft_version,revision,assignee_id,previous_assignee_id,assigned_by,note)
        VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6::text::uuid,$7::text::uuid,$8::text::uuid,$9) RETURNING id::text")
        .bind(&ctx.tenant).bind(company).bind(&key).bind(version).bind(next).bind(to).bind(&r.recipient).bind(&ctx.user).bind(note)
        .fetch_one(&mut *ctx.tx).await.map_err(|e|insert_problem(e,answer))?;
    let (action, metadata) = match input.action {
        Action::Handoff { .. } => (
            "plan_draft.review_handed_off",
            json!({"assignmentId":assignment_id,"revision":next,"draftVersion":version,"from":r.recipient,"fromRouting":r.routing,"to":to,"hasNote":note.is_some()}),
        ),
        Action::Answer {
            assignment, text, ..
        } => {
            let answer_id:String=sqlx::query_scalar("INSERT INTO plan_review_answers(tenant_id,company_id,draft_id,question_revision,return_revision,draft_version,answer,answered_by)
                VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6,$7,$8::text::uuid) RETURNING id::text")
                .bind(&ctx.tenant).bind(company).bind(&key).bind(r.revision).bind(next).bind(version).bind(text).bind(&ctx.user).fetch_one(&mut *ctx.tx).await.map_err(|e|insert_problem(e,true))?;
            (
                "plan_draft.review_answered",
                json!({"answerId":answer_id,"questionAssignmentId":assignment,"questionRevision":r.revision,"assignmentId":assignment_id,
                "revision":next,"draftVersion":version,"from":ctx.user,"to":to,"returnedToAsker":Some(to)==r.back(&ctx.user)?}),
            )
        }
    };
    change::Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&key,kind:"plan_draft",version:1}.record(&mut ctx.tx,action,"PlanReviewHandedOff",metadata,
        json!({"id":assignment_id,"draftId":key,"revision":next,"objectiveId":d.try_get::<&str,_>("objective_id")?})).await?;
    let dto = view(&mut ctx, &key).await?;
    ctx.tx.commit().await?;
    Ok(([(header::ETAG, format!("\"{version}\""))], Entity(dto)).into_response())
}
