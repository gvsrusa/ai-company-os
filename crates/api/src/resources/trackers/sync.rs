use super::{
    provider::{self, Issue, Tracker},
    *,
};
use crate::resources::repositories::github;
use projection::Decision;
use reqwest::Method;
mod projection;
mod writes;

struct Prepared {
    actor: &'static str,
    task: String,
    company: String,
    number: i32,
    link: Value,
    title: String,
    description: String,
    state: String,
    source: String,
    version: i32,
    repository: provider::Repository,
}
impl Prepared {
    async fn read(tx: &mut Tx, id: &str, actor: &'static str) -> Result<Self, Problem> {
        let r=sqlx::query("SELECT l.company_id::text AS company,t.id::text AS task,l.repository_id::text AS repository,l.issue_number,t.title,t.description,t.state,t.source,t.version
            FROM tracker_links l JOIN tasks t ON t.id=l.task_id WHERE l.id=$1::text::uuid")
            .bind(id).fetch_optional(&mut **tx).await?.ok_or(Problem::Missing)?;
        let task: String = r.try_get("task")?;
        let link = link(tx, &task).await?;
        let company: String = r.try_get("company")?;
        let repository = provider::repository(tx, r.try_get("repository")?, &company).await?;
        Ok(Self {
            actor,
            task,
            company,
            number: r.try_get("issue_number")?,
            link,
            title: r.try_get("title")?,
            description: r.try_get("description")?,
            state: r.try_get("state")?,
            source: r.try_get("source")?,
            version: r.try_get("version")?,
            repository,
        })
    }
}
pub(super) async fn handler(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    sync(&app, &id, &headers, &key)
        .await
        .map(|dto| Entity(dto).into_response())
        .unwrap_or_else(|e| e.response(&id))
}
fn outcome(
    status: &str,
    link: Value,
    conflict: Option<Value>,
    changed: &[&str],
    error: Option<&str>,
) -> Value {
    json!({"outcome":status,"link":link,"conflict":conflict,"changed":changed,"error":error})
}
async fn failed(
    app: &App,
    change: &change::Change<'_>,
    p: &Prepared,
    tracker: &Tracker,
    e: github::ReadError,
) -> Result<Value, Problem> {
    if matches!(e, github::ReadError::Json) {
        return Err(Problem::Internal);
    }
    let transient = e.transient();
    let error = projection::clip(&tracker.redact(e.message()), 1000);
    let mut tx = change.transaction(&app.db).await?;
    sqlx::query("UPDATE tracker_links SET last_synced_at=date_trunc('milliseconds',clock_timestamp()),last_sync_status='failed',last_sync_error=$2 WHERE id=$1::text::uuid")
        .bind(p.link["id"].as_str()).bind(&error).execute(&mut *tx).await?;
    audit_as(
        &mut tx,
        change,
        p.actor,
        "tracker_link.sync_failed",
        "TrackerSyncFailed",
        json!({"linkId":p.link["id"],"error":error,"transient":transient}),
    )
    .await?;
    let dto = link(&mut tx, &p.task).await?;
    tx.commit().await?;
    if transient && p.actor == "human" {
        return Err(Problem::NotReadyDetail(
            "GitHub is unavailable right now; the failure was recorded.".into(),
        ));
    }
    Ok(outcome("failed", dto, None, &[], Some(&error)))
}
async fn sync(app: &App, id: &RequestId, headers: &HeaderMap, key: &str) -> Result<Value, Problem> {
    let ctx = scope(app, headers, None, "task.write").await?;
    let key = uuid_param("linkId", key)?;
    sync_with(app, id, ctx, &key).await
}
pub(super) async fn sync_with(
    app: &App,
    id: &RequestId,
    mut ctx: TenantScope,
    key: &str,
) -> Result<Value, Problem> {
    let actor = if ctx.role == "service" {
        "service"
    } else {
        "human"
    };
    let p = Prepared::read(&mut ctx.tx, key, actor).await?;
    if let Some(open) = p.link["openConflictId"].as_str() {
        let conflict = writes::conflict(&mut ctx.tx, open).await?;
        ctx.tx.commit().await?;
        return Ok(outcome("conflict", p.link, Some(conflict), &[], None));
    }
    let tracker = p.repository.tracker(app, &mut ctx, &p.company).await?;
    ctx.tx.commit().await?;
    let change = change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &p.task,
        kind: "task",
        version: 1,
    };
    let mut issue = match tracker.issue(Method::GET, Some(p.number), None).await {
        Ok(i) => i,
        Err(e) => return failed(app, &change, &p, &tracker, e).await,
    };
    let decision = projection::decide(&p, &issue);
    let mut changed = vec![];
    if matches!(decision, Decision::Push) {
        changed = match projection::push(&p, &tracker, &mut issue).await {
            Ok(fields) => fields,
            Err(e) => return failed(app, &change, &p, &tracker, e).await,
        };
    }
    let mut tx = change.transaction(&app.db).await?;
    let mut version = p.version;
    let mut conflict = None;
    let status = match decision {
        Decision::Push => "pushed",
        Decision::Matched => "in_sync",
        Decision::Pull {
            title,
            description,
            cancel,
        } => {
            (version, changed) = writes::pull(
                &mut tx,
                &change,
                &p,
                title.as_deref(),
                description.as_deref(),
                cancel,
            )
            .await?;
            "pulled"
        }
        Decision::Conflict(reason) => {
            conflict = Some(writes::record_conflict(&mut tx, &change, &p, &issue, reason).await?);
            "conflict"
        }
    };
    if conflict.is_none() {
        let text = status == "pulled"
            && changed
                .iter()
                .any(|s| matches!(*s, "title" | "description"));
        writes::mark(&mut tx, &p, status, version, &issue.updated_at, text).await?;
        let mut meta = json!({"linkId":key,"outcome":status});
        if status != "in_sync" {
            meta["changed"] = json!(changed);
        }
        audit_as(
            &mut tx,
            &change,
            p.actor,
            "tracker_link.synced",
            "TrackerSynced",
            meta,
        )
        .await?;
    }
    let dto = link(&mut tx, &p.task).await?;
    tx.commit().await?;
    Ok(outcome(status, dto, conflict, &changed, None))
}

