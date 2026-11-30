use super::{Page, Position, TenantScope, Tx, change::Change, scope, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    identity::{actor, user_tx},
    request::JsonBody,
    tenants::{issue, type_name},
};
use axum::{
    extract::{Extension, Path, RawQuery, Request, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::rand::{SecureRandom, SystemRandom};
use serde_json::{Map, Value, json};
use sqlx::{Row, postgres::PgRow};
use std::time::{SystemTime, UNIX_EPOCH};

macro_rules! projection {
    () => {
        r#"id::text,role,note,created_at::text as cursor_ts,
    to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as created,
    to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as expires,
    CASE WHEN redeemed_at IS NOT NULL THEN 'redeemed' WHEN revoked_at IS NOT NULL THEN 'revoked'
         WHEN expires_at <= clock_timestamp() THEN 'expired' ELSE 'open' END AS status"#
    };
}

fn item(r: &PgRow) -> Result<Value, Problem> {
    Ok(
        json!({"id":r.try_get::<String,_>("id")?,"role":r.try_get::<String,_>("role")?,"note":r.try_get::<String,_>("note")?,
    "expiresAt":r.try_get::<String,_>("expires")?,"createdAt":r.try_get::<String,_>("created")?,"status":r.try_get::<String,_>("status")?}),
    )
}
fn invalid(errors: Vec<Value>) -> Problem {
    Problem::InvalidInput("Request validation failed", Value::Array(errors))
}
fn object(req: &Request) -> Result<&Map<String, Value>, Problem> {
    let value = req.extensions().get::<JsonBody>().map(|v| &v.0);
    value.and_then(Value::as_object).ok_or_else(|| {
        invalid(vec![issue(
            "(body)",
            &format!(
                "Invalid input: expected object, received {}",
                type_name(value)
            ),
        )])
    })
}
fn check_keys(obj: &Map<String, Value>, keys: &[&str], errors: &mut Vec<Value>) {
    let extra: Vec<_> = obj
        .keys()
        .filter(|k| !keys.contains(&k.as_str()))
        .map(|k| json!(k).to_string())
        .collect();
    if !extra.is_empty() {
        let label = if extra.len() == 1 { "key" } else { "keys" };
        errors.push(issue(
            "(body)",
            &format!("Unrecognized {label}: {}", extra.join(", ")),
        ));
    }
}
fn text<'a>(
    v: Option<&'a Value>,
    field: &str,
    min: usize,
    max: usize,
    errors: &mut Vec<Value>,
) -> Option<&'a str> {
    let Some(s) = v.and_then(Value::as_str) else {
        errors.push(issue(
            field,
            &format!("Invalid input: expected string, received {}", type_name(v)),
        ));
        return None;
    };
    let s = s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}');
    let len = s.encode_utf16().count();
    if len < min {
        errors.push(issue(
            field,
            &format!("Too small: expected string to have >={min} characters"),
        ));
    }
    if len > max {
        errors.push(issue(
            field,
            &format!("Too big: expected string to have <={max} characters"),
        ));
    }
    Some(s)
}
fn digest(code: &str) -> String {
    format!(
        "sha256:{}",
        hex::encode(ring::digest::digest(&ring::digest::SHA256, code.as_bytes()).as_ref())
    )
}

