use super::{TenantScope, Tx, change::Change, input, scope, uuid_param, write::expected};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::{issue, type_name},
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::{HeaderMap, Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::{Row, postgres::PgRow};

// Keep the response and the listing on an explicit metadata projection. The order of these
// fields in the JSON representation also determines the listing's weak ETag.
const METADATA: &str = r#"SELECT id::text, company_id::text, name, status, version,
    to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created,
    to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated,
    to_char(last_used_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS used,
    to_char(revoked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS revoked
    FROM tenant_secrets WHERE company_id=$1::text::uuid AND ($2::text IS NULL OR name=$2) ORDER BY name"#;

fn metadata(row: &PgRow) -> Result<Value, Problem> {
    let name: &str = row.try_get("name")?;
    Ok(json!({
        "companyId":row.try_get::<&str,_>("company_id")?, "name":name, "reference":format!("vault:{name}"),
        "status":row.try_get::<&str,_>("status")?, "version":row.try_get::<i32,_>("version")?,
        "createdAt":row.try_get::<&str,_>("created")?, "updatedAt":row.try_get::<&str,_>("updated")?,
        "lastUsedAt":row.try_get::<Option<&str>,_>("used")?, "revokedAt":row.try_get::<Option<&str>,_>("revoked")?
    }))
}

pub async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "integration.manage").await?;
        let key = uuid_param("companyId", &key)?;
        super::ensure_company(&mut ctx.tx, &key).await?;
        let items = sqlx::query(METADATA)
            .bind(key)
            .bind(None::<&str>)
            .fetch_all(&mut *ctx.tx)
            .await?
            .iter()
            .map(metadata)
            .collect::<Result<Vec<_>, _>>()?;
        ctx.tx.commit().await?;
        Ok(Entity(json!({"items":items,"storeConfigured":app.keyring.is_some()})).into_response())
    }
    .await;
    result.unwrap_or_else(|e: Problem| e.response(&id))
}

