//! The adapter's mechanics against local stand-in executables (`/bin/sh` scripts that write
//! `exec --json`-shaped lines). They never run a real Codex CLI and certify no tuple: they prove
//! digest pinning, the cleared environment, tool observation against grants, malformed output,
//! unknown usage, time limits, stop requests, process-tree termination and cleanup.
use super::*;
use std::os::unix::fs::PermissionsExt;

struct StandIn {
    _dir: tempfile::TempDir,
    bin: PathBuf,
    workspace: PathBuf,
    scratch: PathBuf,
}

/// A stand-in harness whose body is `script` (POSIX sh; `$SCRATCH` is a directory outside the
/// workspace for markers).
fn stand_in(script: &str) -> StandIn {
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("codex");
    let scratch = dir.path().join("scratch");
    let workspace = dir.path().join("workspace");
    std::fs::create_dir_all(&scratch).unwrap();
    std::fs::create_dir_all(workspace.join("src")).unwrap();
    std::fs::write(workspace.join("src/lib.rs"), "pub fn x() {}\n").unwrap();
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
        workspace,
        scratch,
    }
}

fn grants() -> HashSet<(String, String)> {
    [("docs".to_owned(), "search".to_owned())]
        .into_iter()
        .collect()
}

fn launch(s: &StandIn, timeout: Duration) -> Launch {
    let (config, _) = effective_config(
        &[McpGrant {
            server: "docs".into(),
            tools: vec!["search".into()],
        }],
        "https://broker.test",
        "gpt-test",
    )
    .unwrap();
    Launch {
        binary: s.bin.clone(),
        expected_sha256: file_digest(&s.bin).unwrap(),
        workspace: s.workspace.clone(),
        prompt: "Summarize src/lib.rs".into(),
        config_toml: config,
        broker_token: "run-bound-token".into(),
        permitted_tools: grants(),
        timeout,
        max_output_bytes: 1024 * 1024,
        cancel: CancellationToken::new(),
    }
}

const Q: Qualified = Qualified(());

const OK_STREAM: &str = r#"cat > /dev/null
echo '{"type":"thread.started","thread_id":"t1"}'
echo '{"type":"turn.started"}'
echo '{"type":"item.started","item":{"id":"i1","type":"mcp_tool_call","server":"docs","tool":"search","status":"in_progress"}}'
echo '{"type":"item.completed","item":{"id":"i1","type":"mcp_tool_call","server":"docs","tool":"search","status":"completed"}}'
echo '{"type":"item.completed","item":{"id":"i2","type":"agent_message","text":"lib.rs defines x."}}'
echo '{"type":"turn.completed","usage":{"input_tokens":120,"cached_input_tokens":20,"output_tokens":30}}'"#;

#[test]
fn no_build_can_start_a_harness_without_every_platform_proof() {
    let missing = live_gate(&PlatformProofs::current()).unwrap_err();
    assert_eq!(
        missing,
        [
            "isolatingRuntime",
            "brokerModelEffects",
            "brokerToolEffects",
            "credentialCutoff",
            "replacementDrain"
        ]
    );
    let mut p = PlatformProofs {
        isolating_runtime: true,
        broker_model_effects: true,
        broker_tool_effects: true,
        credential_cutoff: true,
        replacement_drain: false,
    };
    assert_eq!(live_gate(&p).unwrap_err(), ["replacementDrain"]);
    p.replacement_drain = true;
    assert!(live_gate(&p).is_ok());
}

