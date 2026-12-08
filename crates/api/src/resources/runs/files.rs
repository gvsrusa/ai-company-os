use super::{
    TenantScope,
    events::{PAGE_SIZE, fields, integer},
};
use crate::{http::Problem, resources::input, tenants::issue};
use serde_json::{Value, json};
use sqlx::{Row, postgres::PgRow};
use std::collections::HashMap;

pub(in crate::resources) struct Query {
    up_to: Option<i32>,
    compare: Option<(String, i32)>,
}
impl Query {
    pub(in crate::resources) fn parse(raw: &str, compare: bool) -> Result<Self, Problem> {
        let fields = fields(raw);
        let mut errors = Vec::new();
        let max = Some(i64::from(i32::MAX));
        let comparison = if compare {
            let path = fields.get("path").and_then(Value::as_str);
            let msg = match path {
                None if fields.contains_key("path") => {
                    Some("Invalid input: expected string, received array")
                }
                None => Some("Invalid input: expected string, received undefined"),
                Some("") => Some("Too small: expected string to have >=1 characters"),
                Some(p) if p.chars().count() > 4096 => {
                    Some("Too big: expected string to have <=4096 characters")
                }
                _ => None,
            };
            if let Some(msg) = msg {
                errors.push(issue("path", msg));
            }
            if !fields.contains_key("seq") {
                errors.push(issue("seq", "Invalid input: expected number, received NaN"));
            }
            let seq = integer(&fields, "seq", 0, 0, max, &mut errors);
            Some((path.unwrap_or("").to_owned(), seq as i32))
        } else {
            None
        };
        let up_to = fields
            .get("upTo")
            .map(|_| integer(&fields, "upTo", 0, 0, max, &mut errors) as i32);
        let allowed: &[&str] = if compare {
            &["path", "seq", "upTo"]
        } else {
            &["upTo"]
        };
        input::check_keys(&fields, allowed, &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        Ok(Self {
            up_to,
            compare: comparison,
        })
    }
}

type History = HashMap<String, Vec<Value>>;
fn natural(raw: Option<&str>) -> Option<u64> {
    raw.filter(|s| (1..=15).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit()))?
        .parse()
        .ok()
}

fn version(row: &PgRow, tool: &str, place: &Value) -> Result<Value, Problem> {
    let deleted = tool == "workspace_delete";
    let artifact = row.try_get::<Option<&str>, _>("art_id")?;
    let digest = row.try_get::<Option<&str>, _>("sha256")?;
    let status = if deleted {
        "deleted"
    } else if artifact.is_none() {
        "missing"
    } else if digest.is_some_and(|s| !s.is_empty())
        && digest == row.try_get("art_sha")?
        && digest == row.try_get("computed")?
    {
        "available"
    } else {
        "mismatch"
    };
    let mut dto = json!({"seq":row.try_get::<i32,_>("seq")?,"place":place,"tool":tool,"recordedAt":row.try_get::<&str,_>("created")?,
        "sha256":if deleted{None}else{digest},"status":status});
    if deleted {
        dto["previous"] = json!(row.try_get::<Option<&str>, _>("previous")?);
    }
    dto["artifactId"] = json!(if status == "available" {
        artifact
    } else {
        None
    });
    dto["bytes"] = if deleted {
        Value::Null
    } else if status == "available" {
        json!(row.try_get::<i32, _>("size")?)
    } else {
        json!(natural(row.try_get("ev_bytes")?))
    };
    dto["tested"] = Value::Null;
    dto["published"] = Value::Null;
    Ok(dto)
}

