//! Cowork 22d (ADR-0233 addendum): a personal artifact workbench per person and project.
//!
//! A workbench is the caller's own layout in one project: ordered tabs (pinned or not) in a
//! primary and an optional secondary pane, each tab addressed by its own ID and holding a full 22a
//! criterion selection, the edit revision it shows and at most one bounded recoverable draft.
//! Snapshots are immutable named references to a source (revision 0) or a 22c successor; restore
//! submits the snapshot's bytes to the 22c save path ([`commit`]) against the checked head.
//!
//! Nothing is served from the stored source identity: every tab, snapshot read, comparison and
//! restore re-runs [`locate`] (22b `source::authorize` plus the 22c editable check) under the
//! caller's current access, and a tab whose selection no longer resolves to the identity it was
//! opened with shows `stale`. A tab the caller may no longer read keeps its place but withholds its
//! draft. Rows are personal (RLS on tenant, active membership and person).
mod drafts;
mod layout;
mod snapshots;

use super::artifact_edits::{Commit, Editable, commit, content, head_changed, locate};
use super::tasks::criterion_evidence::{Selection, parse};
use super::*;
use axum::http::StatusCode;
use axum::routing::{get, post, put};

/// Most tabs in one workbench (pinned or not, both panes).
pub(super) const TABS_MAX: usize = 12;
/// Most snapshots listed (newest first).
const SNAPSHOTS_LISTED: i64 = 25;

pub fn router() -> axum::Router<App> {
    let base = "/v1/projects/{project_id}/artifact-workbench";
    axum::Router::new()
        .route(base, get(read).put(layout::update))
        .route(
            &format!("{base}/tabs/{{tab_id}}/draft"),
            put(drafts::write).delete(drafts::discard),
        )
        .route(
            &format!("{base}/snapshots"),
            get(snapshots::list).post(snapshots::create),
        )
        .route(
            &format!("{base}/snapshots/{{snapshot_id}}"),
            get(snapshots::read),
        )
        .route(
            &format!("{base}/snapshots/{{snapshot_id}}/compare"),
            get(snapshots::compare),
        )
        .route(
            &format!("{base}/snapshots/{{snapshot_id}}/restore"),
            post(snapshots::restore),
        )
}

/// File text is untrusted: never cached, never rendered by a browser that is sent it directly.
const HEADERS: [(header::HeaderName, &str); 2] = [
    (header::CACHE_CONTROL, "no-store"),
    (
        header::CONTENT_SECURITY_POLICY,
        "default-src 'none'; sandbox",
    ),
];

/// A stored criterion selection (22a), with its task.
#[derive(Clone, PartialEq)]
#[cfg_attr(test, derive(Debug))]
pub(super) struct Sel {
    pub task: String,
    pub position: i32,
    pub criterion: String,
    pub version: Option<i32>,
    pub transition: Option<String>,
    pub evidence: Option<String>,
}

impl Sel {
    /// The selection as the 22a query string, parsed again by the reader itself.
    fn query(&self) -> String {
        let mut q = url::form_urlencoded::Serializer::new(String::new());
        q.append_pair("position", &self.position.to_string());
        q.append_pair("criterion", &self.criterion);
        if let Some(v) = self.version {
            q.append_pair("taskVersion", &v.to_string());
        }
        if let Some(t) = &self.transition {
            q.append_pair("transitionId", t);
        }
        if let Some(e) = &self.evidence {
            q.append_pair("evidenceId", e);
        }
        q.finish()
    }

    pub fn selection(&self) -> Result<Selection, Problem> {
        parse(&self.query(), false)
    }

    pub fn dto(&self) -> Value {
        json!({"position":self.position,"criterion":self.criterion,"taskVersion":self.version,
            "transitionId":self.transition,"evidenceId":self.evidence})
    }
}

/// The source identity a tab or snapshot was opened with.
#[derive(Clone, PartialEq)]
#[cfg_attr(test, derive(Debug))]
pub(super) struct Ident {
    pub kind: String,
    pub artifact: String,
    pub seq: Option<i32>,
    pub sha256: String,
}

/// A selection resolved under the caller's current access.
pub(super) struct Resolved {
    /// `editable`, `read_only`, `unsupported`, `oversized`, `stale` or `inaccessible`.
    pub state: String,
    pub reason: Option<String>,
    /// The 22c document projection (null fields when not readable).
    pub doc: Value,
    pub editable: Option<Editable>,
    pub company: String,
    pub project: String,
}

