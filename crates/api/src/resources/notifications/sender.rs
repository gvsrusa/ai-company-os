//! Deliver planned notifications with tenant-scoped leases, per-attempt eligibility and Web Push encryption.
use super::super::{member_scope, service_scope};
use super::*;
use aicos_outbound::{Failure, Request as Outbound, policy::Policy};

const MAX_AGE: i64 = 60 * 60 * 1000;
const MAX_ATTEMPTS: i32 = 5;
struct Claim {
    tenant: String,
    delivery: String,
    token: String,
}
struct Delivery {
    subscription: String,
    user: String,
    kind: String,
    episode: String,
    record: String,
    created: i64,
    attempts: i32,
}
struct Outcome {
    status: &'static str,
    reason: Option<String>,
    code: Option<i32>,
    retry: Option<DateTime<Utc>>,
}
impl Outcome {
    fn skipped(reason: &'static str) -> Self {
        Self {
            status: "skipped",
            reason: Some(reason.into()),
            code: None,
            retry: None,
        }
    }
    fn failed(reason: String, code: Option<i32>) -> Self {
        Self {
            status: "failed",
            reason: Some(reason),
            code,
            retry: None,
        }
    }
}

fn retry_at(attempts: i32, created: i64, now: i64, header: Option<&str>) -> Option<DateTime<Utc>> {
    if attempts >= MAX_ATTEMPTS {
        return None;
    }
    let delay = header
        .and_then(|v| {
            let v = v.trim();
            if (1..=9).contains(&v.len()) && v.bytes().all(|b| b.is_ascii_digit()) {
                return v.parse::<i64>().ok().map(|n| n * 1000);
            }
            if !v.bytes().any(|b| b.is_ascii_alphabetic()) {
                return None;
            }
            DateTime::parse_from_rfc2822(v)
                .or_else(|_| DateTime::parse_from_rfc3339(v))
                .ok()
                .map(|d| (d.timestamp_millis() - now).max(0))
        })
        .unwrap_or_else(|| (30_000_i64 << (attempts - 1).clamp(0, 5)).min(900_000));
    let at = now + delay.max(1000);
    (at <= created + MAX_AGE)
        .then(|| DateTime::from_timestamp_millis(at))
        .flatten()
}

async fn send(app: &App, device: &PgRow, d: &Delivery, payload: Value) -> Result<Outcome, Problem> {
    let Some(vapid) = app.push_vapid.as_deref() else {
        return Ok(Outcome::skipped("push is not configured"));
    };
    let endpoint: &str = device.try_get("endpoint")?;
    let authorization = vapid
        .authorization(endpoint, Utc::now().timestamp_millis())
        .map_err(|_| Problem::Internal)?;
    let bytes = aicos_push::encrypt(
        aicos_js_json::stringify::ordinary(&payload).as_bytes(),
        device.try_get("p256dh")?,
        device.try_get("auth")?,
        None,
        None,
    )
    .map_err(|_| Problem::Internal)?;
    let reply = app
        .outbound
        .send(Outbound {
            url: endpoint.into(),
            method: "POST".into(),
            headers: vec![
                ("authorization".into(), authorization),
                ("content-encoding".into(), "aes128gcm".into()),
                ("content-type".into(), "application/octet-stream".into()),
                ("ttl".into(), "14400".into()),
                ("urgency".into(), "normal".into()),
                ("user-agent".into(), "aicos-push".into()),
            ],
            body: Some(bytes),
            policy: Policy {
                allow_loopback: app.loopback_integrations,
                allow_private: false,
            },
            timeout_ms: 10_000,
            max_bytes: 4096,
            truncate: true,
            resolved: None,
        })
        .await;
    let reply = match reply {
        Ok(reply) => reply,
        Err(error) => {
            let msg = match error {
                Failure::Refused(s) | Failure::Unavailable(s) => s,
                Failure::TooLarge(n) => format!("response exceeded {n} bytes"),
            };
            return Ok(Outcome::failed(
                String::from_utf16_lossy(&msg.encode_utf16().take(300).collect::<Vec<_>>()),
                None,
            ));
        }
    };
    let code = Some(i32::from(reply.status));
    let (status, reason, retry) = match reply.status {
        200..300 => ("sent", None, None),
        404 | 410 => ("gone", None, None),
        429 | 503 => {
            let attempts = d.attempts + 1;
            match retry_at(
                attempts,
                d.created,
                Utc::now().timestamp_millis(),
                reply.headers.get("retry-after").map(String::as_str),
            ) {
                Some(at) => (
                    "retried",
                    Some(format!("HTTP {}; retrying", reply.status)),
                    Some(at),
                ),
                None => {
                    let reason = if attempts >= MAX_ATTEMPTS {
                        format!("HTTP {} after {attempts} attempts", reply.status)
                    } else {
                        format!("HTTP {}; no retry before it expires", reply.status)
                    };
                    return Ok(Outcome::failed(reason, code));
                }
            }
        }
        status => return Ok(Outcome::failed(format!("HTTP {status}"), code)),
    };
    Ok(Outcome {
        status,
        reason,
        code,
        retry,
    })
}