async fn fold(ctx: &mut TenantScope, run: &str, up_to: i32) -> Result<History, Problem> {
    let rows = sqlx::query(include_str!("fold_files.sql"))
        .bind(&ctx.tenant)
        .bind(run)
        .bind(up_to)
        .bind(PAGE_SIZE as i32)
        .fetch_all(&mut *ctx.tx)
        .await?;
    let initial:Vec<(String,Option<String>)>=sqlx::query_as("SELECT path,CASE WHEN deleted THEN NULL ELSE sha256 END FROM run_file_start_files WHERE tenant_id=$1::text::uuid AND run_id=$2::text::uuid ORDER BY ordinal")
        .bind(&ctx.tenant).bind(run).fetch_all(&mut *ctx.tx).await?;
    let mut digests: HashMap<String, Option<String>> = initial.into_iter().collect();
    let mut history = History::new();
    let mut base = None;
    let mut boundary = -1;
    let mut unknown = std::collections::HashSet::new();
    for r in &rows {
        let seq: i32 = r.try_get("seq")?;
        let pos: i32 = r.try_get("position")?;
        let place = json!({"seq":seq,"position":pos,"pageAfter":boundary});
        if pos % PAGE_SIZE as i32 == 0 {
            boundary = seq;
        }
        match r.try_get::<&str, _>("type")? {
            "WORKSPACE_PREPARED" => {
                if base.is_none() {
                    base = r.try_get::<Option<&str>, _>("base_sha")?;
                }
            }
            "TOOL_SUCCEEDED" => {
                let Some(path) = r
                    .try_get::<Option<&str>, _>("path")?
                    .filter(|p| !p.is_empty())
                else {
                    continue;
                };
                let Some(tool @ ("workspace_delete" | "workspace_write" | "workspace_edit")) =
                    r.try_get::<Option<&str>, _>("tool")?
                else {
                    continue;
                };
                let v = version(r, tool, &place)?;
                if v["status"] == "available" || v["status"] == "deleted" {
                    unknown.remove(path);
                    digests.insert(path.to_owned(), v["sha256"].as_str().map(str::to_owned));
                } else {
                    unknown.insert(path);
                }
                history.entry(path.to_owned()).or_default().push(v);
            }
            kind @ ("SANDBOX_EXECUTED" | "PR_OPENED") => {
                let report = kind == "SANDBOX_EXECUTED";
                if report
                    && r.try_get::<Option<&str>, _>("purpose")? != Some("pre-publish verification")
                {
                    continue;
                }
                let Some(base) = base.filter(|s| !s.is_empty()) else {
                    continue;
                };
                let Some(revision) = r
                    .try_get::<Option<&str>, _>("revision")?
                    .filter(|s| !s.is_empty())
                else {
                    continue;
                };
                if !unknown.is_empty() || digests.is_empty() {
                    continue;
                }
                let entries = digests
                    .iter()
                    .map(|(p, d)| (p.as_str(), d.as_deref()))
                    .collect();
                if aicos_workspace::tree_revision(base, entries) != revision {
                    continue;
                }
                let (field, label) = if report {
                    (
                        "tested",
                        json!({"seq":seq,"place":place,"outcome":r.try_get::<Option<&str>,_>("outcome")?}),
                    )
                } else {
                    (
                        "published",
                        json!({"seq":seq,"place":place,"number":natural(r.try_get("pr_number")?),"url":r.try_get::<Option<&str>,_>("pr_url")?}),
                    )
                };
                for v in history
                    .values_mut()
                    .filter_map(|versions| versions.last_mut())
                {
                    v[field] = label.clone();
                }
            }
            _ => {}
        }
    }
    Ok(history)
}