impl Resolved {
    pub fn readable(&self) -> bool {
        matches!(self.state.as_str(), "editable" | "read_only")
    }
}

/// Re-run the 22a/22b/22c resolution of `sel` and check it still names `ident` (when given).
pub(super) async fn resolve(
    ctx: &mut TenantScope,
    sel: &Sel,
    ident: Option<&Ident>,
) -> Result<Resolved, Problem> {
    let refused = |state: &str, reason: Option<&str>| Resolved {
        state: state.into(),
        reason: reason.map(str::to_owned),
        doc: Value::Null,
        editable: None,
        company: String::new(),
        project: String::new(),
    };
    let Ok(selection) = sel.selection() else {
        return Ok(refused("inaccessible", Some("missing")));
    };
    let opened = match locate(ctx, &sel.task, &selection).await {
        Ok(o) => o,
        Err(Problem::Missing | Problem::MissingDetail(_)) => {
            return Ok(refused("inaccessible", Some("missing")));
        }
        Err(Problem::Forbidden | Problem::ForbiddenDetail(_)) => {
            return Ok(refused("inaccessible", Some("denied")));
        }
        Err(e) => return Err(e),
    };
    let mut state = opened.dto["state"]
        .as_str()
        .unwrap_or("inaccessible")
        .to_owned();
    let mut reason = opened.dto["reason"].as_str().map(str::to_owned);
    let mut editable = opened.editable;
    if let (Some(want), Some(e)) = (ident, &editable) {
        let now = Ident {
            kind: e.rev.kind.to_owned(),
            artifact: e.rev.artifact.clone(),
            seq: e.rev.seq,
            sha256: e.rev.sha256.clone(),
        };
        if &now != want {
            // The selection now resolves to other bytes than the tab or snapshot was opened with.
            state = "stale".into();
            reason = None;
            editable = None;
        }
    }
    Ok(Resolved {
        state,
        reason,
        doc: opened.dto,
        editable,
        company: opened.sourced.company,
        project: opened.sourced.project,
    })
}

/// The project the workbench is in, visible to the caller (404 otherwise): (company, project).
pub(super) async fn project(ctx: &mut TenantScope, key: &str) -> Result<(String, String), Problem> {
    let key = uuid_param("projectId", key)?;
    let company: Option<String> = sqlx::query_scalar(
        "SELECT company_id::text FROM projects WHERE id=$1::text::uuid AND tenant_id=$2::text::uuid",
    )
    .bind(&key)
    .bind(&ctx.tenant)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    Ok((company.ok_or(Problem::Missing)?, key))
}

/// One stored tab with its (unexpired) draft.
pub(super) struct Tab {
    pub id: String,
    pub pane: String,
    pub pinned: bool,
    pub sel: Sel,
    pub ident: Ident,
    pub selected: i32,
    pub draft: Option<Draft>,
}

pub(super) struct Draft {
    pub base: i32,
    pub base_sha: String,
    pub head: i32,
    pub sha: String,
    pub text: String,
    pub revision: i32,
    pub updated: String,
}

/// The layout row: (id, revision, split, active primary, active secondary).
pub(super) type Layout = (String, i32, String, Option<String>, Option<String>);

pub(super) async fn layout_row(
    ctx: &mut TenantScope,
    project: &str,
    lock: bool,
) -> Result<Option<Layout>, Problem> {
    macro_rules! layout_sql {
        ($tail:literal) => {
            concat!(
                "SELECT id::text,revision,split,active_primary::text,active_secondary::text
                   FROM artifact_workbenches
                  WHERE tenant_id=$1::text::uuid AND project_id=$2::text::uuid
                    AND user_id=$3::text::uuid",
                $tail
            )
        };
    }
    let sql = if lock {
        layout_sql!(" FOR UPDATE")
    } else {
        layout_sql!("")
    };
    Ok(sqlx::query_as(sql)
        .bind(&ctx.tenant)
        .bind(project)
        .bind(&ctx.user)
        .fetch_optional(&mut *ctx.tx)
        .await?)
}

