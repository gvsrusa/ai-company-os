//! Tenant-scoped delivery of the transactional outbox.
mod push;
mod signing;
use aicos_outbound::{Failure, Request, Transport, policy::Policy};
use anyhow::{Context, Result, ensure};
use chrono::{DateTime, Duration as Delta, SecondsFormat, Utc};
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::{PgPool, Postgres, Row, Transaction, postgres::PgPoolOptions};
use std::{
    env,
    time::{Duration, Instant},
};
use tokio::sync::watch;
use uuid::Uuid;

type Tx = Transaction<'static, Postgres>;
const BATCH: i32 = 50;
const LEASE_SECONDS: i32 = 120;
const MAX_ATTEMPTS: i32 = 8;

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pass {
    pub claimed: usize,
    pub delivered: usize,
    pub failed: usize,
    pub dead_lettered: usize,
    pub published: usize,
    pub pushes_planned: u64,
}

pub struct Relay {
    db: PgPool,
    secrets: Option<aicos_vault::Keyring>,
    can_use_loopback: bool,
    http: Transport,
    heartbeat: Option<Instant>,
    retry_base_ms: i64,
}

struct Webhook<'a> {
    id: &'a str,
    kind: &'a str,
    url: String,
    body: &'a [u8],
    attempt: i32,
    round: i32,
}

struct Attempt {
    status: Option<i32>,
    error: Option<String>,
    elapsed_ms: i32,
}
impl Attempt {
    fn unavailable(reason: String) -> Self {
        Self {
            status: None,
            error: Some(reason),
            elapsed_ms: 0,
        }
    }
}

impl Relay {
    pub async fn from_env() -> Result<Self> {
        let url = env::var("RELAY_DATABASE_URL").context("RELAY_DATABASE_URL is required")?;
        let options = aicos_postgres::connect_options(&url)?;
        ensure!(
            options.get_username() == "app_runtime",
            "RELAY_DATABASE_URL must use app_runtime"
        );
        let db = PgPoolOptions::new()
            .max_connections(5)
            .connect_with(options)
            .await?;
        let local = matches!(env::var("NODE_ENV").as_deref(), Ok("development" | "test"));
        let can_use_loopback = match env::var("ALLOW_LOOPBACK_INTEGRATION_TARGETS").as_deref() {
            Ok("true") => true,
            Ok("false") => false,
            Err(env::VarError::NotPresent) => local,
            _ => anyhow::bail!("ALLOW_LOOPBACK_INTEGRATION_TARGETS must be true or false"),
        };
        let spec = env::var("SECRET_STORE_MASTER_KEY_REF").unwrap_or_default();
        let secrets = if spec.trim().is_empty() {
            None
        } else {
            Some(aicos_vault::Keyring::parse(&spec, local, |key| {
                env::var(key).ok()
            })?)
        };
        let http = Transport::with_trust(&aicos_outbound::tls::Trust::standalone()?)?;
        let retry_base_ms = if env::var("NODE_ENV").as_deref() == Ok("test") {
            env::var("AICOS_RELAY_TEST_RETRY_BASE_MS")
                .ok()
                .map(|value| value.parse::<i64>())
                .transpose()?
                .unwrap_or(5_000)
        } else {
            5_000
        };
        ensure!(
            (0..=5_000).contains(&retry_base_ms),
            "invalid relay retry interval"
        );
        Ok(Self {
            db,
            secrets,
            can_use_loopback,
            http,
            heartbeat: None,
            retry_base_ms,
        })
    }

    pub async fn run_once(&mut self) -> Result<Pass> {
        ensure!(
            aicos_authz::can("service", "events.relay"),
            "events.relay is not granted"
        );
        let claims = sqlx::query_as::<_, (String, String, Vec<String>)>(
            "SELECT tenant_id::text,claim_token::text,event_ids::text[]
             FROM auth.claim_outbox_events($1,$2)",
        )
        .bind(BATCH)
        .bind(LEASE_SECONDS)
        .fetch_all(&self.db)
        .await?;
        let mut pass = Pass::default();
        for (tenant, claim, events) in claims {
            pass.claimed += events.len();
            for event in events {
                match push::plan(&self.db, &tenant, &claim, &event).await {
                    Ok(rows) => pass.pushes_planned += rows,
                    Err(_) => eprintln!("Failed to plan browser pushes for event {event}"),
                }
                match self.deliver(&tenant, &claim, &event).await {
                    Ok(result) => {
                        pass.delivered += result.delivered;
                        pass.failed += result.failed;
                        pass.dead_lettered += result.dead_lettered;
                        pass.published += result.published;
                    }
                    // The claim expires, leaving the event eligible for another pass.
                    Err(_) => eprintln!("Failed to process outbox event {event}"),
                }
            }
        }
        if self
            .heartbeat
            .is_none_or(|last| last.elapsed() >= Duration::from_secs(15))
        {
            if sqlx::query("SELECT auth.record_heartbeat('outbox_relay')")
                .execute(&self.db)
                .await
                .is_ok()
            {
                self.heartbeat = Some(Instant::now());
            } else {
                eprintln!("Failed to record the outbox relay heartbeat.");
            }
        }
        Ok(pass)
    }

