//! ADR-0200: exports the trusted trace span outbox (`trace_spans`, written by the database in the
//! same transaction as each decision) to an OpenTelemetry collector over OTLP/HTTP (JSON
//! encoding). Spans are claimed with row locks, sent, and marked exported in the same
//! transaction; a collector outage leaves them pending (the export gap shown on /metrics) and the
//! loop backs off and retries. Span and trace ids are the stored ones, so a retry after an
//! ambiguous failure repeats the same ids and never invents new spans.
use anyhow::{Context, Result};
use serde_json::{Value, json};
use sqlx::{PgPool, Row};
use std::{
    sync::atomic::{AtomicU64, Ordering},
    time::Duration,
};
use tokio::sync::watch;

/// Spans accepted by the collector since this process started.
pub(crate) static EXPORTED: AtomicU64 = AtomicU64::new(0);
/// Export requests the collector refused or that did not reach it.
pub(crate) static FAILED_REQUESTS: AtomicU64 = AtomicU64::new(0);

const BATCH: i32 = 200;

/// `traceparent` version 00 with a non-zero trace and parent id (W3C Trace Context).
pub(crate) fn valid_traceparent(v: &str) -> bool {
    let b = v.as_bytes();
    let hex = |s: &[u8]| s.iter().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'));
    b.len() == 55
        && &b[0..3] == b"00-"
        && b[35] == b'-'
        && b[52] == b'-'
        && hex(&b[3..35])
        && hex(&b[36..52])
        && hex(&b[53..55])
        && b[3..35].iter().any(|c| *c != b'0')
        && b[36..52].iter().any(|c| *c != b'0')
}

#[derive(Clone, Debug)]
pub(crate) struct Config {
    pub endpoint: String,
    pub headers: Vec<(String, String)>,
    pub poll: Duration,
    pub backoff: Duration,
    pub backoff_max: Duration,
}

fn millis(key: &str, default: u64, min: u64, max: u64) -> Result<Duration> {
    let ms = match std::env::var(key) {
        Ok(raw) => raw
            .parse::<u64>()
            .with_context(|| format!("{key} must be an integer"))?,
        Err(std::env::VarError::NotPresent) => default,
        Err(e) => return Err(e.into()),
    };
    anyhow::ensure!(
        (min..=max).contains(&ms),
        "{key} must be between {min} and {max}"
    );
    Ok(Duration::from_millis(ms))
}

/// The OTLP/HTTP traces URL: `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` as given, else
/// `OTEL_EXPORTER_OTLP_ENDPOINT` + `/v1/traces` (the OpenTelemetry exporter conventions).
fn endpoint(traces: Option<&str>, base: Option<&str>) -> Option<String> {
    let pick = |s: Option<&str>| {
        s.map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    };
    pick(traces).or_else(|| pick(base).map(|b| format!("{}/v1/traces", b.trim_end_matches('/'))))
}

fn headers(raw: &str) -> Result<Vec<(String, String)>> {
    raw.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|pair| {
            let (k, v) = pair
                .split_once('=')
                .context("OTEL_EXPORTER_OTLP_HEADERS entries must be key=value")?;
            let (k, v) = (k.trim(), v.trim());
            anyhow::ensure!(
                reqwest::header::HeaderName::from_bytes(k.as_bytes()).is_ok()
                    && reqwest::header::HeaderValue::from_str(v).is_ok(),
                "OTEL_EXPORTER_OTLP_HEADERS has an invalid header"
            );
            Ok((k.to_owned(), v.to_owned()))
        })
        .collect()
}