pub(super) async fn tabs(ctx: &mut TenantScope, workbench: &str) -> Result<Vec<Tab>, Problem> {
    // Drafts untouched for 30 days are not served (and are purged by `artifact_workbench_purge`).
    let rows = sqlx::query(
        "SELECT t.tab_id::text,t.pane,t.pinned,t.task_id::text,t.sel_position,t.sel_criterion,
                t.sel_task_version,t.sel_transition_id::text,t.evidence_id::text,t.source_kind,
                t.artifact_id::text,t.event_seq,t.source_sha256,t.selected_revision,
                d.base_revision,d.base_sha256,d.head_revision,d.sha256,d.bytes,d.revision,
                to_char(d.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')
           FROM artifact_workbench_tabs t
           LEFT JOIN artifact_workbench_drafts d
             ON d.tenant_id=t.tenant_id AND d.workbench_id=t.workbench_id AND d.tab_id=t.tab_id
            AND d.updated_at >= now() - interval '30 days'
          WHERE t.tenant_id=$1::text::uuid AND t.workbench_id=$2::text::uuid
          ORDER BY t.ord",
    )
    .bind(&ctx.tenant)
    .bind(workbench)
    .fetch_all(&mut *ctx.tx)
    .await?;
    rows.iter()
        .map(|r| {
            let draft = match r.try_get::<Option<i32>, _>(14)? {
                None => None,
                Some(base) => Some(Draft {
                    base,
                    base_sha: r.try_get(15)?,
                    head: r.try_get(16)?,
                    sha: r.try_get(17)?,
                    text: String::from_utf8(r.try_get::<Vec<u8>, _>(18)?)
                        .map_err(|_| Problem::Internal)?,
                    revision: r.try_get(19)?,
                    updated: r.try_get(20)?,
                }),
            };
            Ok(Tab {
                id: r.try_get(0)?,
                pane: r.try_get(1)?,
                pinned: r.try_get(2)?,
                sel: Sel {
                    task: r.try_get(3)?,
                    position: r.try_get(4)?,
                    criterion: r.try_get(5)?,
                    version: r.try_get(6)?,
                    transition: r.try_get(7)?,
                    evidence: r.try_get(8)?,
                },
                ident: Ident {
                    kind: r.try_get(9)?,
                    artifact: r.try_get(10)?,
                    seq: r.try_get(11)?,
                    sha256: r.try_get(12)?,
                },
                selected: r.try_get(13)?,
                draft,
            })
        })
        .collect::<Result<Vec<_>, Problem>>()
}

fn draft_dto(d: &Draft) -> Value {
    json!({"baseRevision":d.base,"baseSha256":d.base_sha,"headRevision":d.head,"sha256":d.sha,
        "bytes":d.text.len(),"revision":d.revision,"updatedAt":d.updated,"text":d.text})
}

/// One tab, re-resolved now. A tab the caller may not read keeps only its address and state.
pub(super) async fn tab_dto(ctx: &mut TenantScope, t: &Tab) -> Result<Value, Problem> {
    let r = resolve(ctx, &t.sel, Some(&t.ident)).await?;
    let readable = r.readable();
    let doc = &r.doc;
    Ok(json!({
        "tabId":t.id,"pane":t.pane,"pinned":t.pinned,"taskId":t.sel.task,"selection":t.sel.dto(),
        "state":r.state,"reason":r.reason,
        "source": if readable { doc["source"].clone() } else { Value::Null },
        "editableKind": if readable { doc["editableKind"].clone() } else { Value::Null },
        "name": if readable { doc["name"].clone() } else { Value::Null },
        "documentId": if readable { doc["documentId"].clone() } else { Value::Null },
        "head": if readable { doc["head"].clone() } else { Value::Null },
        "canSave": readable && doc["canSave"] == true,
        "selectedRevision":t.selected,
        "draft": match (&t.draft, readable) { (Some(d), true) => draft_dto(d), _ => Value::Null },
    }))
}

/// The caller's workbench in `project`, every tab re-resolved now.
pub(super) async fn workbench_dto(ctx: &mut TenantScope, project: &str) -> Result<Value, Problem> {
    let Some((id, revision, split, primary, secondary)) = layout_row(ctx, project, false).await?
    else {
        return Ok(json!({"projectId":project,"revision":0,"split":"single",
            "active":{"primary":null,"secondary":null},"tabs":[]}));
    };
    let mut out = vec![];
    for t in tabs(ctx, &id).await? {
        out.push(tab_dto(ctx, &t).await?);
    }
    Ok(
        json!({"projectId":project,"revision":revision,"split":split,
        "active":{"primary":primary,"secondary":secondary},"tabs":out}),
    )
}

fn with_etag(status: StatusCode, dto: Value) -> Response {
    let n = dto["revision"].as_i64().unwrap_or(0);
    (
        status,
        HEADERS,
        [(header::ETAG, format!("\"{n}\""))],
        Entity(dto),
    )
        .into_response()
}

async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let (_, project) = project(&mut ctx, &key).await?;
        let dto = workbench_dto(&mut ctx, &project).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(with_etag(StatusCode::OK, dto))
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

/// A quoted revision (`"0"` … `"999999"`) from If-Match.
pub(super) fn if_match(headers: &HeaderMap, what: &'static str) -> Result<i32, Problem> {
    let raw = headers
        .get(header::IF_MATCH)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .trim();
    if raw.is_empty() {
        return Err(Problem::PreconditionRequired);
    }
    raw.strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 6
                && s.bytes().all(|c| c.is_ascii_digit())
                && (s == &"0" || !s.starts_with('0'))
        })
        .and_then(|s| s.parse().ok())
        .ok_or(Problem::PreconditionFailed(what, None))
}

