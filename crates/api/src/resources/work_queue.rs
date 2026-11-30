//! Caller-specific work that is actionable at the time of the read.
pub(super) mod action;
mod approvals;
mod corrections;
mod deployments;
mod migrations;
mod plans;
mod questions;
mod tasks;
use super::{TenantScope, approvals as approval_center, input, query, scope};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
};
use aicos_api_core::work_queue::{self as ordering, Candidate, Position};
use axum::{
    extract::{Extension, Path, RawQuery, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{Row, postgres::PgRow};
use std::collections::HashMap;

const KINDS: &[&str] = &[
    "approval",
    "task_review",
    "failed_run",
    "blocked_task",
    "failed_handoff",
    "verification_due",
    "migration_ready",
    "staging_invalidated",
    "reviewer_unavailable",
    "plan_ready",
    "run_outcome_unknown",
    "plan_failed",
    "rework_requested",
    "capability_question",
    "capability_question_stranded",
    "tracker_conflict",
    "review_question",
    "authorization_expired",
    "knowledge_correction",
];

#[derive(Serialize, Deserialize)]
struct Cursor {
    ts: String,
    id: String,
    k: String,
}
impl Cursor {
    fn position(&self) -> Position<'_> {
        Position {
            waiting_since: &self.ts,
            id: &self.id,
            kind: &self.k,
        }
    }
}

#[derive(Default)]
struct Filter<'a> {
    reviewer_only: bool,
    company: Option<&'a str>,
    project: Option<&'a str>,
    record: Option<&'a str>,
    kind: Option<&'a str>,
}
struct Queue<'a> {
    filter: Filter<'a>,
    companies: HashMap<String, String>,
    projects: HashMap<String, String>,
    kinds: Option<Vec<&'a str>>,
    delivery_episode: Option<String>,
    items: Vec<Value>,
}
impl<'a> Queue<'a> {
    fn want(&self, kind: &str) -> bool {
        self.kinds.as_ref().is_none_or(|k| k.contains(&kind))
    }
    fn add(&mut self, mut item: Value, company: &str, project: Option<&str>) {
        let Some(name) = self.companies.get(company) else {
            return;
        };
        if self.filter.project.is_some() && project != self.filter.project
            || self
                .filter
                .record
                .is_some_and(|r| item["record"]["id"] != r)
        {
            return;
        }
        item["company"] = json!({"id":company,"name":name});
        item["project"] = project
            .and_then(|p| self.projects.get(p).map(|n| json!({"id":p,"name":n})))
            .unwrap_or(Value::Null);
        self.items.push(item);
    }
    /// Each source returns its record id and owning scope. Filtering the source before building
    /// each item also keeps notification lookups confined to the requested record.
    async fn rows(
        &self,
        ctx: &mut TenantScope,
        source: &'static str,
    ) -> Result<Vec<Value>, Problem> {
        let mut sql = sqlx::QueryBuilder::<sqlx::Postgres>::new("WITH caller AS (SELECT $2::text::uuid AS id,$5::text::uuid AS tenant,$3::text[] AS reviewers,$7::boolean AS reviewer_only)
            SELECT row_to_json(src)::text FROM (");
        sql.push(source).push(
            ") AS src
            WHERE ($1::text IS NULL OR src.id=$1::text::uuid)
              AND ($4::text IS NULL OR src.company_id=$4::text::uuid)
              AND ($6::text IS NULL OR src.project_id=$6::text::uuid)",
        );
        sql.build()
            .bind(self.filter.record)
            .bind(&ctx.user)
            .bind(super::project_insights::review_roles())
            .bind(self.filter.company)
            .bind(&ctx.tenant)
            .bind(self.filter.project)
            .bind(self.filter.reviewer_only)
            .fetch_all(&mut *ctx.tx)
            .await?
            .into_iter()
            .map(decode)
            .collect()
    }
    fn add_row(&mut self, item: Value, row: &Value) -> Result<(), Problem> {
        self.add(item, text(row, "company_id")?, row["project_id"].as_str());
        Ok(())
    }
    async fn collect(ctx: &mut TenantScope, filter: Filter<'a>) -> Result<Self, Problem> {
        let companies = sqlx::query_as::<_, (String, String)>(
            "SELECT id::text,name FROM companies WHERE ($1::text IS NULL OR id=$1::text::uuid)",
        )
        .bind(filter.company)
        .fetch_all(&mut *ctx.tx)
        .await?
        .into_iter()
        .collect();
        let projects=sqlx::query_as::<_,(String,String)>("SELECT id::text,name FROM projects WHERE ($1::text IS NULL OR company_id=$1::text::uuid) AND ($2::text IS NULL OR id=$2::text::uuid)")
            .bind(filter.company).bind(filter.project).fetch_all(&mut *ctx.tx).await?.into_iter().collect();
        let kinds = filter.kind.map(ordering::source_kinds);
        let mut q = Self {
            filter,
            companies,
            projects,
            kinds,
            delivery_episode: None,
            items: vec![],
        };
        approvals::collect(ctx, &mut q).await?;
        deployments::collect(ctx, &mut q).await?;
        migrations::collect(ctx, &mut q).await?;
        plans::collect(ctx, &mut q).await?;
        questions::collect(ctx, &mut q).await?;
        corrections::collect(ctx, &mut q).await?;
        tasks::collect(ctx, &mut q).await?;
        Ok(q)
    }
    fn page(&self, after: Option<&Cursor>, limit: usize) -> Result<Vec<&Value>, Problem> {
        let mut keys = Vec::with_capacity(self.items.len());
        for item in &self.items {
            keys.push(Candidate {
                record_type: text(&item["record"], "type")?,
                position: Position {
                    id: text(&item["record"], "id")?,
                    kind: text(item, "kind")?,
                    waiting_since: text(item, "waitingSince")?,
                },
            });
        }
        Ok(
            ordering::page(&keys, self.filter.kind, after.map(Cursor::position), limit)
                .into_iter()
                .map(|i| &self.items[i])
                .collect(),
        )
    }
}

fn text<'a>(v: &'a Value, k: &str) -> Result<&'a str, Problem> {
    v[k].as_str().ok_or(Problem::Internal)
}
fn date(v: &Value) -> Result<Value, Problem> {
    let Some(raw) = v.as_str() else {
        return Ok(Value::Null);
    };
    let ts = chrono::DateTime::parse_from_rfc3339(raw).map_err(|_| Problem::Internal)?;
    Ok(json!(
        ts.with_timezone(&chrono::Utc)
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    ))
}
fn clip(s: &str, limit: usize) -> String {
    let units = s.encode_utf16();
    if units.clone().count() <= limit {
        return s.to_string();
    }
    format!(
        "{}…",
        String::from_utf16_lossy(&units.take(limit - 1).collect::<Vec<_>>())
    )
}
fn role(r: &str) -> Value {
    json!({"type":"role","role":r})
}
fn you() -> Value {
    json!({"type":"you"})
}
fn link(ty: &str, id: &Value, tab: Option<&str>, anchor: Option<&str>) -> Value {
    json!({"resource":ty,"id":id,"tab":tab,"anchor":anchor})
}
fn record(ty: &str, id: &Value, title: &Value) -> Value {
    json!({"type":ty,"id":id,"title":title})
}
fn item(
    kind: &str,
    record: Value,
    detail: impl Into<String>,
    actor: Value,
    since: &Value,
    link: Value,
) -> Value {
    json!({"kind":kind,"approvalKind":null,"record":record,"detail":detail.into(),"actor":actor,"runId":null,"waitingSince":since,"link":link})
}
fn decode(row: PgRow) -> Result<Value, Problem> {
    serde_json::from_str(row.try_get(0)?).map_err(|_| Problem::Internal)
}

pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(tenant): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, Some(&tenant), "tenant.read").await?;
        let fields = query::fields(raw.as_deref().unwrap_or_default());
        let mut errors = Vec::new();
        for field in ["company", "project"] {
            if fields.contains_key(field) {
                query::uuid(&fields, field, &mut errors);
            }
        }
        if fields.contains_key("kind") {
            input::choice("kind", fields.get("kind"), KINDS, &mut errors);
        }
        let cursor = fields.get("cursor").and_then(|v| {
            match v.as_str() {
                Some("") => errors.push(crate::tenants::issue(
                    "cursor",
                    "Too small: expected string to have >=1 characters",
                )),
                Some(s) if s.encode_utf16().count() > 512 => errors.push(crate::tenants::issue(
                    "cursor",
                    "Too big: expected string to have <=512 characters",
                )),
                Some(_) => {}
                None => errors.push(crate::tenants::issue(
                    "cursor",
                    "Invalid input: expected string, received array",
                )),
            }
            v.as_str()
        });
        let limit = query::integer(&fields, "limit", 25, 1, Some(100), &mut errors) as usize;
        input::check_keys(
            &fields,
            &["company", "project", "kind", "cursor", "limit"],
            &mut errors,
        );
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let company = fields.get("company").and_then(Value::as_str);
        let project = fields.get("project").and_then(Value::as_str);
        let kind = fields.get("kind").and_then(Value::as_str);
        let scope = format!(
            "work-queue.v2:{}:{}:{}:{}:{}",
            ctx.tenant,
            ctx.user,
            company.unwrap_or(""),
            project.unwrap_or(""),
            kind.unwrap_or("")
        );
        let after: Option<Cursor> = cursor
            .map(|c| {
                app.cursors
                    .open(&scope, c)
                    .and_then(|s| serde_json::from_str(&s).ok())
                    .ok_or(Problem::Cursor)
            })
            .transpose()?;
        let queue = Queue::collect(
            &mut ctx,
            Filter {
                company,
                project,
                kind,
                ..Filter::default()
            },
        )
        .await?;
        let mut items = queue.page(after.as_ref(), limit)?;
        let next_cursor = if items.len() > limit {
            items.truncate(limit);
            let last = items.last().ok_or(Problem::Internal)?;
            let position = Cursor {
                ts: text(last, "waitingSince")?.into(),
                id: text(&last["record"], "id")?.into(),
                k: text(last, "kind")?.into(),
            };
            Some(app.cursors.seal(
                &scope,
                &serde_json::to_string(&position).map_err(|_| Problem::Internal)?,
            ))
        } else {
            None
        };
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(json!({"items":items,"nextCursor":next_cursor})).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}
