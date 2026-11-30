use super::*;
use crate::resources::{
    connections,
    repositories::github::{self, ReadError},
    secrets,
};
use regex::Regex;
use reqwest::Url;
use sqlx::Row;
use std::sync::LazyLock;

const MAX_PAGES: usize = 50;
static NEXT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"<([^>]+)>\s*;\s*rel="?next"?"#).unwrap());

struct Repository {
    key: String,
    company: String,
    application: String,
    owner: String,
    name: String,
}
struct Listing {
    alerts: Vec<Value>,
    pages: usize,
    incomplete: Option<String>,
}

fn next(header: Option<&str>) -> Result<Option<Url>, &'static str> {
    let Some(target) = header
        .into_iter()
        .flat_map(|s| s.split(','))
        .find_map(|part| NEXT.captures(part))
        .and_then(|caps| caps.get(1))
    else {
        return Ok(None);
    };
    let base = Url::parse("https://api.github.com").expect("fixed GitHub URL");
    let mut url = base
        .join(target.as_str())
        .ok()
        .filter(|url| url.origin() == base.origin())
        .ok_or("the next-page link does not point at the GitHub API")?;
    url.set_fragment(None);
    let _ = url.set_username("");
    let _ = url.set_password(None);
    Ok(Some(url))
}

async fn list(app: &App, repo: &Repository, token: &str) -> Result<Listing, ReadError> {
    let mut url = github::repository_url(&repo.owner, &repo.name)?
        .join("dependabot/alerts?state=open&per_page=100")
        .map_err(|_| ReadError::Json)?;
    let client = app.provider_http.as_ref().ok_or(ReadError::Temporary)?;
    let mut result = Listing {
        alerts: Vec::new(),
        pages: 0,
        incomplete: None,
    };
    loop {
        let (page, link) = match github::request_page(client, url, token).await {
            Ok(page) => page,
            Err(e) if result.pages == 0 => return Err(e),
            Err(e) => {
                result.incomplete =
                    Some(format!("page {} failed: {}", result.pages + 1, e.message()));
                break;
            }
        };
        result.pages += 1;
        let Value::Array(page) = page else {
            result.incomplete = Some(format!("page {} was not a list", result.pages));
            break;
        };
        result.alerts.extend(
            page.into_iter()
                .filter(|v| v["number"].is_number() && v["state"] == "open"),
        );
        match next(link.as_deref()) {
            Ok(None) => break,
            Err(reason) => {
                result.incomplete = Some(reason.into());
                break;
            }
            Ok(Some(_)) if result.pages >= MAX_PAGES => {
                result.incomplete = Some(format!("stopped after {MAX_PAGES} pages"));
                break;
            }
            Ok(Some(target)) => url = target,
        }
    }
    Ok(result)
}

fn clipped(s: &str, n: usize) -> String {
    String::from_utf16_lossy(&s.encode_utf16().take(n).collect::<Vec<_>>())
}
fn signal(alert: &Value, repo: &Repository, external: &str) -> Value {
    let advisory = &alert["security_advisory"];
    let vuln = &alert["security_vulnerability"];
    let dependency = &alert["dependency"];
    let package = &dependency["package"];
    let pkg = ["ecosystem", "name"]
        .into_iter()
        .filter_map(|k| package[k].as_str())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("/");
    let summary = advisory["summary"].as_str();
    let mut title = advisory["ghsa_id"]
        .as_str()
        .unwrap_or("Advisory")
        .to_owned();
    if !pkg.is_empty() {
        title.push_str(" in ");
        title.push_str(&pkg);
    }
    title.push_str(": ");
    title.push_str(summary.unwrap_or("no summary"));
    let mut lines = Vec::new();
    for (label, value) in [
        ("Summary", summary),
        ("Package", Some(pkg.as_str())),
        (
            "Vulnerable versions",
            vuln["vulnerable_version_range"].as_str(),
        ),
        ("Manifest", dependency["manifest_path"].as_str()),
    ] {
        if let Some(s) = value.filter(|s| !s.is_empty()) {
            lines.push(format!("{label}: {s}"));
        }
    }
    lines.push(format!(
        "Repository: {}/{}, Dependabot alert #{external}",
        repo.owner, repo.name
    ));
    let severity = match vuln["severity"].as_str().or(advisory["severity"].as_str()) {
        Some("critical") => "critical",
        Some("medium" | "moderate") => "medium",
        Some("low") => "low",
        _ => "high",
    };
    let url = alert["html_url"].as_str().filter(|s| {
        s.encode_utf16().count() <= 500
            && s.strip_prefix("http://")
                .or_else(|| s.strip_prefix("https://"))
                .is_some_and(|rest| !rest.is_empty() && !rest.chars().any(input::js_whitespace))
    });
    json!({"kind":"vulnerability","severity":severity,"title":clipped(&title,300),"details":clipped(&lines.join("\n"),10000),"applicationId":repo.application,"externalId":external,"url":url})
}

