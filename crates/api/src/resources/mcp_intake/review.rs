//! `POST CO/mcp-intake/preview`, `GET CO/mcp-intake/{review_id}` and
//! `POST CO/mcp-intake/{review_id}/apply`.
//!
//! A preview parses definitions as data: it starts no process, resolves no name and sends no
//! request. It stores only the sanitized candidates and a digest over them. Apply creates exactly
//! the confirmed, importable candidates as MCP connections, once, for the reviewer, under the
//! authority the reviewer holds now.
use super::{conflict, iso, parse, sha256};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{TenantScope, Tx, change::Change, ensure_company, input, scope, uuid_param},
    tenants::{issue, type_name},
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::{Row, postgres::PgRow};

/// How long a reviewed manifest can be applied.
const REVIEW_MINUTES: i32 = 30;

enum Source {
    Json(String),
    Installation { pool: String, installation: String },
}

fn source(req: &Request) -> Result<Source, Problem> {
    let obj = input::object(req)?;
    let mut errors = Vec::new();
    let kind = obj.get("source").and_then(Value::as_str);
    let out = match kind {
        Some("json") => {
            input::check_keys(obj, &["source", "document"], &mut errors);
            match obj.get("document") {
                Some(Value::String(s)) if s.len() > parse::MAX_DOCUMENT => {
                    errors.push(issue("document", "must be at most 65536 bytes"));
                    None
                }
                Some(Value::String(s)) if s.trim().is_empty() => {
                    errors.push(issue(
                        "document",
                        "Too small: expected string to have >=1 characters",
                    ));
                    None
                }
                Some(Value::String(s)) => Some(Source::Json(s.clone())),
                v => {
                    errors.push(issue(
                        "document",
                        &format!("Invalid input: expected string, received {}", type_name(v)),
                    ));
                    None
                }
            }
        }
        Some("installation") => {
            input::check_keys(obj, &["source", "poolId", "installationId"], &mut errors);
            let id = |key: &str, errors: &mut Vec<Value>| {
                let v = obj.get(key).and_then(Value::as_str);
                let parsed = v.and_then(crate::http::parsed_uuid).map(|u| u.to_string());
                if parsed.is_none() {
                    errors.push(issue(key, "Invalid UUID"));
                }
                parsed
            };
            let pool = id("poolId", &mut errors);
            let installation = id("installationId", &mut errors);
            pool.zip(installation)
                .map(|(pool, installation)| Source::Installation { pool, installation })
        }
        _ => {
            errors.push(issue(
                "source",
                r#"Invalid option: expected one of "json"|"installation""#,
            ));
            None
        }
    };
    match out {
        Some(s) if errors.is_empty() => Ok(s),
        _ => Err(input::invalid(errors)),
    }
}

