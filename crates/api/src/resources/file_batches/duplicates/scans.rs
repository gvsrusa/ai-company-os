//! Scans, cleanup review and confirmation. A scan covers selected roots the project may read now;
//! groups come only from verified digests the installations reported; a cleanup binds the copy
//! to keep and every removal to installation, root generation, grant revision, relative path and
//! digest, then stages one guarded delete batch per destination root.
use super::super::super::change::Change;
use super::*;
use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
};
use std::collections::{BTreeMap, HashMap, HashSet};

/// At most this many roots per scan, removals per cleanup and groups shown.
const ROOTS: usize = 20;
const REMOVALS: usize = 50;
const GROUPS: usize = 200;

/// A root granted to the project, with what it may do now.
struct RootInfo {
    id: String,
    handle: String,
    label: String,
    generation: i32,
    installation: String,
    pool: String,
    usable: bool,
    read: (String, i32),
    stage: Option<(String, i32)>,
    publish: bool,
    caps: Vec<String>,
}

impl RootInfo {
    fn has(&self, cap: &str) -> bool {
        self.caps.iter().any(|c| c == cap)
    }
}

async fn roots_of(tx: &mut Tx, project: &str) -> Result<Vec<RootInfo>, Problem> {
    sqlx::query(
        "SELECT f.id::text, f.handle::text, f.label, f.generation, f.installation_id::text,
                f.pool_id::text, g.id::text AS read_grant, g.version AS read_version,
                (g.revoked_at IS NULL AND f.status = 'active' AND i.status = 'active') AS usable,
                (SELECT w.id::text || ':' || w.version FROM project_folder_write_grants w
                  WHERE w.tenant_id = g.tenant_id AND w.project_id = g.project_id
                    AND w.root_id = g.root_id AND w.capability = 'stage'
                    AND public.file_batch_grant_current(w.tenant_id, w.id, w.version, 'stage')) AS stage,
                EXISTS (SELECT 1 FROM project_folder_write_grants w
                  WHERE w.tenant_id = g.tenant_id AND w.project_id = g.project_id
                    AND w.root_id = g.root_id AND w.capability = 'publish'
                    AND public.file_batch_grant_current(w.tenant_id, w.id, w.version, 'publish')) AS publish,
                coalesce(c.capabilities, '{}') AS caps
           FROM project_folder_grants g
           JOIN folder_roots f ON f.tenant_id = g.tenant_id AND f.id = g.root_id
           JOIN worker_installations i ON i.tenant_id = f.tenant_id AND i.id = f.installation_id
           LEFT JOIN folder_installation_capabilities c
             ON c.tenant_id = i.tenant_id AND c.installation_id = i.id
          WHERE g.project_id = $1::text::uuid
          ORDER BY f.label, f.handle",
    )
    .bind(project)
    .fetch_all(&mut **tx)
    .await?
    .iter()
    .map(|r| {
        let stage = r
            .try_get::<Option<String>, _>("stage")?
            .and_then(|s| {
                let (id, v) = s.split_once(':')?;
                Some((id.to_owned(), v.parse().ok()?))
            });
        Ok(RootInfo {
            id: r.try_get("id")?,
            handle: r.try_get("handle")?,
            label: r.try_get("label")?,
            generation: r.try_get("generation")?,
            installation: r.try_get("installation_id")?,
            pool: r.try_get("pool_id")?,
            usable: r.try_get("usable")?,
            read: (r.try_get("read_grant")?, r.try_get("read_version")?),
            stage,
            publish: r.try_get("publish")?,
            caps: r.try_get("caps")?,
        })
    })
    .collect()
}

// ------------------------------------------------------------------ create

pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(project): Path<String>,
    req: Request,
) -> Response {
    let rid = id.clone();
    let result = async move {
        // A scan reads and changes nothing: anyone who may read the project's folders may scan.
        let mut ctx = scope(&app, req.headers(), None, "project.read").await?;
        let project = uuid_param("projectId", &project)?;
        let obj = input::object(&req)?;
        let mut errors = Vec::new();
        let mut handles: Vec<String> = Vec::new();
        match obj.get("rootHandles").and_then(Value::as_array) {
            Some(list) if (1..=ROOTS).contains(&list.len()) => {
                for (n, v) in list.iter().enumerate() {
                    match v.as_str().and_then(crate::http::parsed_uuid) {
                        Some(u) if !handles.contains(&u.to_string()) => handles.push(u.to_string()),
                        _ => errors.push(issue(&format!("rootHandles.{n}"), "A distinct folder handle")),
                    }
                }
            }
            _ => errors.push(issue("rootHandles", &format!("1-{ROOTS} folder handles"))),
        }
        input::check_keys(obj, &["rootHandles"], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let company = project_company(&mut ctx.tx, &project).await?;
        let roots = roots_of(&mut ctx.tx, &project).await?;
        let mut by_installation: BTreeMap<(String, String), Vec<&RootInfo>> = BTreeMap::new();
        let mut unsupported = Vec::new();
        for h in &handles {
            let Some(r) = roots.iter().find(|r| &r.handle == h && r.usable) else {
                return Err(Problem::Missing);
            };
            if !r.has("dedup-guard-v1") {
                unsupported.push(issue("rootHandles", &format!("{} cannot be scanned by its installation", r.label)));
            }
            by_installation
                .entry((r.installation.clone(), r.pool.clone()))
                .or_default()
                .push(r);
        }
        if !unsupported.is_empty() {
            return Err(Problem::CodedConflict(
                "file_duplicate_scan_unsupported",
                "A selected folder's installation does not support duplicate scans (dedup-guard-v1); nothing was scanned.".into(),
                Some(json!(unsupported)),
            ));
        }
        let scan: String = sqlx::query_scalar("SELECT gen_random_uuid()::text")
            .fetch_one(&mut *ctx.tx)
            .await?;
        for ((installation, pool), list) in &by_installation {
            let part: String = sqlx::query_scalar(
                "INSERT INTO file_duplicate_scans (tenant_id, scan_id, company_id, project_id, actor_id,
                    pool_id, installation_id, expires_at)
                 VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,
                         $6::text::uuid,$7::text::uuid, now() + interval '5 minutes')
                 RETURNING id::text",
            )
            .bind(&ctx.tenant)
            .bind(&scan)
            .bind(&company)
            .bind(&project)
            .bind(&ctx.user)
            .bind(pool)
            .bind(installation)
            .fetch_one(&mut *ctx.tx)
            .await?;
            for r in list {
                sqlx::query(
                    "INSERT INTO file_duplicate_scan_roots (tenant_id, part_id, project_id, root_id,
                        root_generation, grant_id, grant_version)
                     VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,
                             $6::text::uuid,$7)",
                )
                .bind(&ctx.tenant)
                .bind(&part)
                .bind(&project)
                .bind(&r.id)
                .bind(r.generation)
                .bind(&r.read.0)
                .bind(r.read.1)
                .execute(&mut *ctx.tx)
                .await?;
            }
        }
        Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id: &rid,
            key: &scan,
            kind: "file_duplicate_scan",
            version: 1,
        }
        .record(
            &mut ctx.tx,
            "file_duplicate_scan.requested",
            "FileDuplicateScanRequested",
            json!({"projectId": project, "roots": handles.len()}),
            json!({"projectId": project, "companyId": company}),
        )
        .await?;
        let body = describe(&mut ctx.tx, &scan, &ctx.role).await?;
        ctx.tx.commit().await?;
        let mut r = Entity(body).into_response();
        *r.status_mut() = StatusCode::ACCEPTED;
        Ok(r)
    }
    .await;
    respond(&id, result)
}

// ------------------------------------------------------------------ describe

/// One scanned file, as an installation reported it, with its folder.
#[derive(Clone)]
struct Member {
    part: String,
    installation: String,
    handle: String,
    label: String,
    generation: i32,
    path: String,
    size: i64,
    digest: String,
    file_id: String,
}

struct Part {
    id: String,
    project: String,
    installation: String,
    status: String,
    outcome: Option<String>,
    reason: Option<String>,
    created: String,
    roots: Vec<(String, String, i32)>,
    result: Option<Value>,
}

async fn parts(tx: &mut Tx, scan: &str) -> Result<Vec<Part>, Problem> {
    let rows = sqlx::query(concat!(
        "SELECT s.id::text, s.project_id::text, s.installation_id::text, s.status, s.outcome,
                s.reason, s.result::text AS result, ",
        iso!("s.created_at"),
        " AS created FROM file_duplicate_scans s WHERE s.scan_id = $1::text::uuid
          ORDER BY s.installation_id"
    ))
    .bind(scan)
    .fetch_all(&mut **tx)
    .await?;
    if rows.is_empty() {
        return Err(Problem::Missing);
    }
    let ids: Vec<String> = rows
        .iter()
        .map(|r| r.try_get::<String, _>("id"))
        .collect::<Result<_, _>>()?;
    let mut roots: HashMap<String, Vec<(String, String, i32)>> = HashMap::new();
    for r in sqlx::query(
        "SELECT r.part_id::text, f.handle::text, f.label, r.root_generation
           FROM file_duplicate_scan_roots r
           JOIN folder_roots f ON f.tenant_id = r.tenant_id AND f.id = r.root_id
          WHERE r.part_id = ANY($1::text[]::uuid[]) ORDER BY f.label, f.handle",
    )
    .bind(&ids)
    .fetch_all(&mut **tx)
    .await?
    {
        roots.entry(r.try_get("part_id")?).or_default().push((
            r.try_get("handle")?,
            r.try_get("label")?,
            r.try_get("root_generation")?,
        ));
    }
    rows.iter()
        .map(|r| {
            let id: String = r.try_get("id")?;
            Ok(Part {
                roots: roots.remove(&id).unwrap_or_default(),
                id,
                project: r.try_get("project_id")?,
                installation: r.try_get("installation_id")?,
                status: r.try_get("status")?,
                outcome: r.try_get("outcome")?,
                reason: r.try_get("reason")?,
                created: r.try_get("created")?,
                result: r
                    .try_get::<Option<String>, _>("result")?
                    .and_then(|t| serde_json::from_str(&t).ok()),
            })
        })
        .collect()
}