fn value(req: &Request) -> Result<&str, Problem> {
    let obj = input::object(req)?;
    let mut errors = Vec::new();
    let v = obj.get("value");
    let s = v.and_then(Value::as_str);
    match s {
        Some("") => errors.push(issue(
            "value",
            "Too small: expected string to have >=1 characters",
        )),
        Some(s) if s.len() > 16384 => errors.push(issue("value", "must be at most 16384 bytes")),
        None => errors.push(issue(
            "value",
            &format!("Invalid input: expected string, received {}", type_name(v)),
        )),
        _ => (),
    }
    input::check_keys(obj, &["value"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    s.ok_or(Problem::Internal)
}

pub async fn change(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((key, name)): Path<(String, String)>,
    req: Request,
) -> Response {
    mutate(&app, &id, key, name, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn mutate(
    app: &App,
    id: &RequestId,
    key: String,
    name: String,
    req: Request,
) -> Result<Response, Problem> {
    let TenantScope {
        mut tx,
        tenant,
        user,
        ..
    } = scope(app, req.headers(), None, "integration.manage").await?;
    let key = uuid_param("companyId", &key)?;
    if !(3..=64).contains(&name.len())
        || !name.as_bytes()[0].is_ascii_uppercase()
        || !name
            .bytes()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == b'_')
    {
        return Err(input::invalid(vec![issue(
            "(body)",
            "must be 3-64 characters: A-Z, 0-9 and _, starting with a letter",
        )]));
    }
    let deleting = req.method() == Method::DELETE;
    let guard = if deleting || req.headers().contains_key(header::IF_MATCH) {
        Some(expected(req.headers())?)
    } else {
        None
    };
    let write = if deleting {
        None
    } else {
        Some((
            value(&req)?,
            app.keyring.as_ref().ok_or(Problem::StoreDisabled)?,
        ))
    };
    super::ensure_company(&mut tx, &key).await?;
    let existing: Option<(i32, String)> = sqlx::query_as(
        "SELECT version,status FROM tenant_secrets
         WHERE company_id=$1::text::uuid AND name=$2 FOR UPDATE",
    )
    .bind(&key)
    .bind(&name)
    .fetch_optional(&mut *tx)
    .await?;
    let version = match (&existing, guard) {
        (None, None) => 1,
        (None, Some(_)) => return Err(Problem::Missing),
        (Some(_), None) => return Err(Problem::SecretVersionRequired),
        (Some((n, _)), Some(g)) if i64::from(*n) != g => {
            return Err(Problem::PreconditionFailed(
                "If-Match does not match the current version.",
                None,
            ));
        }
        (Some((_, s)), _) if deleting && s == "revoked" => {
            return Err(Problem::ResourceConflict("This secret is already revoked."));
        }
        (Some((n, _)), _) => n.checked_add(1).ok_or(Problem::Internal)?,
    };
    let mut audit = json!({"companyId":key,"name":name,"version":version});
    let (action, event) = if let Some((plaintext, ring)) = write {
        let binding = aicos_vault::Binding {
            tenant: &tenant,
            company: &key,
            name: &name,
            version,
        };
        let sealed = ring
            .seal(&binding, plaintext.as_bytes())
            .map_err(|_| Problem::Internal)?;
        if let Some((_, status)) = existing.as_ref() {
            sqlx::query("UPDATE tenant_secrets SET status='active', version=$3,
                    value_ct=$4, data_key_ct=$5, key_version=$6, updated_by=$7::text::uuid, revoked_at=NULL, revoked_by=NULL
                 WHERE company_id=$1::text::uuid AND name=$2")
                    .bind(&key)
                    .bind(&name)
                    .bind(version)
                    .bind(sealed.value)
                    .bind(sealed.data_key)
                    .bind(ring.current())
                    .bind(&user)
                    .execute(&mut *tx)
                    .await?;
            audit["wasRevoked"] = json!(status == "revoked");
            ("tenant_secret.replaced", "TenantSecretReplaced")
        } else {
            sqlx::query("INSERT INTO tenant_secrets (tenant_id,company_id,name,value_ct,data_key_ct,key_version,created_by,updated_by)
                 VALUES ($1::text::uuid,$2::text::uuid,$3,$4,$5,$6,$7::text::uuid,$7::text::uuid)")
                    .bind(&tenant)
                    .bind(&key)
                    .bind(&name)
                    .bind(sealed.value)
                    .bind(sealed.data_key)
                    .bind(ring.current())
                    .bind(&user)
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| {
                        if e.as_database_error().is_some_and(|d| d.is_unique_violation()) {
                            Problem::ResourceConflict("This secret was created concurrently; read it and replace it with If-Match.")
                        } else {
                            e.into()
                        }
                    })?;
            ("tenant_secret.created", "TenantSecretCreated")
        }
    } else {
        sqlx::query("UPDATE tenant_secrets SET status='revoked',version=$3,value_ct=NULL,
                    data_key_ct=NULL,key_version=NULL,revoked_at=now(),revoked_by=$4::text::uuid,updated_by=$4::text::uuid
             WHERE company_id=$1::text::uuid AND name=$2")
                .bind(&key)
                    .bind(&name)
                    .bind(version)
                    .bind(&user)
                    .execute(&mut *tx)
                    .await?;
        ("tenant_secret.revoked", "TenantSecretRevoked")
    };
    let row = sqlx::query(METADATA)
        .bind(&key)
        .bind(&name)
        .fetch_one(&mut *tx)
        .await?;
    let row_id = row.try_get::<&str, _>("id")?;
    let mut payload = audit.clone();
    payload["id"] = json!(row_id);
    Change {
        tenant: &tenant,
        user: &user,
        id,
        key: row_id,
        kind: "tenant_secret",
        version,
    }
    .record(&mut tx, action, event, audit, payload)
    .await?;
    let body = metadata(&row)?;
    tx.commit().await?;
    let status = if existing.is_none() {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((
        status,
        [(header::ETAG, format!("\"{version}\""))],
        Entity(body),
    )
        .into_response())
}

pub(super) async fn assert_references(
    app: &App,
    tx: &mut Tx,
    tenant: &str,
    company: &str,
    references: &[(&str, Option<&str>)],
) -> Result<(), Problem> {
    let prefix = format!("T_{}_", tenant.replace('-', "").to_ascii_uppercase());
    let mut errors = Vec::new();
    for &(field, reference) in references {
        let Some(reference) = reference else { continue };
        let error = if let Some(name) = reference.strip_prefix("vault:") {
            if app.keyring.is_none() {
                return Err(Problem::StoreDisabled);
            }
            let status: Option<String> = sqlx::query_scalar(
                "SELECT status FROM tenant_secrets WHERE company_id=$1::text::uuid AND name=$2",
            )
            .bind(company)
            .bind(name)
            .fetch_optional(&mut **tx)
            .await?;
            match status.as_deref() {
                Some("active") => None,
                Some(_) => Some(format!("secret {name} was revoked")),
                None => Some(format!("no secret {name} in this company")),
            }
        } else if permitted_env(reference, &prefix) {
            None
        } else {
            Some("reference not permitted for this organization".into())
        };
        if let Some(msg) = error {
            errors.push(issue(field, &msg));
        }
    }
    if !errors.is_empty() {
        return Err(Problem::ValidationDetail(
            format!(
                "Secret references must be vault: secrets of this company, or env: references in this organization's namespace (env:{prefix}…) or shared by the operator."
            ),
            Value::Array(errors),
        ));
    }
    Ok(())
}

fn permitted_env(reference: &str, prefix: &str) -> bool {
    let Some(name) = reference.strip_prefix("env:") else {
        return false;
    };
    if !(3..=64).contains(&name.len())
        || !name.as_bytes()[0].is_ascii_uppercase()
        || !name
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
    {
        return false;
    }
    name.starts_with(prefix)
        || std::env::var("SHARED_SECRET_REFS")
            .unwrap_or_default()
            .split(',')
            .any(|r| r.trim() == reference)
}

/// Resolve a connector credential under the user's RLS context before any remote call.
/// Record last use on a separate transaction with the same identity and no waiting row lock.
pub(super) async fn credential(
    app: &App,
    ctx: &mut TenantScope,
    company: &str,
    reference: Option<&str>,
    service: &str,
) -> Result<Option<zeroize::Zeroizing<String>>, Problem> {
    let Some(reference) = reference else {
        return Ok(None);
    };
    let Some(name) = reference.strip_prefix("vault:") else {
        let prefix = format!("T_{}_", ctx.tenant.replace('-', "").to_ascii_uppercase());
        if !permitted_env(reference, &prefix) {
            return Err(Problem::LifecycleConflict(format!(
                "The connection's credential ({reference}) is not permitted for this organization."
            )));
        }
        let text = reference
            .strip_prefix("env:")
            .and_then(|name| std::env::var(name).ok())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                Problem::LifecycleConflict(format!(
                    "The connection's credential ({reference}) is not available to {service}."
                ))
            })?;
        return Ok(Some(zeroize::Zeroizing::new(text)));
    };
    let ring = app.keyring.as_ref().ok_or_else(|| {
        Problem::NotReadyDetail(format!(
            "The credential ({reference}) is in the secret store, which is not configured on this deployment."
        ))
    })?;
    let unavailable = |reason: String| {
        Problem::LifecycleConflict(format!(
            "The credential ({reference}) cannot be used: {reason}."
        ))
    };
    let rec = sqlx::query(
        "SELECT status,version,value_ct,data_key_ct,key_version FROM tenant_secrets
         WHERE company_id=$1::text::uuid AND tenant_id=$2::text::uuid AND name=$3",
    )
    .bind(company)
    .bind(&ctx.tenant)
    .bind(name)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or_else(|| unavailable(format!("secret {name} does not exist in this company")))?;
    let sealed = (
        rec.try_get::<Option<&[u8]>, _>("value_ct")?,
        rec.try_get::<Option<&[u8]>, _>("data_key_ct")?,
        rec.try_get::<Option<i32>, _>("key_version")?,
    );
    let (Some(value), Some(wrapped), Some(key_version)) = sealed else {
        return Err(unavailable(format!(
            "secret {name} was revoked; set a new value to use it again"
        )));
    };
    if rec.try_get::<&str, _>("status")? != "active" {
        return Err(unavailable(format!(
            "secret {name} was revoked; set a new value to use it again"
        )));
    }
    let row = aicos_vault::Binding {
        tenant: &ctx.tenant,
        company,
        name,
        version: rec.try_get("version")?,
    };
    let value = ring.open_text(&row, key_version, wrapped, value).map_err(|error| {
        unavailable(match error {
            aicos_vault::OpenError::MissingKey(v) => format!(
                "the secret was encrypted with master key version {v}, which this process does not have"
            ),
            aicos_vault::OpenError::InvalidEnvelope =>
                "the secret could not be decrypted (it was altered or moved)".into(),
        })
    })?;
    let app = app.clone();
    let (user, tenant, company, name) = (
        ctx.user.clone(),
        ctx.tenant.clone(),
        company.to_owned(),
        name.to_owned(),
    );
    tokio::spawn(async move {
        let result = async {
            let mut tx = crate::identity::user_tx(&app, &user).await?;
            sqlx::query("SELECT set_config('app.tenant_id',$1,true)")
                .bind(tenant)
                .execute(&mut *tx)
                .await?;
            sqlx::query(
                "UPDATE tenant_secrets SET last_used_at=now() WHERE id IN (
                    SELECT id FROM tenant_secrets WHERE company_id=$1::text::uuid AND name=$2
                    AND (last_used_at IS NULL OR last_used_at<now()-interval '1 minute')
                    FOR UPDATE SKIP LOCKED
                 )",
            )
            .bind(&company)
            .bind(name)
            .execute(&mut *tx)
            .await?;
            tx.commit().await?;
            Ok::<_, Problem>(())
        }
        .await;
        if result.is_err() {
            eprintln!("Failed to record credential use for company {company}");
        }
    });
    Ok(Some(value))
}
