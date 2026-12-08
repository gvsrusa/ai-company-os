//! The ACP client's mechanics against local stand-in agents (`/bin/sh` scripts that answer
//! JSON-RPC lines). They never run a real agent CLI and certify nothing: they prove resolution,
//! digest pinning, the cleared environment, classification of successful, authentication-required,
//! incompatible, offline, malformed and silent peers, stop requests and process-tree termination.
use super::*;
use crate::harness::TEST_QUALIFIED as Q;
use std::os::unix::fs::PermissionsExt;

struct StandIn {
    _dir: tempfile::TempDir,
    bin: PathBuf,
    cwd: PathBuf,
    scratch: PathBuf,
}

fn stand_in(script: &str) -> StandIn {
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("agent");
    let cwd = dir.path().join("cwd");
    let scratch = dir.path().join("scratch");
    std::fs::create_dir_all(&cwd).unwrap();
    std::fs::create_dir_all(&scratch).unwrap();
    std::fs::write(
        &bin,
        format!(
            "#!/bin/sh\nSCRATCH='{}'\n{script}\n",
            scratch.to_string_lossy()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    StandIn {
        _dir: dir,
        bin,
        cwd,
        scratch,
    }
}

fn hs(s: &StandIn, timeout: Duration) -> Handshake {
    Handshake {
        binary: s.bin.clone(),
        expected_sha256: file_digest(&s.bin).unwrap(),
        arguments: vec!["--acp".into()],
        env: vec![("ACME_API_KEY".into(), "resolved-secret".into())],
        cwd: s.cwd.clone(),
        timeout,
        cancel: CancellationToken::new(),
    }
}

const INIT_OK: &str = r#"read line
echo '{"jsonrpc":"2.0","method":"session/update","params":{}}'
echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentInfo":{"name":"Stand-in","version":"0.3.1"},"agentCapabilities":{"loadSession":true,"promptCapabilities":{"image":true},"mcpCapabilities":{"http":{}}},"authMethods":[{"id":"api-key","name":"API key"}]}}'"#;

#[tokio::test]
async fn a_peer_that_answers_is_handshaken_with_its_advertised_modes() {
    let s = stand_in(&format!(
        r#"{INIT_OK}
echo "$1|$ACME_API_KEY|${{AICOS_LEAK:-none}}" > "$SCRATCH/argv"
read line
echo '{{"jsonrpc":"2.0","id":1,"result":{{"sessionId":"s1","modes":{{"currentModeId":"ask","availableModes":[{{"id":"ask","name":"Ask"}},{{"id":"code","name":"Code"}}]}}}}}}'
sleep 30"#
    ));
    // SAFETY: test-only; nothing else in this process reads it concurrently in a way that matters.
    unsafe { std::env::set_var("AICOS_LEAK", "inherited") };
    let r = handshake(&Q, hs(&s, Duration::from_secs(10)))
        .await
        .unwrap();
    let Outcome::Handshaken(f) = &r.outcome else {
        panic!("{:?}", r.outcome)
    };
    assert_eq!(f.protocol_version, 1);
    assert_eq!(f.agent_name.as_deref(), Some("Stand-in"));
    assert_eq!(f.auth_methods, vec!["api-key".to_owned()]);
    assert_eq!(
        f.modes,
        vec![("ask".into(), "Ask".into()), ("code".into(), "Code".into())]
    );
    assert_eq!(f.capabilities["loadSession"], true);
    assert_eq!(f.capabilities["mcpHttp"], true);
    assert_eq!(f.capabilities["promptAudio"], false);
    // The registered argument vector and only the resolved references reach the agent.
    let seen = std::fs::read_to_string(s.scratch.join("argv")).unwrap();
    assert_eq!(seen.trim(), "--acp|resolved-secret|none");
    // The agent kept running after answering; the handshake ended its whole group.
    assert!(r.process_tree_terminated);
}

#[tokio::test]
async fn an_agent_that_needs_login_is_authentication_required() {
    let s = stand_in(&format!(
        r#"{INIT_OK}
read line
echo '{{"jsonrpc":"2.0","id":1,"error":{{"code":-32000,"message":"Authentication required"}}}}'"#
    ));
    let r = handshake(&Q, hs(&s, Duration::from_secs(10)))
        .await
        .unwrap();
    assert_eq!(
        r.outcome,
        Outcome::AuthenticationRequired {
            methods: vec!["api-key".into()]
        }
    );
}

#[tokio::test]
async fn another_protocol_version_is_incompatible() {
    let s = stand_in(
        r#"read line
echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":2,"agentCapabilities":{}}}'"#,
    );
    let r = handshake(&Q, hs(&s, Duration::from_secs(10)))
        .await
        .unwrap();
    assert_eq!(r.outcome.name(), "incompatible");
}

#[tokio::test]
async fn a_peer_that_exits_is_offline_and_garbage_is_malformed() {
    let s = stand_in("exit 3");
    let r = handshake(&Q, hs(&s, Duration::from_secs(10)))
        .await
        .unwrap();
    assert_eq!(r.outcome, Outcome::Offline);
    let s = stand_in("read line\necho 'Welcome to agent 1.0'");
    let r = handshake(&Q, hs(&s, Duration::from_secs(10)))
        .await
        .unwrap();
    assert_eq!(r.outcome, Outcome::MalformedOutput);
}

#[tokio::test]
async fn a_silent_peer_times_out_and_a_stop_ends_it() {
    let s = stand_in("sleep 30 & sleep 30");
    let r = handshake(&Q, hs(&s, Duration::from_millis(300)))
        .await
        .unwrap();
    assert_eq!(r.outcome, Outcome::TimedOut);
    assert!(r.process_tree_terminated);
    let h = hs(&s, Duration::from_secs(30));
    let cancel = h.cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(200)).await;
        cancel.cancel();
    });
    let r = handshake(&Q, h).await.unwrap();
    assert_eq!(r.outcome, Outcome::Stopped);
    assert!(r.process_tree_terminated);
}

