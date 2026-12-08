use super::*;
use crate::resources::{member_scope, work_queue::action};

/// Evaluate every attempt as the subscriber, including retries. Hold checks run as
/// the service only after the subscriber's current work and episode have been established.
#[allow(clippy::too_many_arguments)]
pub(super) async fn eligible(
    app: &App,
    tenant: &str,
    user: &str,
    kind: &str,
    episode: &str,
    record: &str,
    subscription: &str,
    delivery: &str,
) -> Result<Result<Value, &'static str>, Problem> {
    let mut ctx = match member_scope(app, user.to_owned(), tenant.to_owned(), "tenant.read").await {
        Ok(ctx) => ctx,
        Err(Problem::Missing) => return Ok(Err("not an active member")),
        Err(Problem::Forbidden) => return Ok(Err("not actionable by the subscriber")),
        Err(e) => return Err(e),
    };
    let resolved = action::resolve(&mut ctx, kind, episode, record, true).await?;
    ctx.tx.commit().await?;
    let alert = match resolved {
        Ok(alert) => alert,
        Err(reason) => return Ok(Err(reason)),
    };
    let cowork = preferences::source::body(kind);
    if !matches!(
        kind,
        "review_answer" | "review_returned" | "knowledge_reopened"
    ) && cowork.is_none()
        && let Some(reason) = holds::check(
            app,
            tenant,
            subscription,
            kind,
            episode,
            record,
            &alert.item,
        )
        .await?
    {
        return Ok(Err(reason));
    }
    let queue_kind = alert.item["kind"].as_str().unwrap_or(kind);
    let prefix = if episode.starts_with("takeover:") {
        "Open work from a suspended teammate is now yours in"
    } else if alert.item["link"]["anchor"] == "recovery" {
        "A production release failed its post-release check in"
    } else if queue_kind == "failed_run" && !alert.item["routedFrom"].is_null() {
        "A failed run needs someone to act in"
    } else if queue_kind == "rework_requested" && !alert.item["routedFrom"].is_null() {
        "Requested rework needs someone to start it in"
    } else if let Some(prefix) = cowork {
        prefix
    } else {
        match kind {
            "review_answer" => "A teammate answered your review question in",
            "review_returned" => "A teammate returned your review question to you in",
            "knowledge_reopened" => {
                "Accepted work you reviewed needs a look after a knowledge correction in"
            }
            _ => match queue_kind {
                "approval" => "A decision is waiting for you in",
                "task_review" => "A task needs your review in",
                "failed_run" => "A run you started failed in",
                "blocked_task" => "A blocked task is waiting for you in",
                "failed_handoff" => "An authorized run did not start in",
                "verification_due" => "A production release needs a post-release check in",
                "migration_ready" => "A consumer migration is ready to complete in",
                "staging_invalidated" => "A live release’s staging evidence no longer holds in",
                "plan_ready" => "A task plan is ready for your decision in",
                "plan_failed" => "A task plan could not be generated in",
                "run_outcome_unknown" => "A run’s outcome is still unknown in",
                "rework_requested" => "Requested rework is waiting for you to start in",
                "capability_question" => "A provider question is waiting for your answer in",
                "capability_question_stranded" => {
                    "A provider question needs an owner to reassign it in"
                }
                "tracker_conflict" => "A GitHub issue sync conflict waits for a decision in",
                "review_question" => "A reviewer has a question for you about review evidence in",
                _ => return Err(Problem::Internal),
            },
        }
    };
    let name = if alert.company.encode_utf16().count() > 60 {
        format!(
            "{}…",
            String::from_utf16_lossy(&alert.company.encode_utf16().take(59).collect::<Vec<_>>())
        )
    } else {
        alert.company
    };
    let tag_kind = if kind == "knowledge_reopened" {
        kind
    } else {
        queue_kind
    };
    // ADR-0247: a Cowork alert opens its authenticated delivery link (rechecked on click) and
    // carries an opaque tag; the content path stays server-side.
    let (url, tag) = if cowork.is_some() {
        (
            format!("/t/{tenant}/notifications/{subscription}/open/{delivery}"),
            preferences::source::tag(subscription, episode),
        )
    } else {
        (alert.path, format!("{tag_kind}:{record}"))
    };
    Ok(Ok(
        json!({"title":"AI Company OS","body":format!("{prefix} {name}."),"url":url,"tag":tag}),
    ))
}