    async fn deliver(&self, tenant: &str, claim: &str, id: &str) -> Result<Pass> {
        let mut pass = Pass::default();
        let (mut tx, user) = service_tx(&self.db, tenant).await?;
        let event = sqlx::query(
            "SELECT company_id::text,event_type,aggregate_type,aggregate_id::text,
                    aggregate_version,created_at,payload
               FROM outbox_events WHERE id=$1::text::uuid AND claim_token=$2::text::uuid
                AND published_at IS NULL FOR UPDATE",
        )
        .bind(id)
        .bind(claim)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(event) = event else {
            return Ok(pass);
        };
        let company: Option<String> = event.try_get("company_id")?;
        let kind: &str = event.try_get("event_type")?;
        let timestamp: DateTime<Utc> = event.try_get("created_at")?;
        let body = serde_json::to_vec(&json!({
            "id": id,
            "type": kind,
            "tenantId": tenant,
            "companyId": company,
            "occurredAt": timestamp.to_rfc3339_opts(SecondsFormat::Millis, true),
            "aggregate": {
                "type": event.try_get::<&str,_>("aggregate_type")?,
                "id": event.try_get::<&str,_>("aggregate_id")?,
                "version": event.try_get::<i32,_>("aggregate_version")?,
            },
            "data": event.try_get::<Value,_>("payload")?,
        }))?;
        let mut next = None;
        if let Some(company) = company.as_deref() {
            let due = Utc::now();
            let subscriptions = sqlx::query_as::<_, (String, String, String, i32)>(
                "SELECT s.id::text,s.target_url,s.secret_ref,COALESCE((
                    SELECT max(round) FROM event_redeliveries WHERE event_id=$4::text::uuid
                    AND subscription_id=s.id),1)
                   FROM event_subscriptions s WHERE s.company_id=$1::text::uuid AND s.status='active'
                    AND s.created_at<=$2 AND $3=ANY(s.event_types) ORDER BY s.created_at",
            ).bind(company).bind(timestamp).bind(kind).bind(id).fetch_all(&mut *tx).await?;
            for (subscription, url, reference, round) in subscriptions {
                let attempts = sqlx::query_as::<_, (String, DateTime<Utc>)>(
                    "SELECT outcome,attempted_at FROM event_deliveries
                      WHERE event_id=$1::text::uuid AND subscription_id=$2::text::uuid AND round=$3
                      ORDER BY attempt",
                )
                .bind(id)
                .bind(&subscription)
                .bind(round)
                .fetch_all(&mut *tx)
                .await?;
                if attempts.iter().any(|(outcome, _)| outcome != "failed") {
                    continue;
                }
                let count = i32::try_from(attempts.len())?;
                if let Some((_, at)) = attempts.last() {
                    let retry = *at + backoff(self.retry_base_ms, count);
                    if retry > due {
                        earliest(&mut next, retry);
                        continue;
                    }
                }
                let attempt = count + 1;
                let result = match self
                    .signing_key(&mut tx, tenant, company, &reference)
                    .await?
                {
                    Ok(key) => {
                        self.post(
                            Webhook {
                                id,
                                kind,
                                url,
                                body: &body,
                                attempt,
                                round,
                            },
                            &key,
                        )
                        .await
                    }
                    Err(reason) => Attempt::unavailable(reason),
                };
                let outcome = if result.error.is_none() {
                    "delivered"
                } else if attempt < MAX_ATTEMPTS {
                    "failed"
                } else {
                    "dead_lettered"
                };
                sqlx::query(
                    "INSERT INTO event_deliveries (tenant_id,company_id,subscription_id,event_id,event_type,
                        round,attempt,outcome,response_status,error,duration_ms)
                     VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,
                             $6,$7,$8,$9,$10,$11)",
                ).bind(tenant).bind(company).bind(&subscription).bind(id).bind(kind)
                    .bind(round).bind(attempt).bind(outcome).bind(result.status)
                    .bind(&result.error).bind(result.elapsed_ms).execute(&mut *tx).await?;
                match outcome {
                    "delivered" => pass.delivered += 1,
                    "failed" => {
                        pass.failed += 1;
                        earliest(&mut next, Utc::now() + backoff(self.retry_base_ms, attempt));
                    }
                    _ => {
                        sqlx::query(
                            "INSERT INTO audit_events (tenant_id,actor_type,actor_id,action,resource_type,
                                resource_id,correlation_id,event_metadata)
                             VALUES ($1::text::uuid,'service',$2::text::uuid,'event_delivery.dead_lettered',
                                 'event_subscription',$3::text::uuid,$4::text::uuid,$5)",
                        ).bind(tenant).bind(&user).bind(&subscription).bind(Uuid::new_v4().to_string())
                            .bind(json!({"eventId":id,"eventType":kind,"round":round,
                                        "attempts":attempt,"lastError":result.error}))
                            .execute(&mut *tx).await?;
                        pass.dead_lettered += 1;
                    }
                }
            }
        }
        sqlx::query(
            "UPDATE outbox_events SET claim_token=NULL,claimed_until=NULL,
                 published_at=CASE WHEN $2::timestamptz IS NULL THEN now() END,
                 next_attempt_at=COALESCE($2,next_attempt_at)
             WHERE id=$1::text::uuid",
        )
        .bind(id)
        .bind(next)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        if next.is_none() {
            pass.published = 1;
        }
        Ok(pass)
    }

    async fn post(&self, webhook: Webhook<'_>, key: &str) -> Attempt {
        let started = Instant::now();
        let timestamp = Utc::now().timestamp();
        let request = Request {
            url: webhook.url,
            method: "POST".to_owned(),
            headers: vec![
                ("content-type".into(), "application/json".into()),
                ("user-agent".into(), "aicos-event-relay".into()),
                ("x-aicos-event-id".into(), webhook.id.into()),
                ("x-aicos-event-type".into(), webhook.kind.into()),
                ("x-aicos-timestamp".into(), timestamp.to_string()),
                (
                    "x-aicos-signature".into(),
                    aicos_integrations::events::sign(
                        webhook.body,
                        timestamp as f64,
                        key.as_bytes(),
                    ),
                ),
                (
                    "x-aicos-delivery-attempt".into(),
                    webhook.attempt.to_string(),
                ),
                ("x-aicos-delivery-round".into(), webhook.round.to_string()),
            ],
            body: Some(webhook.body.to_vec()),
            policy: Policy {
                allow_loopback: self.can_use_loopback,
                allow_private: false,
            },
            timeout_ms: 10_000,
            max_bytes: 4096,
            truncate: true,
            resolved: None,
        };
        let (status, error) = match self.http.send(request).await {
            Ok(response) => (
                Some(i32::from(response.status)),
                (!(200..300).contains(&response.status))
                    .then(|| format!("HTTP {}", response.status)),
            ),
            Err(Failure::Refused(reason) | Failure::Unavailable(reason)) => (None, Some(reason)),
            Err(Failure::TooLarge(_)) => (None, Some("response was too large".into())),
        };
        Attempt {
            status,
            error,
            elapsed_ms: i32::try_from(started.elapsed().as_millis()).unwrap_or(i32::MAX),
        }
    }
}