/// Every reported file of the completed parts, keyed to the root and generation scanned.
fn members(parts: &[Part]) -> Vec<Member> {
    let mut out = Vec::new();
    for p in parts.iter().filter(|p| p.status == "completed") {
        let Some(files) = p.result.as_ref().and_then(|r| r["files"].as_array()) else {
            continue;
        };
        for f in files {
            let handle = f["rootHandle"].as_str().unwrap_or_default();
            let Some((_, label, generation)) = p.roots.iter().find(|(h, _, _)| h == handle) else {
                continue;
            };
            out.push(Member {
                part: p.id.clone(),
                installation: p.installation.clone(),
                handle: handle.to_owned(),
                label: label.clone(),
                generation: *generation,
                path: f["path"].as_str().unwrap_or_default().to_owned(),
                size: f["sizeBytes"].as_i64().unwrap_or_default(),
                digest: f["digest"].as_str().unwrap_or_default().to_owned(),
                file_id: f["fileId"].as_str().unwrap_or_default().to_owned(),
            });
        }
    }
    out
}

fn partial(coverage: &Value) -> bool {
    ["entryLimit", "byteLimit", "timeLimit", "resultsTruncated"]
        .iter()
        .any(|k| coverage[*k] == json!(true))
        || coverage["unreadable"].as_u64().unwrap_or(0) > 0
        || coverage["skippedLarge"].as_u64().unwrap_or(0) > 0
}

/// Whether removals in this root can be staged and published for the caller now.
fn removable(r: &RootInfo, generation: i32, writer: bool) -> bool {
    writer
        && r.usable
        && r.generation == generation
        && r.stage.is_some()
        && r.publish
        && r.has("dedup-guard-v1")
        && r.has("batch-ops-v2")
}

fn outcome_of(status: Option<&str>) -> Option<&'static str> {
    Some(match status? {
        "applied" => "confirmed",
        "untouched" | "changed_source" | "changed_destination" | "refused" => "refused",
        "needs_inspection" => "reconciliation",
        _ => return None,
    })
}