fn stale() -> Problem {
    Problem::PreconditionFailed("If-Match does not match the current version.", None)
}
pub(super) async fn resolve(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    resolve_inner(&app, &id, &key, req)
        .await
        .map(write::versioned)
        .unwrap_or_else(|p| p.response(&id))
}
async fn resolve_inner(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
) -> Result<Value, Problem> {
    let mut ctx = scope(app, req.headers(), None, "tracker.resolve").await?;
    let key = uuid_param("conflictId", key)?;
    let expected = write::expected(req.headers())?;
    let obj = input::object(&req)?;
    let mut errors = vec![];
    input::choice(
        "side",
        obj.get("side"),
        &["platform", "tracker"],
        &mut errors,
    );
    input::check_keys(obj, &["side"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let side = obj["side"].as_str().ok_or(Problem::Internal)?;
    let conflict = writes::conflict(&mut ctx.tx, &key).await?;
    if conflict["version"] != expected {
        return Err(stale());
    }
    if conflict["status"] != "open" {
        return Err(Problem::ResourceConflict(
            "The conflict is already resolved.",
        ));
    }
    let link_id = conflict["linkId"].as_str().ok_or(Problem::Internal)?;
    let p = Prepared::read(&mut ctx.tx, link_id, "human").await?;
    let tracker = p.repository.tracker(app, &mut ctx, &p.company).await?;
    ctx.tx.commit().await?;
    let mut issue = tracker
        .issue(Method::GET, Some(p.number), None)
        .await
        .map_err(|e| tracker.problem(e))?;
    let local = if side == "platform" {
        projection::push(&p, &tracker, &mut issue)
            .await
            .map_err(|e| tracker.problem(e))?;
        Decision::Matched
    } else {
        projection::project(&p, &issue)
    };
    if let Decision::Conflict(reason) = local {
        return Err(Problem::ResourceConflict(match reason {
            "closed_in_review" => {
                "The issue is closed but the task waits for review: the platform owns acceptance. Resolve with the platform side."
            }
            "closed_not_cancellable" => {
                "The issue is closed but the task is running and cannot be cancelled now. Resolve with the platform side or retry later."
            }
            _ => {
                "The task is accepted or cancelled: the issue cannot reopen or rewrite it. Resolve with the platform side."
            }
        }));
    }
    let change = change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &p.task,
        kind: "task",
        version: 1,
    };
    let mut tx = change.transaction(&app.db).await?;
    sqlx::query("SELECT id FROM tracker_conflicts WHERE id=$1::text::uuid AND status='open' AND version=$2::bigint FOR UPDATE")
        .bind(&key).bind(expected).fetch_optional(&mut *tx).await?.ok_or_else(stale)?;
    let mut version = p.version;
    let mut text = false;
    if let Decision::Pull {
        title,
        description,
        cancel,
    } = local
    {
        text = title.is_some() || description.is_some();
        version = writes::pull(
            &mut tx,
            &change,
            &p,
            title.as_deref(),
            description.as_deref(),
            cancel,
        )
        .await?
        .0;
    } else if side == "tracker" {
        let cur: i32 =
            sqlx::query_scalar("SELECT version FROM tasks WHERE id=$1::text::uuid FOR UPDATE")
                .bind(&p.task)
                .fetch_one(&mut *tx)
                .await?;
        if cur != p.version {
            return Err(writes::raced());
        }
    }
    writes::mark(
        &mut tx,
        &p,
        if side == "platform" {
            "pushed"
        } else {
            "pulled"
        },
        version,
        &issue.updated_at,
        text,
    )
    .await?;
    sqlx::query("UPDATE tracker_conflicts SET status='resolved',resolution=$2,resolved_by=$3::text::uuid,resolved_at=date_trunc('milliseconds',clock_timestamp()) WHERE id=$1::text::uuid")
        .bind(&key).bind(side).bind(&ctx.user).execute(&mut *tx).await?;
    audit(
        &mut tx,
        &change,
        "tracker_conflict.resolved",
        "TrackerConflictResolved",
        json!({"conflictId":key,"linkId":link_id,"side":side,"reason":conflict["reason"]}),
    )
    .await?;
    let dto = writes::conflict(&mut tx, &key).await?;
    tx.commit().await?;
    Ok(dto)
}
