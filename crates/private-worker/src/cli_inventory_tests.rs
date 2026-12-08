//! ADR-0220: the allowlisted CLI probes against controlled version responders (shell scripts
//! standing in for the named executables). A responder proves the parser, the bounds and the
//! cleared environment; it is not a qualification of the named product.
use super::*;
use std::{fs, os::unix::fs::PermissionsExt};

struct Host {
    dir: tempfile::TempDir,
}
impl Host {
    fn new() -> Self {
        Self {
            dir: tempfile::tempdir().unwrap(),
        }
    }
    /// An executable `name` running `body` with `/bin/sh`.
    fn script(&self, name: &str, body: &str) -> PathBuf {
        let path = self.dir.path().join(name);
        fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        path
    }
    fn prober(&self, timeout: Duration) -> Prober {
        let mut path = OsString::from(self.dir.path());
        path.push(":/bin:/usr/bin");
        Prober::new(path, timeout, 4096)
    }
    fn marker(&self) -> PathBuf {
        self.dir.path().join("ran")
    }
}
fn probe(id: &str) -> &'static Probe {
    CATALOG.iter().find(|p| p.id == id).unwrap()
}
fn sha(path: &Path) -> String {
    let d = ring::digest::digest(&ring::digest::SHA256, &fs::read(path).unwrap());
    format!(
        "sha256:{}",
        d.as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    )
}
const SECOND: Duration = Duration::from_secs(5);

#[tokio::test]
async fn parses_each_enabled_products_version_line() {
    let host = Host::new();
    let claude = host.script("claude", "echo '2.1.339 (Claude Code)'");
    let codex = host.script("codex", "echo 'codex-cli 0.172.0'");
    let gemini = host.script("gemini", "printf '0.68.0-preview.1\\r\\n'");
    let p = host.prober(SECOND);
    for (id, file, version) in [
        ("claude_code", &claude, "2.1.339"),
        ("codex", &codex, "0.172.0"),
        ("gemini_cli", &gemini, "0.68.0-preview.1"),
    ] {
        let o = p.observe(probe(id)).await;
        assert_eq!(o.status, Status::Detected, "{id}");
        assert_eq!(o.version.as_deref(), Some(version));
        assert_eq!(o.executable_sha256, Some(sha(file)));
        assert_eq!(o.failure, None);
    }
}

#[tokio::test]
async fn reports_missing_and_never_runs_an_unsupported_probe() {
    let host = Host::new();
    // Executables with the names a guess would use exist, and must not run.
    let touch = format!("touch '{}'; echo 1.0.0", host.marker().display());
    host.script("hermes", &touch);
    host.script("openclaw", &touch);
    let p = host.prober(SECOND);
    let all = p.inventory().await;
    assert_eq!(
        all.iter().map(|o| o.probe).collect::<Vec<_>>(),
        ["claude_code", "codex", "gemini_cli", "hermes", "openclaw"]
    );
    for o in &all[..3] {
        assert_eq!(o, &Observation::of(o.probe, Status::Missing));
    }
    for o in &all[3..] {
        assert_eq!(o, &Observation::of(o.probe, Status::UnsupportedProbe));
    }
    assert!(
        !host.marker().exists(),
        "an unsupported probe ran something"
    );
}

#[tokio::test]
async fn bounds_output_and_time() {
    let host = Host::new();
    let big = host.script("codex", "head -c 100000 /dev/zero | tr '\\0' 'a'");
    let p = host.prober(SECOND);
    let o = p.observe(probe("codex")).await;
    assert_eq!(o.status, Status::Failed);
    assert_eq!(o.failure, Some(Failure::OutputTooLarge));
    assert_eq!(o.executable_sha256, Some(sha(&big)));
    assert_eq!(o.version, None);

    host.script("claude", "sleep 5; echo '1.0.0 (Claude Code)'");
    let started = std::time::Instant::now();
    let o = host
        .prober(Duration::from_millis(300))
        .observe(probe("claude_code"))
        .await;
    assert_eq!(o.status, Status::TimedOut);
    assert_eq!(o.version, None);
    assert!(started.elapsed() < Duration::from_secs(3));
}

#[tokio::test]
async fn refuses_malformed_unsupported_and_untrusted_output() {
    for body in [
        // Malformed: other products' formats, several lines, nothing.
        "echo 'codex 0.172.0'",
        "echo 'codex-cli 0.172.0'; echo 'update available'",
        "true",
        // Unsupported version shapes.
        "echo 'codex-cli 0.172'",
        "echo 'codex-cli latest'",
        "echo 'codex-cli 1.2.3-'",
        "echo 'codex-cli 1234567890.0.0'",
        // Untrusted metadata: terminal escapes, paths, oversized versions, non-ASCII.
        "printf '\\033[31mcodex-cli 1.0.0\\033[0m\\n'",
        "echo 'codex-cli 1.0.0 /home/someone/.codex'",
        "echo 'codex-cli 1.0.0-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'",
        "printf 'codex-cli 1.0.0-\\303\\251\\n'",
    ] {
        let host = Host::new();
        host.script("codex", body);
        let o = host.prober(SECOND).observe(probe("codex")).await;
        assert_eq!(o.status, Status::Failed, "{body}");
        assert_eq!(o.failure, Some(Failure::UnrecognizedOutput), "{body}");
        assert_eq!(o.version, None);
    }
}

