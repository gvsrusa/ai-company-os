use super::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::Row;
use std::collections::{HashMap, HashSet};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Brief {
    title: String,
    description: String,
    acceptance_criteria: Vec<String>,
    tracker_text: bool,
    requirements: Vec<Requirement>,
}
#[derive(Deserialize, Serialize)]
struct Requirement {
    id: String,
    key: String,
    version: i32,
    statement: String,
}
impl Brief {
    fn decode(text: &str) -> Result<Self, Problem> {
        serde_json::from_str(text).map_err(|_| Problem::Internal)
    }
}
async fn changes(ctx: &mut TenantScope, old: &Brief, new: &Brief) -> Result<Vec<Value>, Problem> {
    let mut out = Vec::new();
    for (kind, changed) in [
        ("title", old.title != new.title),
        ("description", old.description != new.description),
        (
            "acceptance_criteria",
            old.acceptance_criteria != new.acceptance_criteria,
        ),
        ("tracker_text", old.tracker_text != new.tracker_text),
    ] {
        if changed {
            out.push(json!({"kind":kind,"requirementId":null,"key":null}));
        }
    }
    let now: HashMap<_, _> = new
        .requirements
        .iter()
        .map(|r| (r.id.as_str(), r))
        .collect();
    let before: HashSet<_> = old.requirements.iter().map(|r| r.id.as_str()).collect();
    let gone: Vec<_> = before
        .iter()
        .copied()
        .filter(|id| !now.contains_key(id))
        .collect();
    let mut superseded = HashSet::new();
    if !gone.is_empty() {
        superseded.extend(sqlx::query_scalar::<_,String>("SELECT id::text FROM requirements WHERE status='superseded' AND id=ANY($1::text[]::uuid[])").bind(&gone).fetch_all(&mut *ctx.tx).await?);
    }
    for r in &old.requirements {
        let kind = match now.get(r.id.as_str()) {
            Some(current) if current.statement == r.statement => continue,
            Some(_) => "requirement_changed",
            None if superseded.contains(&r.id) => "requirement_superseded",
            None => "requirement_removed",
        };
        out.push(json!({"kind":kind,"requirementId":r.id,"key":r.key}));
    }
    for r in &new.requirements {
        if !before.contains(r.id.as_str()) {
            out.push(json!({"kind":"requirement_added","requirementId":r.id,"key":r.key}));
        }
    }
    Ok(out)
}

pub(super) async fn read(ctx: &mut TenantScope, run: &str) -> Result<Value, Problem> {
    let row=sqlx::query(r#"SELECT id::text,task_id::text,
        to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS captured_at,
        brief_snapshot::text,agent_run_brief(task_id)::text AS current FROM agent_runs WHERE id=$1::text::uuid"#)
        .bind(run).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    let pinned = row
        .try_get::<Option<&str>, _>("brief_snapshot")?
        .map(Brief::decode)
        .transpose()?;
    let current = Brief::decode(
        row.try_get::<Option<&str>, _>("current")?
            .ok_or(Problem::Missing)?,
    )?;
    let changes = match &pinned {
        Some(brief) => changes(ctx, brief, &current).await?,
        None => Vec::new(),
    };
    let captured_at = pinned
        .as_ref()
        .map(|_| row.try_get::<&str, _>("captured_at"))
        .transpose()?;
    Ok(
        json!({"runId":row.try_get::<&str,_>("id")?,"taskId":row.try_get::<&str,_>("task_id")?,
    "captured":pinned.is_some(),"capturedAt":captured_at,"brief":pinned,"current":current,"changes":changes}),
    )
}