async fn service_tx(db: &PgPool, tenant: &str) -> Result<(Tx, String)> {
    let mut tx = db.begin().await?;
    let user: String = sqlx::query_scalar("SELECT auth.service_principal($1::text::uuid)::text")
        .bind(tenant)
        .fetch_one(&mut *tx)
        .await?;
    sqlx::query("SELECT set_config('app.user_id',$1,true),set_config('app.tenant_id',$2,true)")
        .bind(&user)
        .bind(tenant)
        .execute(&mut *tx)
        .await?;
    Ok((tx, user))
}

fn backoff(base_ms: i64, attempts: i32) -> Delta {
    Delta::milliseconds((base_ms << (attempts - 1).clamp(0, 10)).min(3_600_000))
}

fn earliest(next: &mut Option<DateTime<Utc>>, retry: DateTime<Utc>) {
    *next = Some(next.map_or(retry, |before| before.min(retry)));
}

pub async fn run(mut shutdown: watch::Receiver<bool>) -> Result<()> {
    let millis = env::var("RELAY_INTERVAL_MS")
        .unwrap_or_else(|_| "2000".into())
        .parse()?;
    ensure!(
        (100..=60_000).contains(&millis),
        "invalid RELAY_INTERVAL_MS"
    );
    let mut relay = Relay::from_env().await?;
    while !*shutdown.borrow() {
        match relay.run_once().await {
            Ok(pass) if pass.claimed >= BATCH as usize => continue,
            Ok(_) => {}
            Err(_) => eprintln!("The outbox relay could not complete a pass."),
        }
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(millis)) => {}
            result = shutdown.changed() => { if result.is_err() { break; } }
        }
    }
    Ok(())
}