impl Config {
    /// None when no collector is configured or `TRACE_EXPORT_SCHEDULER=false`.
    pub(crate) fn from_env() -> Result<Option<Self>> {
        match std::env::var("TRACE_EXPORT_SCHEDULER").as_deref() {
            Ok("false") => return Ok(None),
            Ok("true") | Err(std::env::VarError::NotPresent) => {}
            _ => anyhow::bail!("TRACE_EXPORT_SCHEDULER must be true or false"),
        }
        let Some(endpoint) = endpoint(
            std::env::var("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT")
                .ok()
                .as_deref(),
            std::env::var("OTEL_EXPORTER_OTLP_ENDPOINT").ok().as_deref(),
        ) else {
            return Ok(None);
        };
        let url = url::Url::parse(&endpoint).context("OTLP endpoint must be a URL")?;
        anyhow::ensure!(
            matches!(url.scheme(), "http" | "https") && url.host().is_some(),
            "OTLP endpoint must be an http(s) URL"
        );
        let backoff = millis("TRACE_EXPORT_BACKOFF_MS", 1_000, 50, 60_000)?;
        Ok(Some(Self {
            endpoint,
            headers: headers(&std::env::var("OTEL_EXPORTER_OTLP_HEADERS").unwrap_or_default())?,
            poll: millis("TRACE_EXPORT_POLL_MS", 5_000, 100, 600_000)?,
            backoff,
            backoff_max: millis("TRACE_EXPORT_BACKOFF_MAX_MS", 60_000, 50, 3_600_000)?.max(backoff),
        }))
    }
}

/// Seconds an unexported span may wait before /metrics raises the export-gap alert.
pub(crate) fn gap_alert_seconds() -> f64 {
    std::env::var("TRACE_EXPORT_GAP_ALERT_SECONDS")
        .ok()
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|s| s.is_finite() && *s >= 0.0)
        .unwrap_or(300.0)
}

pub(crate) struct Span {
    pub tenant: String,
    pub id: i64,
    pub company: String,
    pub run: Option<String>,
    pub effect: String,
    pub trace: String,
    pub span: String,
    pub parent: Option<String>,
    pub name: String,
    pub observer: String,
    pub status: String,
    pub start_us: i64,
    pub end_us: i64,
    pub attributes: Value,
    pub links: Value,
}

fn attribute(key: &str, value: &Value) -> Option<Value> {
    let v = match value {
        Value::String(s) => json!({"stringValue": s}),
        Value::Bool(b) => json!({"boolValue": b}),
        Value::Number(n) if n.is_i64() || n.is_u64() => json!({"intValue": n.to_string()}),
        Value::Number(n) => json!({"doubleValue": n.as_f64()?}),
        _ => return None,
    };
    Some(json!({"key": key, "value": v}))
}

fn string(key: &str, value: &str) -> Value {
    json!({"key": key, "value": {"stringValue": value}})
}

fn nanos(us: i64) -> String {
    (i128::from(us) * 1000).max(0).to_string()
}

/// One OTLP `ExportTraceServiceRequest` (JSON encoding: hex ids, string nanos). Only stored,
/// allowlisted fields leave: the database refuses free text in span attributes.
pub(crate) fn otlp_body(spans: &[Span]) -> Value {
    let spans: Vec<Value> = spans
        .iter()
        .map(|s| {
            let mut attributes = vec![
                string("aicos.observer", &s.observer),
                string("aicos.effect_id", &s.effect),
                string("aicos.tenant_id", &s.tenant),
                string("aicos.company_id", &s.company),
            ];
            if let Some(run) = &s.run {
                attributes.push(string("aicos.run_id", run));
            }
            if let Some(map) = s.attributes.as_object() {
                attributes.extend(map.iter().filter_map(|(k, v)| attribute(k, v)));
            }
            let links: Vec<Value> = s
                .links
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|l| {
                            Some(json!({
                                "traceId": l.get("traceId")?.as_str()?,
                                "spanId": l.get("spanId")?.as_str()?,
                                "attributes": [string("aicos.link.source", l.get("source")?.as_str()?)],
                            }))
                        })
                        .collect()
                })
                .unwrap_or_default();
            let mut span = json!({
                "traceId": s.trace,
                "spanId": s.span,
                "name": s.name,
                "kind": 1,
                "startTimeUnixNano": nanos(s.start_us),
                "endTimeUnixNano": nanos(s.end_us),
                "attributes": attributes,
                "links": links,
                "status": {"code": match s.status.as_str() { "ok" => 1, "error" => 2, _ => 0 }},
            });
            if let Some(parent) = &s.parent {
                span["parentSpanId"] = json!(parent);
            }
            span
        })
        .collect();
    json!({"resourceSpans": [{
        "resource": {"attributes": [string("service.name", "aicos")]},
        "scopeSpans": [{"scope": {"name": "aicos.trace_outbox", "version": "1"}, "spans": spans}],
    }]})
}