pub(super) async fn sync(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    run(&app, &id, &key, &headers)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn run(
    app: &App,
    id: &RequestId,
    key: &str,
    headers: &HeaderMap,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "integration.manage").await?;
    let key = uuid_param("repositoryId", key)?;
    let row=sqlx::query("SELECT r.provider,r.company_id::text,r.application_id::text,r.owner_name,r.repo_name,c.credential_ref FROM repositories r
          LEFT JOIN connections c ON c.id=r.connection_id AND c.status='active' AND c.provider='github' WHERE r.id=$1::text::uuid")
        .bind(&key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    if row.try_get::<&str, _>("provider")? != "github" {
        return Err(Problem::ResourceConflict(
            "Only GitHub repositories have Dependabot alerts.",
        ));
    }
    let reference = row
        .try_get::<Option<&str>, _>("credential_ref")?
        .filter(|s| !s.is_empty())
        .ok_or(Problem::ResourceConflict(
            "The repository has no active GitHub connection.",
        ))?;
    let repo = Repository {
        key,
        company: row.try_get("company_id")?,
        application: row.try_get("application_id")?,
        owner: row.try_get("owner_name")?,
        name: row.try_get("repo_name")?,
    };
    let token = secrets::credential(app, &mut ctx, &repo.company, Some(reference), "the API")
        .await?
        .ok_or(Problem::Internal)?;
    ctx.tx.commit().await?;
    let listing = list(app, &repo, &token).await;
    let mut ctx = scope(app, headers, None, "integration.manage").await?;
    let (outcome, detail, counts) = match listing {
        Err(ReadError::Json) => return Err(Problem::Internal),
        Err(e) => {
            let detail = connections::redact(e.message().into(), &token);
            if e.transient() {
                save(&mut ctx, id, &repo, "failed", Some(&detail), None).await?;
                ctx.tx.commit().await?;
                return Err(Problem::NotReadyDetail(
                    "GitHub is unavailable right now; the failure was recorded.".into(),
                ));
            }
            if matches!(e.status(), 403 | 404) {
                (
                    "not_enabled",
                    Some(format!(
                        "Dependabot alerts are not enabled or not readable ({detail})"
                    )),
                    None,
                )
            } else {
                ("failed", Some(detail), None)
            }
        }
        Ok(listing) => {
            let mut open = Vec::new();
            let mut recorded = 0;
            for a in &listing.alerts {
                let key = aicos_js_json::stringify::ordinary(&a["number"]);
                let result = intake::record(
                    &mut ctx,
                    id,
                    &repo.company,
                    &signal(a, &repo, &key),
                    intake::Origin::Dependabot(&repo.key),
                )
                .await?;
                if result["status"] == "recorded" {
                    recorded += 1;
                }
                open.push(key);
            }
            if let Some(reason) = listing.incomplete {
                let detail = format!(
                    "Read {} page(s) of Dependabot alerts, then stopped ({reason}); nothing was closed.",
                    listing.pages
                );
                (
                    "partial",
                    Some(connections::redact(detail, &token)),
                    Some([open.len() as i32, recorded, 0]),
                )
            } else {
                let gone:Vec<String>=sqlx::query_scalar("UPDATE signals SET status='closed',closed_at=date_trunc('milliseconds',clock_timestamp()),
                    closed_by=$2::text::uuid,resolution='No longer open on GitHub (fixed or dismissed upstream).',closed_upstream=true
                    WHERE repository_id=$1::text::uuid AND origin='github_dependabot' AND status='open' AND NOT (coalesce(external_id,'')=ANY($3)) RETURNING id::text")
                    .bind(&repo.key).bind(&ctx.user).bind(&open).fetch_all(&mut *ctx.tx).await?;
                for key in &gone {
                    audit(
                        &mut ctx,
                        id,
                        "signal",
                        key,
                        1,
                        ("signal.closed", "SignalClosed"),
                        json!({"upstream":true}),
                    )
                    .await?;
                }
                (
                    "synced",
                    None,
                    Some([open.len() as i32, recorded, gone.len() as i32]),
                )
            }
        }
    };
    let result = save(&mut ctx, id, &repo, outcome, detail.as_deref(), counts).await?;
    ctx.tx.commit().await?;
    Ok(Entity(result).into_response())
}
async fn save(
    ctx: &mut TenantScope,
    id: &RequestId,
    repo: &Repository,
    outcome: &str,
    detail: Option<&str>,
    counts: Option<[i32; 3]>,
) -> Result<Value, Problem> {
    let row:(String,String)=sqlx::query_as(r#"INSERT INTO security_alert_syncs(tenant_id,company_id,repository_id,outcome,open_alerts,recorded,closed,detail,synced_by)
        VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6,$7,$8,$9::text::uuid)
        RETURNING id::text,to_char(synced_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')"#)
        .bind(&ctx.tenant).bind(&repo.company).bind(&repo.key).bind(outcome).bind(counts.map(|c|c[0])).bind(counts.map(|c|c[1])).bind(counts.map(|c|c[2]))
        .bind(detail).bind(&ctx.user).fetch_one(&mut *ctx.tx).await?;
    let mut meta = json!({"outcome":outcome,"detail":detail});
    if let Some([open, recorded, closed]) = counts {
        meta["open"] = json!(open);
        meta["recorded"] = json!(recorded);
        meta["closed"] = json!(closed);
    }
    audit(
        ctx,
        id,
        "repository",
        &repo.key,
        1,
        (
            "repository.security_alerts_synced",
            "RepositorySecurityAlertsSynced",
        ),
        meta,
    )
    .await?;
    Ok(
        json!({"id":row.0,"repositoryId":repo.key,"outcome":outcome,"openAlerts":counts.map(|c|c[0]),"recorded":counts.map(|c|c[1]),"closed":counts.map(|c|c[2]),"detail":detail,"syncedAt":row.1}),
    )
}