pub(in crate::resources) async fn view(
    ctx: &mut TenantScope,
    run: &str,
    query: Query,
) -> Result<Value, Problem> {
    let up_to=match query.up_to {
        Some(n)=>Some(n),
        None=>sqlx::query_scalar("SELECT max(seq) FROM run_events WHERE tenant_id=$1::text::uuid AND run_id=$2::text::uuid")
            .bind(&ctx.tenant).bind(run).fetch_one(&mut *ctx.tx).await?
    };
    let history = if let Some(bound) = up_to {
        fold(ctx, run, bound).await?
    } else {
        History::new()
    };
    if let Some((path, seq)) = query.compare {
        let bound = up_to.filter(|n| seq <= *n).ok_or(Problem::Missing)?;
        let versions = history.get(&path).ok_or(Problem::Missing)?;
        return comparison(ctx, run, &path, seq, bound, versions).await;
    }
    let mut paths: Vec<_> = history.into_iter().collect();
    paths.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
    let truncated = paths.len() > 500;
    let files:Vec<_>=paths.into_iter().take(500).filter_map(|(path,mut versions)|{
        let count=versions.len();
        let latest=versions.pop()?;
        Some(json!({"path":path,"versionCount":count,"latest":latest,"earlier":versions.into_iter().rev().take(49).collect::<Vec<_>>()}))
    }).collect();
    if up_to.is_none() {
        return Ok(json!({"upTo":null,"pageSize":PAGE_SIZE,"files":[],"truncated":false}));
    }
    Ok(json!({"upTo":up_to,"pageSize":PAGE_SIZE,"truncated":truncated,"files":files}))
}

async fn comparison(
    ctx: &mut TenantScope,
    run: &str,
    path: &str,
    seq: i32,
    bound: i32,
    versions: &[Value],
) -> Result<Value, Problem> {
    let i = versions
        .iter()
        .position(|v| v["seq"] == seq)
        .ok_or(Problem::Missing)?;
    let current = &versions[i];
    let previous = i.checked_sub(1).map(|j| &versions[j]);
    let mut dto = json!({"path":path,"upTo":bound,"pageSize":PAGE_SIZE,"current":current,"previous":previous,
        "version":i+1,"versionCount":versions.len(),"state":"first_write","unavailable":null,"identical":null,"diff":null});
    let Some(previous) = previous else {
        return Ok(dto);
    };
    dto["identical"] =
        json!(!current["sha256"].is_null() && current["sha256"] == previous["sha256"]);
    dto["state"] = json!("unavailable");
    for v in [previous, current] {
        if v["status"] != "available" {
            dto["unavailable"] = v["status"].clone();
            return Ok(dto);
        }
    }
    let ids: Vec<_> = [previous, current]
        .iter()
        .filter_map(|v| v["artifactId"].as_str())
        .collect();
    let rows:Vec<(String,String,Option<Vec<u8>>)>=sqlx::query_as(
        "SELECT id::text,'sha256:'||encode(sha256(bytes),'hex'),CASE WHEN octet_length(bytes)<=262144 THEN bytes END
        FROM artifacts WHERE tenant_id=$1::text::uuid AND run_id=$2::text::uuid AND id=ANY($3::text[]::uuid[])"
    ).bind(&ctx.tenant).bind(run).bind(&ids).fetch_all(&mut *ctx.tx).await?;
    let read = |v: &Value| -> Result<&str, &str> {
        let (_, sha, bytes) = rows
            .iter()
            .find(|(id, _, _)| v["artifactId"] == *id)
            .ok_or("missing")?;
        if v["sha256"] != *sha {
            return Err("mismatch");
        }
        let bytes = bytes.as_deref().ok_or("too_large")?;
        let text = std::str::from_utf8(bytes).map_err(|_| "not_text")?;
        if text.contains('\0') {
            return Err("not_text");
        }
        Ok(text.strip_prefix('\u{FEFF}').unwrap_or(text))
    };
    match read(previous).and_then(|a| read(current).map(|b| (a, b))) {
        Ok((a, b)) => {
            dto["state"] = json!("compared");
            let (a, b) = (a.to_owned(), b.to_owned());
            dto["diff"] = tokio::task::spawn_blocking(move || {
                aicos_workspace::diff::line_diff(&a, &b, 400, 500, 1_000_000, 3)
            })
            .await
            .map_err(|_| Problem::Internal)?;
        }
        Err(reason) => dto["unavailable"] = json!(reason),
    }
    Ok(dto)
}