impl Claim {
    async fn scope(&self, app: &App) -> Result<TenantScope, Problem> {
        service_scope(app.db.begin().await?, self.tenant.clone()).await
    }

    async fn process(&self, app: &App) -> Result<Option<&'static str>, Problem> {
        let mut ctx = self.scope(app).await?;
        let row=sqlx::query("SELECT d.subscription_id::text,s.user_id::text,d.kind,d.episode,d.record_id::text,d.created_at,d.attempts,
                push_kind_enabled(d.kind,s.kinds,s.tenant_id,s.id) AS enabled,coalesce(s.paused_until>now(),false) AS paused FROM push_deliveries d JOIN push_subscriptions s ON s.id=d.subscription_id
                WHERE d.id=$1::text::uuid AND d.claim_token=$2::text::uuid AND d.status='pending'")
            .bind(&self.delivery).bind(&self.token).fetch_optional(&mut *ctx.tx).await?;
        ctx.tx.commit().await?;
        let Some(row) = row else { return Ok(None) };
        let d = Delivery {
            subscription: row.try_get("subscription_id")?,
            user: row.try_get("user_id")?,
            kind: row.try_get("kind")?,
            episode: row.try_get("episode")?,
            record: row.try_get("record_id")?,
            created: row
                .try_get::<DateTime<Utc>, _>("created_at")?
                .timestamp_millis(),
            attempts: row.try_get("attempts")?,
        };
        let outcome = if !row.try_get::<bool, _>("enabled")? {
            Outcome::skipped("kind turned off")
        } else if Utc::now().timestamp_millis() - d.created > MAX_AGE {
            Outcome::skipped("expired before sending")
        } else if row.try_get("paused")? {
            Outcome::skipped("device paused")
        } else {
            match eligibility::eligible(
                app,
                &self.tenant,
                &d.user,
                &d.kind,
                &d.episode,
                &d.record,
                &d.subscription,
                &self.delivery,
            )
            .await?
            {
                Err(reason) => Outcome::skipped(reason),
                Ok(payload) => {
                    let Some(outcome) = self.send_if_live(app, &d, payload).await? else {
                        return Ok(None);
                    };
                    outcome
                }
            }
        };
        self.finish(app, &d, outcome).await
    }

    async fn send_if_live(
        &self,
        app: &App,
        d: &Delivery,
        payload: Value,
    ) -> Result<Option<Outcome>, Problem> {
        let mut ctx = self.scope(app).await?;
        // Recheck that the same worker still owns the delivery. Extend the lease past the bounded
        // network request so that a slow preceding item in this batch cannot cause a duplicate send.
        let device=sqlx::query("UPDATE push_deliveries d SET claimed_until=clock_timestamp()+interval '60 seconds'
            FROM push_subscriptions s WHERE d.subscription_id=s.id AND d.id=$1::text::uuid AND d.claim_token=$2::text::uuid
            AND d.status='pending' AND s.user_id=$3::text::uuid
            RETURNING s.endpoint,s.p256dh,s.auth,push_kind_enabled(d.kind,s.kinds,s.tenant_id,s.id) AS enabled,coalesce(s.paused_until>clock_timestamp(),false) AS paused")
            .bind(&self.delivery).bind(&self.token).bind(&d.user).fetch_optional(&mut *ctx.tx).await?;
        ctx.tx.commit().await?;
        let Some(device) = device else {
            return Ok(None);
        };
        if !device.try_get::<bool, _>("enabled")? {
            return Ok(Some(Outcome::skipped("kind turned off")));
        }
        if device.try_get("paused")? {
            return Ok(Some(Outcome::skipped("device paused")));
        }
        if d.kind == "review_answer" {
            let mut member =
                match member_scope(app, d.user.clone(), self.tenant.clone(), "tenant.read").await {
                    Ok(scope) => scope,
                    Err(Problem::Missing | Problem::Forbidden) => {
                        return Ok(Some(Outcome::skipped("not an active member")));
                    }
                    Err(e) => return Err(e),
                };
            let seen:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM task_review_answer_reads WHERE question_id=$1::text::uuid AND user_id=$2::text::uuid AND tenant_id=$3::text::uuid)")
                .bind(&d.record).bind(&d.user).bind(&self.tenant).fetch_one(&mut *member.tx).await?;
            member.tx.commit().await?;
            if seen {
                return Ok(Some(Outcome::skipped("already seen")));
            }
        }
        Ok(Some(send(app, &device, d, payload).await?))
    }

