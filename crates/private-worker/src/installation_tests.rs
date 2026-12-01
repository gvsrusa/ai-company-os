//! ADR-0195: the worker's installation identity against a fake control plane that verifies the
//! proof of possession with the enrolled public key, as the API does.
use super::*;
use crate::{client::Platform, config::Config};
use axum::{
    Json, Router,
    extract::{Path as AxPath, State},
    http::{HeaderMap, StatusCode as Status},
    routing::post,
};
use ring::signature::{ED25519, UnparsedPublicKey};
use serde_json::Value;
use std::{
    path::PathBuf,
    sync::{Arc, Mutex as StdMutex},
};
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct Plane {
    /// installation id -> enrolled public key
    keys: Vec<(uuid::Uuid, Vec<u8>)>,
    challenges: Vec<String>,
    tokens: Vec<(String, uuid::Uuid)>,
    revoked: Vec<uuid::Uuid>,
    enrollments: usize,
    /// (path, bearer) of every job call
    calls: Vec<(String, String)>,
    lifetime: u64,
}
type Shared = Arc<StdMutex<Plane>>;

async fn enroll(
    State(p): State<Shared>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> (Status, Json<Value>) {
    let mut p = p.lock().unwrap();
    if headers.get("authorization").and_then(|h| h.to_str().ok()) != Some("Bearer aicos_pool_test")
    {
        return (Status::UNAUTHORIZED, Json(Value::Null));
    }
    p.enrollments += 1;
    let key = URL_SAFE_NO_PAD
        .decode(body["publicKey"].as_str().unwrap())
        .unwrap();
    let id = match p.keys.iter().find(|(_, k)| *k == key) {
        Some((id, _)) if p.revoked.contains(id) => return (Status::CONFLICT, Json(Value::Null)),
        Some((id, _)) => *id,
        None => {
            let id = uuid::Uuid::new_v4();
            p.keys.push((id, key));
            id
        }
    };
    (
        Status::OK,
        Json(json!({"installationId":id,"poolId":uuid::Uuid::nil(),"tenantId":uuid::Uuid::nil()})),
    )
}
async fn challenge(
    State(p): State<Shared>,
    AxPath(id): AxPath<uuid::Uuid>,
) -> (Status, Json<Value>) {
    let mut p = p.lock().unwrap();
    if p.revoked.contains(&id) || !p.keys.iter().any(|(k, _)| *k == id) {
        return (Status::UNAUTHORIZED, Json(Value::Null));
    }
    let c = URL_SAFE_NO_PAD.encode(uuid::Uuid::new_v4().as_bytes().repeat(2));
    p.challenges.push(c.clone());
    (
        Status::OK,
        Json(json!({"challenge":c,"expiresInSeconds":60})),
    )
}
async fn credentials(
    State(p): State<Shared>,
    AxPath(id): AxPath<uuid::Uuid>,
    Json(body): Json<Value>,
) -> (Status, Json<Value>) {
    let mut p = p.lock().unwrap();
    let c = body["challenge"].as_str().unwrap().to_owned();
    let Some(pos) = p.challenges.iter().position(|x| *x == c) else {
        return (Status::UNAUTHORIZED, Json(Value::Null));
    };
    p.challenges.remove(pos);
    let key = p.keys.iter().find(|(k, _)| *k == id).unwrap().1.clone();
    let sig = URL_SAFE_NO_PAD
        .decode(body["signature"].as_str().unwrap())
        .unwrap();
    if p.revoked.contains(&id)
        || UnparsedPublicKey::new(&ED25519, &key)
            .verify(signed_message(&id, &c).as_bytes(), &sig)
            .is_err()
    {
        return (Status::UNAUTHORIZED, Json(Value::Null));
    }
    let token = format!(
        "aicos_inst_{}",
        URL_SAFE_NO_PAD.encode(uuid::Uuid::new_v4().as_bytes().repeat(2))
    );
    p.tokens.push((token.clone(), id));
    (
        Status::OK,
        Json(
            json!({"token":token,"expiresAt":"2030-01-01T00:00:00.000Z","expiresInSeconds":p.lifetime}),
        ),
    )
}
async fn job(
    State(p): State<Shared>,
    AxPath((_, op)): AxPath<(String, String)>,
    headers: HeaderMap,
) -> Status {
    let mut p = p.lock().unwrap();
    let bearer = headers
        .get("authorization")
        .and_then(|h| h.to_str().ok())
        .and_then(|h| h.strip_prefix("Bearer "))
        .unwrap_or("")
        .to_owned();
    p.calls.push((op, bearer.clone()));
    match p.tokens.iter().find(|(t, _)| *t == bearer) {
        Some((_, id)) if !p.revoked.contains(id) => Status::NO_CONTENT,
        _ => Status::UNAUTHORIZED,
    }
}

fn config(api: reqwest::Url, dir: &std::path::Path, file: &std::path::Path) -> Config {
    Config {
        token: "aicos_pool_test".into(),
        log: "error".into(),
        api,
        concurrency: 1,
        ollama: "http://127.0.0.1:9".parse().unwrap(),
        port: 0,
        heartbeat: Duration::from_secs(30),
        loopback: true,
        scripted: None,
        runners: vec![],
        output_cap: None,
        state: dir.join("stop-reports"),
        identity: Some(file.to_path_buf()),
    }
}

struct Fixture {
    plane: Shared,
    config: Arc<Config>,
    _dir: tempfile::TempDir,
    file: PathBuf,
}
async fn fixture(lifetime: u64) -> Fixture {
    let plane: Shared = Arc::new(StdMutex::new(Plane {
        lifetime,
        ..Default::default()
    }));
    let app = Router::new()
        .route("/v1/worker-pools/installations", post(enroll))
        .route(
            "/v1/worker-pools/installations/{id}/challenge",
            post(challenge),
        )
        .route(
            "/v1/worker-pools/installations/{id}/credentials",
            post(credentials),
        )
        .route("/v1/worker-pools/jobs/{id}/{op}", post(job))
        .with_state(plane.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(axum::serve(listener, app).into_future());
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("installation.json");
    let config = Arc::new(config(
        format!("http://{addr}").parse().unwrap(),
        dir.path(),
        &file,
    ));
    Fixture {
        plane,
        config,
        _dir: dir,
        file,
    }
}
impl Fixture {
    async fn platform(&self) -> Platform {
        let http = Client::new();
        let installation = Installation::load_or_enroll(&self.config, &http, &self.file)
            .await
            .unwrap()
            .map(Arc::new);
        Platform {
            config: self.config.clone(),
            http,
            revoked: CancellationToken::new(),
            installation,
        }
    }
}

#[tokio::test]
async fn enrolls_once_and_answers_with_its_own_short_lived_credential() {
    let f = fixture(900).await;
    let a = f.platform().await;
    let id = a.installation.as_ref().unwrap().id;
    // The key and id survive a restart: no second enrollment.
    let again = f.platform().await;
    assert_eq!(again.installation.as_ref().unwrap().id, id);
    assert_eq!(f.plane.lock().unwrap().enrollments, 1);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&f.file).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600, "the key file is private");
    }
    let res = a
        .post("/v1/worker-pools/jobs/x/renew", &json!({}), 5)
        .await
        .unwrap();
    assert_eq!(res.status(), Status::NO_CONTENT);
    let calls = f.plane.lock().unwrap().calls.clone();
    assert!(
        calls[0].1.starts_with("aicos_inst_"),
        "never the pool token"
    );
    // The cached credential is reused until it is due for rotation.
    a.post("/v1/worker-pools/jobs/x/result", &json!({}), 5)
        .await
        .unwrap();
    let calls = f.plane.lock().unwrap().calls.clone();
    assert_eq!(calls[0].1, calls[1].1);
}