/// Why an export attempt failed, as a bounded code (no collector text is stored).
fn failure_code(error: &reqwest::Error) -> &'static str {
    if error.is_timeout() {
        "timeout"
    } else if error.is_connect() {
        "connect"
    } else {
        "request"
    }
}

pub(crate) enum Outcome {
    Idle,
    Exported(usize),
    Failed(String),
}

fn json_text(r: &sqlx::postgres::PgRow, column: &str) -> Result<Value, sqlx::Error> {
    serde_json::from_str(r.try_get::<&str, _>(column)?).map_err(|e| sqlx::Error::Decode(e.into()))
}

/// One batch: claim, send, settle, commit.
pub(crate) async fn pass(db: &PgPool, client: &reqwest::Client, cfg: &Config) -> Result<Outcome> {
    let mut tx = db.begin().await?;
    let rows = sqlx::query(
        "SELECT tenant_id::text AS tenant_id,id,company_id::text AS company_id,run_id::text AS run_id,
                effect_id,trace_id,span_id,parent_span_id,name,observer,status,start_us,end_us,
                attributes::text AS attributes,links::text AS links FROM auth.trace_export_claim($1)",
    )
    .bind(BATCH)
    .fetch_all(&mut *tx)
    .await?;
    if rows.is_empty() {
        tx.commit().await?;
        return Ok(Outcome::Idle);
    }
    let spans = rows
        .iter()
        .map(|r| {
            Ok(Span {
                tenant: r.try_get("tenant_id")?,
                id: r.try_get("id")?,
                company: r.try_get("company_id")?,
                run: r.try_get("run_id")?,
                effect: r.try_get("effect_id")?,
                trace: r.try_get("trace_id")?,
                span: r.try_get("span_id")?,
                parent: r.try_get("parent_span_id")?,
                name: r.try_get("name")?,
                observer: r.try_get("observer")?,
                status: r.try_get("status")?,
                start_us: r.try_get("start_us")?,
                end_us: r.try_get("end_us")?,
                attributes: json_text(r, "attributes")?,
                links: json_text(r, "links")?,
            })
        })
        .collect::<Result<Vec<_>, sqlx::Error>>()?;
    let mut request = client
        .post(&cfg.endpoint)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(otlp_body(&spans).to_string());
    for (k, v) in &cfg.headers {
        request = request.header(k, v);
    }
    let error = match request.send().await {
        Ok(res) if res.status().is_success() => None,
        Ok(res) => Some(format!("http_{}", res.status().as_u16())),
        Err(e) => Some(failure_code(&e).to_owned()),
    };
    let tenants: Vec<&str> = spans.iter().map(|s| s.tenant.as_str()).collect();
    let ids: Vec<i64> = spans.iter().map(|s| s.id).collect();
    sqlx::query("SELECT auth.trace_export_settle($1::text[]::uuid[],$2,$3)")
        .bind(&tenants)
        .bind(&ids)
        .bind(error.as_deref())
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(match error {
        None => {
            EXPORTED.fetch_add(spans.len() as u64, Ordering::Relaxed);
            Outcome::Exported(spans.len())
        }
        Some(code) => {
            FAILED_REQUESTS.fetch_add(1, Ordering::Relaxed);
            Outcome::Failed(code)
        }
    })
}