async fn describe(tx: &mut Tx, scan: &str, role: &str) -> Result<Value, Problem> {
    let parts = parts(tx, scan).await?;
    let project = parts[0].project.clone();
    let roots = roots_of(tx, &project).await?;
    let writer = aicos_authz::can(role, "task.write");
    let open = parts
        .iter()
        .any(|p| matches!(p.status.as_str(), "queued" | "leased"));
    let done: Vec<&Part> = parts.iter().filter(|p| p.status == "completed").collect();
    let state = if open {
        "scanning"
    } else if done.is_empty() {
        "failed"
    } else if done.len() < parts.len()
        || done
            .iter()
            .any(|p| p.result.as_ref().is_some_and(|r| partial(&r["coverage"])))
    {
        "partial"
    } else {
        "complete"
    };
    // Roots of the project this scan does not cover, and why.
    let mut unscanned = Vec::new();
    for r in &roots {
        let part = parts
            .iter()
            .find(|p| p.roots.iter().any(|(h, _, _)| h == &r.handle));
        let reason = match part {
            Some(p) if p.status == "completed" => continue,
            Some(p) if matches!(p.status.as_str(), "queued" | "leased") => "scanning",
            Some(p) => match p.outcome.as_deref() {
                Some("revoked") => "revoked",
                Some("refused") => "refused",
                _ => "expired",
            },
            None if !r.usable => "inactive",
            None if !r.has("dedup-guard-v1") => "unsupported",
            None => "not_selected",
        };
        unscanned.push(json!({"rootHandle": r.handle, "label": r.label, "reason": reason}));
    }
    // Groups of identical files (same size and verified digest).
    let mut grouped: BTreeMap<(std::cmp::Reverse<i64>, String), Vec<Member>> = BTreeMap::new();
    for m in members(&parts) {
        grouped
            .entry((std::cmp::Reverse(m.size), m.digest.clone()))
            .or_default()
            .push(m);
    }
    grouped.retain(|_, v| v.len() > 1);
    let truncated = grouped.len() > GROUPS;
    let groups: Vec<Value> = grouped
        .into_iter()
        .take(GROUPS)
        .map(|((std::cmp::Reverse(size), digest), mut list)| {
            list.sort_by(|a, b| {
                (&a.label, &a.handle, &a.path).cmp(&(&b.label, &b.handle, &b.path))
            });
            let installations: HashSet<&str> =
                list.iter().map(|m| m.installation.as_str()).collect();
            let info = |m: &Member| roots.iter().find(|r| r.handle == m.handle);
            let cleanup = if !write_back_available() {
                "unavailable"
            } else if installations.len() > 1 {
                "cross_installation"
            } else if !list
                .iter()
                .filter_map(info)
                .any(|r| r.has("dedup-guard-v1") && r.has("batch-ops-v2"))
            {
                "unsupported"
            } else if !list
                .iter()
                .any(|m| info(m).is_some_and(|r| removable(r, m.generation, writer)))
            {
                "not_permitted"
            } else {
                "available"
            };
            json!({
                "digest": digest,
                "sizeBytes": size,
                "cleanup": cleanup,
                "members": list.iter().map(|m| json!({
                    "partId": m.part,
                    "installationId": m.installation,
                    "rootHandle": m.handle,
                    "label": m.label,
                    "generation": m.generation,
                    "path": m.path,
                    "fileId": m.file_id,
                    "removable": cleanup == "available"
                        && info(m).is_some_and(|r| removable(r, m.generation, writer)),
                })).collect::<Vec<_>>(),
            })
        })
        .collect();
    // Cleanups staged from this scan, each with its per-path outcomes.
    let part_ids: Vec<String> = parts.iter().map(|p| p.id.clone()).collect();
    let guards = sqlx::query(concat!(
        "SELECT g.batch_id::text, b.status, b.version, f.handle::text, f.label,
                s.handle::text AS survivor_handle, g.survivor_path, g.review_digest, ",
        iso!("g.created_at"),
        " AS created
           FROM file_batch_survivor_guards g
           JOIN file_batches b ON b.tenant_id = g.tenant_id AND b.id = g.batch_id
           JOIN folder_roots f ON f.tenant_id = b.tenant_id AND f.id = b.root_id
           JOIN folder_roots s ON s.tenant_id = g.tenant_id AND s.id = g.survivor_root_id
          WHERE g.scan_part_id = ANY($1::text[]::uuid[])
          ORDER BY g.created_at, f.label, f.handle"
    ))
    .bind(&part_ids)
    .fetch_all(&mut **tx)
    .await?;
    let batch_ids: Vec<String> = guards
        .iter()
        .map(|g| g.try_get::<String, _>("batch_id"))
        .collect::<Result<_, _>>()?;
    let mut ops: HashMap<String, Vec<Value>> = HashMap::new();
    for o in sqlx::query(
        "SELECT o.batch_id::text, o.id::text, o.sources[1] AS path, o.check_state,
                (SELECT r.status FROM file_batch_receipts r
                   JOIN file_batch_attempts a ON a.tenant_id = r.tenant_id AND a.id = r.attempt_id
                  WHERE r.tenant_id = o.tenant_id AND r.operation_id = o.id AND r.status <> 'pending'
                  ORDER BY a.number DESC LIMIT 1) AS latest
           FROM file_batch_operations o
          WHERE o.batch_id = ANY($1::text[]::uuid[]) ORDER BY o.ordinal",
    )
    .bind(&batch_ids)
    .fetch_all(&mut **tx)
    .await?
    {
        let latest: Option<String> = o.try_get("latest")?;
        ops.entry(o.try_get("batch_id")?).or_default().push(json!({
            "operationId": o.try_get::<&str,_>("id")?,
            "path": o.try_get::<&str,_>("path")?,
            "check": o.try_get::<Option<&str>,_>("check_state")?,
            "receipt": latest,
            "outcome": outcome_of(latest.as_deref()),
        }));
    }
    let cleanups = guards
        .iter()
        .map(|g| {
            let batch: String = g.try_get("batch_id")?;
            Ok(json!({
                "batchId": batch,
                "status": g.try_get::<&str,_>("status")?,
                "version": g.try_get::<i32,_>("version")?,
                "rootHandle": g.try_get::<&str,_>("handle")?,
                "label": g.try_get::<&str,_>("label")?,
                "survivor": {
                    "rootHandle": g.try_get::<&str,_>("survivor_handle")?,
                    "path": g.try_get::<&str,_>("survivor_path")?,
                },
                "reviewDigest": g.try_get::<&str,_>("review_digest")?,
                "createdAt": g.try_get::<&str,_>("created")?,
                "removals": ops.remove(&batch).unwrap_or_default(),
            }))
        })
        .collect::<Result<Vec<_>, Problem>>()?;
    Ok(json!({
        "id": scan,
        "projectId": project,
        "createdAt": parts[0].created,
        "state": state,
        "parts": parts.iter().map(|p| json!({
            "id": p.id,
            "installationId": p.installation,
            "status": p.status,
            "outcome": p.outcome,
            "reason": p.reason,
            "roots": p.roots.iter().map(|(h, l, g)| json!({"rootHandle": h, "label": l, "generation": g})).collect::<Vec<_>>(),
            "coverage": p.result.as_ref().map(|r| r["coverage"].clone()),
        })).collect::<Vec<_>>(),
        "unscanned": unscanned,
        "groups": groups,
        "groupsTruncated": truncated,
        "cleanups": cleanups,
        "writeBack": availability(),
        "writePermitted": writer,
    }))
}

