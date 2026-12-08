//! `GET CO/skill-registry/search?q=` and `GET CO/skill-registry/versions?package=`: read-only
//! registry listings. The database transaction that checks the caller's scope ends before the
//! registry is contacted; nothing about the tenant, the person or their work is sent.
use super::adapter::{self, Fault};
use super::*;
use crate::resources::{ensure_company, query};

/// Whether `s` is acceptable public search text: 2–100 characters, no control characters.
fn terms(fields: &serde_json::Map<String, Value>, errors: &mut Vec<Value>) -> String {
    let q = input::text(fields.get("q"), "q", 2, 100, errors).unwrap_or("");
    if q.chars().any(char::is_control) {
        errors.push(issue("q", "must not contain control characters"));
    }
    q.to_owned()
}

/// Validates the caller's scope and the company, then releases the transaction.
async fn checked(
    app: &App,
    headers: &axum::http::HeaderMap,
    company: &str,
) -> Result<String, Problem> {
    let mut ctx = scope(app, headers, None, "run.start").await?;
    let company = uuid_param("companyId", company)?;
    ensure_company(&mut ctx.tx, &company).await?;
    ctx.tx.commit().await?;
    Ok(company)
}

/// `SkillRegistrySearch`.
pub(super) async fn search(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    RawQuery(raw): RawQuery,
    headers: axum::http::HeaderMap,
) -> Response {
    async {
        let fields = query::fields(raw.as_deref().unwrap_or(""));
        let mut errors = vec![];
        input::check_keys(&fields, &["q"], &mut errors);
        let q = terms(&fields, &mut errors);
        let company = checked(&app, &headers, &company).await?;
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let registry = adapter::registry(&app).ok_or_else(adapter::unavailable)?;
        let (results, omitted) = registry.search(&q).await.map_err(Fault::problem)?;
        Ok::<_, Problem>(
            Entity(json!({
                "companyId": company,
                "registry": identity(&registry),
                "query": q,
                "results": results,
                "omitted": omitted,
                "observedAt": now(),
            }))
            .into_response(),
        )
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// `SkillRegistryPackage`: one package's listed versions, its reputation (or that none is
/// available), and for each version the bytes most recently observed here.
pub(super) async fn versions(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    RawQuery(raw): RawQuery,
    headers: axum::http::HeaderMap,
) -> Response {
    async {
        let fields = query::fields(raw.as_deref().unwrap_or(""));
        let mut errors = vec![];
        input::check_keys(&fields, &["package"], &mut errors);
        let package = fields
            .get("package")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        if !adapter::valid_package(&package) {
            errors.push(issue(
                "package",
                "must be a registry package name: 1-100 lowercase letters, digits, '.', '_' or '-'",
            ));
        }
        let company = checked(&app, &headers, &company).await?;
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let registry = adapter::registry(&app).ok_or_else(adapter::unavailable)?;
        let mut body = registry.package(&package).await.map_err(Fault::problem)?;
        let observed_at = now();
        // What was observed here for each listed version (a fresh transaction: the registry call
        // above held none).
        let mut ctx = scope(&app, &headers, None, "run.start").await?;
        ensure_company(&mut ctx.tx, &company).await?;
        if let Some(list) = body["versions"].as_array_mut() {
            for v in list {
                let latest: Option<String> =
                    sqlx::query_scalar("SELECT skill_registry_latest_digest($1::text::uuid,$2,$3,$4)")
                        .bind(&company)
                        .bind(&registry.id)
                        .bind(&package)
                        .bind(v["version"].as_str().unwrap_or(""))
                        .fetch_one(&mut *ctx.tx)
                        .await?;
                let changed = latest.as_deref().is_some_and(|d| v["upstreamDigest"] != d);
                v["localObservation"] = match latest {
                    Some(d) => json!({"downloadDigest": d, "upstreamChanged": changed}),
                    None => Value::Null,
                };
            }
        }
        let imports: Vec<String> = sqlx::query_scalar(concat!(
            "SELECT json_build_object('intakeId',p.intake_id,'itemId',p.item_id,'version',p.version,
               'downloadDigest',p.download_digest,'packageDigest',p.package_digest,
               'observedAt',",
            iso!("p.observed_at"),
            ",'createdBy',json_build_object('id',p.created_by,'you',p.created_by=auth.current_user_id()),
               'discardAfter',",
            iso!("s.discard_after"),
            ")::text
              FROM skill_registry_provenance p
              JOIN skill_intakes s ON s.tenant_id=p.tenant_id AND s.id=p.intake_id
             WHERE p.company_id=$1::text::uuid AND p.registry_id=$2 AND p.package_name=$3
             ORDER BY p.observed_at DESC LIMIT 20"
        ))
        .bind(&company)
        .bind(&registry.id)
        .bind(&package)
        .fetch_all(&mut *ctx.tx)
        .await?;
        ctx.tx.commit().await?;
        body["companyId"] = json!(company);
        body["registry"] = identity(&registry);
        body["observedAt"] = json!(observed_at);
        body["imports"] = Value::Array(
            imports
                .iter()
                .map(|j| versions::parse(j))
                .collect::<Result<_, _>>()?,
        );
        Ok::<_, Problem>(Entity(body).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}