async fn insert(
    app: &App,
    tenant: &str,
    req: Request,
    id: &RequestId,
) -> Result<Response, Problem> {
    let TenantScope {
        mut tx,
        tenant,
        user,
        ..
    } = scope(app, req.headers(), Some(tenant), "member.invite").await?;
    let obj = object(&req)?;
    let mut errors = Vec::new();
    let role = obj.get("role").and_then(Value::as_str);
    if !matches!(role, Some("member" | "admin" | "auditor")) {
        errors.push(issue(
            "role",
            r#"Invalid option: expected one of "admin"|"member"|"auditor""#,
        ));
    }
    let note = if obj.contains_key("note") {
        text(obj.get("note"), "note", 0, 200, &mut errors)
    } else {
        Some("")
    };
    let hours = match obj.get("expiresInHours") {
        None => 72.0,
        Some(v) => {
            if let Some(n) = v.as_f64() {
                let msg = if n.fract() != 0.0 {
                    Some("Invalid input: expected int, received number")
                } else if n < 1.0 {
                    Some("Too small: expected number to be >=1")
                } else if n > 336.0 {
                    Some("Too big: expected number to be <=336")
                } else {
                    None
                };
                if n.abs() > 9007199254740991.0 {
                    errors.push(issue(
                        "expiresInHours",
                        if n < 0.0 {
                            "Too small: expected int to be >=-9007199254740991"
                        } else {
                            "Too big: expected int to be <=9007199254740991"
                        },
                    ));
                }
                if let Some(m) = msg {
                    errors.push(issue("expiresInHours", m));
                }
                n
            } else {
                errors.push(issue(
                    "expiresInHours",
                    &format!(
                        "Invalid input: expected number, received {}",
                        type_name(Some(v))
                    ),
                ));
                0.0
            }
        }
    };
    check_keys(obj, &["role", "note", "expiresInHours"], &mut errors);
    if !errors.is_empty() {
        return Err(invalid(errors));
    }
    let mut random = [0u8; 24];
    SystemRandom::new()
        .fill(&mut random)
        .map_err(|_| Problem::Internal)?;
    let code = URL_SAFE_NO_PAD.encode(random);
    let row=sqlx::query(concat!("INSERT INTO invitations(tenant_id,role,code_sha256,note,expires_at,created_by)
            VALUES ($1::text::uuid,$2,$3,$4,date_trunc('milliseconds',clock_timestamp())+$5 * interval '1 hour',$6::text::uuid) RETURNING ",projection!()))
        .bind(&tenant).bind(role).bind(digest(&code)).bind(note).bind(hours).bind(&user).fetch_one(&mut *tx).await?;
    let mut invitation = item(&row)?;
    let key = row.try_get::<String, _>("id")?;
    Change {
        tenant: &tenant,
        user: &user,
        id,
        key: &key,
        kind: "invitation",
        version: 1,
    }
    .record(
        &mut tx,
        "created",
        "InvitationCreated",
        json!({"role":role,"expiresAt":invitation["expiresAt"]}),
        json!({"invitationId":key,"role":role}),
    )
    .await?;
    tx.commit().await?;
    invitation["code"] = json!(code);
    Ok((StatusCode::CREATED, Entity(invitation)).into_response())
}

async fn query(
    app: &App,
    headers: &HeaderMap,
    tenant: &str,
    query: &str,
) -> Result<Entity, Problem> {
    let TenantScope { mut tx, tenant, .. } =
        scope(app, headers, Some(tenant), "member.invite").await?;
    let page = Page::parse(query, true)?;
    let context = format!(
        "invitations:{tenant}:{}",
        if page.open { "open" } else { "all" }
    );
    let after: Option<Position> = page
        .cursor
        .map(|token| {
            app.cursors
                .open(&context, &token)
                .and_then(|s| serde_json::from_str(&s).ok())
                .ok_or(Problem::Cursor)
        })
        .transpose()?;
    let rows = sqlx::query(concat!(
        "SELECT ",
        projection!(),
        " FROM invitations WHERE tenant_id=$1::text::uuid
        AND (NOT $2 OR (revoked_at IS NULL AND redeemed_at IS NULL AND expires_at>now()))
        AND ($3::text IS NULL OR (created_at,id)<($3::text::timestamptz,$4::text::uuid))
        ORDER BY created_at DESC,id DESC LIMIT $5"
    ))
    .bind(tenant)
    .bind(page.open)
    .bind(after.as_ref().map(|p| &p.ts))
    .bind(after.as_ref().map(|p| &p.id))
    .bind(page.limit as i64 + 1)
    .fetch_all(&mut *tx)
    .await?;
    let items: Vec<_> = rows
        .iter()
        .take(page.limit)
        .map(item)
        .collect::<Result<_, _>>()?;
    let cursor = if rows.len() > page.limit {
        let last = &rows[page.limit - 1];
        let pos = Position {
            ts: last.try_get("cursor_ts")?,
            id: last.try_get("id")?,
        };
        Some(app.cursors.seal(
            &context,
            &serde_json::to_string(&pos).map_err(|_| Problem::Internal)?,
        ))
    } else {
        None
    };
    tx.commit().await?;
    Ok(Entity(json!({"items":items,"nextCursor":cursor})))
}
async fn revoke_in(
    app: &App,
    headers: &HeaderMap,
    tenant: &str,
    key: &str,
    id: &RequestId,
) -> Result<Entity, Problem> {
    let TenantScope {
        mut tx,
        tenant,
        user,
        ..
    } = scope(app, headers, Some(tenant), "member.invite").await?;
    let key = uuid_param("invitationId", key)?;
    let row=sqlx::query(concat!("UPDATE invitations SET revoked_at=clock_timestamp() WHERE id=$1::text::uuid AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at>now() RETURNING ",projection!())).bind(&key).fetch_optional(&mut *tx).await?;
    let Some(row) = row else {
        let row = sqlx::query(concat!(
            "SELECT ",
            projection!(),
            " FROM invitations WHERE id=$1::text::uuid"
        ))
        .bind(&key)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(Problem::MissingDetail("No invitation with that id."))?;
        return Err(Problem::InvitationNotOpen(
            match row.try_get::<String, _>("status")?.as_str() {
                "redeemed" => "This invitation was already used to join; it cannot be revoked.",
                "revoked" => "This invitation was already revoked.",
                _ => "This invitation already expired; its link no longer works.",
            },
        ));
    };
    Change {
        tenant: &tenant,
        user: &user,
        id,
        key: &key,
        kind: "invitation",
        version: 1,
    }
    .record(
        &mut tx,
        "revoked",
        "InvitationRevoked",
        json!({}),
        json!({"invitationId":key}),
    )
    .await?;
    tx.commit().await?;
    Ok(Entity(item(&row)?))
}

async fn use_code(app: &App, req: Request, id: &RequestId) -> Result<Entity, Problem> {
    let (user, _) = actor(app, req.headers()).await?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| Problem::Internal)?
        .as_millis() as i64;
    if !app
        .redeem_limit
        .lock()
        .map_err(|_| Problem::Internal)?
        .consume(&user, now)
    {
        return Err(Problem::Throttled);
    }
    let obj = object(&req)?;
    let mut errors = Vec::new();
    let code = text(obj.get("code"), "code", 20, 100, &mut errors);
    check_keys(obj, &["code"], &mut errors);
    if !errors.is_empty() {
        return Err(invalid(errors));
    }
    let digest = digest(code.expect("validated code"));
    let mut tx: Tx = user_tx(app, &user).await?;
    let tenant: Option<String> = sqlx::query_scalar("SELECT auth.redeem_invitation($1)::text")
        .bind(&digest)
        .fetch_one(&mut *tx)
        .await?;
    let tenant = tenant.ok_or(Problem::MissingDetail(
        "This invitation is invalid, expired, revoked or already used.",
    ))?;
    sqlx::query("SELECT set_config('app.tenant_id',$1,true)")
        .bind(&tenant)
        .execute(&mut *tx)
        .await?;
    let row = sqlx::query("SELECT id::text,role FROM invitations WHERE code_sha256=$1")
        .bind(digest)
        .fetch_optional(&mut *tx)
        .await?;
    if let Some(row) = row {
        let key: String = row.try_get("id")?;
        let role: String = row.try_get("role")?;
        Change {
            tenant: &tenant,
            user: &user,
            id,
            key: &key,
            kind: "invitation",
            version: 1,
        }
        .record(
            &mut tx,
            "redeemed",
            "InvitationRedeemed",
            json!({"role":role}),
            json!({"invitationId":key,"role":role}),
        )
        .await?;
    }
    tx.commit().await?;
    Ok(Entity(json!({"tenantId":tenant})))
}
pub async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(tenant): Path<String>,
    req: Request,
) -> Response {
    insert(&app, &tenant, req, &id)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
pub async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(tenant): Path<String>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> Response {
    query(&app, &headers, &tenant, raw.as_deref().unwrap_or_default())
        .await
        .map(IntoResponse::into_response)
        .unwrap_or_else(|e| e.response(&id))
}
pub async fn revoke(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((tenant, key)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    revoke_in(&app, &headers, &tenant, &key, &id)
        .await
        .map(IntoResponse::into_response)
        .unwrap_or_else(|e| e.response(&id))
}
pub async fn redeem(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    req: Request,
) -> Response {
    use_code(&app, req, &id)
        .await
        .map(IntoResponse::into_response)
        .unwrap_or_else(|e| e.response(&id))
}
