//! The installation transport of Git index attempts: its own queue, leased only by the root's
//! installation while it reports `git-index-v1`, answered only with that installation's own
//! credential.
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
    respond(&id, lease_attempt(&app, peer, &installation, req).await)
}

async fn lease_attempt(
    app: &App,
    peer: SocketAddr,
    installation: &str,
    req: Request,
) -> Result<Response, Problem> {
    let installation = uuid_param("installationId", installation)?;
    let (digest, shared) = app.pools.machine(
        &peer,
        req.headers(),
        Some(&format!("git-index:{installation}")),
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
            "SELECT outcome, attempt_id::text, lease_id::text, input::text, attempt, ",
            iso!("lease_expires_at"),
            " AS expires FROM auth.git_index_lease($1,$2::text::uuid)"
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
                    "attemptId": row.try_get::<&str,_>("attempt_id")?,
                    "leaseId": row.try_get::<&str,_>("lease_id")?,
                    "kind": input["kind"],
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

fn hex_id(v: Option<&Value>, n: usize) -> bool {
    v.and_then(Value::as_str).is_some_and(|s| {
        s.len() == n
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

fn keys(o: &Map<String, Value>, want: &[&str]) -> bool {
    o.len() == want.len() && want.iter().all(|k| o.contains_key(*k))
}

fn opt_int(v: Option<&Value>) -> bool {
    v.is_some_and(|v| v.is_null() || v.as_u64().is_some())
}

/// A bounded line diff exactly as `aicos_workspace::diff::line_diff` emits it.
fn valid_diff(v: &Value) -> bool {
    let Some(d) = v.as_object() else { return false };
    keys(d, &["added", "removed", "hunks", "truncated", "minimal"])
        && d["added"].as_u64().is_some()
        && d["removed"].as_u64().is_some()
        && d["truncated"].is_boolean()
        && d["minimal"].is_boolean()
        && d["hunks"].as_array().is_some_and(|hs| {
            hs.iter().all(|h| {
                h.as_object().is_some_and(|h| {
                    keys(
                        h,
                        &["oldStart", "oldLines", "newStart", "newLines", "lines"],
                    ) && ["oldStart", "oldLines", "newStart", "newLines"]
                        .iter()
                        .all(|k| h[*k].as_u64().is_some())
                        && h["lines"].as_array().is_some_and(|ls| {
                            ls.iter().all(|l| {
                                l.as_object().is_some_and(|l| {
                                    keys(
                                        l,
                                        &[
                                            "op",
                                            "oldLine",
                                            "newLine",
                                            "text",
                                            "clipped",
                                            "noNewline",
                                        ],
                                    ) && matches!(
                                        l["op"].as_str(),
                                        Some("context" | "add" | "remove")
                                    ) && opt_int(l.get("oldLine"))
                                        && opt_int(l.get("newLine"))
                                        && l["text"].is_string()
                                        && l["clipped"].is_boolean()
                                        && l["noNewline"].is_boolean()
                                })
                            })
                        })
                })
            })
        })
}

const REASONS: [&str; 7] = [
    "binary",
    "truncated",
    "conflicted",
    "submodule",
    "symlink",
    "unsupported",
    "unreadable",
];

fn valid_entry(e: &Value) -> bool {
    let Some(e) = e.as_object() else { return false };
    let letter =
        |v: &Value, set: &[&str]| v.is_null() || v.as_str().is_some_and(|s| set.contains(&s));
    let diff = |v: &Value| v.is_null() || valid_diff(v);
    keys(
        e,
        &[
            "path",
            "staged",
            "unstaged",
            "head",
            "index",
            "working",
            "stagedDiff",
            "unstagedDiff",
            "unsupported",
        ],
    ) && e["path"].as_str().is_some_and(valid_path)
        && letter(&e["staged"], &["M", "A", "D", "T"])
        && letter(&e["unstaged"], &["M", "D", "T", "?"])
        && ["head", "index", "working"]
            .iter()
            .all(|k| e[*k].as_str().is_some_and(valid_state))
        && diff(&e["stagedDiff"])
        && diff(&e["unstagedDiff"])
        && letter(&e["unsupported"], &REASONS)
}

/// An inspection: `{worktrees: [{id, path, repositoryId, head, indexChecksum, entries,
/// truncated}]}`, every key exact, relative paths only.
pub(super) fn valid_inspection(v: &Value) -> bool {
    let Some(o) = v.as_object() else { return false };
    keys(o, &["worktrees"])
        && o["worktrees"].as_array().is_some_and(|ws| {
            ws.len() <= 20
                && ws.iter().all(|w| {
                    w.as_object().is_some_and(|w| {
                        keys(
                            w,
                            &[
                                "id",
                                "path",
                                "repositoryId",
                                "head",
                                "indexChecksum",
                                "entries",
                                "truncated",
                            ],
                        ) && hex_id(w.get("id"), 32)
                            && hex_id(w.get("repositoryId"), 32)
                            && w["path"]
                                .as_str()
                                .is_some_and(|p| p.is_empty() || valid_path(p))
                            && w["head"].as_object().is_some_and(|h| {
                                keys(h, &["state", "oid", "branch"])
                                    && match h["state"].as_str() {
                                        Some("commit") => hex_id(h.get("oid"), 40),
                                        Some("unborn") => h["oid"].is_null(),
                                        _ => false,
                                    }
                                    && (h["branch"].is_null()
                                        || h["branch"]
                                            .as_str()
                                            .is_some_and(|b| (1..=255).contains(&b.len())))
                            })
                            && w["indexChecksum"]
                                .as_str()
                                .is_some_and(|s| s == "absent" || input::content_digest(s))
                            && w["truncated"].is_boolean()
                            && w["entries"]
                                .as_array()
                                .is_some_and(|es| es.len() <= 200 && es.iter().all(valid_entry))
                    })
                })
        })
}

/// A mutation's answer: `{receipts: [{reference, outcome, status, observed, reason}],
/// indexChecksum}`. The database checks the references against the reviewed paths.
pub(super) fn valid_mutation(v: &Value) -> bool {
    let Some(o) = v.as_object() else { return false };
    keys(o, &["receipts", "indexChecksum"])
        && o["indexChecksum"]
            .as_str()
            .is_some_and(|s| s == "absent" || input::content_digest(s))
        && o["receipts"].as_array().is_some_and(|rs| {
            rs.len() <= 200
                && rs.iter().all(|r| {
                    r.as_object().is_some_and(|r| {
                        keys(r, &["reference", "outcome", "status", "observed", "reason"])
                            && r["reference"].as_str().is_some_and(|s| {
                                (1..=64).contains(&s.len())
                                    && s.bytes()
                                        .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
                            })
                            && matches!(
                                r["outcome"].as_str(),
                                Some("confirmed" | "refused" | "reconciliation")
                            )
                            && r["status"].as_str().is_some_and(|s| {
                                (1..=40).contains(&s.len())
                                    && s.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
                            })
                            && (r["observed"].is_null()
                                || r["observed"].as_str().is_some_and(valid_state))
                            && (r["reason"].is_null()
                                || r["reason"]
                                    .as_str()
                                    .is_some_and(|s| (1..=300).contains(&s.chars().count())))
                    })
                })
        })
}

pub(super) async fn report(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Extension(action): Extension<Action>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path((installation, attempt)): Path<(String, String)>,
    req: Request,
) -> Response {
    respond(
        &id,
        report_attempt(&app, action, peer, &installation, &attempt, req).await,
    )
}

async fn report_attempt(
    app: &App,
    action: Action,
    peer: SocketAddr,
    installation: &str,
    attempt: &str,
    req: Request,
) -> Result<Response, Problem> {
    let installation = uuid_param("installationId", installation)?;
    let attempt = uuid_param("attemptId", attempt)?;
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
                Some(r) if valid_inspection(r) || valid_mutation(r) => result = Some(r.to_string()),
                _ => errors.push(issue(
                    "result",
                    "Expected an inspection {worktrees} or a mutation's {receipts, indexChecksum}",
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
           FROM auth.git_index_report($1,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6::text::jsonb,$7)"
    ))
    .bind(&digest)
    .bind(&installation)
    .bind(&attempt)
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
        "finished" => Err(Problem::ResourceConflict("The attempt already ended.")),
        "revoked" => Err(coded(
            "folder_grant_changed",
            "A grant, folder or the installation changed before the inspection's answer arrived; it was discarded.",
        )),
        "invalid" => Err(Problem::InvalidDetail(
            "The answer does not describe the attempt: a missing or extra receipt, or a malformed result.",
        )),
        _ => Err(Problem::ResourceConflict(
            "The lease is no longer held: it expired or the attempt was leased again.",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry() -> Value {
        json!({"path": "src/a.rs", "staged": "M", "unstaged": null,
            "head": format!("100644 sha1:{}", "1".repeat(40)),
            "index": format!("100644 sha1:{}", "2".repeat(40)),
            "working": format!("sha256:{}", "3".repeat(64)),
            "stagedDiff": {"added": 1, "removed": 0, "truncated": false, "minimal": true,
                "hunks": [{"oldStart": 1, "oldLines": 0, "newStart": 1, "newLines": 1,
                    "lines": [{"op": "add", "oldLine": null, "newLine": 1, "text": "x",
                        "clipped": false, "noNewline": false}]}]},
            "unstagedDiff": null, "unsupported": null})
    }

    fn inspection(e: Value) -> Value {
        json!({"worktrees": [{"id": "0".repeat(32), "path": "", "repositoryId": "1".repeat(32),
            "head": {"state": "commit", "oid": "a".repeat(40), "branch": "main"},
            "indexChecksum": "absent", "entries": [e], "truncated": false}]})
    }

    #[test]
    fn inspections_name_only_relative_paths_states_and_diffs() {
        assert!(valid_inspection(&inspection(entry())));
        for (k, v) in [
            ("path", json!("/etc/passwd")),
            ("path", json!("../x")),
            ("staged", json!("R")),
            ("working", json!("/home/me/a.rs")),
            ("unsupported", json!("other")),
            ("stagedDiff", json!({"added": 1})),
        ] {
            let mut bad = entry();
            bad[k] = v;
            assert!(!valid_inspection(&inspection(bad)), "{k}");
        }
        let mut extra = entry();
        extra["hostPath"] = json!("/home/x");
        assert!(!valid_inspection(&inspection(extra)));
    }

    #[test]
    fn mutation_answers_are_receipts_only() {
        let ok = json!({"indexChecksum": "absent", "receipts": [{"reference": "0001",
            "outcome": "confirmed", "status": "staged", "observed": "absent", "reason": null}]});
        assert!(valid_mutation(&ok));
        let mut bad = ok.clone();
        bad["receipts"][0]["outcome"] = json!("done");
        assert!(!valid_mutation(&bad));
        let mut bad = ok.clone();
        bad["receipts"][0]["observed"] = json!("/tmp/x");
        assert!(!valid_mutation(&bad));
    }
}
