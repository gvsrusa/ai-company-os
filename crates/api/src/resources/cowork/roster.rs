//! Cowork company roster (DECISIONS.md §4 "02 — Company roster"; reuses ADR-0216's read model).
//!
//! `GET /v1/companies/{company_id}/cowork/roster`: each AI employee of the company with what is
//! true of it now, as three separate facts: runs queued or running, review waits its finished
//! work has put on a person, and whether it may plan/start new work (the planning rules for the
//! scope assessed). A read under `run.read`; tenant RLS (tenant AND active member) decides what
//! exists. An optional `projectId` narrows every count to that project of the company and adds the
//! project's spend limit to the eligibility check. The cursor is sealed to the actor, tenant,
//! company, filter and ordering, so it cannot page another list or another person's view.
use super::super::{
    TenantScope, ensure_company, input, pool, query,
    readiness::routes::{paid_routes, spend_limit},
    runtime_config, scope, uuid_param,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::issue,
};
use axum::{
    Router,
    extract::{Extension, Path, RawQuery, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
    routing::get,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{Row, postgres::PgRow};
use std::collections::HashMap;

pub fn router() -> Router<App> {
    Router::new().route("/v1/companies/{company_id}/cowork/roster", get(handler))
}

/// Source references returned per employee (the counts are exact; the references are the latest).
const SOURCES: usize = 5;

#[derive(Debug, PartialEq)]
struct Filters {
    project: Option<String>,
    cursor: Option<String>,
    limit: i64,
}

fn filters(raw: &str) -> Result<Filters, Problem> {
    let fields = query::fields(raw);
    let mut errors = Vec::new();
    let project = fields
        .contains_key("projectId")
        .then(|| query::uuid(&fields, "projectId", &mut errors).map(str::to_owned))
        .flatten();
    let cursor = match fields.get("cursor") {
        Some(Value::String(s)) if s.is_empty() => {
            errors.push(issue(
                "cursor",
                "Too small: expected string to have >=1 characters",
            ));
            None
        }
        Some(Value::String(s)) if s.chars().count() > 512 => {
            errors.push(issue(
                "cursor",
                "Too big: expected string to have <=512 characters",
            ));
            None
        }
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => {
            errors.push(issue(
                "cursor",
                "Invalid input: expected string, received array",
            ));
            None
        }
        None => None,
    };
    let limit = query::integer(&fields, "limit", 50, 1, Some(100), &mut errors);
    input::check_keys(&fields, &["projectId", "cursor", "limit"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(Filters {
        project,
        cursor,
        limit,
    })
}

/// The list a cursor belongs to: who reads, where, with which filter, in which order.
fn list_key(tenant: &str, user: &str, company: &str, project: Option<&str>) -> String {
    format!(
        "cowork-roster:{tenant}:{user}:{company}:{}:name-asc",
        project.unwrap_or("*")
    )
}

#[derive(Deserialize, Serialize)]
struct After {
    name: String,
    id: String,
}

/// Why an employee may not plan or start work now, or None. Same rules and order as the planner
/// eligibility (`plans/eligibility.rs`) for the scope assessed: status, worker pool, model routes
/// against the company execution policy, then (project scope only) the project's spend limit.
struct Assessor {
    pools_enabled: bool,
    policy: Value,
    project: Option<String>,
    /// Paid routes matter only when the project's monthly limit is used up.
    limit_used_up: bool,
    pools: HashMap<String, Option<(&'static str, String)>>,
}

impl Assessor {
    async fn pool(
        &mut self,
        tx: &mut super::super::Tx,
        id: &str,
        name: &str,
    ) -> Result<Option<(&'static str, String)>, Problem> {
        if let Some(found) = self.pools.get(id) {
            return Ok(found.clone().map(|(c, d)| (c, d.replace("{name}", name))));
        }
        let found = if !self.pools_enabled {
            Some(("pools_disabled", "{name} runs on a private worker pool, and private worker pools are disabled on this deployment.".to_owned()))
        } else {
            let pool: Option<(String, String)> =
                sqlx::query_as("SELECT name,status FROM worker_pools WHERE id=$1::text::uuid")
                    .bind(id)
                    .fetch_optional(&mut **tx)
                    .await?;
            match pool {
                Some((pool, status)) if status == "active" => {
                    let a = pool::feature_availability(tx, id, "plan_call").await?;
                    if a.observed.is_empty() {
                        Some((
                            "pool_offline",
                            format!(
                                "No worker of the private worker pool \"{pool}\" has been seen recently, and {{name}} works there."
                            ),
                        ))
                    } else if !a.supported {
                        Some((
                            "pool_outdated",
                            format!(
                                "The workers of the private worker pool \"{pool}\" are older than {} and cannot plan for {{name}}.",
                                a.required
                            ),
                        ))
                    } else {
                        None
                    }
                }
                _ => Some((
                    "pool_revoked",
                    "{name} runs on a private worker pool that was revoked.".to_owned(),
                )),
            }
        };
        self.pools.insert(id.to_owned(), found.clone());
        Ok(found.map(|(c, d)| (c, d.replace("{name}", name))))
    }

    async fn assess(
        &mut self,
        tx: &mut super::super::Tx,
        company: &str,
        row: &PgRow,
    ) -> Result<Value, Problem> {
        let name: &str = row.try_get("name")?;
        let status: &str = row.try_get("status")?;
        let pool: Option<&str> = row.try_get("worker_pool_id")?;
        let routes: Vec<String> = row.try_get("model_routes")?;
        let reason = if status != "active" {
            Some((
                if status == "paused" {
                    "paused"
                } else {
                    "retired"
                },
                format!("{name} is {status} and cannot take new work."),
            ))
        } else if let Some(r) = match pool {
            Some(id) => self.pool(tx, id, name).await?,
            None => None,
        } {
            Some(r)
        } else {
            let allowed = allowed_routes(&self.policy, &routes)?;
            if allowed.is_empty() {
                Some((
                    "model_not_allowed",
                    format!(
                        "{name}'s model routes are not allowed by the company execution policy."
                    ),
                ))
            } else if self.limit_used_up
                && paid_routes(tx, company, &allowed).await?.len() == allowed.len()
            {
                Some((
                    "spend_limit_used_up",
                    format!(
                        "This project's monthly spend limit is used up, and every model {name} may use is paid."
                    ),
                ))
            } else {
                None
            }
        };
        let mut v = json!({
            "scope": if self.project.is_some() { "project" } else { "company" },
            "projectId": self.project,
            "state": if reason.is_some() { "ineligible" } else { "eligible" },
        });
        if let Some((code, detail)) = reason {
            v["reason"] = json!(code);
            v["detail"] = json!(detail);
        }
        Ok(v)
    }
}

/// The routes the planner may use: allowed by the policy; under ordered routing the preferred
/// (first) route itself must be allowed, as in `plans/eligibility.rs`.
fn allowed_routes(policy: &Value, routes: &[String]) -> Result<Vec<String>, Problem> {
    let permitted = policy["allowedModelRoutes"]
        .as_array()
        .ok_or(Problem::Internal)?;
    let allowed: Vec<String> = routes
        .iter()
        .filter(|r| permitted.iter().any(|p| p.as_str() == Some(r.as_str())))
        .cloned()
        .collect();
    if policy["routing"] == "ordered" && allowed.first() != routes.first() {
        return Ok(vec![]);
    }
    Ok(allowed)
}

async fn handler(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    page(&app, &headers, &company, raw.as_deref().unwrap_or(""))
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn page(
    app: &App,
    headers: &HeaderMap,
    company: &str,
    raw: &str,
) -> Result<Response, Problem> {
    let mut ctx: TenantScope = scope(app, headers, None, "run.read").await?;
    let company = uuid_param("companyId", company)?;
    let q = filters(raw)?;
    sqlx::query("SET TRANSACTION READ ONLY")
        .execute(&mut *ctx.tx)
        .await?;
    let list = list_key(&ctx.tenant, &ctx.user, &company, q.project.as_deref());
    let after: Option<After> = q
        .cursor
        .as_deref()
        .map(|t| {
            app.cursors
                .open(&list, t)
                .and_then(|v| serde_json::from_str(&v).ok())
                .ok_or(Problem::Cursor)
        })
        .transpose()?;
    ensure_company(&mut ctx.tx, &company).await?;
    if let Some(project) = &q.project {
        sqlx::query("SELECT 1 FROM projects WHERE id=$1::text::uuid AND company_id=$2::text::uuid")
            .bind(project)
            .bind(&company)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::MissingDetail(
                "The project was not found in this company.",
            ))?;
    }
    let observed: String = sqlx::query_scalar(
        "SELECT to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
    )
    .fetch_one(&mut *ctx.tx)
    .await?;
    let rows = sqlx::query(include_str!("roster.sql"))
        .bind(&ctx.tenant)
        .bind(&company)
        .bind(q.project.as_deref())
        .bind(after.as_ref().map(|a| &a.name))
        .bind(after.as_ref().map(|a| &a.id))
        .bind(q.limit + 1)
        .fetch_all(&mut *ctx.tx)
        .await?;
    let limit_used_up = match &q.project {
        Some(p) => match spend_limit(&mut ctx.tx, p).await? {
            Some(row) => {
                let limit: i64 = row.try_get("limit_micros")?;
                let settled: i64 = row.try_get("settled")?;
                let held: i64 = row.try_get("held")?;
                limit - settled - held <= 0
            }
            None => false,
        },
        None => false,
    };
    let mut assessor = Assessor {
        pools_enabled: app.pools.enabled,
        policy: runtime_config::policy(&mut ctx.tx, &company).await?,
        project: q.project.clone(),
        limit_used_up,
        pools: HashMap::new(),
    };
    let limit = q.limit as usize;
    let mut items = Vec::with_capacity(rows.len().min(limit));
    for row in rows.iter().take(limit) {
        items.push(entry(
            row,
            assessor.assess(&mut ctx.tx, &company, row).await?,
        )?);
    }
    ctx.tx.commit().await?;
    let next = if rows.len() > limit {
        let last = &rows[limit - 1];
        let after = After {
            name: last.try_get("name")?,
            id: last.try_get("id")?,
        };
        Some(app.cursors.seal(
            &list,
            &serde_json::to_string(&after).map_err(|_| Problem::Internal)?,
        ))
    } else {
        None
    };
    Ok(Entity(json!({
        "companyId": company,
        "projectId": q.project,
        "observedAt": observed,
        "items": items,
        "nextCursor": next,
    }))
    .into_response())
}

fn entry(row: &PgRow, eligibility: Value) -> Result<Value, Problem> {
    let routes: Vec<String> = row.try_get("model_routes")?;
    let parse = |col: &str| -> Result<Value, Problem> {
        let mut v: Value =
            serde_json::from_str(row.try_get(col)?).map_err(|_| Problem::Internal)?;
        if let Some(a) = v.as_array_mut() {
            a.truncate(SOURCES);
        }
        Ok(v)
    };
    Ok(json!({
        "agentId": row.try_get::<String, _>("id")?,
        "name": row.try_get::<String, _>("name")?,
        "roleTitle": row.try_get::<String, _>("role_title")?,
        "status": row.try_get::<String, _>("status")?,
        "modelRoute": routes.first(),
        "execution": if row.try_get::<Option<String>, _>("worker_pool_id")?.is_some() { "pool" } else { "platform" },
        "queued": row.try_get::<i64, _>("queued")?,
        "running": row.try_get::<i64, _>("running")?,
        "waiting": row.try_get::<i64, _>("waiting")?,
        "runs": parse("runs")?,
        "waits": parse("waits")?,
        "eligibility": eligibility,
    }))
}

#[cfg(test)]
mod tests {
    use super::{allowed_routes, filters, list_key};
    use serde_json::json;

    #[test]
    fn reads_the_roster_query() {
        let Ok(q) = filters("") else {
            panic!("default page refused")
        };
        assert_eq!((q.project, q.cursor, q.limit), (None, None, 50));
        let p = "00000000-0000-4000-8000-000000000001";
        let Ok(q) = filters(&format!("projectId={p}&limit=100&cursor=abc")) else {
            panic!("valid page refused")
        };
        assert_eq!(q.project.as_deref(), Some(p));
        assert_eq!((q.cursor.as_deref(), q.limit), (Some("abc"), 100));
    }

    #[test]
    fn refuses_bad_filters() {
        for raw in [
            "limit=0",
            "limit=101",
            "limit=1.5",
            "projectId=",
            "projectId=nope",
            "projectId=00000000-0000-4000-8000-000000000001&projectId=00000000-0000-4000-8000-000000000002",
            "cursor=",
            "cursor=a&cursor=b",
            "companyId=00000000-0000-4000-8000-000000000001",
            "agentId=x",
        ] {
            assert!(filters(raw).is_err(), "{raw} should be refused");
        }
        assert!(filters(&format!("cursor={}", "a".repeat(513))).is_err());
    }

    #[test]
    fn binds_the_cursor_to_actor_scope_filter_and_order() {
        let base = list_key("t", "u", "c", None);
        for other in [
            list_key("t2", "u", "c", None),
            list_key("t", "u2", "c", None),
            list_key("t", "u", "c2", None),
            list_key("t", "u", "c", Some("p")),
        ] {
            assert_ne!(base, other);
        }
        assert!(base.ends_with(":name-asc"));
    }

    #[test]
    fn applies_the_planner_route_rules() {
        let r = |v: &[&str]| v.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
        let any = json!({"allowedModelRoutes":["a:x","b:y"],"routing":"any"});
        let ordered = json!({"allowedModelRoutes":["b:y"],"routing":"ordered"});
        let Ok(v) = allowed_routes(&any, &r(&["c:z", "b:y"])) else {
            panic!()
        };
        assert_eq!(v, r(&["b:y"]));
        // Ordered routing: the preferred route itself must be allowed.
        let Ok(v) = allowed_routes(&ordered, &r(&["c:z", "b:y"])) else {
            panic!()
        };
        assert!(v.is_empty());
        let Ok(v) = allowed_routes(&ordered, &r(&["b:y", "c:z"])) else {
            panic!()
        };
        assert_eq!(v, r(&["b:y"]));
        assert!(allowed_routes(&json!({}), &r(&["a:x"])).is_err());
    }

    #[test]
    fn every_human_role_reads_and_nothing_else_does() {
        for role in ["owner", "admin", "member", "auditor"] {
            assert!(aicos_authz::can(role, "run.read"));
        }
        for role in ["service", "agent", ""] {
            assert!(!aicos_authz::can(role, "run.read"));
        }
    }
}
