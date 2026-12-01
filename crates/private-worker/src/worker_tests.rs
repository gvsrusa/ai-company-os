//! L3: lease-expiry behaviour of the shipped Rust worker against a fake control plane.
use super::*;
use crate::{client::Platform, config::Config};
use aicos_stop_reports::Store;
use axum::{
    Json, Router,
    extract::{Path, State},
    http::StatusCode,
    routing::post,
};
use chrono::{Duration as Span, Utc};
use std::sync::{
    Mutex,
    atomic::{AtomicBool, Ordering},
};

#[derive(Clone, Copy)]
enum Renew {
    Refuse,
    Fail,
    Extend,
    LateExtend,
}
#[derive(Clone)]
struct Fake {
    renew: Renew,
    calls: Arc<Mutex<Vec<(String, Value)>>>,
}
fn soon(ms: i64) -> String {
    (Utc::now() + Span::milliseconds(ms)).to_rfc3339()
}
async fn endpoint(
    State(f): State<Fake>,
    Path((id, op)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    f.calls.lock().unwrap().push((op.clone(), body));
    let _ = id;
    if op != "renew" {
        return (StatusCode::NO_CONTENT, Json(Value::Null));
    }
    match f.renew {
        Renew::Refuse => (StatusCode::CONFLICT, Json(Value::Null)),
        Renew::Fail => (StatusCode::INTERNAL_SERVER_ERROR, Json(Value::Null)),
        Renew::Extend => (StatusCode::OK, Json(json!({"leaseExpiresAt": soon(4000)}))),
        Renew::LateExtend => {
            tokio::time::sleep(Duration::from_secs(5)).await;
            (
                StatusCode::OK,
                Json(json!({"leaseExpiresAt": soon(60_000)})),
            )
        }
    }
}

struct Harness {
    worker: Worker,
    calls: Arc<Mutex<Vec<(String, Value)>>>,
    _dir: tempfile::TempDir,
}
async fn harness(renew: Renew) -> Harness {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let app = Router::new()
        .route("/v1/worker-pools/jobs/{id}/{op}", post(endpoint))
        .with_state(Fake {
            renew,
            calls: calls.clone(),
        });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(axum::serve(listener, app).into_future());
    let dir = tempfile::tempdir().unwrap();
    let config = Arc::new(Config {
        token: "aicos_pool_test".into(),
        log: "error".into(),
        api: format!("http://{addr}").parse().unwrap(),
        concurrency: 1,
        ollama: "http://127.0.0.1:9".parse().unwrap(),
        port: 0,
        heartbeat: Duration::from_secs(30),
        loopback: true,
        scripted: None,
        runners: vec![],
        output_cap: None,
        state: dir.path().into(),
        identity: None,
    });
    let http = reqwest::Client::new();
    let api = Platform {
        config,
        http: http.clone(),
        revoked: CancellationToken::new(),
        installation: None,
    };
    let stop = CancellationToken::new();
    let worker = Worker {
        api: api.clone(),
        executor: Arc::new(Executor {
            http,
            tenant: "t".into(),
            ollama_url: "http://127.0.0.1:9".parse().unwrap(),
            allow_loopback: true,
            scripted: None,
            output_cap: None,
            runners: vec![],
            workspace_root: dir.path().into(),
            retirements: Default::default(),
        }),
        reports: crate::reports::Reports {
            store: Arc::new(Store {
                dir: dir.path().into(),
                platform: "http://test".into(),
                pool_id: uuid::Uuid::nil().to_string(),
            }),
            platform: api,
            stop: stop.clone(),
        },
        leasing: CancellationToken::new(),
        stop,
        renew_every: Duration::from_millis(300),
    };
    Harness {
        worker,
        calls,
        _dir: dir,
    }
}
fn job(expiry_ms: i64) -> Job {
    serde_json::from_value(
        json!({"jobId":uuid::Uuid::new_v4(),"leaseId":uuid::Uuid::new_v4(),
        "kind":"run_tests","input":{},"attempt":1,"leaseExpiresAt":soon(expiry_ms)}),
    )
    .unwrap()
}
/// An execution that runs for `ms` unless cancelled first; reports whether it saw the cancel.
fn execution(
    ms: u64,
    started: Arc<AtomicBool>,
    cancelled: Arc<AtomicBool>,
) -> impl FnOnce(CancellationToken, Mutations) -> JoinHandle<Result<Value, JobError>> {
    move |signal, _| {
        started.store(true, Ordering::SeqCst);
        tokio::spawn(async move {
            tokio::select! {
                _ = signal.cancelled() => { cancelled.store(true, Ordering::SeqCst); Err(JobError::new("Cancelled", "stopped")) }
                _ = tokio::time::sleep(Duration::from_millis(ms)) => Ok(json!({"ok": true})),
            }
        })
    }
}
impl Harness {
    fn ops(&self) -> Vec<String> {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .map(|(o, _)| o.clone())
            .collect()
    }
    async fn stopped_reason(&self) -> Option<String> {
        for _ in 0..50 {
            if let Some((_, b)) = self
                .calls
                .lock()
                .unwrap()
                .iter()
                .find(|(o, _)| o == "stopped")
            {
                return b["reason"].as_str().map(str::to_owned);
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        None
    }
    async fn run(&self, j: Job, ms: u64) -> (bool, bool, std::time::Duration) {
        let (s, c) = (
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
        );
        let t = std::time::Instant::now();
        let date = httpdate::fmt_http_date(std::time::SystemTime::now());
        self.worker
            .supervise(
                j,
                Instant::now(),
                Some(date),
                execution(ms, s.clone(), c.clone()),
            )
            .await
            .unwrap();
        // let the cancelled execution observe its signal
        tokio::time::sleep(Duration::from_millis(50)).await;
        (
            s.load(Ordering::SeqCst),
            c.load(Ordering::SeqCst),
            t.elapsed(),
        )
    }
}

#[test]
fn deadline_keeps_a_two_second_margin_and_never_trusts_more_than_a_minute() {
    let now = Instant::now();
    let date =
        httpdate::fmt_http_date(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_000));
    let at = |s: i64| chrono::DateTime::from_timestamp(s, 0).unwrap().to_rfc3339();
    let d = |exp: &str, date: Option<&str>| deadline_header(now, exp, date).map(|t| t - now);
    assert_eq!(d(&at(1_010), Some(&date)), Some(Duration::from_secs(8)));
    assert_eq!(
        d(&at(5_000), Some(&date)),
        Some(Duration::from_secs(58)),
        "clamped to 60 s"
    );
    assert_eq!(
        d(&at(999), Some(&date)),
        Some(Duration::ZERO),
        "already expired"
    );
    assert_eq!(
        d(&at(1_001), Some(&date)),
        Some(Duration::ZERO),
        "inside the margin"
    );
    assert_eq!(
        d(&at(1_010), None),
        Some(Duration::from_secs(58)),
        "no server clock"
    );
    assert_eq!(
        d(&at(1_010), Some("garbage")),
        Some(Duration::from_secs(58))
    );
    assert_eq!(d("not a time", Some(&date)), None);
}

#[tokio::test]
async fn an_expired_lease_never_starts_execution_and_is_reported() {
    let h = harness(Renew::Extend).await;
    let (started, _, _) = h.run(job(-1000), 10).await;
    assert!(!started);
    assert_eq!(h.stopped_reason().await.as_deref(), Some("lease_expired"));
    assert!(!h.ops().iter().any(|o| o == "result" || o == "renew"));
}

#[tokio::test]
async fn a_refused_renewal_cancels_execution_and_posts_no_result() {
    let h = harness(Renew::Refuse).await;
    let (started, cancelled, took) = h.run(job(4000), 10_000).await;
    assert!(started && cancelled);
    assert!(
        took < std::time::Duration::from_secs(2),
        "stopped at the refusal, not the deadline"
    );
    assert_eq!(h.stopped_reason().await.as_deref(), Some("renewal_refused"));
    assert!(!h.ops().iter().any(|o| o == "result" || o == "fail"));
}

#[tokio::test]
async fn lost_renewals_stop_work_at_the_last_confirmed_deadline() {
    let h = harness(Renew::Fail).await;
    let (_, cancelled, took) = h.run(job(4000), 10_000).await;
    assert!(cancelled);
    assert!(took >= std::time::Duration::from_secs(1) && took < std::time::Duration::from_secs(4));
    assert!(h.ops().iter().filter(|o| *o == "renew").count() >= 2);
    assert_eq!(h.stopped_reason().await.as_deref(), Some("lease_expired"));
    assert!(!h.ops().iter().any(|o| o == "result" || o == "fail"));
}

#[tokio::test]
async fn a_renewal_that_arrives_after_expiry_does_not_revive_the_claim() {
    let h = harness(Renew::LateExtend).await;
    let (_, cancelled, took) = h.run(job(4000), 10_000).await;
    assert!(cancelled);
    assert!(
        took < std::time::Duration::from_secs(4),
        "did not wait for the late reply"
    );
    assert_eq!(h.stopped_reason().await.as_deref(), Some("lease_expired"));
    assert!(!h.ops().iter().any(|o| o == "result"));
}

#[tokio::test]
async fn confirmed_renewals_let_work_outlive_its_first_lease() {
    let h = harness(Renew::Extend).await;
    let (_, cancelled, took) = h.run(job(4000), 5_000).await;
    assert!(!cancelled);
    assert!(took >= std::time::Duration::from_secs(5));
    let calls = h.calls.lock().unwrap().clone();
    let result = calls
        .iter()
        .find(|(o, _)| o == "result")
        .expect("result posted");
    assert_eq!(result.1["result"], json!({"ok": true}));
    assert!(!calls.iter().any(|(o, _)| o == "stopped"));
}