pub(super) async fn get(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(scan): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let scan = uuid_param("scanId", &scan)?;
        let body = describe(&mut ctx.tx, &scan, &ctx.role).await?;
        ctx.tx.commit().await?;
        Ok(ok_json(body))
    }
    .await;
    respond(&id, result)
}

// ------------------------------------------------------------------ review

/// A file named by a person: a folder handle and a relative path.
fn pick(v: Option<&Value>, at: &str, errors: &mut Vec<Value>) -> Option<(String, String)> {
    let Some(obj) = v.and_then(Value::as_object) else {
        errors.push(issue(at, "Expected {rootHandle, path}"));
        return None;
    };
    let mut local = Vec::new();
    input::check_keys(obj, &["rootHandle", "path"], &mut local);
    let handle = uuid_field(obj, "rootHandle", &mut local);
    let path = string_field(obj, "path", &mut local).map(str::to_owned);
    if path.as_deref().is_some_and(|p| !valid_path(p)) {
        local.push(issue("path", "A relative path inside the folder"));
    }
    let ok = local.is_empty();
    errors.extend(local.into_iter().map(|mut e| {
        let p = e["path"].as_str().unwrap_or_default().to_owned();
        e["path"] = json!(format!("{at}.{p}"));
        e
    }));
    if ok { Some((handle?, path?)) } else { None }
}

struct Selection {
    survivor: (String, String),
    removals: Vec<(String, String)>,
}

fn selection(obj: &Map<String, Value>, errors: &mut Vec<Value>) -> Option<Selection> {
    let survivor = pick(obj.get("survivor"), "survivor", errors);
    let mut removals = Vec::new();
    match obj.get("removals").and_then(Value::as_array) {
        Some(list) if (1..=REMOVALS).contains(&list.len()) => {
            for (n, v) in list.iter().enumerate() {
                if let Some(r) = pick(Some(v), &format!("removals.{n}"), errors) {
                    removals.push(r);
                }
            }
        }
        _ => errors.push(issue("removals", &format!("1-{REMOVALS} files to remove"))),
    }
    Some(Selection {
        survivor: survivor?,
        removals,
    })
}

/// One destination root's removals.
struct RootBatch<'a> {
    root: &'a RootInfo,
    generation: i32,
    paths: Vec<String>,
}

struct Review<'a> {
    part: String,
    installation: String,
    survivor_root: &'a RootInfo,
    survivor: Member,
    batches: Vec<RootBatch<'a>>,
    digest: String,
}

