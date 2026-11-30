mod attach;
pub(crate) use attach::attach;
mod inspect;
mod observe;
use super::*;
use crate::resources::Tx;
pub(crate) use observe::check;
use serde_json::{Value, json};
use sqlx::Row;

fn refusal(code: &str) -> Value {
    let message = match code {
        "not_terminal" => "The run has not ended; its publication may still be in progress.",
        "no_publication" => {
            "This run never started a publication, so nothing could have reached GitHub."
        }
        "pull_request_recorded" => {
            "The run recorded its pull request; its evidence already shows what was published."
        }
        "artifact_unverified" => {
            "A recorded file of this run is missing or does not hold its digest, so the expected code is unknown."
        }
        "no_connection" => "The task has no GitHub repository with an active connection to read.",
        _ => "The run recorded no prepared workspace or no files to compare with GitHub.",
    };
    json!({"code":code,"message":message})
}

struct Target {
    connection: String,
    company: String,
    repository: String,
    owner: String,
    name: String,
    credential: Option<String>,
    branch: String,
    base: String,
    default_branch: String,
    files: serde_json::Map<String, Value>,
    seq: i32,
}
async fn target(
    ctx: &mut TenantScope,
    run: &str,
) -> Result<(Value, Result<Target, Value>), Problem> {
    let r = sqlx::query(include_str!("publication/target.sql"))
        .bind(&ctx.tenant)
        .bind(run)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    let attempt = parse(r.try_get("attempt")?)?;
    let denied = |code| Ok((attempt.clone(), Err(refusal(code))));
    if !matches!(
        r.try_get::<&str, _>("state")?,
        "succeeded" | "failed" | "cancelled"
    ) {
        return denied("not_terminal");
    }
    if attempt.is_null() {
        return denied("no_publication");
    }
    if r.try_get::<bool, _>("recorded")? {
        return denied("pull_request_recorded");
    }
    let prepared = parse(r.try_get("prepared")?)?;
    let base = prepared["baseSha"].as_str().filter(|s| {
        s.len() == 40
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    });
    let default = prepared["defaultBranch"].as_str().filter(|s| !s.is_empty());
    let (Some(base), Some(default)) = (base, default) else {
        return denied("nothing_to_compare");
    };
    let rows = sqlx::query(include_str!("publication/files.sql"))
        .bind(&ctx.tenant)
        .bind(run)
        .fetch_all(&mut *ctx.tx)
        .await?;
    if rows.is_empty() {
        return denied("nothing_to_compare");
    }
    let mut files = serde_json::Map::new();
    for row in rows {
        let Some(path) = row
            .try_get::<Option<&str>, _>("path")?
            .filter(|s| !s.is_empty())
        else {
            return denied("artifact_unverified");
        };
        let content = if row.try_get("deleted")? {
            Value::Null
        } else {
            let digest = row.try_get::<Option<&str>, _>("digest")?;
            let bytes = row.try_get::<Option<&[u8]>, _>("bytes")?;
            let Some(bytes) = bytes else {
                return denied("artifact_unverified");
            };
            if digest != row.try_get::<Option<&str>, _>("stored")?
                || digest != Some(&aicos_workspace::revision(bytes))
            {
                return denied("artifact_unverified");
            }
            let Ok(content) = std::str::from_utf8(bytes) else {
                return denied("artifact_unverified");
            };
            json!(content)
        };
        files.insert(path.into(), content);
    }
    if !r.try_get::<bool, _>("connected")? {
        return denied("no_connection");
    }
    let full = format!("aicos/run-{run}");
    let branch = if prepared["branch"] == full {
        full
    } else {
        format!("aicos/run-{}", &run[..8])
    };
    let target = Target {
        connection: r.try_get("connection_id")?,
        company: r.try_get("company_id")?,
        repository: r.try_get("repository_id")?,
        owner: r.try_get("owner_name")?,
        name: r.try_get("repo_name")?,
        credential: r.try_get("credential_ref")?,
        base: base.to_owned(),
        default_branch: default.to_owned(),
        branch,
        files,
        seq: i32::try_from(attempt["seq"].as_i64().ok_or(Problem::Internal)?)
            .map_err(|_| Problem::Internal)?,
    };
    Ok((attempt, Ok(target)))
}
fn parse(s: &str) -> Result<Value, Problem> {
    serde_json::from_str(s).map_err(|_| Problem::Internal)
}
async fn rows(tx: &mut Tx, run: &str, query: &'static str) -> Result<Vec<Value>, Problem> {
    let rows: Vec<String> = sqlx::query_scalar(query)
        .bind(run)
        .fetch_all(&mut **tx)
        .await?;
    rows.iter().map(|s| parse(s)).collect()
}
pub(crate) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(run): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result=async {
        let mut ctx=scope(&app,&headers,None,"run.read").await?;
        let run=uuid_param("runId",&run)?;
        let (attempt,target)=target(&mut ctx,&run).await?;
        let checks=rows(&mut ctx.tx,&run,concat!(include_str!("publication/checks.sql")," WHERE c.run_id=$1::text::uuid ORDER BY c.checked_at DESC,c.id DESC LIMIT 20")).await?;
        let count:i64=sqlx::query_scalar("SELECT count(*) FROM run_publication_checks WHERE run_id=$1::text::uuid").bind(&run).fetch_one(&mut *ctx.tx).await?;
        let attached=rows(&mut ctx.tx,&run,concat!(include_str!("publication/attachments.sql")," WHERE e.run_id=$1::text::uuid ORDER BY e.attached_at DESC,e.id DESC LIMIT 20")).await?;
        ctx.tx.commit().await?;
        Ok::<_,Problem>(Entity(json!({"runId":run,"checkable":target.is_ok(),"refusal":target.err(),"attempt":attempt,"checks":checks,"checkCount":count,"attachments":attached})).into_response())
    }.await;
    result.unwrap_or_else(|e| e.response(&id))
}