#[tokio::test]
async fn two_installations_rotate_independently() {
    let f = fixture(60).await;
    let g = fixture(60).await;
    let a = f.platform().await;
    let b = g.platform().await;
    let first = a.bearer().await.unwrap();
    let b1 = b.bearer().await.unwrap();
    // Due for rotation after 30 s of a 60 s credential: make A's due now, B's untouched.
    a.installation.as_ref().unwrap().forget().await;
    let second = a.bearer().await.unwrap();
    assert_ne!(first, second);
    assert_eq!(b.bearer().await.unwrap(), b1, "B keeps its own credential");
    assert_ne!(
        a.installation.as_ref().unwrap().id,
        b.installation.as_ref().unwrap().id
    );
}

#[tokio::test]
async fn a_revoked_installation_stops_and_never_re_enrolls() {
    let f = fixture(900).await;
    let a = f.platform().await;
    a.post("/v1/worker-pools/jobs/x/renew", &json!({}), 5)
        .await
        .unwrap();
    let id = a.installation.as_ref().unwrap().id;
    f.plane.lock().unwrap().revoked.push(id);
    let err = a
        .post("/v1/worker-pools/jobs/x/renew", &json!({}), 5)
        .await
        .unwrap_err();
    assert!(err.to_string().contains("revoked"), "{err}");
    assert!(a.revoked.is_cancelled(), "the worker stops");
    // A restart reuses the saved (retired) identity and is refused; it does not enroll a new key.
    let restarted = f.platform().await;
    assert!(restarted.bearer().await.is_err());
    assert!(restarted.revoked.is_cancelled());
    assert_eq!(f.plane.lock().unwrap().enrollments, 1);
}

#[tokio::test]
async fn an_older_control_plane_keeps_the_shared_token() {
    let plane = Router::new();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(axum::serve(listener, plane).into_future());
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("installation.json");
    let config = config(format!("http://{addr}").parse().unwrap(), dir.path(), &file);
    let got = Installation::load_or_enroll(&config, &Client::new(), &file)
        .await
        .unwrap();
    assert!(got.is_none());
}