fn base(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn invalid_selection(errors: Vec<Value>) -> Problem {
    Problem::CodedConflict(
        "file_duplicate_selection_invalid",
        "The selection is not a set of distinct identical copies of the file to keep from this scan; nothing was staged.".into(),
        Some(json!(errors)),
    )
}

/// Check a selection against the scan and every grant, root and installation as they are now.
fn review<'a>(
    parts: &[Part],
    roots: &'a [RootInfo],
    sel: &Selection,
) -> Result<Review<'a>, Problem> {
    if !write_back_available() {
        return Err(unavailable());
    }
    let all = members(parts);
    let find = |(h, p): &(String, String)| all.iter().find(|m| &m.handle == h && &m.path == p);
    let Some(survivor) = find(&sel.survivor).cloned() else {
        return Err(invalid_selection(vec![issue(
            "survivor",
            "The file to keep is not a scanned copy in this scan",
        )]));
    };
    let mut errors = Vec::new();
    let mut seen_paths = HashSet::new();
    let mut seen_ids = HashSet::from([survivor.file_id.clone()]);
    let mut chosen: Vec<Member> = Vec::new();
    for (n, r) in sel.removals.iter().enumerate() {
        let at = format!("removals.{n}");
        let Some(m) = find(r) else {
            errors.push(issue(&at, "Not a scanned copy in this scan"));
            continue;
        };
        if m.handle == survivor.handle && m.path == survivor.path {
            errors.push(issue(&at, "The file to keep cannot also be removed"));
        } else if m.digest != survivor.digest || m.size != survivor.size {
            errors.push(issue(&at, "Not an identical copy of the file to keep"));
        } else if m.installation != survivor.installation {
            errors.push(issue(
                &at,
                "On another installation: the survivor guard cannot be proven across machines",
            ));
        } else if !seen_paths.insert((m.handle.clone(), m.path.clone())) {
            errors.push(issue(&at, "Named twice"));
        } else if !seen_ids.insert(m.file_id.clone()) {
            errors.push(issue(
                &at,
                "Another name of the file to keep or of another selected file (a hard link)",
            ));
        } else {
            chosen.push(m.clone());
        }
    }
    if !errors.is_empty() {
        return Err(invalid_selection(errors));
    }
    let info = |h: &str| roots.iter().find(|r| r.handle == h);
    let changed = || {
        coded(
            "folder_grant_changed",
            "A folder was revoked, replaced or reconfigured since it was scanned; scan again. Nothing was staged.",
        )
    };
    let survivor_root = info(&survivor.handle).ok_or_else(changed)?;
    if !survivor_root.usable || survivor_root.generation != survivor.generation {
        return Err(changed());
    }
    let mut batches: Vec<RootBatch> = Vec::new();
    for m in &chosen {
        let r = info(&m.handle).ok_or_else(changed)?;
        if !r.usable || r.generation != m.generation {
            return Err(changed());
        }
        if !(r.has("dedup-guard-v1") && r.has("batch-ops-v2")) {
            return Err(coded(
                "file_duplicate_guard_unavailable",
                "The installation does not prove the survivor guard and private write-back; the group stays inspectable but nothing can be removed.",
            ));
        }
        if r.stage.is_none() || !r.publish {
            return Err(Problem::Refused(
                StatusCode::FORBIDDEN,
                "folder_write_grant_required",
                format!(
                    "This project has no current stage and publish grant for {}; an owner or admin grants it. Nothing was staged.",
                    r.label
                ),
            ));
        }
        match batches.iter_mut().find(|b| b.root.handle == r.handle) {
            Some(b) => b.paths.push(m.path.clone()),
            None => batches.push(RootBatch {
                root: r,
                generation: m.generation,
                paths: vec![m.path.clone()],
            }),
        }
    }
    batches.sort_by(|a, b| a.root.handle.cmp(&b.root.handle));
    for b in &mut batches {
        b.paths.sort();
    }
    let guard = Guard {
        handle: survivor.handle.clone(),
        generation: survivor.generation,
        path: survivor.path.clone(),
        digest: survivor.digest.clone(),
        size: survivor.size,
    };
    // Every removal bound to its root generation and grant revisions, path and digest.
    let mut paths = Vec::new();
    for b in &batches {
        let stage = b.root.stage.as_ref().map_or(0, |s| s.1);
        for p in &b.paths {
            paths.push((
                format!(
                    "{}:{}:{}:{}",
                    b.root.handle, b.generation, b.root.read.1, stage
                ),
                survivor.digest.clone(),
                "absent".to_owned(),
                p.clone(),
            ));
        }
    }
    let digest = reviewed_digest(
        "file-duplicate-removal",
        &survivor.installation,
        &survivor.handle,
        survivor.generation,
        &format!("{}:{}", survivor.part, survivor_root.read.1),
        Some(&guard),
        &paths,
    );
    Ok(Review {
        part: survivor.part.clone(),
        installation: survivor.installation.clone(),
        survivor_root,
        survivor,
        batches,
        digest,
    })
}

fn preview_body(scan: &str, r: &Review) -> Value {
    json!({
        "scanId": scan,
        "reviewDigest": r.digest,
        "digest": r.survivor.digest,
        "sizeBytes": r.survivor.size,
        "installationId": r.installation,
        "survivor": {
            "rootHandle": r.survivor.handle,
            "label": r.survivor.label,
            "generation": r.survivor.generation,
            "path": r.survivor.path,
        },
        "batches": r.batches.iter().map(|b| json!({
            "rootHandle": b.root.handle,
            "label": b.root.label,
            "generation": b.generation,
            "removals": b.paths.iter().map(|p| json!({"path": p, "confirmName": base(p)})).collect::<Vec<_>>(),
        })).collect::<Vec<_>>(),
    })
}

pub(super) async fn preview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(scan): Path<String>,
    req: Request,
) -> Response {
    let result = async move {
        let mut ctx = scope(&app, req.headers(), None, "task.write").await?;
        let scan = uuid_param("scanId", &scan)?;
        let obj = input::object(&req)?;
        let mut errors = Vec::new();
        let sel = selection(obj, &mut errors);
        input::check_keys(obj, &["survivor", "removals"], &mut errors);
        let Some(sel) = sel.filter(|_| errors.is_empty()) else {
            return Err(input::invalid(errors));
        };
        let parts = parts(&mut ctx.tx, &scan).await?;
        let roots = roots_of(&mut ctx.tx, &parts[0].project).await?;
        let body = preview_body(&scan, &review(&parts, &roots, &sel)?);
        ctx.tx.commit().await?;
        Ok(ok_json(body))
    }
    .await;
    respond(&id, result)
}

// ------------------------------------------------------------------ confirm