/// The latest report of one installation in this company, with what a reader may conclude now.
pub(super) const INSTALLATION_REPORT: &str = r#"SELECT i.status AS inst_status, p.status AS pool_status,
    p.company_id::text AS company_id, coalesce(o.enabled,false) AS opted_in,
    r.report_id::text AS report_id, coalesce(r.expires_at>now(),false) AS fresh,
    r.entries::text AS entries,
    to_char(r.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS observed,
    to_char(r.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires
    FROM worker_installations i
    JOIN worker_pools p ON p.tenant_id=i.tenant_id AND p.id=i.pool_id
    LEFT JOIN mcp_config_intake_optins o ON o.tenant_id=i.tenant_id AND o.installation_id=i.id
    LEFT JOIN LATERAL (SELECT * FROM installation_mcp_config_reports r
                        WHERE r.tenant_id=i.tenant_id AND r.installation_id=i.id
                        ORDER BY r.sequence DESC LIMIT 1) r ON true
    WHERE i.pool_id=$1::text::uuid AND i.id=$2::text::uuid"#;

/// The installation's current report, or why it cannot be used: another company's (or a
/// sibling pool's) installation is not found; a revoked, opted-out or stale one is a conflict.
pub(super) async fn current_report(
    tx: &mut Tx,
    company: &str,
    pool: &str,
    installation: &str,
) -> Result<PgRow, Problem> {
    let row = sqlx::query(INSTALLATION_REPORT)
        .bind(pool)
        .bind(installation)
        .fetch_optional(&mut **tx)
        .await?
        .filter(|r| {
            r.try_get::<&str, _>("company_id")
                .is_ok_and(|c| c == company)
        })
        .ok_or(Problem::Missing)?;
    if row.try_get::<&str, _>("inst_status")? != "active"
        || row.try_get::<&str, _>("pool_status")? != "active"
    {
        return Err(conflict(
            "mcp_intake_installation_revoked",
            "This installation or its pool is revoked; its configuration cannot be imported.",
        ));
    }
    if !row.try_get::<bool, _>("opted_in")? {
        return Err(conflict(
            "mcp_intake_not_opted_in",
            "This installation is not opted in to report MCP configuration. An owner or admin can opt it in.",
        ));
    }
    if row.try_get::<Option<&str>, _>("report_id")?.is_none() || !row.try_get::<bool, _>("fresh")? {
        return Err(conflict(
            "mcp_intake_inventory_stale",
            "This installation has no fresh MCP configuration report. Nothing detected earlier is imported.",
        ));
    }
    Ok(row)
}

pub(super) fn review_json(row: &PgRow) -> Result<Value, Problem> {
    let candidates: Value =
        serde_json::from_str(row.try_get("candidates")?).map_err(|_| Problem::Internal)?;
    let list = candidates.as_array().ok_or(Problem::Internal)?;
    let importable = list
        .iter()
        .filter(|c| c["disposition"] == "importable")
        .count();
    let source = match row.try_get::<&str, _>("source")? {
        "installation" => json!({
            "kind": "installation",
            "poolId": row.try_get::<Option<&str>, _>("pool_id")?,
            "installationId": row.try_get::<Option<&str>, _>("installation_id")?,
            "reportId": row.try_get::<Option<&str>, _>("report_id")?,
        }),
        _ => json!({"kind":"json"}),
    };
    let receipt: Option<Value> = row
        .try_get::<Option<&str>, _>("receipt")?
        .map(serde_json::from_str)
        .transpose()
        .map_err(|_| Problem::Internal)?;
    Ok(json!({
        "id": row.try_get::<&str, _>("id")?,
        "companyId": row.try_get::<&str, _>("company_id")?,
        "source": source,
        "digest": row.try_get::<&str, _>("digest")?,
        "counts": {"importable": importable, "skipped": list.len() - importable},
        "candidates": candidates,
        "createdAt": row.try_get::<&str, _>("created")?,
        "expiresAt": row.try_get::<&str, _>("expires")?,
        "receipt": receipt,
    }))
}

macro_rules! select_review {
    () => {
        concat!(
            "SELECT id::text, company_id::text, source, pool_id::text, installation_id::text,
           report_id::text, digest, candidates::text, created_by::text, expires_at>now() AS live,
           receipt::text,
           to_char(created_at AT TIME ZONE 'UTC',",
            $crate::resources::mcp_intake::iso!(),
            ") AS created,
           to_char(expires_at AT TIME ZONE 'UTC',",
            $crate::resources::mcp_intake::iso!(),
            ") AS expires
         FROM mcp_intake_reviews WHERE company_id=$1::text::uuid AND id=$2::text::uuid"
        )
    };
}

pub(super) async fn preview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    run_preview(&app, &company, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn run_preview(app: &App, company: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "integration.manage").await?;
    let company = uuid_param("companyId", company)?;
    let source = source(&req)?;
    ensure_company(&mut ctx.tx, &company).await?;
    let (drafts, bound) = match &source {
        Source::Json(document) => {
            let entries = parse::entries(document)
                .map_err(|e| input::invalid(vec![issue("document", e.message())]))?;
            let drafts = entries
                .iter()
                .map(|(name, value)| parse::classify_json(name, value))
                .collect::<Vec<_>>();
            (drafts, None)
        }
        Source::Installation { pool, installation } => {
            let row = current_report(&mut ctx.tx, &company, pool, installation).await?;
            let entries: Vec<Value> =
                serde_json::from_str(row.try_get::<Option<&str>, _>("entries")?.unwrap_or("[]"))
                    .map_err(|_| Problem::Internal)?;
            if entries.is_empty() {
                return Err(conflict(
                    "mcp_intake_nothing_detected",
                    "The installation's latest report lists no MCP server definitions.",
                ));
            }
            let drafts = entries
                .iter()
                .filter_map(Value::as_object)
                .map(parse::classify_detected)
                .collect::<Vec<_>>();
            let report: String = row
                .try_get::<Option<String>, _>("report_id")?
                .ok_or(Problem::Internal)?;
            (drafts, Some((pool.clone(), installation.clone(), report)))
        }
    };
    let existing: Vec<String> = sqlx::query_scalar(
        "SELECT alias FROM connections WHERE company_id=$1::text::uuid AND alias IS NOT NULL",
    )
    .bind(&company)
    .fetch_all(&mut *ctx.tx)
    .await?;
    let private_ok = ctx.role == "owner" && app.loopback_integrations;
    let candidates = parse::finish(drafts, &existing, private_ok);
    let (kind, pool, installation, report) = match &bound {
        Some((p, i, r)) => ("installation", Some(p), Some(i), Some(r)),
        None => ("json", None, None, None),
    };
    let digest = sha256(
        json!({"companyId":company,"source":kind,"reportId":report,"candidates":candidates})
            .to_string()
            .as_bytes(),
    );
    let key: String = sqlx::query_scalar(
        "INSERT INTO mcp_intake_reviews (tenant_id,company_id,source,pool_id,installation_id,report_id,
           digest,candidates,created_by,expires_at)
         VALUES ($1::text::uuid,$2::text::uuid,$3,$4::text::uuid,$5::text::uuid,$6::text::uuid,$7,
           $8::text::jsonb,$9::text::uuid,now()+make_interval(mins=>$10)) RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(kind)
    .bind(pool)
    .bind(installation)
    .bind(report)
    .bind(&digest)
    .bind(Value::Array(candidates).to_string())
    .bind(&ctx.user)
    .bind(REVIEW_MINUTES)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let row = sqlx::query(select_review!())
        .bind(&company)
        .bind(&key)
        .fetch_one(&mut *ctx.tx)
        .await?;
    let body = review_json(&row)?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(body)).into_response())
}

/// One review with the current state of every connection it created.
pub(super) async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((company, review)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "integration.manage").await?;
        let company = uuid_param("companyId", &company)?;
        let review = uuid_param("reviewId", &review)?;
        let row = sqlx::query(select_review!())
            .bind(&company)
            .bind(&review)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
        let mut body = review_json(&row)?;
        let links = sqlx::query(
            "SELECT m.candidate_key, c.id::text AS id, c.status, c.alias,
               to_char(c.last_verified_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS verified,
               c.account_login, c.last_error, jsonb_array_length(c.discovered_tools) AS tools,
               (SELECT array_agg(t->>'name' ORDER BY t->>'name') FROM jsonb_array_elements(c.discovered_tools) t) AS names,
               EXISTS (SELECT 1 FROM mcp_oauth_grants g WHERE g.tenant_id=c.tenant_id
                        AND g.connection_id=c.id AND g.status='active') AS authorized
             FROM mcp_intake_connections m
             JOIN connections c ON c.tenant_id=m.tenant_id AND c.id=m.connection_id
             WHERE m.review_id=$1::text::uuid ORDER BY m.candidate_key",
        )
        .bind(&review)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let mut out = Vec::new();
        for l in &links {
            let status: &str = l.try_get("status")?;
            let verified: Option<&str> = l.try_get("verified")?;
            let test = match (status, verified) {
                ("active", Some(at)) => json!({
                    "outcome": "succeeded", "transport": "streamable_http", "checkedAt": at,
                    "server": l.try_get::<Option<&str>, _>("account_login")?,
                    "tools": l.try_get::<Option<Vec<String>>, _>("names")?.unwrap_or_default(),
                    "error": null,
                }),
                ("failed", _) => json!({
                    "outcome": "failed", "transport": "streamable_http", "checkedAt": verified,
                    "server": null, "tools": [], "error": l.try_get::<Option<&str>, _>("last_error")?,
                }),
                _ => json!({"outcome":"not_run","transport":"streamable_http","checkedAt":null,
                            "server":null,"tools":[],"error":null}),
            };
            out.push(json!({
                "key": l.try_get::<&str, _>("candidate_key")?,
                "connectionId": l.try_get::<&str, _>("id")?,
                "alias": l.try_get::<Option<&str>, _>("alias")?,
                "status": status,
                "authorized": l.try_get::<bool, _>("authorized")?,
                "transportTest": test,
            }));
        }
        body["connections"] = Value::Array(out);
        ctx.tx.commit().await?;
        Ok(Entity(body).into_response())
    }
    .await;
    result.unwrap_or_else(|e: Problem| e.response(&id))
}

fn confirmation(req: &Request) -> Result<(String, Vec<String>), Problem> {
    let obj = input::object(req)?;
    let mut errors = Vec::new();
    input::check_keys(obj, &["digest", "keys"], &mut errors);
    let digest = obj
        .get("digest")
        .and_then(Value::as_str)
        .filter(|d| input::content_digest(d));
    if digest.is_none() {
        errors.push(issue("digest", "must be sha256:<64 hex>"));
    }
    let mut keys = Vec::new();
    match obj.get("keys").and_then(Value::as_array) {
        Some(list) if (1..=parse::MAX_ENTRIES).contains(&list.len()) => {
            for (i, k) in list.iter().enumerate() {
                match k.as_str() {
                    Some(s)
                        if s.len() <= 3
                            && s.starts_with('e')
                            && s[1..].bytes().all(|b| b.is_ascii_digit())
                            && s.len() > 1 =>
                    {
                        if keys.iter().any(|x| x == s) {
                            errors.push(issue(&format!("keys.{i}"), "duplicate key"));
                        }
                        keys.push(s.to_owned());
                    }
                    _ => errors.push(issue(&format!("keys.{i}"), "must be a candidate key")),
                }
            }
        }
        _ => errors.push(issue("keys", "must list 1 to 50 candidate keys")),
    }
    if errors.is_empty() {
        Ok((digest.ok_or(Problem::Internal)?.to_owned(), keys))
    } else {
        Err(input::invalid(errors))
    }
}

pub(super) async fn apply(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((company, review)): Path<(String, String)>,
    req: Request,
) -> Response {
    run_apply(&app, &id, &company, &review, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn run_apply(
    app: &App,
    id: &RequestId,
    company: &str,
    review: &str,
    req: Request,
) -> Result<Response, Problem> {
    let TenantScope {
        mut tx,
        tenant,
        user,
        role,
    } = scope(app, req.headers(), None, "integration.manage").await?;
    let company = uuid_param("companyId", company)?;
    let review = uuid_param("reviewId", review)?;
    let (digest, keys) = confirmation(&req)?;
    let row = sqlx::query(concat!(select_review!(), " FOR UPDATE"))
        .bind(&company)
        .bind(&review)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(Problem::Missing)?;
    if row.try_get::<&str, _>("created_by")? != user {
        return Err(conflict(
            "mcp_intake_wrong_actor",
            "Only the person who reviewed this manifest can apply it. Preview it again yourself.",
        ));
    }
    if row.try_get::<Option<&str>, _>("receipt")?.is_some() {
        return Err(conflict(
            "mcp_intake_already_applied",
            "This manifest was already applied; nothing was created again.",
        ));
    }
    if !row.try_get::<bool, _>("live")? {
        return Err(conflict(
            "mcp_intake_review_expired",
            "This review expired. Preview the definitions again.",
        ));
    }
    if row.try_get::<&str, _>("digest")? != digest {
        return Err(conflict(
            "mcp_intake_review_changed",
            "The confirmed manifest is not the one that was reviewed. Preview it again.",
        ));
    }
    if row.try_get::<&str, _>("source")? == "installation" {
        let pool: String = row
            .try_get::<Option<String>, _>("pool_id")?
            .ok_or(Problem::Internal)?;
        let installation: String = row
            .try_get::<Option<String>, _>("installation_id")?
            .ok_or(Problem::Internal)?;
        let current = current_report(&mut tx, &company, &pool, &installation).await?;
        if current.try_get::<Option<&str>, _>("report_id")?
            != row.try_get::<Option<&str>, _>("report_id")?
        {
            return Err(conflict(
                "mcp_intake_inventory_replaced",
                "The installation reported newer configuration after this review. Preview it again.",
            ));
        }
    }
    let candidates: Vec<Value> =
        serde_json::from_str(row.try_get("candidates")?).map_err(|_| Problem::Internal)?;
    let mut errors = Vec::new();
    let mut chosen = Vec::new();
    for (i, k) in keys.iter().enumerate() {
        match candidates.iter().find(|c| c["key"] == k.as_str()) {
            Some(c) if c["disposition"] == "importable" => chosen.push(c),
            Some(_) => errors.push(issue(&format!("keys.{i}"), "this candidate was skipped")),
            None => errors.push(issue(&format!("keys.{i}"), "no such candidate")),
        }
    }
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    if chosen.iter().any(|c| c["requiresPrivateNetwork"] == true)
        && !(role == "owner" && app.loopback_integrations)
    {
        return Err(conflict(
            "mcp_intake_policy_denied",
            "A confirmed server needs a private network target, which you may not allow now.",
        ));
    }
    let mut created = Vec::new();
    for c in &chosen {
        let alias = c["alias"].as_str().ok_or(Problem::Internal)?;
        let private = c["requiresPrivateNetwork"] == true;
        let config = json!({"endpointUrl": c["endpoint"]});
        let inserted = sqlx::query(
            "INSERT INTO connections(tenant_id,company_id,provider,display_name,alias,config,
               allow_private_network,created_by)
             VALUES($1::text::uuid,$2::text::uuid,'mcp',$3,$4,$5::text::jsonb,$6,$7::text::uuid)
             RETURNING id::text",
        )
        .bind(&tenant)
        .bind(&company)
        .bind(c["name"].as_str())
        .bind(alias)
        .bind(config.to_string())
        .bind(private)
        .bind(&user)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| {
            if e.as_database_error().is_some_and(|d| d.is_unique_violation()) {
                conflict(
                    "mcp_intake_alias_taken",
                    format!("This company now already has a connection named mcp:{alias}; nothing was created."),
                )
            } else {
                e.into()
            }
        })?;
        let key: String = inserted.try_get("id")?;
        sqlx::query(
            "INSERT INTO mcp_intake_connections (tenant_id,company_id,connection_id,review_id,candidate_key)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5)",
        )
        .bind(&tenant)
        .bind(&company)
        .bind(&key)
        .bind(&review)
        .bind(c["key"].as_str())
        .execute(&mut *tx)
        .await?;
        let metadata = json!({"provider":"mcp","alias":alias,"credentialRef":null,
                              "allowPrivateNetwork":private,"intakeReviewId":review});
        let mut payload = metadata.clone();
        payload["id"] = json!(key);
        Change {
            tenant: &tenant,
            user: &user,
            id,
            key: &key,
            kind: "connection",
            version: 1,
        }
        .record(
            &mut tx,
            "connection.created",
            "ConnectionCreated",
            metadata,
            payload,
        )
        .await?;
        created
            .push(json!({"key":c["key"],"connectionId":key,"alias":alias,"displayName":c["name"]}));
    }
    let not_confirmed: Vec<&Value> = candidates
        .iter()
        .filter(|c| {
            c["disposition"] == "importable" && !keys.iter().any(|k| c["key"] == k.as_str())
        })
        .map(|c| &c["key"])
        .collect();
    let skipped: Vec<Value> = candidates
        .iter()
        .filter(|c| c["disposition"] == "skipped")
        .map(|c| json!({"key":c["key"],"reason":c["reason"]}))
        .collect();
    let applied_at: String = sqlx::query_scalar(concat!(
        "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC',",
        iso!(),
        ")"
    ))
    .fetch_one(&mut *tx)
    .await?;
    let receipt = json!({
        "reviewId": review,
        "digest": digest,
        "appliedAt": applied_at,
        "created": created,
        "notConfirmed": not_confirmed,
        "skipped": skipped,
    });
    sqlx::query(
        "UPDATE mcp_intake_reviews SET applied_at=$2::text::timestamptz, receipt=$3::text::jsonb
         WHERE id=$1::text::uuid",
    )
    .bind(&review)
    .bind(&applied_at)
    .bind(receipt.to_string())
    .execute(&mut *tx)
    .await?;
    let metadata = json!({"digest":digest,"created":created.len(),"skipped":skipped.len()});
    let mut payload = metadata.clone();
    payload["id"] = json!(review);
    Change {
        tenant: &tenant,
        user: &user,
        id,
        key: &review,
        kind: "mcp_intake_review",
        version: 1,
    }
    .record(
        &mut tx,
        "mcp_intake.applied",
        "McpIntakeApplied",
        metadata,
        payload,
    )
    .await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(receipt)).into_response())
}