fn backoff(cfg: &Config, failures: u32) -> Duration {
    let factor = 1u32 << failures.saturating_sub(1).min(16);
    cfg.backoff.saturating_mul(factor).min(cfg.backoff_max)
}

/// The export loop: drains full batches, waits `poll` when idle, backs off exponentially while
/// the collector is unavailable. Stops when `stop` turns true.
pub(crate) async fn run(db: PgPool, cfg: Config, mut stop: watch::Receiver<bool>) {
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            eprintln!("trace export disabled: {e}");
            return;
        }
    };
    let mut failures = 0u32;
    while !*stop.borrow() {
        let wait = match pass(&db, &client, &cfg).await {
            Ok(Outcome::Exported(n)) => {
                failures = 0;
                if n >= BATCH as usize {
                    continue;
                }
                cfg.poll
            }
            Ok(Outcome::Idle) => {
                failures = 0;
                cfg.poll
            }
            Ok(Outcome::Failed(code)) => {
                failures = failures.saturating_add(1);
                eprintln!("trace export failed ({code}); spans stay pending");
                backoff(&cfg, failures)
            }
            Err(error) => {
                failures = failures.saturating_add(1);
                eprintln!("trace export pass failed: {error}");
                backoff(&cfg, failures)
            }
        };
        tokio::select! {
            _ = tokio::time::sleep(wait) => {}
            _ = stop.changed() => return,
        }
    }
}