pub(super) fn idempotency_key(headers: &HeaderMap) -> Result<String, Problem> {
    let key = headers
        .get("idempotency-key")
        .map(|v| v.to_str().unwrap_or(""))
        .ok_or_else(|| {
            Problem::InvalidInput(
                "Idempotency-Key is required to restore a snapshot.",
                json!([{"path":"Idempotency-Key","message":"required"}]),
            )
        })?;
    if !(8..=128).contains(&key.len())
        || !key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
    {
        return Err(Problem::InvalidInput(
            "Idempotency-Key must be 8-128 characters of [A-Za-z0-9._:-].",
            json!([{"path":"Idempotency-Key","message":"invalid format"}]),
        ));
    }
    Ok(key.to_owned())
}

/// Validate a selection object from a request body (the 22a query fields, as JSON).
pub(super) fn selection_body(
    task: &str,
    v: Option<&Value>,
    at: &str,
    errors: &mut Vec<Value>,
) -> Option<Sel> {
    let Some(Value::Object(o)) = v else {
        errors.push(crate::tenants::issue(at, "Invalid input: expected object"));
        return None;
    };
    let before = errors.len();
    let mut bad = |field: &str, msg: &str| {
        errors.push(crate::tenants::issue(&format!("{at}.{field}"), msg));
    };
    let position = match o.get("position").and_then(Value::as_i64) {
        Some(n) if (0..=99).contains(&n) => n as i32,
        _ => {
            bad("position", "Expected an integer from 0 to 99.");
            0
        }
    };
    let criterion = match o.get("criterion").and_then(Value::as_str) {
        Some(s) if (1..=2000).contains(&s.encode_utf16().count()) => s.to_owned(),
        _ => {
            bad("criterion", "Expected 1 to 2000 characters.");
            String::new()
        }
    };
    let version = match o.get("taskVersion") {
        None | Some(Value::Null) => None,
        Some(v) => match v.as_i64() {
            Some(n) if (1..=i64::from(i32::MAX)).contains(&n) => Some(n as i32),
            _ => {
                bad("taskVersion", "Expected a positive integer.");
                None
            }
        },
    };
    let uuid = |name: &str, bad: &mut dyn FnMut(&str, &str)| match o.get(name) {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if super::valid_dto_uuid(s) => Some(s.to_lowercase()),
        _ => {
            bad(name, "Invalid UUID");
            None
        }
    };
    let transition = uuid("transitionId", &mut bad);
    let evidence = uuid("evidenceId", &mut bad);
    if version.is_some() == transition.is_some() {
        bad(
            "taskVersion",
            "Give exactly one of taskVersion or transitionId.",
        );
    }
    if transition.is_none() && evidence.is_none() {
        bad("evidenceId", "A live selection names the evidence.");
    }
    let extra: Vec<_> = o
        .keys()
        .filter(|k| {
            ![
                "position",
                "criterion",
                "taskVersion",
                "transitionId",
                "evidenceId",
            ]
            .contains(&k.as_str())
        })
        .cloned()
        .collect();
    if !extra.is_empty() {
        errors.push(crate::tenants::issue(
            at,
            &format!("Unrecognized keys: {}", extra.join(", ")),
        ));
    }
    (errors.len() == before).then(|| Sel {
        task: task.to_owned(),
        position,
        criterion,
        version,
        transition,
        evidence,
    })
}