    async fn finish(
        &self,
        app: &App,
        d: &Delivery,
        outcome: Outcome,
    ) -> Result<Option<&'static str>, Problem> {
        let mut ctx = self.scope(app).await?;
        let affected = if outcome.status == "gone" {
            sqlx::query("DELETE FROM push_subscriptions s USING push_deliveries d
                WHERE s.id=d.subscription_id AND d.id=$1::text::uuid AND d.claim_token=$2::text::uuid")
                .bind(&self.delivery).bind(&self.token).execute(&mut *ctx.tx).await?.rows_affected()
        } else {
            sqlx::query("UPDATE push_deliveries SET status=CASE WHEN $3='retried' THEN 'pending' ELSE $3 END,reason=$4,response_status=$5,
                attempts=$6,last_attempt_at=CASE WHEN $3='skipped' THEN last_attempt_at ELSE clock_timestamp() END,
                not_before=coalesce($7,not_before),finished_at=CASE WHEN $3='retried' THEN NULL ELSE clock_timestamp() END,
                claim_token=NULL,claimed_until=NULL WHERE id=$1::text::uuid AND claim_token=$2::text::uuid")
                .bind(&self.delivery).bind(&self.token).bind(outcome.status).bind(outcome.reason).bind(outcome.code)
                .bind(d.attempts+i32::from(outcome.status!="skipped")).bind(outcome.retry).execute(&mut *ctx.tx).await?.rows_affected()
        };
        ctx.tx.commit().await?;
        Ok((affected > 0).then_some(outcome.status))
    }
}

/// ADR-0247: one owner-triggered test of a browser, never retried: the push service's answer
/// as an allowlisted outcome and its HTTP status.
pub(super) async fn device_test(
    app: &App,
    device: &PgRow,
    payload: Value,
) -> Result<(&'static str, Option<i32>), Problem> {
    let d = Delivery {
        subscription: String::new(),
        user: String::new(),
        kind: String::new(),
        episode: String::new(),
        record: String::new(),
        created: Utc::now().timestamp_millis(),
        attempts: MAX_ATTEMPTS,
    };
    let o = send(app, device, &d, payload).await?;
    let outcome = match (o.status, o.code) {
        ("sent", _) => "accepted",
        ("skipped", _) => "not_configured",
        ("failed", None) => "network_uncertain",
        ("failed", Some(429 | 503)) => "rate_limited",
        _ => "rejected",
    };
    Ok((outcome, o.code.filter(|c| (100..=599).contains(c))))
}

pub(crate) async fn run(app: &App) -> Result<Value, Problem> {
    let mut counts = json!({"claimed":0,"sent":0,"skipped":0,"failed":0,"gone":0,"retried":0});
    if !aicos_authz::can("service", "events.relay") {
        return Ok(counts);
    }
    let rows=sqlx::query("SELECT tenant_id::text,delivery_id::text,claim_token::text FROM auth.claim_push_deliveries(50,60)").fetch_all(&app.db).await?;
    counts["claimed"] = json!(rows.len());
    for row in rows {
        let claim = Claim {
            tenant: row.try_get("tenant_id")?,
            delivery: row.try_get("delivery_id")?,
            token: row.try_get("claim_token")?,
        };
        match claim.process(app).await {
            Ok(Some(status)) => {
                counts[status] = json!(counts[status].as_u64().ok_or(Problem::Internal)? + 1)
            }
            Ok(None) => {}
            Err(e) => eprintln!(
                "push delivery {} remains leased: {}",
                claim.delivery,
                e.description().1
            ),
        }
    }
    Ok(counts)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn retry_dates_obey_attempt_and_age_limits() {
        let now = DateTime::parse_from_rfc3339("2026-11-28T12:00:00Z")
            .unwrap()
            .timestamp_millis();
        let at = |attempts, created, header| {
            retry_at(attempts, created, now, header).map(|t| t.timestamp_millis() - now)
        };
        assert_eq!(
            at(1, now, Some("Sat, 28 Nov 2026 12:02:00 GMT")),
            Some(120_000)
        );
        assert_eq!(at(1, now, Some("0")), Some(1_000));
        assert_eq!(at(2, now, Some("1.5")), Some(60_000));
        assert_eq!(at(4, now, None), Some(240_000));
        assert_eq!(at(5, now, None), None);
        assert_eq!(at(1, now - 3_540_000, Some("120")), None);
    }
}