/// /metrics lines for the export gap (no tenant, run or span ids).
pub(crate) fn render_metrics(
    configured: bool,
    gap: Option<(i64, i64, f64)>,
    alert_after: f64,
) -> String {
    let mut out = String::new();
    let mut gauge = |name: &str, help: &str, value: String| {
        out.push_str(&format!(
            "# HELP {name} {help}\n# TYPE {name} gauge\n{name} {value}\n"
        ));
    };
    gauge(
        "aicos_trace_export_configured",
        "1 when an OTLP collector endpoint is configured for this process.",
        u8::from(configured).to_string(),
    );
    if let Some((pending, failing, age)) = gap {
        gauge(
            "aicos_trace_export_pending_spans",
            "Spans recorded durably that the collector has not yet accepted.",
            pending.to_string(),
        );
        gauge(
            "aicos_trace_export_failing_spans",
            "Pending spans with at least one failed export attempt.",
            failing.to_string(),
        );
        gauge(
            "aicos_trace_export_oldest_pending_age_seconds",
            "Age of the oldest span not yet exported (0 when none).",
            format!("{age:.3}"),
        );
        gauge(
            "aicos_trace_export_gap_alert",
            "1 when a span has waited longer than TRACE_EXPORT_GAP_ALERT_SECONDS for export.",
            u8::from(pending > 0 && age >= alert_after).to_string(),
        );
    }
    for (name, help, value) in [
        (
            "aicos_trace_export_exported_spans_total",
            "Spans this process exported to the collector.",
            EXPORTED.load(Ordering::Relaxed),
        ),
        (
            "aicos_trace_export_failed_requests_total",
            "Export requests from this process that the collector refused or never received.",
            FAILED_REQUESTS.load(Ordering::Relaxed),
        ),
    ] {
        out.push_str(&format!(
            "# HELP {name} {help}\n# TYPE {name} counter\n{name} {value}\n"
        ));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg() -> Config {
        Config {
            endpoint: "http://127.0.0.1:1/v1/traces".into(),
            headers: vec![],
            poll: Duration::from_millis(100),
            backoff: Duration::from_millis(100),
            backoff_max: Duration::from_millis(1_000),
        }
    }

    #[test]
    fn traceparent_validation() {
        let ok = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
        assert!(valid_traceparent(ok));
        assert!(!valid_traceparent(&ok.to_uppercase()));
        assert!(!valid_traceparent(
            "00-00000000000000000000000000000000-00f067aa0ba902b7-01"
        ));
        assert!(!valid_traceparent(
            "00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01"
        ));
        assert!(!valid_traceparent(
            "01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
        ));
        assert!(!valid_traceparent(&format!("{ok}-x")));
        assert!(!valid_traceparent(""));
    }

    #[test]
    fn endpoint_conventions() {
        assert_eq!(
            endpoint(None, Some("http://c:4318/")).as_deref(),
            Some("http://c:4318/v1/traces")
        );
        assert_eq!(
            endpoint(Some("http://c/x"), Some("http://other")).as_deref(),
            Some("http://c/x")
        );
        assert_eq!(endpoint(Some(" "), None), None);
        assert_eq!(
            headers("a=1, b = two").unwrap(),
            vec![("a".into(), "1".into()), ("b".into(), "two".into())]
        );
        assert!(headers("novalue").is_err());
    }

    #[test]
    fn backoff_doubles_up_to_the_cap() {
        let c = cfg();
        let got: Vec<u128> = (1..=6).map(|n| backoff(&c, n).as_millis()).collect();
        assert_eq!(got, vec![100, 200, 400, 800, 1000, 1000]);
        assert_eq!(backoff(&c, u32::MAX).as_millis(), 1000);
    }

    #[test]
    fn otlp_json_uses_stored_ids_and_typed_attributes() {
        let body = otlp_body(&[Span {
            tenant: "t".into(),
            id: 1,
            company: "c".into(),
            run: Some("r".into()),
            effect: "run:r".into(),
            trace: "a".repeat(32),
            span: "b".repeat(16),
            parent: Some("c".repeat(16)),
            name: "agent_run".into(),
            observer: "hosted_worker".into(),
            status: "error".into(),
            start_us: 1_700_000_000_000_001,
            end_us: 1_700_000_000_000_002,
            attributes: json!({"aicos.refusal": "company_paused", "aicos.job.attempt": 2, "aicos.company.paused": true, "x": null}),
            links: json!([{"traceId": "d".repeat(32), "spanId": "e".repeat(16), "source": "caller"}]),
        }]);
        let span = &body["resourceSpans"][0]["scopeSpans"][0]["spans"][0];
        assert_eq!(span["traceId"], "a".repeat(32));
        assert_eq!(span["spanId"], "b".repeat(16));
        assert_eq!(span["parentSpanId"], "c".repeat(16));
        assert_eq!(span["startTimeUnixNano"], "1700000000000001000");
        assert_eq!(span["status"]["code"], 2);
        let attrs = span["attributes"].as_array().unwrap();
        assert!(attrs.contains(&json!({"key":"aicos.job.attempt","value":{"intValue":"2"}})));
        assert!(attrs.contains(&json!({"key":"aicos.company.paused","value":{"boolValue":true}})));
        assert!(
            attrs
                .contains(&json!({"key":"aicos.observer","value":{"stringValue":"hosted_worker"}}))
        );
        assert!(!attrs.iter().any(|a| a["key"] == "x"));
        assert_eq!(
            span["links"][0]["attributes"][0]["value"]["stringValue"],
            "caller"
        );
    }

    #[test]
    fn gap_alert_follows_the_threshold() {
        let m = render_metrics(true, Some((3, 1, 12.5)), 10.0);
        assert!(m.contains("\naicos_trace_export_pending_spans 3\n"));
        assert!(m.contains("\naicos_trace_export_gap_alert 1\n"));
        assert!(
            render_metrics(true, Some((3, 1, 2.0)), 10.0)
                .contains("\naicos_trace_export_gap_alert 0\n")
        );
        assert!(
            render_metrics(true, Some((0, 0, 0.0)), 0.0)
                .contains("\naicos_trace_export_gap_alert 0\n")
        );
        assert!(!render_metrics(false, None, 10.0).contains("pending_spans"));
    }
}