pub(super) fn ident_of(e: &Editable) -> Ident {
    Ident {
        kind: e.rev.kind.to_owned(),
        artifact: e.rev.artifact.clone(),
        seq: e.rev.seq,
        sha256: e.rev.sha256.clone(),
    }
}

/// Touch the layout's last use (retention), when it exists.
pub(super) async fn touch(ctx: &mut TenantScope, project: &str) -> Result<(), Problem> {
    sqlx::query(
        "UPDATE artifact_workbenches SET last_used_at=now()
          WHERE tenant_id=$1::text::uuid AND project_id=$2::text::uuid AND user_id=$3::text::uuid",
    )
    .bind(&ctx.tenant)
    .bind(project)
    .bind(&ctx.user)
    .execute(&mut *ctx.tx)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sel() -> Sel {
        Sel {
            task: "t".into(),
            position: 2,
            criterion: "Totals & match".into(),
            version: Some(3),
            transition: None,
            evidence: Some("8c1f3e0e-8a55-4a54-9a5e-0f5b8f7c2d11".into()),
        }
    }

    #[test]
    fn a_stored_selection_is_the_22a_query_again() {
        let s = sel();
        assert_eq!(
            s.query(),
            "position=2&criterion=Totals+%26+match&taskVersion=3&evidenceId=8c1f3e0e-8a55-4a54-9a5e-0f5b8f7c2d11"
        );
        let parsed = s.selection().ok().expect("parses");
        assert_eq!(parsed.position, 2);
        assert_eq!(parsed.criterion, "Totals & match");
        assert_eq!(parsed.version, Some(3));
        assert_eq!(parsed.evidence.as_deref(), s.evidence.as_deref());
    }

    #[test]
    fn selection_bodies_are_strict() {
        let mut errors = vec![];
        let ok = selection_body(
            "t",
            Some(
                &json!({"position":2,"criterion":"Totals & match","taskVersion":3,
                "evidenceId":"8C1F3E0E-8A55-4A54-9A5E-0F5B8F7C2D11"}),
            ),
            "tabs.0.selection",
            &mut errors,
        );
        assert!(errors.is_empty(), "{errors:?}");
        assert_eq!(ok, Some(sel()));
        for bad in [
            json!({"position":2,"criterion":"x","taskVersion":3}),
            json!({"position":2,"criterion":"x","taskVersion":3,"transitionId":"8c1f3e0e-8a55-4a54-9a5e-0f5b8f7c2d11","evidenceId":"8c1f3e0e-8a55-4a54-9a5e-0f5b8f7c2d11"}),
            json!({"position":100,"criterion":"x","taskVersion":3,"evidenceId":"8c1f3e0e-8a55-4a54-9a5e-0f5b8f7c2d11"}),
            json!({"position":1,"criterion":"","taskVersion":3,"evidenceId":"8c1f3e0e-8a55-4a54-9a5e-0f5b8f7c2d11"}),
            json!({"position":1,"criterion":"x","taskVersion":3,"evidenceId":"8c1f3e0e-8a55-4a54-9a5e-0f5b8f7c2d11","sha256":"x"}),
            json!("position=1"),
        ] {
            let mut errors = vec![];
            assert!(
                selection_body("t", Some(&bad), "s", &mut errors).is_none(),
                "{bad}"
            );
            assert!(!errors.is_empty());
        }
    }

    #[test]
    fn if_match_names_a_revision() {
        let h = |v: &str| {
            let mut m = HeaderMap::new();
            m.insert(header::IF_MATCH, v.parse().unwrap());
            m
        };
        assert_eq!(if_match(&h("\"0\""), "x").ok(), Some(0));
        assert_eq!(if_match(&h("\"7\""), "x").ok(), Some(7));
        assert!(matches!(
            if_match(&HeaderMap::new(), "x"),
            Err(Problem::PreconditionRequired)
        ));
        for bad in ["7", "\"07\"", "W/\"1\"", "\"-1\""] {
            assert!(if_match(&h(bad), "x").is_err(), "{bad}");
        }
    }
}
