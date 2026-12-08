//! The installation transport of duplicate scans: its own queue, leased only by an installation
//! that reports `dedup-guard-v1`, answered only with that installation's own credential.
use super::*;
use axum::{
    extract::{ConnectInfo, Path, Request, State},
    response::{IntoResponse, Response},
};
use std::{net::SocketAddr, time::Duration};

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Action {
    Renew,
    Complete,
    Fail,
}

pub(super) async fn lease(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(installation): Path<String>,
    req: Request,
) -> Response {
    respond(&id, lease_scan(&app, peer, &installation, req).await)
}

async fn lease_scan(
    app: &App,
    peer: SocketAddr,
    installation: &str,
    req: Request,
) -> Result<Response, Problem> {
    let installation = uuid_param("installationId", installation)?;
    let (digest, shared) = app.pools.machine(
        &peer,
        req.headers(),
        Some(&format!("file-duplicates:{installation}")),
    )?;
    if shared {
        return Err(installation_required());
    }
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let wait = input::bounded_integer(obj, "waitSeconds", 20, 0, 20, &mut errors);
    input::check_keys(obj, &["waitSeconds"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let until = tokio::time::Instant::now() + Duration::from_secs(wait as u64);
    let interval = Duration::from_millis(500);
    loop {
        let row = sqlx::query(concat!(
            "SELECT outcome, scan_id::text, lease_id::text, input::text, attempt, ",
            iso!("lease_expires_at"),
            " AS expires FROM auth.file_duplicate_scan_lease($1,$2::text::uuid)"
        ))
        .bind(&digest)
        .bind(&installation)
        .fetch_optional(&app.db)
        .await?
        .ok_or(Problem::PoolUnauthorized)?;
        match row.try_get::<&str, _>("outcome")? {
            "leased" => {
                let input: Value =
                    serde_json::from_str(row.try_get("input")?).map_err(|_| Problem::Internal)?;
                return Ok(Entity(json!({
                    "scanId": row.try_get::<&str,_>("scan_id")?,
                    "leaseId": row.try_get::<&str,_>("lease_id")?,
                    "input": input,
                    "attempt": row.try_get::<i32,_>("attempt")?,
                    "leaseExpiresAt": row.try_get::<&str,_>("expires")?,
                }))
                .into_response());
            }
            "installation_required" => return Err(installation_required()),
            "wrong_installation" => return Err(wrong_installation()),
            _ => {}
        }
        if tokio::time::Instant::now() + interval > until {
            return Ok(StatusCode::NO_CONTENT.into_response());
        }
        tokio::time::sleep(interval).await;
    }
}

fn digest_ok(s: &str) -> bool {
    s.len() == 71
        && s.starts_with("sha256:")
        && s[7..]
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// The shape of a scan result: `{files: [{rootHandle, path, sizeBytes, digest, fileId}],
/// coverage: {entries, hashedBytes, skippedLarge, unreadable, entryLimit, byteLimit, timeLimit,
/// resultsTruncated}}`, every key exact.
pub(super) fn valid_result(v: &Value) -> bool {
    let Some(obj) = v.as_object() else {
        return false;
    };
    if obj.len() != 2 {
        return false;
    }
    let Some(files) = obj.get("files").and_then(Value::as_array) else {
        return false;
    };
    let Some(cov) = obj.get("coverage").and_then(Value::as_object) else {
        return false;
    };
    let counts = ["entries", "hashedBytes", "skippedLarge", "unreadable"];
    let flags = ["entryLimit", "byteLimit", "timeLimit", "resultsTruncated"];
    if cov.len() != counts.len() + flags.len()
        || !counts
            .iter()
            .all(|k| cov.get(*k).and_then(Value::as_u64).is_some())
        || !flags
            .iter()
            .all(|k| cov.get(*k).is_some_and(Value::is_boolean))
    {
        return false;
    }
    files.len() <= 2000
        && files.iter().all(|f| {
            let Some(f) = f.as_object() else {
                return false;
            };
            f.len() == 5
                && f.get("rootHandle")
                    .and_then(Value::as_str)
                    .and_then(crate::http::parsed_uuid)
                    .is_some()
                && f.get("path")
                    .and_then(Value::as_str)
                    .is_some_and(valid_path)
                && f.get("sizeBytes")
                    .and_then(Value::as_u64)
                    .is_some_and(|n| n >= 1 && n <= i64::MAX as u64)
                && f.get("digest")
                    .and_then(Value::as_str)
                    .is_some_and(digest_ok)
                && f.get("fileId").and_then(Value::as_str).is_some_and(|s| {
                    s.len() == 32
                        && s.bytes()
                            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
                })
        })
}

pub(super) async fn report(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Extension(action): Extension<Action>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path((installation, scan)): Path<(String, String)>,
    req: Request,
) -> Response {
    respond(
        &id,
        report_scan(&app, action, peer, &installation, &scan, req).await,
    )
}

async fn report_scan(
    app: &App,
    action: Action,
    peer: SocketAddr,
    installation: &str,
    scan: &str,
    req: Request,
) -> Result<Response, Problem> {
    let installation = uuid_param("installationId", installation)?;
    let scan = uuid_param("scanId", scan)?;
    let (digest, shared) = app.pools.machine(&peer, req.headers(), None)?;
    if shared {
        return Err(installation_required());
    }
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let lease = uuid_field(obj, "leaseId", &mut errors);
    let (mut result, mut reason) = (None, None);
    let name = match action {
        Action::Renew => {
            input::check_keys(obj, &["leaseId"], &mut errors);
            "renew"
        }
        Action::Complete => {
            match obj.get("result") {
                Some(r) if valid_result(r) => result = Some(r.to_string()),
                _ => errors.push(issue(
                    "result",
                    "Expected {files, coverage} with relative paths, sizes, sha256 digests and file ids",
                )),
            }
            input::check_keys(obj, &["leaseId", "result"], &mut errors);
            "complete"
        }
        Action::Fail => {
            reason = string_field(obj, "reason", &mut errors);
            if reason.is_some_and(|r| !(1..=300).contains(&r.chars().count())) {
                errors.push(issue("reason", "1-300 characters"));
            }
            input::check_keys(obj, &["leaseId", "reason"], &mut errors);
            "fail"
        }
    };
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let row = sqlx::query(concat!(
        "SELECT outcome, ",
        iso!("lease_expires_at"),
        " AS expires
           FROM auth.file_duplicate_scan_report($1,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6::text::jsonb,$7)"
    ))
    .bind(&digest)
    .bind(&installation)
    .bind(&scan)
    .bind(lease)
    .bind(name)
    .bind(result)
    .bind(reason)
    .fetch_optional(&app.db)
    .await?
    .ok_or(Problem::PoolUnauthorized)?;
    match row.try_get::<&str, _>("outcome")? {
        "accepted" => Ok(match action {
            Action::Renew => Entity(json!({
                "leaseExpiresAt": row.try_get::<Option<&str>,_>("expires")?,
            }))
            .into_response(),
            _ => StatusCode::NO_CONTENT.into_response(),
        }),
        "not_found" => Err(Problem::Missing),
        "wrong_installation" => Err(wrong_installation()),
        "installation_required" => Err(installation_required()),
        "finished" => Err(Problem::ResourceConflict(
            "The scan already ended or has expired.",
        )),
        "revoked" => Err(coded(
            "folder_grant_changed",
            "A grant, folder or the installation changed before the scan's answer arrived; it was discarded.",
        )),
        "invalid" => Err(Problem::InvalidDetail(
            "The answer does not describe the scan: a file outside its folders or a malformed result.",
        )),
        _ => Err(Problem::ResourceConflict(
            "The lease is no longer held: it expired or the scan was leased again.",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn result(file: Value) -> Value {
        json!({"files": [file], "coverage": {"entries": 1, "hashedBytes": 1, "skippedLarge": 0,
            "unreadable": 0, "entryLimit": false, "byteLimit": false, "timeLimit": false,
            "resultsTruncated": false}})
    }

    #[test]
    fn results_name_only_relative_paths_digests_and_ids() {
        let ok = json!({"rootHandle": "11111111-1111-4111-8111-111111111111", "path": "a/b.txt",
            "sizeBytes": 3, "digest": format!("sha256:{}", "a".repeat(64)), "fileId": "0".repeat(32)});
        assert!(valid_result(&result(ok.clone())));
        for (k, v) in [
            ("path", json!("/etc/passwd")),
            ("path", json!("../x")),
            ("sizeBytes", json!(0)),
            ("digest", json!("sha256:XYZ")),
            ("fileId", json!("short")),
            ("rootHandle", json!("not-a-uuid")),
        ] {
            let mut bad = ok.clone();
            bad[k] = v;
            assert!(!valid_result(&result(bad)), "{k}");
        }
        let mut extra = ok.clone();
        extra["hostPath"] = json!("/home/x");
        assert!(!valid_result(&result(extra)));
    }
}