#[test]
fn the_effective_configuration_points_every_effect_at_the_broker() {
    let grants = [
        McpGrant {
            server: "tracker".into(),
            tools: vec!["list_issues".into(), "get_issue".into()],
        },
        McpGrant {
            server: "docs".into(),
            tools: vec!["search".into()],
        },
    ];
    let (toml, digest) = effective_config(&grants, "https://broker.test/", "gpt-test").unwrap();
    assert!(toml.contains("base_url = \"https://broker.test/v1/harness/model\""));
    assert!(toml.contains("[mcp_servers.docs]\nurl = \"https://broker.test/v1/harness/mcp/docs\""));
    assert!(toml.contains("enabled_tools = [\"get_issue\", \"list_issues\"]"));
    assert!(toml.contains("sandbox_mode = \"read-only\""));
    assert!(toml.contains("approval_policy = \"never\""));
    // Only the broker token's variable name, never a value.
    assert_eq!(toml.matches(BROKER_TOKEN_ENV).count(), 3);
    // Same grants in another order: same configuration and digest.
    let reversed = [grants[1].clone(), grants[0].clone()];
    assert_eq!(
        effective_config(&reversed, "https://broker.test", "gpt-test")
            .unwrap()
            .1,
        digest
    );
    // A narrower grant changes the digest.
    let narrower = [grants[1].clone()];
    assert_ne!(
        effective_config(&narrower, "https://broker.test", "gpt-test")
            .unwrap()
            .1,
        digest
    );
    // Injection through names or URLs is refused.
    for bad in [
        McpGrant {
            server: "docs]\n[x".into(),
            tools: vec![],
        },
        McpGrant {
            server: "docs".into(),
            tools: vec!["a\"b".into()],
        },
    ] {
        assert!(effective_config(&[bad], "https://broker.test", "m").is_err());
    }
    assert!(effective_config(&[], "https://broker.test\"x", "m").is_err());
    assert!(effective_config(&[], "file:///etc", "m").is_err());
}

#[test]
fn classification_is_explicit_about_malformed_and_unknown_usage() {
    assert_eq!(classify("not json"), Event::Malformed);
    assert_eq!(classify("{\"no\":\"type\"}"), Event::Malformed);
    assert_eq!(classify("[1]"), Event::Malformed);
    assert_eq!(
        classify("{\"type\":\"item.completed\",\"item\":3}"),
        Event::Malformed
    );
    assert_eq!(
        classify("{\"type\":\"turn.completed\"}"),
        Event::TurnCompleted { usage: None }
    );
    assert_eq!(
        classify(
            "{\"type\":\"turn.completed\",\"usage\":{\"input_tokens\":\"many\",\"output_tokens\":1}}"
        ),
        Event::TurnCompleted { usage: None }
    );
    assert_eq!(classify("{\"type\":\"future.event\"}"), Event::Other);
    assert!(!permitted("fileChange", None, None, &grants()));
    assert!(!permitted("webSearch", None, None, &grants()));
    assert!(!permitted(
        "mcpToolCall",
        Some("docs"),
        Some("delete"),
        &grants()
    ));
    assert!(permitted(
        "mcpToolCall",
        Some("docs"),
        Some("search"),
        &grants()
    ));
}

#[tokio::test]
async fn a_permitted_run_yields_output_usage_operations_and_cleanup() {
    let s = stand_in(OK_STREAM);
    let r = run(&Q, launch(&s, Duration::from_secs(10))).await.unwrap();
    assert_eq!(r.stop_reason, "completed");
    assert_eq!(r.outcome(), "passed");
    assert_eq!(r.exit_code, Some(0));
    assert_eq!(r.usage, Some((120, Some(20), 30)));
    assert_eq!(r.final_message.as_deref(), Some("lib.rs defines x."));
    assert_eq!(
        r.operations,
        vec![
            json!({"kind":"mcpToolCall","server":"docs","tool":"search","permitted":true}),
            json!({"kind":"agentMessage","server":null,"tool":null,"permitted":true}),
        ]
    );
    assert!(r.process_tree_terminated);
    assert!(r.home_removed);
    assert_eq!(r.workspace_unchanged, Some(true));
    assert!(!r.stray_processes_remained);
    assert_eq!(r.usage_json()["disposition"], "known");
}

