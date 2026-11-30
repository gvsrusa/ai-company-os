use crate::{
    App,
    http::{Problem, RequestId},
    identity::{actor, tenant_record, user_tx},
};
use axum::{
    Json,
    body::to_bytes,
    extract::{Extension, Request, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;
use std::time::{SystemTime, UNIX_EPOCH};

fn type_name(v: Option<&Value>) -> &'static str {
    match v {
        None => "undefined",
        Some(Value::String(_)) => "string",
        Some(Value::Number(_)) => "number",
        Some(Value::Object(_)) => "object",
        Some(Value::Array(_)) => "array",
        Some(Value::Null) => "null",
        Some(Value::Bool(_)) => "boolean",
    }
}
fn issue(path: &str, message: &str) -> Value {
    json!({"path":path,"message":message})
}

struct Input {
    slug: String,
    name: String,
}
impl Input {
    fn parse(v: Option<Value>) -> Result<Self, Problem> {
        let invalid =
            |errors| Problem::InvalidInput("Request validation failed", Value::Array(errors));
        let obj = v.as_ref().and_then(Value::as_object).ok_or_else(|| {
            invalid(vec![issue(
                "(body)",
                &format!(
                    "Invalid input: expected object, received {}",
                    type_name(v.as_ref())
                ),
            )])
        })?;
        let mut errors = Vec::new();
        let slug = obj.get("slug").and_then(Value::as_str);
        match slug {
            None => errors.push(issue("slug",&format!("Invalid input: expected string, received {}", type_name(obj.get("slug"))))),
            Some(s) if !(3..=63).contains(&s.len()) || s.starts_with('-') || !s.bytes().all(|b|b.is_ascii_digit() || b.is_ascii_lowercase() || b==b'-') =>
                errors.push(issue("slug","must be 3-63 chars: lowercase letters, digits, hyphen; not starting with hyphen")),
            _=>()
        }
        let name = obj.get("name").and_then(Value::as_str).map(|s| {
            s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
        });
        match name {
            None => errors.push(issue(
                "name",
                &format!(
                    "Invalid input: expected string, received {}",
                    type_name(obj.get("name"))
                ),
            )),
            Some("") => errors.push(issue(
                "name",
                "Too small: expected string to have >=1 characters",
            )),
            Some(s) if s.encode_utf16().count() > 200 => errors.push(issue(
                "name",
                "Too big: expected string to have <=200 characters",
            )),
            _ => (),
        }
        let extra: Vec<_> = obj
            .keys()
            .filter(|k| !matches!(k.as_str(), "name" | "slug"))
            .map(|k| json!(k).to_string())
            .collect();
        if !extra.is_empty() {
            let label = if extra.len() == 1 { "key" } else { "keys" };
            errors.push(issue(
                "(body)",
                &format!("Unrecognized {label}: {}", extra.join(", ")),
            ));
        }
        if !errors.is_empty() {
            return Err(invalid(errors));
        }
        Ok(Self {
            slug: slug.unwrap().into(),
            name: name.unwrap().into(),
        })
    }
}

async fn persist(
    app: &App,
    req: Request,
    id: &RequestId,
) -> Result<(StatusCode, Json<Value>), Problem> {
    let (parts, body) = req.into_parts();
    let json_type = parts
        .headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(';').next())
        .is_some_and(|s| s.trim().eq_ignore_ascii_case("application/json"));
    let raw = if json_type {
        let bytes = to_bytes(body, 1 << 20)
            .await
            .map_err(|_| Problem::LargeBody)?;
        if bytes.is_empty() {
            Some(json!({}))
        } else {
            let value: Value =
                serde_json::from_slice(&bytes).map_err(|_| Problem::MalformedBody)?;
            if !value.is_object() && !value.is_array() {
                return Err(Problem::MalformedBody);
            }
            Some(value)
        }
    } else {
        None
    };
    let (user, _) = actor(app, &parts.headers).await?;
    let input = Input::parse(raw)?;
    let key = parts
        .headers
        .get("idempotency-key")
        .map(|h| h.to_str().unwrap_or(""));
    let mut tx = user_tx(app, &user).await?;
    // Names are serialized in canonical key order to replay existing Node requests.
    let canonical = json!({"name":input.name,"slug":input.slug}).to_string();
    let path = parts.uri.path();
    let digest = ring::digest::digest(
        &ring::digest::SHA256,
        format!("POST -:{}\n{canonical}", path.to_ascii_lowercase()).as_bytes(),
    );
    let hash: String = digest.as_ref().iter().map(|b| format!("{b:02x}")).collect();
    if let Some(key) = key {
        if !(8..=128).contains(&key.len())
            || !key
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
        {
            return Err(Problem::InvalidInput(
                "Idempotency-Key must be 8-128 characters of [A-Za-z0-9._:-].",
                json!([issue("Idempotency-Key", "invalid format")]),
            ));
        }
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
            .bind(format!("idem:{user}:{key}"))
            .execute(&mut *tx)
            .await?;
        if let Some(row)=sqlx::query("SELECT request_hash,status_code,response_body::text FROM idempotency_keys WHERE user_id=$1::text::uuid AND key=$2")
            .bind(&user).bind(key).fetch_optional(&mut *tx).await? {
            if row.try_get::<String,_>("request_hash")? != hash { return Err(Problem::KeyReuse); }
            let status = StatusCode::from_u16(row.try_get::<i32,_>("status_code")?.try_into().map_err(|_|Problem::Internal)?).map_err(|_|Problem::Internal)?;
            let body=serde_json::from_str(&row.try_get::<String,_>("response_body")?).map_err(|_|Problem::Internal)?;
            tx.commit().await?;
            return Ok((status,Json(body)));
        }
    }
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| Problem::Internal)?
        .as_millis() as i64;
    if !app
        .tenant_limit
        .lock()
        .map_err(|_| Problem::Internal)?
        .consume(&user, now)
    {
        return Err(Problem::Throttled);
    }
    let tenant: String = sqlx::query_scalar("SELECT auth.create_tenant($1,$2)::text")
        .bind(&input.slug)
        .bind(&input.name)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| {
            if e.as_database_error()
                .is_some_and(|d| d.is_unique_violation())
            {
                Problem::Conflict
            } else {
                e.into()
            }
        })?;
    let result = tenant_record(&mut tx, &tenant, "owner").await?;
    sqlx::query("INSERT INTO audit_events (tenant_id,actor_type,actor_id,action,resource_type,resource_id,correlation_id,event_metadata)
                 VALUES ($1::text::uuid,'human',$2::text::uuid,'tenant.created','tenant',$1::text::uuid,$3::text::uuid,$4::text::jsonb)")
        .bind(&tenant).bind(&user).bind(&id.0).bind(&canonical).execute(&mut *tx).await?;
    let payload = json!({"tenantId":tenant,"slug":input.slug,"correlationId":id.0,"actorId":user});
    sqlx::query("INSERT INTO outbox_events (tenant_id,event_type,aggregate_type,aggregate_id,aggregate_version,payload)
                 VALUES ($1::text::uuid,'TenantCreated','tenant',$1::text::uuid,1,$2::text::jsonb)")
        .bind(&tenant).bind(payload.to_string()).execute(&mut *tx).await?;
    if let Some(key) = key {
        sqlx::query("INSERT INTO idempotency_keys (user_id,key,method,path,request_hash,status_code,response_body)
                    VALUES ($1::text::uuid,$2,'POST',$3,$4,201,$5::text::jsonb)")
            .bind(&user).bind(key).bind(path).bind(hash).bind(result.to_string()).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(result)))
}
pub async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    req: Request,
) -> Response {
    match persist(&app, req, &id).await {
        Ok(result) => result.into_response(),
        Err(e) => e.response(&id),
    }
}