#[tokio::test]
async fn a_changed_or_missing_binary_is_refused_before_launch() {
    let s = stand_in(&format!("touch \"$SCRATCH/ran\"\n{INIT_OK}"));
    let mut h = hs(&s, Duration::from_secs(5));
    h.expected_sha256 = format!("sha256:{}", "0".repeat(64));
    assert!(matches!(
        handshake(&Q, h).await,
        Err(HarnessError::Drifted { .. })
    ));
    assert!(!s.scratch.join("ran").exists());
    let mut h = hs(&s, Duration::from_secs(5));
    std::fs::remove_file(&s.bin).unwrap();
    h.binary = s.bin.clone();
    let r = handshake(&Q, h).await.unwrap();
    assert_eq!(r.outcome, Outcome::MissingExecutable);
}

#[test]
fn resolution_reads_metadata_only() {
    let s = stand_in("touch \"$SCRATCH/ran\"");
    assert_eq!(
        resolve_executable(&s.bin),
        Resolution::Resolved {
            sha256: file_digest(&s.bin).unwrap()
        }
    );
    assert!(!s.scratch.join("ran").exists());
    assert_eq!(resolve_executable(&s.cwd.join("nope")), Resolution::Missing);
    assert_eq!(resolve_executable(&s.cwd), Resolution::NotExecutable);
    let plain = s.cwd.join("plain");
    std::fs::write(&plain, "x").unwrap();
    std::fs::set_permissions(&plain, std::fs::Permissions::from_mode(0o644)).unwrap();
    assert_eq!(resolve_executable(&plain), Resolution::NotExecutable);
    assert_eq!(
        resolve_executable(Path::new("relative/agent")),
        Resolution::Failed
    );
}

#[test]
fn modes_come_from_either_advertisement_and_are_bounded() {
    let f = classify_initialize(&json!({"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1}}))
        .unwrap();
    let modes = classify_session(
        &json!({"jsonrpc":"2.0","id":1,"result":{"sessionId":"s","configOptions":[
            {"id":"mode","category":"mode","type":"select","currentValue":"ask",
             "options":[{"value":"ask","name":"Ask"},{"value":"bad id!","name":"x"},
                        {"value":"yolo","name":"Full\u{0007} auto"}]}]}}),
        &f,
    )
    .unwrap();
    assert_eq!(
        modes,
        vec![
            ("ask".into(), "Ask".into()),
            ("yolo".into(), "Full auto".into())
        ]
    );
    assert_eq!(
        classify_session(&json!({"jsonrpc":"2.0","id":1,"result":{}}), &f),
        Err(Outcome::MalformedOutput)
    );
    assert_eq!(
        classify_initialize(&json!({"jsonrpc":"2.0","id":0,"error":{"code":-32601}})).map(|_| ()),
        Err(Outcome::Incompatible {
            reason: "initialize was refused with error -32601".into()
        })
    );
}