#[tokio::test]
async fn a_denied_tool_stops_the_run_even_with_stale_local_configuration() {
    // The stand-in ignores the generated configuration (as a stale local one would) and calls a
    // tool the grants do not permit; the adapter stops it at the first observation.
    let s = stand_in(
        r#"cat > /dev/null
echo '{"type":"thread.started","thread_id":"t"}'
echo '{"type":"item.started","item":{"id":"i1","type":"mcp_tool_call","server":"docs","tool":"delete_all","status":"in_progress"}}'
sleep 5
touch "$SCRATCH/continued"
echo '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}'"#,
    );
    let r = run(&Q, launch(&s, Duration::from_secs(10))).await.unwrap();
    assert_eq!(r.stop_reason, "deniedTool");
    assert_eq!(r.outcome(), "deniedTool");
    assert_eq!(r.operations[0]["permitted"], false);
    assert!(r.process_tree_terminated);
    assert!(r.duration_ms < 4000);
    assert!(!s.scratch.join("continued").exists());
    assert_eq!(r.usage, None);
}

#[tokio::test]
async fn malformed_output_is_an_explicit_outcome() {
    let s = stand_in(
        r#"cat > /dev/null
echo '{"type":"thread.started","thread_id":"t"}'
echo 'Thinking about it...'
echo '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}'"#,
    );
    let r = run(&Q, launch(&s, Duration::from_secs(10))).await.unwrap();
    assert_eq!(r.stop_reason, "malformedOutput");
    assert_eq!(r.outcome(), "malformedOutput");
    assert_eq!(r.usage, None);
}

#[tokio::test]
async fn missing_usage_is_unknown_not_zero() {
    let s = stand_in(
        r#"cat > /dev/null
echo '{"type":"thread.started","thread_id":"t"}'
echo '{"type":"item.completed","item":{"id":"m","type":"agent_message","text":"done"}}'
echo '{"type":"turn.completed"}'"#,
    );
    let r = run(&Q, launch(&s, Duration::from_secs(10))).await.unwrap();
    assert_eq!(r.stop_reason, "completed");
    assert_eq!(r.usage, None);
    assert_eq!(r.usage_json()["disposition"], "unknown");
}

#[tokio::test]
async fn the_time_limit_terminates_the_whole_process_tree() {
    // The harness starts a background child that would outlive it, then hangs.
    let s = stand_in(
        r#"cat > /dev/null
( sleep 30; touch "$SCRATCH/survived" ) &
echo $! > "$SCRATCH/child.pid"
echo '{"type":"thread.started","thread_id":"t"}'
sleep 30"#,
    );
    let r = run(&Q, launch(&s, Duration::from_millis(800)))
        .await
        .unwrap();
    assert_eq!(r.stop_reason, "timeout");
    assert_eq!(r.outcome(), "timedOut");
    assert!(r.process_tree_terminated);
    assert!(r.duration_ms < 5000);
    let pid: i32 = std::fs::read_to_string(s.scratch.join("child.pid"))
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    // SAFETY: signal 0 only checks whether the process exists.
    assert_ne!(
        unsafe { libc::kill(pid, 0) },
        0,
        "background child survived"
    );
    assert!(r.home_removed);
}

#[tokio::test]
async fn a_stop_request_ends_the_run_and_a_left_over_child_is_reported_and_killed() {
    let s = stand_in(
        r#"cat > /dev/null
echo '{"type":"thread.started","thread_id":"t"}'
sleep 30"#,
    );
    let l = launch(&s, Duration::from_secs(20));
    let cancel = l.cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        cancel.cancel();
    });
    let r = run(&Q, l).await.unwrap();
    assert_eq!(r.stop_reason, "stopRequested");
    assert_eq!(r.outcome(), "stopped");
    assert!(r.process_tree_terminated);

    // A harness that exits normally but leaves a background process in its group.
    let s = stand_in(&format!(
        "{OK_STREAM}\n( sleep 30 ) &\necho $! > \"$SCRATCH/child.pid\""
    ));
    let r = run(&Q, launch(&s, Duration::from_secs(10))).await.unwrap();
    assert!(r.stray_processes_remained);
    assert!(r.process_tree_terminated);
    let pid: i32 = std::fs::read_to_string(s.scratch.join("child.pid"))
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    // SAFETY: signal 0 only checks whether the process exists.
    assert_ne!(unsafe { libc::kill(pid, 0) }, 0);
}

