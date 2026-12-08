//! Bounded reads: a person asks the root's installation for one directory listing, one file
//! preview or a task's pinned revision; the installation leases, renews and answers the read
//! with the same 60-second lease discipline as pool jobs (ADR-0195), for its own reads only.
use super::*;
use axum::{
    extract::{ConnectInfo, Path, Request, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use std::net::SocketAddr;

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Action {
    Renew,
    Complete,
    Fail,
}

// ------------------------------------------------------------------ installation endpoints

pub(super) async fn lease(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(installation): Path<String>,
    req: Request,
) -> Response {
    respond(&id, lease_read(&app, peer, &installation, req).await)
}

async fn lease_read(
    app: &App,
    peer: SocketAddr,
    installation: &str,
    req: Request,
) -> Result<Response, Problem> {
    let installation = uuid_param("installationId", installation)?;
    let (digest, shared) = app.pools.machine(
        &peer,
        req.headers(),
        Some(&format!("folder-reads:{installation}")),
    )?;
    if shared {
        return Err(installation_required());
    }
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let wait = input::bounded_integer(obj, "waitSeconds", 20, 0, 20, &mut errors);
    strict(obj, &["waitSeconds"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let until = tokio::time::Instant::now() + Duration::from_secs(wait as u64);
    let interval = Duration::from_millis(500);
    loop {
        let row = sqlx::query(concat!(
            "SELECT outcome, read_id::text, lease_id::text, kind, input::text, attempt, ",
            iso!("lease_expires_at"),
            " AS expires FROM auth.folder_read_lease($1,$2::text::uuid)"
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
                    "readId": row.try_get::<&str,_>("read_id")?,
                    "leaseId": row.try_get::<&str,_>("lease_id")?,
                    "kind": row.try_get::<&str,_>("kind")?,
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

pub(super) async fn report(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Extension(action): Extension<Action>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path((installation, read)): Path<(String, String)>,
    req: Request,
) -> Response {
    respond(
        &id,
        report_read(&app, action, peer, &installation, &read, req).await,
    )
}

/// The preview text the installation sent, checked against what it claims, set aside from the
/// metadata the database records.
fn preview_text(result: &mut Map<String, Value>, errors: &mut Vec<Value>) -> Option<String> {
    let text = result.remove("text")?;
    let Some(text) = text.as_str() else {
        errors.push(issue("result.text", "Expected UTF-8 text"));
        return None;
    };
    let claimed = result.get("previewBytes").and_then(Value::as_u64);
    if text.len() > PREVIEW_BYTES || claimed != Some(text.len() as u64) || text.contains('\0') {
        errors.push(issue(
            "result.text",
            "At most 65536 bytes of text without NUL, exactly previewBytes long",
        ));
        return None;
    }
    Some(text.to_owned())
}

async fn report_read(
    app: &App,
    action: Action,
    peer: SocketAddr,
    installation: &str,
    read: &str,
    req: Request,
) -> Result<Response, Problem> {
    let installation = uuid_param("installationId", installation)?;
    let read = uuid_param("readId", read)?;
    let (digest, shared) = app.pools.machine(&peer, req.headers(), None)?;
    if shared {
        return Err(installation_required());
    }
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let lease = uuid_field(obj, "leaseId", &mut errors);
    let (mut result, mut outcome, mut reason, mut text) = (None, None, None, None);
    let name = match action {
        Action::Renew => {
            strict(obj, &["leaseId"], &mut errors);
            "renew"
        }
        Action::Complete => {
            match obj.get("result").and_then(Value::as_object) {
                Some(r) => {
                    let mut r = r.clone();
                    text = preview_text(&mut r, &mut errors);
                    result = Some(Value::Object(r).to_string());
                }
                None => errors.push(issue(
                    "result",
                    &format!(
                        "Invalid input: expected record, received {}",
                        type_name(obj.get("result"))
                    ),
                )),
            }
            strict(obj, &["leaseId", "result"], &mut errors);
            "complete"
        }
        Action::Fail => {
            input::choice(
                "outcome",
                obj.get("outcome"),
                &["changed", "unsupported", "refused", "missing", "expired"],
                &mut errors,
            );
            outcome = obj.get("outcome").and_then(Value::as_str);
            reason = string_field(obj, "reason", &mut errors);
            if reason.is_some_and(|r| !(1..=300).contains(&r.chars().count())) {
                errors.push(issue("reason", "1-300 characters"));
            }
            strict(obj, &["leaseId", "outcome", "reason"], &mut errors);
            "fail"
        }
    };
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let row = sqlx::query(concat!(
        "SELECT outcome, ",
        iso!("lease_expires_at"),
        " AS expires, manifest_id::text, read_outcome
           FROM auth.folder_read_report($1,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6::text::jsonb,$7,$8)"
    ))
    .bind(&digest)
    .bind(&installation)
    .bind(&read)
    .bind(lease)
    .bind(name)
    .bind(result)
    .bind(outcome)
    .bind(reason)
    .fetch_optional(&app.db)
    .await?
    .ok_or(Problem::PoolUnauthorized)?;
    let outcome: &str = row.try_get("outcome")?;
    match outcome {
        "accepted" => {
            if let Some(text) = text
                && matches!(
                    row.try_get::<Option<&str>, _>("read_outcome")?,
                    Some("ready" | "truncated")
                )
            {
                relay_put(&read, text);
            }
            if action == Action::Renew {
                Ok(
                    Entity(json!({"leaseExpiresAt": row.try_get::<Option<&str>,_>("expires")?}))
                        .into_response(),
                )
            } else {
                Ok(StatusCode::NO_CONTENT.into_response())
            }
        }
        "not_found" => Err(Problem::Missing),
        "wrong_installation" => Err(wrong_installation()),
        "installation_required" => Err(installation_required()),
        "finished" => Err(Problem::ResourceConflict(
            "The read was already answered or has expired.",
        )),
        "revoked" => Err(read_problem(
            "folder_grant_changed",
            "The grant, folder or installation changed after the read was requested; the answer was discarded.",
        )),
        "invalid" => Err(Problem::InvalidDetail(
            "The answer does not describe the read: entries outside the directory, traversal, duplicates or impossible sizes.",
        )),
        _ => Err(Problem::ResourceConflict(
            "The lease is no longer held: it expired or the read was leased again.",
        )),
    }
}

// ------------------------------------------------------------------ person endpoints

const READ: &str = "SELECT r.id::text, r.kind, r.project_id::text, f.handle::text AS handle,
    r.status, r.outcome, r.reason, r.result::text AS result, r.manifest_id::text,
    r.entry_id::text, r.target_path, r.pin_id::text, r.target_installation_id::text,
    r.root_generation, r.expires_at <= now() AS past,
    to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created,
    to_char(r.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS expires,
    coalesce((SELECT g.revoked_at IS NULL AND g.version = r.grant_version
                FROM project_folder_grants g WHERE g.tenant_id = r.tenant_id AND g.id = r.grant_id), false)
      AND EXISTS (SELECT 1 FROM folder_roots x
                    JOIN worker_installations i ON i.tenant_id = x.tenant_id AND i.id = x.installation_id
                   WHERE x.tenant_id = r.tenant_id AND x.id = r.root_id AND x.status = 'active'
                     AND x.installation_id = r.target_installation_id AND i.status = 'active'
                     AND (r.kind = 'pinned' OR x.generation = r.root_generation)) AS current,
    coalesce((SELECT i.last_seen_at > now() - interval '120 seconds' FROM worker_installations i
               WHERE i.tenant_id = r.tenant_id AND i.id = r.target_installation_id), false) AS online
    FROM folder_reads r
    LEFT JOIN folder_roots f ON f.tenant_id = r.tenant_id AND f.id = r.root_id
    WHERE r.id = $1::text::uuid";

/// What a person sees of their read now. A grant, root or installation change after the read
/// withdraws what it returned.
fn disposition(
    status: &str,
    outcome: Option<&str>,
    past: bool,
    current: bool,
    online: bool,
) -> &'static str {
    match status {
        "queued" | "leased" if past => "expired",
        "queued" | "leased" if !current => "revoked",
        "queued" | "leased" if !online => "offline",
        "queued" | "leased" => "pending",
        _ => match outcome {
            Some("ready" | "truncated" | "empty") if !current => "revoked",
            Some("ready") => "ready",
            Some("truncated") => "truncated",
            Some("empty") => "empty",
            Some("changed") => "changed",
            Some("unsupported") => "unsupported",
            Some("refused") => "refused",
            Some("missing") => "missing",
            Some("revoked") => "revoked",
            _ => "expired",
        },
    }
}

async fn describe(tx: &mut Tx, read: &str) -> Result<Value, Problem> {
    let r = sqlx::query(READ)
        .bind(read)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    let kind: &str = r.try_get("kind")?;
    let state = disposition(
        r.try_get("status")?,
        r.try_get("outcome")?,
        r.try_get("past")?,
        r.try_get("current")?,
        r.try_get("online")?,
    );
    let result: Option<Value> = r
        .try_get::<Option<&str>, _>("result")?
        .map(serde_json::from_str)
        .transpose()
        .map_err(|_| Problem::Internal)?;
    let delivered = matches!(state, "ready" | "truncated" | "empty");
    let mut body = json!({
        "id": r.try_get::<&str,_>("id")?,
        "kind": kind,
        "projectId": r.try_get::<&str,_>("project_id")?,
        "rootHandle": r.try_get::<Option<&str>,_>("handle")?,
        "rootGeneration": r.try_get::<i32,_>("root_generation")?,
        "installationId": r.try_get::<&str,_>("target_installation_id")?,
        "disposition": state,
        "reason": r.try_get::<Option<&str>,_>("reason")?,
        "createdAt": r.try_get::<&str,_>("created")?,
        "expiresAt": r.try_get::<&str,_>("expires")?,
        "directory": if kind == "manifest" { json!(r.try_get::<&str,_>("target_path")?) } else { Value::Null },
        "manifest": Value::Null,
        "preview": Value::Null,
        "pinId": r.try_get::<Option<&str>,_>("pin_id")?,
    });
    if delivered && kind == "manifest" {
        let manifest = result
            .as_ref()
            .and_then(|v| v["manifestId"].as_str())
            .ok_or(Problem::Internal)?;
        let m = sqlx::query(concat!(
            "SELECT id::text, digest, generation, directory, entries::text, truncated, ",
            iso!("created_at"),
            " AS created FROM folder_manifests WHERE id = $1::text::uuid"
        ))
        .bind(manifest)
        .fetch_optional(&mut **tx)
        .await?;
        if let Some(m) = m {
            body["manifest"] = json!({
                "id": m.try_get::<&str,_>("id")?,
                "digest": m.try_get::<&str,_>("digest")?,
                "generation": m.try_get::<i32,_>("generation")?,
                "directory": m.try_get::<&str,_>("directory")?,
                "truncated": m.try_get::<bool,_>("truncated")?,
                "createdAt": m.try_get::<&str,_>("created")?,
                "entries": serde_json::from_str::<Value>(m.try_get("entries")?).map_err(|_| Problem::Internal)?,
            });
        } else {
            // Purged under retention after its last use.
            body["disposition"] = json!("expired");
        }
    } else if delivered {
        let result = result.ok_or(Problem::Internal)?;
        let id: &str = r.try_get("id")?;
        let text = if preview_available() {
            relay_get(id)
        } else {
            None
        };
        body["preview"] = json!({
            "manifestId": r.try_get::<Option<&str>,_>("manifest_id")?,
            "entryId": r.try_get::<Option<&str>,_>("entry_id")?,
            "name": r.try_get::<&str,_>("target_path")?,
            "sizeBytes": result["sizeBytes"],
            "digest": result["digest"],
            "previewBytes": result["previewBytes"],
            "truncated": result["truncated"],
            "encoding": "utf-8",
            // The bytes live only in the private relay for a few minutes after the answer.
            "delivered": text.is_some(),
            "text": text,
        });
    }
    Ok(body)
}

pub(super) async fn get(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(read): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let read = uuid_param("readId", &read)?;
        let body = describe(&mut ctx.tx, &read).await?;
        ctx.tx.commit().await?;
        Ok(ok_json(body))
    }
    .await;
    respond(&id, result)
}

struct Target {
    manifest: Option<String>,
    entry: Option<String>,
    path: String,
    pin: Option<String>,
    expected: Option<String>,
    generation: i32,
    installation: String,
    pool: String,
}

/// The listed entry a request names, from a manifest of the root's current generation that
/// has not expired.
async fn entry(
    tx: &mut Tx,
    root: &str,
    generation: i32,
    manifest: &str,
    entry: &str,
    want: &str,
) -> Result<String, Problem> {
    let row = sqlx::query(
        "SELECT m.generation, m.last_used_at < now() - interval '30 days' AS expired,
                (SELECT e.v FROM jsonb_array_elements(m.entries) e(v) WHERE e.v->>'id' = $3)::text AS entry
           FROM folder_manifests m WHERE m.id = $1::text::uuid AND m.root_id = $2::text::uuid",
    )
    .bind(manifest)
    .bind(root)
    .bind(entry)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    if row.try_get::<i32, _>("generation")? != generation || row.try_get::<bool, _>("expired")? {
        return Err(read_problem(
            "folder_manifest_stale",
            "That listing is of an earlier version of the folder or has expired; list the folder again.",
        ));
    }
    let e: Value = row
        .try_get::<Option<&str>, _>("entry")?
        .map(serde_json::from_str)
        .transpose()
        .map_err(|_| Problem::Internal)?
        .ok_or(Problem::Missing)?;
    if e["kind"] != want {
        return Err(Problem::ValidationDetail(
            format!(
                "entryId must name a {} of the listing.",
                if want == "file" { "file" } else { "directory" }
            ),
            json!([{"path":"entryId","message":format!("not a {want}")}]),
        ));
    }
    sqlx::query(
        "UPDATE folder_manifests SET last_used_at = now() WHERE id = $1::text::uuid AND last_used_at < now()",
    )
    .bind(manifest)
    .execute(&mut **tx)
    .await?;
    e["name"]
        .as_str()
        .map(str::to_owned)
        .ok_or(Problem::Internal)
}

pub(super) async fn request(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((project, handle)): Path<(String, String)>,
    req: Request,
) -> Response {
    let result = async move {
        let mut ctx = scope(&app, req.headers(), None, "project.read").await?;
        let project = uuid_param("projectId", &project)?;
        let handle = handle_param(&handle)?;
        let obj = input::object(&req)?;
        let mut errors = Vec::new();
        input::choice(
            "kind",
            obj.get("kind"),
            &["manifest", "preview", "pinned"],
            &mut errors,
        );
        let kind = obj.get("kind").and_then(Value::as_str).unwrap_or("");
        let (mut manifest, mut entry_id, mut pin) = (None, None, None);
        match kind {
            "manifest" => {
                if obj.contains_key("manifestId") || obj.contains_key("entryId") {
                    manifest = uuid_field(obj, "manifestId", &mut errors);
                    entry_id = uuid_field(obj, "entryId", &mut errors);
                }
                strict(obj, &["kind", "manifestId", "entryId"], &mut errors);
            }
            "preview" => {
                manifest = uuid_field(obj, "manifestId", &mut errors);
                entry_id = uuid_field(obj, "entryId", &mut errors);
                strict(obj, &["kind", "manifestId", "entryId"], &mut errors);
            }
            "pinned" => {
                pin = uuid_field(obj, "pinId", &mut errors);
                strict(obj, &["kind", "pinId"], &mut errors);
            }
            _ => {}
        }
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        if kind != "manifest" && !preview_available() {
            return Err(read_problem(
                "preview_unavailable",
                "This deployment has no approved private path to deliver file contents to your browser, so nothing was requested from the installation. Listing folders still works.",
            ));
        }
        let company = project_company(&mut ctx.tx, &project).await?;
        let root = active_root(&mut ctx.tx, &company, &handle)
            .await?
            .ok_or(Problem::Missing)?;
        let root_id: String = root.try_get("id")?;
        let (grant, grant_version): (String, i32) = sqlx::query_as(
            "SELECT id::text, version FROM project_folder_grants
              WHERE project_id=$1::text::uuid AND root_id=$2::text::uuid AND revoked_at IS NULL",
        )
        .bind(&project)
        .bind(&root_id)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
        if root.try_get::<&str, _>("installation_status")? != "active" {
            return Err(read_problem(
                "folder_root_inactive",
                "The installation that registered this folder is revoked; nothing was requested.",
            ));
        }
        let generation: i32 = root.try_get("generation")?;
        let mut target = Target {
            manifest: manifest.clone(),
            entry: entry_id.clone(),
            path: String::new(),
            pin: None,
            expected: None,
            generation,
            installation: root.try_get("installation_id")?,
            pool: root.try_get("pool_id")?,
        };
        match (kind, &manifest, &entry_id, &pin) {
            ("manifest", Some(m), Some(e), _) => {
                target.path = entry(&mut ctx.tx, &root_id, generation, m, e, "directory").await?;
            }
            ("preview", Some(m), Some(e), _) => {
                target.path = entry(&mut ctx.tx, &root_id, generation, m, e, "file").await?;
            }
            ("pinned", _, _, Some(p)) => {
                let row = sqlx::query(
                    "SELECT p.name, p.digest, p.root_generation, p.installation_id::text, p.pool_id::text
                       FROM task_folder_pins p
                      WHERE p.id = $1::text::uuid AND p.project_id = $2::text::uuid AND p.root_id = $3::text::uuid",
                )
                .bind(p)
                .bind(&project)
                .bind(&root_id)
                .fetch_optional(&mut *ctx.tx)
                .await?
                .ok_or(Problem::Missing)?;
                let pinned_installation: String = row.try_get("installation_id")?;
                if pinned_installation != target.installation {
                    return Err(read_problem(
                        "folder_root_inactive",
                        "The pinned revision was captured by an installation that no longer serves this folder.",
                    ));
                }
                target.path = row.try_get("name")?;
                target.expected = Some(row.try_get("digest")?);
                target.generation = row.try_get("root_generation")?;
                target.pin = Some(p.clone());
                target.pool = row.try_get("pool_id")?;
            }
            _ => {}
        }
        let read: String = sqlx::query_scalar(
            "INSERT INTO folder_reads (tenant_id, company_id, project_id, actor_id, grant_id, grant_version,
                root_id, root_generation, pool_id, target_installation_id, kind, manifest_id, entry_id,
                target_path, pin_id, expected_digest, expires_at)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6,
                     $7::text::uuid,$8,$9::text::uuid,$10::text::uuid,$11,$12::text::uuid,$13::text::uuid,
                     $14,$15::text::uuid,$16, now() + interval '5 minutes')
             RETURNING id::text",
        )
        .bind(&ctx.tenant)
        .bind(&company)
        .bind(&project)
        .bind(&ctx.user)
        .bind(&grant)
        .bind(grant_version)
        .bind(&root_id)
        .bind(target.generation)
        .bind(&target.pool)
        .bind(&target.installation)
        .bind(kind)
        .bind(&target.manifest)
        .bind(&target.entry)
        .bind(&target.path)
        .bind(&target.pin)
        .bind(&target.expected)
        .fetch_one(&mut *ctx.tx)
        .await?;
        let body = describe(&mut ctx.tx, &read).await?;
        ctx.tx.commit().await?;
        Ok((StatusCode::ACCEPTED, Entity(body)).into_response())
    }
    .await;
    respond(&id, result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dispositions_distinguish_every_state() {
        assert_eq!(disposition("queued", None, false, true, true), "pending");
        assert_eq!(disposition("leased", None, false, true, false), "offline");
        assert_eq!(disposition("queued", None, true, true, true), "expired");
        assert_eq!(disposition("queued", None, false, false, true), "revoked");
        assert_eq!(
            disposition("completed", Some("ready"), true, true, false),
            "ready"
        );
        assert_eq!(
            disposition("completed", Some("empty"), false, true, true),
            "empty"
        );
        assert_eq!(
            disposition("completed", Some("ready"), false, false, true),
            "revoked"
        );
        assert_eq!(
            disposition("failed", Some("changed"), false, false, true),
            "changed"
        );
        assert_eq!(
            disposition("failed", Some("unsupported"), false, true, true),
            "unsupported"
        );
        assert_eq!(
            disposition("expired", Some("expired"), true, true, true),
            "expired"
        );
    }

    #[test]
    fn preview_text_must_match_its_claimed_size() {
        let mut errors = vec![];
        let mut r = json!({"previewBytes": 5, "text": "hello"})
            .as_object()
            .unwrap()
            .clone();
        assert_eq!(preview_text(&mut r, &mut errors).as_deref(), Some("hello"));
        assert!(!r.contains_key("text"));
        assert!(errors.is_empty());
        let mut r = json!({"previewBytes": 4, "text": "hello"})
            .as_object()
            .unwrap()
            .clone();
        assert_eq!(preview_text(&mut r, &mut errors), None);
        assert_eq!(errors.len(), 1);
        let mut r = json!({"previewBytes": 1, "text": "\u{0}"})
            .as_object()
            .unwrap()
            .clone();
        assert_eq!(preview_text(&mut r, &mut errors), None);
    }
}