async fn cleanup_of(
    tx: &mut Tx,
    project: &str,
    key: &str,
) -> Result<Option<(String, Value)>, Problem> {
    let rows = sqlx::query(
        "SELECT g.review_digest, g.batch_id::text, f.handle::text, f.label,
                (SELECT count(*) FROM file_batch_operations o
                  WHERE o.tenant_id = b.tenant_id AND o.batch_id = b.id)::int AS n
           FROM file_batch_survivor_guards g
           JOIN file_batches b ON b.tenant_id = g.tenant_id AND b.id = g.batch_id
           JOIN folder_roots f ON f.tenant_id = b.tenant_id AND f.id = b.root_id
          WHERE g.project_id = $1::text::uuid AND g.request_key = $2
          ORDER BY f.handle",
    )
    .bind(project)
    .bind(key)
    .fetch_all(&mut **tx)
    .await?;
    let Some(first) = rows.first() else {
        return Ok(None);
    };
    let digest: String = first.try_get("review_digest")?;
    let batches = rows
        .iter()
        .map(|r| {
            Ok(json!({
                "batchId": r.try_get::<&str,_>("batch_id")?,
                "rootHandle": r.try_get::<&str,_>("handle")?,
                "label": r.try_get::<&str,_>("label")?,
                "operationCount": r.try_get::<i32,_>("n")?,
            }))
        })
        .collect::<Result<Vec<_>, Problem>>()?;
    Ok(Some((digest, json!(batches))))
}