#[tokio::test]
async fn reports_exit_and_permission_failures() {
    let host = Host::new();
    host.script("codex", "echo 'codex-cli 1.0.0'; exit 3");
    let o = host.prober(SECOND).observe(probe("codex")).await;
    assert_eq!(
        (o.status, o.failure),
        (Status::Failed, Some(Failure::NonZeroExit))
    );

    let file = host.script("gemini", "echo 1.0.0");
    fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap();
    let o = host.prober(SECOND).observe(probe("gemini_cli")).await;
    assert_eq!(
        (o.status, o.failure),
        (Status::Failed, Some(Failure::NotExecutable))
    );
    assert_eq!(o.version, None);
}

#[tokio::test]
async fn runs_with_a_cleared_environment_and_a_throwaway_home() {
    let host = Host::new();
    let real_home = env::var("HOME").unwrap_or_default();
    let seen = host.dir.path().join("seen-home");
    // Prints a version only when nothing of the worker's environment leaks in, HOME is an empty
    // directory that is not the worker's, and stdin is closed.
    host.script(
        "codex",
        &format!(
            "if [ -n \"$USER$LOGNAME$SSH_AUTH_SOCK$PRIVATE_POOL_TOKEN$AICOS_API_URL\" ] \
               || [ \"$HOME\" = '{real_home}' ] || [ -n \"$(ls -A \"$HOME\")\" ] \
               || [ \"$NO_COLOR\" != 1 ] || read -r _; then echo leaked; \
             else echo \"$HOME\" > '{}'; echo 'codex-cli 1.0.0'; fi",
            seen.display()
        ),
    );
    let o = host.prober(SECOND).observe(probe("codex")).await;
    assert_eq!(o.status, Status::Detected, "{o:?}");
    // The throw-away HOME is removed afterwards.
    let home = fs::read_to_string(&seen).unwrap();
    assert!(!Path::new(home.trim()).exists());
}

#[tokio::test]
async fn the_fingerprint_follows_the_executable() {
    let host = Host::new();
    let file = host.script("codex", "echo 'codex-cli 1.0.0'");
    let p = host.prober(SECOND);
    let first = p.observe(probe("codex")).await.executable_sha256.unwrap();
    assert_eq!(first, sha(&file));
    // Replaced in place (another size): a new digest, not the cached one.
    host.script("codex", "echo 'codex-cli 1.0.1' # upgraded");
    let second = p.observe(probe("codex")).await;
    assert_eq!(second.version.as_deref(), Some("1.0.1"));
    assert_eq!(second.executable_sha256, Some(sha(&file)));
    assert_ne!(second.executable_sha256.unwrap(), first);
}

#[tokio::test]
async fn the_report_carries_no_path_output_or_environment() {
    let host = Host::new();
    host.script("codex", "echo 'codex-cli 1.0.0'");
    let all = host.prober(SECOND).inventory().await;
    let body = report_body(
        uuid::Uuid::nil(),
        42,
        chrono::DateTime::from_timestamp(1_765_100_000, 0).unwrap(),
        1800,
        &all,
    );
    let text = body.to_string();
    assert!(!text.contains(&host.dir.path().display().to_string()));
    assert!(!text.contains("codex-cli"));
    assert_eq!(body["observedAt"], "2025-12-07T09:33:20.000Z");
    assert_eq!(body["expiresInSeconds"], 1800);
    let mut keys: Vec<_> = body.as_object().unwrap().keys().cloned().collect();
    keys.sort();
    assert_eq!(
        keys,
        [
            "expiresInSeconds",
            "observations",
            "observedAt",
            "reportId",
            "sequence"
        ]
    );
    for o in body["observations"].as_array().unwrap() {
        let mut k: Vec<_> = o.as_object().unwrap().keys().cloned().collect();
        k.sort();
        assert_eq!(
            k,
            ["executableSha256", "failure", "probe", "status", "version"]
        );
    }
    assert_eq!(body["observations"][1]["status"], "detected");
    assert_eq!(body["observations"][3]["status"], "unsupportedProbe");
}

#[test]
fn sequences_strictly_increase() {
    let inv = Inventory::new(
        Prober::new(OsString::new(), SECOND, 4096),
        Duration::from_secs(600),
    );
    assert_eq!(inv.expires_in, 1800);
    let mut prev = 0;
    for _ in 0..1000 {
        let next = inv.next_sequence();
        assert!(next > prev);
        prev = next;
    }
    // The clock went back (or a report was refused as out of order): still above the last one.
    inv.sequence.store(i64::MAX / 2, Ordering::SeqCst);
    assert_eq!(inv.next_sequence(), i64::MAX / 2 + 1);
}

#[test]
fn semver_accepts_only_whole_versions() {
    for ok in [
        "0.1.0",
        "10.20.30",
        "1.0.0-rc.1",
        "1.0.0+build.5",
        "0.68.0-preview.1",
    ] {
        assert_eq!(semver(ok), Some(ok));
    }
    for bad in [
        "",
        "1",
        "1.0",
        "1.0.0.0",
        "v1.0.0",
        "1.0.0-",
        "1..0",
        "1.0.0 ",
        "1.0.0-é",
        "01234567890.0.0",
    ] {
        assert_eq!(semver(bad), None, "{bad}");
    }
}

/// Manual qualification aid: the real catalog against this host's `PATH`. A detection here is
/// evidence for the version probe of whatever binary is installed, nothing more; a dated record
/// naming the operation, version and installation is required to call it qualified.
#[tokio::test]
#[ignore = "runs the real executables on this host's PATH"]
async fn real_host_inventory() {
    let p = Prober::new(env::var_os("PATH").unwrap_or_default(), SECOND, 4096);
    for o in p.inventory().await {
        println!("{o:?}");
    }
}