#[tokio::test]
async fn no_ambient_credentials_reach_the_harness() {
    // SAFETY: tests in this module do not read this variable concurrently.
    unsafe { std::env::set_var("AICOS_TEST_PROVIDER_KEY", "sk-should-not-leak") };
    let s = stand_in(
        r#"cat > /dev/null
env | sort > "$SCRATCH/env"
pwd > "$SCRATCH/pwd"
cp "$CODEX_HOME/config.toml" "$SCRATCH/config.toml"
echo '{"type":"thread.started","thread_id":"t"}'
echo '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}'"#,
    );
    let r = run(&Q, launch(&s, Duration::from_secs(10))).await.unwrap();
    assert_eq!(r.stop_reason, "completed");
    let env = std::fs::read_to_string(s.scratch.join("env")).unwrap();
    assert!(!env.contains("sk-should-not-leak"));
    assert!(!env.contains("AICOS_TEST_PROVIDER_KEY"));
    let names: Vec<&str> = env
        .lines()
        .filter_map(|l| l.split('=').next())
        .filter(|n| !["PWD", "SHLVL", "_", "OLDPWD"].contains(n))
        .collect();
    assert_eq!(names, ["AICOS_BROKER_TOKEN", "CODEX_HOME", "HOME", "PATH"]);
    assert!(env.contains("AICOS_BROKER_TOKEN=run-bound-token"));
    // It ran in the pinned workspace with the generated configuration.
    let pwd = std::fs::read_to_string(s.scratch.join("pwd")).unwrap();
    assert!(pwd.trim().ends_with("workspace"));
    let config = std::fs::read_to_string(s.scratch.join("config.toml")).unwrap();
    assert!(config.contains("[mcp_servers.docs]"));
    // The per-run home is gone.
    assert!(r.home_removed);
}

#[tokio::test]
async fn a_replaced_binary_is_refused_before_anything_starts() {
    let s = stand_in("touch \"$SCRATCH/started\"");
    let mut l = launch(&s, Duration::from_secs(5));
    l.expected_sha256 = format!("sha256:{}", "0".repeat(64));
    match run(&Q, l).await {
        Err(HarnessError::Drifted { actual, .. }) => {
            assert_eq!(actual, file_digest(&s.bin).unwrap())
        }
        other => panic!("expected drift, got {other:?}"),
    }
    assert!(!s.scratch.join("started").exists());
}

#[tokio::test]
async fn a_read_only_run_that_changes_the_workspace_does_not_complete() {
    let s = stand_in(&format!("echo tampered >> src/lib.rs\n{OK_STREAM}"));
    let r = run(&Q, launch(&s, Duration::from_secs(10))).await.unwrap();
    assert_eq!(r.stop_reason, "workspaceModified");
    assert_eq!(r.outcome(), "failed");
    assert_eq!(r.workspace_unchanged, Some(false));
}

#[tokio::test]
async fn a_failed_turn_or_non_zero_exit_fails() {
    let s = stand_in(
        r#"cat > /dev/null
echo '{"type":"thread.started","thread_id":"t"}'
echo '{"type":"turn.failed","error":{"message":"model unavailable"}}'
exit 1"#,
    );
    let r = run(&Q, launch(&s, Duration::from_secs(10))).await.unwrap();
    assert_eq!(r.stop_reason, "failed");
    assert_eq!(r.exit_code, Some(1));
    assert_eq!(r.usage, None);
}

#[tokio::test]
async fn output_beyond_the_bound_is_stopped() {
    let s = stand_in(
        r#"cat > /dev/null
while true; do echo '{"type":"item.updated","item":{"id":"x","type":"reasoning"}}'; done"#,
    );
    let mut l = launch(&s, Duration::from_secs(10));
    l.max_output_bytes = 64 * 1024;
    let r = run(&Q, l).await.unwrap();
    assert_eq!(r.stop_reason, "outputLimit");
    assert!(r.process_tree_terminated);
}