pub(super) async fn confirm(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(scan): Path<String>,
    req: Request,
) -> Response {
    let rid = id.clone();
    let result = async move {
        let mut ctx = scope(&app, req.headers(), None, "task.write").await?;
        let scan = uuid_param("scanId", &scan)?;
        let key = idempotency_key(req.headers())?;
        let obj = input::object(&req)?;
        let mut errors = Vec::new();
        let sel = selection(obj, &mut errors);
        let reviewed = string_field(obj, "reviewDigest", &mut errors).map(str::to_owned);
        if reviewed.as_deref().is_some_and(|d| !input::content_digest(d)) {
            errors.push(issue("reviewDigest", "Expected sha256:<64 lowercase hex>"));
        }
        let mut confirmations: HashMap<(String, String), String> = HashMap::new();
        match obj.get("confirmations").and_then(Value::as_array) {
            Some(list) if list.len() <= REMOVALS => {
                for (n, c) in list.iter().enumerate() {
                    let at = format!("confirmations.{n}");
                    let Some(c) = c.as_object() else {
                        errors.push(issue(&at, "Expected {rootHandle, path, name}"));
                        continue;
                    };
                    input::check_keys(c, &["rootHandle", "path", "name"], &mut errors);
                    let h = uuid_field(c, "rootHandle", &mut errors);
                    let p = string_field(c, "path", &mut errors).map(str::to_owned);
                    let name = string_field(c, "name", &mut errors).map(str::to_owned);
                    if let (Some(h), Some(p), Some(name)) = (h, p, name)
                        && confirmations.insert((h, p), name).is_some()
                    {
                        errors.push(issue(&at, "One confirmation per removal"));
                    }
                }
            }
            _ => errors.push(issue("confirmations", &format!("At most {REMOVALS} confirmations"))),
        }
        input::check_keys(obj, &["survivor", "removals", "reviewDigest", "confirmations"], &mut errors);
        let (Some(sel), Some(reviewed)) = (sel, reviewed) else {
            return Err(input::invalid(errors));
        };
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let parts = parts(&mut ctx.tx, &scan).await?;
        let project = parts[0].project.clone();
        sqlx::query("SELECT pg_advisory_xact_lock(hashtext('file_duplicates:' || $1 || ':' || $2))")
            .bind(&project)
            .bind(&key)
            .execute(&mut *ctx.tx)
            .await?;
        // A replay of the same confirmation answers with the batches it staged.
        if let Some((digest, batches)) = cleanup_of(&mut ctx.tx, &project, &key).await? {
            if digest != reviewed {
                return Err(Problem::KeyReuse);
            }
            ctx.tx.commit().await?;
            return Ok(ok_json(json!({"scanId": scan, "reviewDigest": digest, "batches": batches})));
        }
        let roots = roots_of(&mut ctx.tx, &project).await?;
        let r = review(&parts, &roots, &sel)?;
        if r.digest != reviewed {
            return Err(coded(
                "file_duplicate_review_changed",
                "The scan, a folder or a grant changed since you reviewed this cleanup; review it again. Nothing was staged.",
            ));
        }
        let mut unconfirmed = Vec::new();
        for b in &r.batches {
            for p in &b.paths {
                if confirmations.get(&(b.root.handle.clone(), p.clone())).map(String::as_str) != Some(base(p)) {
                    unconfirmed.push(issue(
                        "confirmations",
                        &format!("Type the exact file name {} to confirm removing {p} from {}.", base(p), b.root.label),
                    ));
                }
            }
        }
        if !unconfirmed.is_empty() || confirmations.len() != r.batches.iter().map(|b| b.paths.len()).sum::<usize>() {
            return Err(Problem::CodedConflict(
                "file_batch_confirmation_required",
                "Every removal needs its exact file name typed to confirm it, and only removals you selected; nothing was staged.".into(),
                Some(json!(unconfirmed)),
            ));
        }
        let company: String = sqlx::query_scalar("SELECT company_id::text FROM projects WHERE id=$1::text::uuid")
            .bind(&project)
            .fetch_one(&mut *ctx.tx)
            .await?;
        let keep = base(&r.survivor.path);
        let mut staged = Vec::new();
        for b in &r.batches {
            let (stage_grant, stage_version) = b.root.stage.clone().ok_or(Problem::Internal)?;
            let mut title = format!("Remove {} duplicate(s) of {keep}", b.paths.len());
            if title.chars().count() > 120 {
                title = title.chars().take(119).collect::<String>().trim_end().to_owned() + "…";
            }
            let batch_key = format!("{}.{}", &key[..key.len().min(110)], &b.root.handle[..8]);
            let batch: String = sqlx::query_scalar(
                "INSERT INTO file_batches (tenant_id, company_id, project_id, root_id, root_generation,
                    pool_id, installation_id, title, idempotency_key, created_by)
                 VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6::text::uuid,
                         $7::text::uuid,$8,$9,$10::text::uuid)
                 RETURNING id::text",
            )
            .bind(&ctx.tenant)
            .bind(&company)
            .bind(&project)
            .bind(&b.root.id)
            .bind(b.generation)
            .bind(&b.root.pool)
            .bind(&b.root.installation)
            .bind(&title)
            .bind(&batch_key)
            .bind(&ctx.user)
            .fetch_one(&mut *ctx.tx)
            .await?;
            for (n, p) in b.paths.iter().enumerate() {
                sqlx::query(
                    "INSERT INTO file_batch_operations (tenant_id, batch_id, ordinal, kind, sources)
                     VALUES ($1::text::uuid,$2::text::uuid,$3,'delete',$4)",
                )
                .bind(&ctx.tenant)
                .bind(&batch)
                .bind(n as i32 + 1)
                .bind(vec![p.clone()])
                .execute(&mut *ctx.tx)
                .await?;
            }
            // The guard is written with the batch, before any instruction can be leased.
            sqlx::query(
                "INSERT INTO file_batch_survivor_guards (tenant_id, batch_id, project_id, scan_part_id,
                    installation_id, survivor_root_id, survivor_generation, survivor_grant_id,
                    survivor_grant_version, survivor_path, survivor_digest, survivor_size,
                    review_digest, request_key, created_by)
                 VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,
                         $6::text::uuid,$7,$8::text::uuid,$9,$10,$11,$12,$13,$14,$15::text::uuid)",
            )
            .bind(&ctx.tenant)
            .bind(&batch)
            .bind(&project)
            .bind(&r.part)
            .bind(&r.installation)
            .bind(&r.survivor_root.id)
            .bind(r.survivor.generation)
            .bind(&r.survivor_root.read.0)
            .bind(r.survivor_root.read.1)
            .bind(&r.survivor.path)
            .bind(&r.survivor.digest)
            .bind(r.survivor.size)
            .bind(&r.digest)
            .bind(&key)
            .bind(&ctx.user)
            .execute(&mut *ctx.tx)
            .await?;
            sqlx::query(
                "INSERT INTO file_batch_attempts (tenant_id, company_id, project_id, batch_id, number, kind,
                    actor_id, grant_id, grant_version, root_id, root_generation, pool_id, installation_id,
                    prior_status, expires_at)
                 VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,1,'stage',
                         $5::text::uuid,$6::text::uuid,$7,$8::text::uuid,$9,$10::text::uuid,$11::text::uuid,
                         'staging', now() + interval '5 minutes')",
            )
            .bind(&ctx.tenant)
            .bind(&company)
            .bind(&project)
            .bind(&batch)
            .bind(&ctx.user)
            .bind(&stage_grant)
            .bind(stage_version)
            .bind(&b.root.id)
            .bind(b.generation)
            .bind(&b.root.pool)
            .bind(&b.root.installation)
            .execute(&mut *ctx.tx)
            .await?;
            Change {
                tenant: &ctx.tenant,
                user: &ctx.user,
                id: &rid,
                key: &batch,
                kind: "file_batch",
                version: 1,
            }
            .record(
                &mut ctx.tx,
                "file_batch.staged",
                "FileBatchChanged",
                json!({"projectId": project, "rootHandle": b.root.handle, "operations": b.paths.len(),
                       "duplicateScanId": scan, "reviewDigest": r.digest}),
                json!({"projectId": project, "companyId": company, "rootHandle": b.root.handle,
                       "status": "staging", "operations": b.paths.len()}),
            )
            .await?;
            staged.push(json!({
                "batchId": batch,
                "rootHandle": b.root.handle,
                "label": b.root.label,
                "operationCount": b.paths.len(),
            }));
        }
        ctx.tx.commit().await?;
        let mut resp = Entity(json!({"scanId": scan, "reviewDigest": r.digest, "batches": staged})).into_response();
        *resp.status_mut() = StatusCode::ACCEPTED;
        Ok(resp)
    }
    .await;
    respond(&id, result)
}
