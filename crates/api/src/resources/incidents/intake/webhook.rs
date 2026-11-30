use super::*;
use crate::{
    request::RawSignalBody,
    resources::{pool, secrets},
};
use axum::extract::ConnectInfo;
use std::net::SocketAddr;

pub(in crate::resources::incidents) async fn receive(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(source): Path<String>,
    req: Request,
) -> Response {
    accept(&app, &id, &source, peer, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn accept(
    app: &App,
    id: &RequestId,
    source: &str,
    peer: SocketAddr,
    req: Request,
) -> Result<Response, Problem> {
    pool::consume(&app.signal_webhook_limit, &peer.ip().to_string())?;
    let (parts, _) = req.into_parts();
    let bytes = &parts
        .extensions
        .get::<RawSignalBody>()
        .ok_or(Problem::WebhookUnauthorized)?
        .0;
    // This endpoint accepts any canonical UUID spelling, as older sources can predate UUIDv4.
    let source = uuid::Uuid::try_parse(source)
        .ok()
        .filter(|u| u.hyphenated().to_string().eq_ignore_ascii_case(source))
        .ok_or(Problem::WebhookUnauthorized)?;
    let header = |name: &str| {
        parts
            .headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .ok_or(Problem::WebhookUnauthorized)
    };
    let timestamp = header("x-aicos-timestamp")?;
    let signature = header("x-aicos-signature")?;
    let mut tx = app.db.begin().await?;
    let (tenant,company,reference):(String,String,String)=sqlx::query_as("SELECT tenant_id::text,company_id::text,secret_ref FROM auth.signal_source_target($1::text::uuid) WHERE status='active'")
        .bind(source.to_string()).fetch_optional(&mut *tx).await?.ok_or(Problem::WebhookUnauthorized)?;
    let user: String = sqlx::query_scalar("SELECT auth.service_principal($1::text::uuid)::text")
        .bind(&tenant)
        .fetch_one(&mut *tx)
        .await?;
    sqlx::query("SELECT set_config('app.user_id',$1,true),set_config('app.tenant_id',$2,true)")
        .bind(&user)
        .bind(&tenant)
        .execute(&mut *tx)
        .await?;
    let mut ctx = TenantScope {
        tx,
        tenant,
        user,
        role: "service".into(),
    };
    let secret = match secrets::credential(app, &mut ctx, &company, Some(&reference), "API").await {
        Ok(Some(secret)) => secret,
        Ok(None) | Err(Problem::LifecycleConflict(_) | Problem::NotReadyDetail(_)) => {
            return Err(Problem::WebhookUnauthorized);
        }
        Err(e) => return Err(e),
    };
    if !aicos_integrations::events::verify(
        bytes,
        signature,
        timestamp,
        secret.as_bytes(),
        chrono::Utc::now().timestamp() as f64,
        300.0,
    ) {
        return Err(Problem::WebhookUnauthorized);
    }
    drop(secret);
    let body: Value = serde_json::from_str(&String::from_utf8_lossy(bytes))
        .map_err(|_| Problem::InvalidDetail("The body is not JSON."))?;
    const INVALID: &str = "The signal does not match SignalWebhookBody.";
    let obj = body.as_object().ok_or_else(|| {
        Problem::InvalidInput(
            INVALID,
            json!([issue(
                "",
                &format!(
                    "Invalid input: expected object, received {}",
                    type_name(Some(&body))
                )
            )]),
        )
    })?;
    let data = validation::parse(obj, true).map_err(|e| match e {
        Problem::InvalidInput(_, Value::Array(mut issues)) => {
            for issue in &mut issues {
                if issue["path"] == "(body)" {
                    issue["path"] = json!("");
                }
            }
            Problem::InvalidInput(INVALID, Value::Array(issues))
        }
        other => other,
    })?;
    let key = source.to_string();
    let delivery = Origin::Webhook {
        source: &key,
        timestamp: timestamp
            .parse()
            .map_err(|_| Problem::WebhookUnauthorized)?,
    };
    let out = record(&mut ctx, id, &company, &data, delivery).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::ACCEPTED,Entity(json!({"status":out["status"],"signalId":out["signal"]["id"],"taskId":out["signal"]["taskId"]}))).into_response())
}
