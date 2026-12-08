//! Resolve a recorded notification as its subscriber. A new episode for the same record
//! must never revive the link for an older notification.
mod episode;
use super::*;

pub(in crate::resources) async fn get(
    State(app): State<App>,
    Extension(request): Extension<RequestId>,
    Path((subscription, delivery)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "tenant.read").await?;
        let subscription = crate::resources::uuid_param("subscriptionId", &subscription)?;
        let delivery = crate::resources::uuid_param("deliveryId", &delivery)?;
        let (kind, episode, record) = sqlx::query_as::<_, (String, String, String)>(
            "SELECT d.kind, d.episode, d.record_id::text
               FROM push_deliveries d JOIN push_subscriptions s ON s.id = d.subscription_id
              WHERE d.id = $1::text::uuid AND s.id = $2::text::uuid AND s.user_id = $3::text::uuid",
        )
        .bind(&delivery)
        .bind(subscription)
        .bind(&ctx.user)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
        let path = resolve(&mut ctx, &kind, &episode, &record, false)
            .await?
            .ok()
            .map(|alert| alert.path);
        ctx.tx.commit().await?;
        let state = if path.is_some() { "open" } else { "ended" };
        Ok::<_, Problem>(
            Entity(json!({
                "deliveryId": delivery, "kind": kind, "state": state, "path": path
            }))
            .into_response(),
        )
    }
    .await;
    result.unwrap_or_else(|e| e.response(&request))
}

pub(in crate::resources) struct Alert {
    pub path: String,
    pub company: String,
    pub item: Value,
}
const INACTIVE: &str = "not actionable by the subscriber";
pub(in crate::resources) async fn resolve(
    ctx: &mut TenantScope,
    kind: &str,
    episode: &str,
    id: &str,
    sending: bool,
) -> Result<Result<Alert, &'static str>, Problem> {
    if crate::resources::notifications::preferences::source::is_cowork(kind) {
        return crate::resources::notifications::preferences::source::resolve(
            ctx, kind, episode, id,
        )
        .await;
    }
    if matches!(kind, "review_answer" | "review_returned") {
        if !aicos_authz::can(&ctx.role, "task.review") || episode != format!("{kind}:{id}") {
            return Ok(Err(INACTIVE));
        }
        let query=concat!("SELECT t.id::text,c.name FROM task_review_questions q JOIN companies c ON c.id=q.company_id AND c.tenant_id=q.tenant_id JOIN tasks t ON t.id=q.task_id AND t.tenant_id=q.tenant_id
            WHERE q.id=$1::text::uuid AND q.reviewer_user_id=$2::text::uuid AND t.state='in_review' AND t.reviewer_user_id=q.reviewer_user_id
              AND task_review_transition(q.tenant_id,q.task_id)=q.review_transition_id AND (",include_str!("../review_basis.sql"),")='named_reviewer'
              AND (($4::text='review_answer' AND q.status='answered') OR ($4='review_returned' AND q.status='open' AND q.return_reason IS NOT NULL))");
        let task: Option<(String, String)> = sqlx::query_as(query)
            .bind(id)
            .bind(&ctx.user)
            .bind(crate::resources::project_insights::review_roles())
            .bind(kind)
            .fetch_optional(&mut *ctx.tx)
            .await?;
        return Ok(task
            .map(|(t, company)| Alert {
                path: format!("/t/{}/task/{t}#review-question-{id}", ctx.tenant),
                company,
                item: Value::Null,
            })
            .ok_or(INACTIVE));
    }
    let source = match kind {
        "knowledge_reopened" => "knowledge_correction",
        "failed_run" if episode.starts_with("run_intent:") => "failed_handoff",
        "capability_question" if episode.starts_with("stranded:") => "capability_question_stranded",
        _ => kind,
    };
    let queue = Queue::collect(
        ctx,
        Filter {
            kind: Some(source),
            record: Some(id),
            reviewer_only: kind == "knowledge_reopened",
            ..Filter::default()
        },
    )
    .await?;
    let items = queue.page(None, 1)?;
    let Some(v) = items.first() else {
        return Ok(Err(INACTIVE));
    };
    // The sender rechecks the suspension with its duplicate-delivery checks. A history
    // link, on the other hand, ends as soon as its suspension ends.
    let observed = if sending && matches!(source, "blocked_task" | "failed_run") {
        episode
            .strip_prefix("takeover:")
            .and_then(|s| s.split_once(':'))
            .filter(|(uuid, base)| valid_takeover(uuid, base))
            .map_or(episode, |(_, base)| base)
    } else {
        episode
    };
    if !episode::current(
        ctx,
        source,
        observed,
        id,
        v,
        queue.delivery_episode.as_deref(),
    )
    .await?
    {
        return Ok(Err(match kind {
            "verification_due" => "a later verification episode replaced it",
            "knowledge_reopened" => INACTIVE,
            _ => "its episode is no longer current",
        }));
    }
    Ok(Ok(Alert {
        path: path(&ctx.tenant, &v["link"], id)?,
        company: text(&v["company"], "name")?.to_string(),
        item: (*v).clone(),
    }))
}

fn valid_takeover(uuid: &str, base: &str) -> bool {
    uuid::Uuid::try_parse(uuid).is_ok() && base.starts_with("task:")
}

fn path(tenant: &str, link: &Value, record: &str) -> Result<String, Problem> {
    let id = text(link, "id")?;
    let mut path = format!("/t/{tenant}");
    let resource = match text(link, "resource")? {
        "task" => "task",
        "interface" => "i",
        "application" => "a",
        "approval_request" => "approvals",
        "deployment" => "d",
        "objective" => "o",
        "run" => "run",
        "knowledge" => "knowledge",
        "capability_request" => "cr",
        _ => return Err(Problem::Internal),
    };
    if resource == "knowledge" {
        if let Some(company) = link["companyId"].as_str() {
            path.push_str(&format!("/c/{company}/knowledge/{id}"));
        }
    } else {
        path.push_str(&format!("/{resource}/{id}"));
    }
    if let Some(tab) = link["tab"].as_str() {
        path.push_str(&format!("?tab={tab}"));
    } else if let Some(draft) = link["draftId"].as_str() {
        path.push_str(&format!("?draft={draft}"));
    } else if link["anchor"] == "accepted_work" {
        path.push_str("?review=undecided");
        if let Some(p) = link["projectId"].as_str() {
            path.push_str(&format!("&project={p}"));
        }
    }
    if let Some(anchor) = link["anchor"].as_str() {
        let fragment = match anchor {
            "migration" => format!("migration-{record}"),
            "tracker_conflict" => format!("conflict-{record}"),
            "review_question" => format!("review-question-{record}"),
            "verification" => "verification-h".into(),
            "recovery" => "recovery-h".into(),
            "plan" => "plan-h".into(),
            "outcome" => "outcome-unknown-h".into(),
            "rework" => "start-run".into(),
            "answer" => "step-h".into(),
            "question" => "question-h".into(),
            "accepted_work" => "revisit-h".into(),
            s => s.into(),
        };
        path.push('#');
        path.push_str(&fragment);
    }
    Ok(path)
}
