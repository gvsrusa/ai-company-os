//! Catalog and detail reads. Every active member reads installed skills and approved versions; a
//! draft is shown to its author and to owners/admins (row security decides).
use super::*;
use crate::resources::query;
use axum::extract::RawQuery;

const INSTALLED_MAX: i64 = 200;

/// `GET /v1/companies/{company_id}/skills[?source=]`.
pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    RawQuery(raw): RawQuery,
    headers: axum::http::HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "company.read").await?;
        let company = uuid_param("companyId", &company)?;
        let fields = query::fields(raw.as_deref().unwrap_or(""));
        let mut errors = vec![];
        input::check_keys(&fields, &["source"], &mut errors);
        let source = fields
            .get("source")
            .and_then(Value::as_str)
            .map(str::to_owned);
        if let Some(s) = &source
            && !manifest::SOURCES.contains(&s.as_str())
        {
            errors.push(issue(
                "source",
                "Invalid option: expected one of \"builtin\"|\"company\"|\"thirdParty\"",
            ));
        }
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        ensure_company(&mut ctx.tx, &company).await?;
        let keys: Vec<String> = sqlx::query_scalar(
            "SELECT skill_key FROM skill_installations WHERE company_id=$1::text::uuid
              ORDER BY skill_key LIMIT $2",
        )
        .bind(&company)
        .bind(INSTALLED_MAX)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let wanted = |s: &Value| source.as_deref().is_none_or(|w| s == w);
        let mut installed = vec![];
        for key in &keys {
            if let Some(i) = installation(&mut ctx.tx, &company, key).await?
                && wanted(&i["version"]["source"])
            {
                installed.push(i);
            }
        }
        let drafts: Vec<Value> = versions(&mut ctx.tx, DRAFTS, &company, false)
            .await?
            .into_iter()
            .filter(|v| wanted(&v["source"]))
            .collect();
        let builtins: Vec<Value> = if source.as_deref().is_none_or(|s| s == "builtin") {
            builtin::all()
                .iter()
                .map(|p| {
                    let current = installed
                        .iter()
                        .find(|i| i["key"] == p.key() && i["version"]["source"] == "builtin")
                        .map(|i| i["version"]["version"].clone());
                    builtin::entry(p, current.as_ref())
                })
                .collect()
        } else {
            vec![]
        };
        let body = json!({
            "companyId": company,
            "canManage": manager(&ctx.role),
            "canAuthor": matches!(ctx.role.as_str(), "owner" | "admin" | "member"),
            "installed": installed, "drafts": drafts, "builtins": builtins,
        });
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(body).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// Every non-retired employee of the company with its assignment of `key`, and whether the
/// installed version's required tools are among its effective tools.
#[allow(clippy::type_complexity)]
pub(super) async fn assignments(
    tx: &mut Tx,
    company: &str,
    key: &str,
    required: &[String],
) -> Result<Vec<Value>, Problem> {
    let rows: Vec<(String, String, String, Option<String>, Option<i32>)> = sqlx::query_as(
        "SELECT a.id::text,a.name,a.status,s.state,s.revision
           FROM agents a
           LEFT JOIN skill_assignments s
             ON s.tenant_id=a.tenant_id AND s.company_id=a.company_id AND s.agent_id=a.id AND s.skill_key=$2
          WHERE a.company_id=$1::text::uuid AND a.status<>'retired'
          ORDER BY a.name, a.id",
    )
    .bind(company)
    .bind(key)
    .fetch_all(&mut **tx)
    .await?;
    let mut out = vec![];
    for (agent, name, status, state, revision) in rows {
        let tools = resolve::agent_tools(tx, company, &agent).await?;
        let missing: Vec<&String> = required.iter().filter(|t| !tools.contains(t)).collect();
        out.push(json!({
            "agentId": agent, "agentName": name, "agentStatus": status, "key": key,
            "state": state.unwrap_or_else(|| "unassigned".into()),
            "revision": revision.unwrap_or(0),
            "effectiveTools": tools, "missingTools": missing, "canUse": missing.is_empty(),
        }));
    }
    Ok(out)
}

/// `GET /v1/companies/{company_id}/skills/{key}`: installation, version history (with package
/// bytes for review), assignments and, for a built-in, the platform's current package.
pub(super) async fn detail(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((company, key)): Path<(String, String)>,
    headers: axum::http::HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "company.read").await?;
        let company = uuid_param("companyId", &company)?;
        let key = key_param(&key)?;
        ensure_company(&mut ctx.tx, &company).await?;
        let installation = installation(&mut ctx.tx, &company, &key).await?;
        let history = by_key(&mut ctx.tx, &company, &key).await?;
        let builtin = builtin::find(&key);
        if installation.is_none() && history.is_empty() && builtin.is_none() {
            return Err(Problem::Missing);
        }
        let required = installation
            .as_ref()
            .map(|i| manifest::strings(&i["version"]["requiredTools"]))
            .unwrap_or_default();
        let assigned = assignments(&mut ctx.tx, &company, &key, &required).await?;
        let body = json!({
            "companyId": company, "key": key,
            "canManage": manager(&ctx.role),
            "installation": installation,
            "versions": history,
            "assignments": assigned,
            "builtin": builtin.map(|p| {
                let mut e = builtin::entry(&p, None);
                e["manifest"] = p.manifest.clone();
                e["files"] = p.stored()["files"].clone();
                e
            }),
        });
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(body).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// Every visible version of `key` in `company`, newest first, with package bytes.
async fn by_key(tx: &mut Tx, company: &str, key: &str) -> Result<Vec<Value>, Problem> {
    let ids: Vec<String> = sqlx::query_scalar(
        "SELECT id::text FROM skill_versions WHERE company_id=$1::text::uuid AND skill_key=$2",
    )
    .bind(company)
    .bind(key)
    .fetch_all(&mut **tx)
    .await?;
    let mut out = vec![];
    for id in ids {
        out.push(version(tx, &id, true).await?);
    }
    out.sort_by(|a, b| {
        manifest::version_order(
            b["version"].as_str().unwrap_or(""),
            a["version"].as_str().unwrap_or(""),
        )
    });
    Ok(out)
}
