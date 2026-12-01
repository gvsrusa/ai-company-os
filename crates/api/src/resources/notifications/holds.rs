//! Suppress duplicate alerts when a review or a suspended member's follow-up changed hands.
use crate::{App, http::Problem, resources::service_scope};
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

const ID: &str = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
static TASK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!("^takeover:({ID}):(task:{ID}:.+)$")).unwrap());
static PLAN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        "^takeover:{ID}:(plan:{ID}:{ID}(?::review:{ID})?)$"
    ))
    .unwrap()
});
static HANDOFF: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        "^review_handoff:(task:{ID}:{ID}):a[1-9][0-9]{{0,9}}$"
    ))
    .unwrap()
});

pub(super) async fn check(
    app: &App,
    tenant: &str,
    subscription: &str,
    kind: &str,
    episode: &str,
    _record: &str,
    item: &Value,
) -> Result<Option<&'static str>, Problem> {
    let (prior, reason, states) = match kind {
        "task_review" => {
            let Some(h) = HANDOFF.captures(episode) else {
                return Ok(None);
            };
            (
                h[1].to_owned(),
                "already alerted for this review",
                Some(vec!["sent"]),
            )
        }
        "plan_ready" => match PLAN.captures(episode) {
            Some(t) => (
                t[1].to_owned(),
                "already alerted for this plan",
                Some(vec!["sent"]),
            ),
            None => (
                format!("takeover:%:{episode}"),
                "superseded by the takeover alert",
                Some(vec!["pending", "sent"]),
            ),
        },
        "failed_run" | "blocked_task" => {
            let t = TASK.captures(episode);
            let from = &item["routedFrom"];
            let holder = from["userId"]
                .as_str()
                .filter(|_| from["reason"] == "suspended");
            if t.is_none() && holder.is_none() {
                return Ok(None);
            }
            let mut ctx = service_scope(app.db.begin().await?, tenant.to_owned()).await?;
            let open:Option<String>=sqlx::query_scalar("SELECT s.id::text FROM membership_suspensions s
                JOIN memberships m ON m.user_id=s.user_id AND m.tenant_id=s.tenant_id
                WHERE s.user_id=$1::text::uuid AND m.state='suspended' AND NOT EXISTS
                (SELECT 1 FROM membership_reinstatements r WHERE r.suspension_id=s.id AND r.tenant_id=s.tenant_id)
                ORDER BY s.created_at DESC,s.id DESC LIMIT 1")
                .bind(holder).fetch_optional(&mut *ctx.tx).await?;
            let (wanted, reason, sent_only) = if let Some(t) = t {
                if open.as_deref() != Some(&t[1]) {
                    return Ok(Some("the suspension it hands over no longer applies"));
                }
                (t[2].to_owned(), "already alerted for this episode", true)
            } else if let Some(id) = open {
                (
                    format!("takeover:{id}:{episode}"),
                    "superseded by the takeover alert",
                    false,
                )
            } else {
                return Ok(None);
            };
            let exists: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM push_deliveries
                WHERE subscription_id=$1::text::uuid AND episode=$2 AND (NOT $3 OR status='sent'))",
            )
            .bind(subscription)
            .bind(wanted)
            .bind(sent_only)
            .fetch_one(&mut *ctx.tx)
            .await?;
            ctx.tx.commit().await?;
            return Ok(exists.then_some(reason));
        }
        _ => return Ok(None),
    };
    let pattern = kind == "plan_ready" && !PLAN.is_match(episode);
    let mut ctx = service_scope(app.db.begin().await?, tenant.to_owned()).await?;
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM push_deliveries WHERE subscription_id=$1::text::uuid
        AND (CASE WHEN $3 THEN episode LIKE $2 ELSE episode=$2 END) AND status=ANY($4::text[]))",
    )
    .bind(subscription)
    .bind(prior)
    .bind(pattern)
    .bind(states)
    .fetch_one(&mut *ctx.tx)
    .await?;
    ctx.tx.commit().await?;
    Ok(exists.then_some(reason))
}
