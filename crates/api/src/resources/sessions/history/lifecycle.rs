//! Archive, restore or delete an exact reviewed set of sessions (one session, a selection or one
//! of the caller's groups). The preview names every affected session, the caller's authority over
//! it and the consequence; the effect is refused unless the set, each shared revision and (for a
//! group) the group revision are still exactly what was reviewed. All or nothing.
use super::*;

pub(super) const ACTIONS: [&str; 3] = ["archive", "restore", "delete"];

/// What the action does, for the person confirming it.
pub(super) fn consequence(action: &str, n: usize) -> String {
    let sessions = if n == 1 {
        "1 session".to_string()
    } else {
        format!("{n} sessions")
    };
    match action {
        "archive" => format!(
            "{sessions} move to Archived for everyone in them. Messages, drafts, pins and read positions are kept, and an owner or manager can restore them."
        ),
        "restore" => {
            format!("{sessions} return to the active list for everyone in them, unchanged.")
        }
        _ => format!(
            "{sessions} disappear for everyone in them now: titles, messages, drafts and search results are hidden at once and purged within 7 days unless an operator hold applies. This cannot be undone."
        ),
    }
}

/// Why the caller cannot apply `action` to a session in this state, if they cannot.
pub(super) fn ineligible(action: &str, role: Option<&str>, archived: bool) -> Option<&'static str> {
    if !matches!(role, Some("owner" | "manager")) {
        return Some("Only its owner or a manager can change it.");
    }
    match (action, archived) {
        ("archive", true) => Some("Already archived."),
        ("restore", false) => Some("Not archived."),
        _ => None,
    }
}

static REVIEWED: LazyLock<String> = LazyLock::new(|| {
    "SELECT s.id::text,s.title,p.id::text,p.name,s.metadata_revision,s.archived_at IS NOT NULL,
            auth.cowork_session_role(s.tenant_id,s.id)
       FROM cowork_sessions s JOIN projects p ON p.tenant_id=s.tenant_id AND p.id=s.project_id
      WHERE s.company_id=$1::text::uuid AND s.id=ANY($2::text[]::uuid[])"
        .to_string()
});

type ReviewRow = (String, String, String, String, i32, bool, Option<String>);

/// The caller's group in a company with its visible members in order.
async fn group_members(
    tx: &mut Tx,
    company: &str,
    group: &str,
    lock: bool,
) -> Result<Option<(String, i32, Vec<String>)>, Problem> {
    let sql = if lock {
        "SELECT name,revision FROM cowork_session_groups
          WHERE id=$1::text::uuid AND company_id=$2::text::uuid FOR UPDATE"
    } else {
        "SELECT name,revision FROM cowork_session_groups
          WHERE id=$1::text::uuid AND company_id=$2::text::uuid"
    };
    let Some((name, revision)): Option<(String, i32)> = sqlx::query_as(sql)
        .bind(group)
        .bind(company)
        .fetch_optional(&mut **tx)
        .await?
    else {
        return Ok(None);
    };
    let members: Vec<String> = sqlx::query_scalar(
        "SELECT gm.session_id::text FROM cowork_session_group_members gm
           JOIN cowork_sessions s ON s.tenant_id=gm.tenant_id AND s.id=gm.session_id
          WHERE gm.group_id=$1::text::uuid ORDER BY gm.position",
    )
    .bind(group)
    .fetch_all(&mut **tx)
    .await?;
    Ok(Some((name, revision, members)))
}

/// `POST /v1/companies/{company_id}/cowork-session-lifecycle/preview` (project.read):
/// `{action, groupId}` or `{action, sessionIds}`. Reads only; nothing changes.
pub(super) async fn preview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    review(&app, &company, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn review(app: &App, company: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "project.read").await?;
    let company = uuid_param("companyId", company)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    input::choice("action", obj.get("action"), &ACTIONS, &mut errors);
    let group = obj
        .contains_key("groupId")
        .then(|| records::uuid_field(obj, "groupId", &mut errors))
        .flatten();
    let ids = obj.contains_key("sessionIds").then(|| {
        uuid_list(
            obj.get("sessionIds"),
            "sessionIds",
            1,
            REVIEWED_MAX,
            &mut errors,
        )
    });
    input::check_keys(obj, &["action", "groupId", "sessionIds"], &mut errors);
    if errors.is_empty() && obj.contains_key("groupId") == obj.contains_key("sessionIds") {
        errors.push(issue("(body)", "Name either a group or the sessions"));
    }
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let action = obj["action"].as_str().ok_or(Problem::Internal)?;
    crate::resources::ensure_company(&mut ctx.tx, &company).await?;
    let (group_json, ids) = match (group, ids) {
        (Some(g), _) => {
            let (name, revision, members) = group_members(&mut ctx.tx, &company, &g, false)
                .await?
                .ok_or(Problem::Missing)?;
            (
                json!({"id": g, "name": name, "revision": revision}),
                members,
            )
        }
        (None, Some(ids)) => {
            require_visible(&mut ctx.tx, &company, "sessionIds", &ids).await?;
            (Value::Null, ids)
        }
        (None, None) => return Err(Problem::Internal),
    };
    let rows: Vec<ReviewRow> = sqlx::query_as(REVIEWED.as_str())
        .bind(&company)
        .bind(&ids)
        .fetch_all(&mut *ctx.tx)
        .await?;
    ctx.tx.commit().await?;
    let mut sessions = Vec::new();
    for id in &ids {
        let Some((sid, title, pid, pname, rev, archived, role)) = rows.iter().find(|r| &r.0 == id)
        else {
            continue;
        };
        let reason = ineligible(action, role.as_deref(), *archived);
        sessions.push(json!({
            "id": sid,
            "title": title,
            "project": {"id": pid, "name": pname},
            "metadataRevision": rev,
            "archived": archived,
            "role": role,
            "eligible": reason.is_none(),
            "reason": reason,
        }));
    }
    let eligible = sessions.iter().filter(|s| s["eligible"] == true).count();
    let can_write = aicos_authz::can(&ctx.role, "task.write");
    Ok(Entity(json!({
        "action": action,
        "group": group_json,
        "sessions": sessions,
        "eligibleCount": eligible,
        "canApply": can_write && eligible == sessions.len() && !sessions.is_empty(),
        "consequence": consequence(action, sessions.len()),
    }))
    .into_response())
}

/// `[{id, metadataRevision}]`, 1–100, distinct.
fn reviewed_sessions(v: Option<&Value>, errors: &mut Vec<Value>) -> Vec<(String, i32)> {
    let mut out: Vec<(String, i32)> = Vec::new();
    let Some(Value::Array(items)) = v else {
        errors.push(issue(
            "sessions",
            &format!("Invalid input: expected array, received {}", type_name(v)),
        ));
        return out;
    };
    if items.is_empty() || items.len() > REVIEWED_MAX {
        errors.push(issue(
            "sessions",
            &format!("Review 1 to {REVIEWED_MAX} sessions"),
        ));
    }
    for (n, item) in items.iter().enumerate() {
        let Some(obj) = item.as_object() else {
            errors.push(issue(
                &format!("sessions.{n}"),
                "Invalid input: expected object",
            ));
            continue;
        };
        let before = errors.len();
        let id = records::uuid_field(obj, "id", errors);
        let rev = records::revision_field(obj, "metadataRevision", errors);
        let mut extra = Vec::new();
        input::check_keys(obj, &["id", "metadataRevision"], &mut extra);
        errors.extend(extra);
        for e in errors.iter_mut().skip(before) {
            let path = e["path"].as_str().unwrap_or("").to_string();
            e["path"] = json!(if path == "(body)" {
                format!("sessions.{n}")
            } else {
                format!("sessions.{n}.{path}")
            });
        }
        if let (Some(id), Some(rev)) = (id, rev) {
            if out.iter().any(|(x, _)| x == &id) {
                errors.push(issue(
                    &format!("sessions.{n}"),
                    "The same session is listed twice",
                ));
            } else {
                out.push((id, rev));
            }
        }
    }
    out
}

/// The canonical request a retry must match.
fn canonical(
    company: &str,
    action: &str,
    group: Option<(&str, i32)>,
    sessions: &[(String, i32)],
) -> String {
    json!({
        "companyId": company,
        "action": action,
        "group": group.map(|(g, r)| json!({"id": g, "revision": r})),
        "sessions": sessions.iter().map(|(i, r)| json!({"id": i, "metadataRevision": r})).collect::<Vec<_>>(),
    })
    .to_string()
}

const SET_CHANGED: &str = "These sessions changed since you reviewed them, or you can no longer see one of them. Nothing changed: review them again.";
const GROUP_CHANGED: &str =
    "This group changed since you reviewed it. Nothing changed: review it again.";

/// `POST /v1/companies/{company_id}/cowork-session-lifecycle` (task.write):
/// `{action, clientRequestId, groupId?, groupRevision?, sessions: [{id, metadataRevision}]}`.
///
/// - The same `clientRequestId` with the same request returns the original result (200,
///   `replayed`); with a different request it is refused (422).
/// - A group's revision and visible members must still be exactly the reviewed ones (412).
/// - Every reviewed session must still be visible with the reviewed shared revision and in a state
///   the action applies to (412), and the caller must still own or manage it (403).
/// - Then all of them change in this transaction: archive and restore move each shared revision;
///   delete places content-free markers that hide them from everyone at once.
pub(super) async fn apply(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    effect(&app, &company, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn effect(app: &App, company: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let company = uuid_param("companyId", company)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    input::choice("action", obj.get("action"), &ACTIONS, &mut errors);
    let client = records::uuid_field(obj, "clientRequestId", &mut errors);
    let group = obj
        .contains_key("groupId")
        .then(|| records::uuid_field(obj, "groupId", &mut errors))
        .flatten();
    let group_revision = obj
        .contains_key("groupRevision")
        .then(|| records::revision_field(obj, "groupRevision", &mut errors))
        .flatten();
    let sessions = reviewed_sessions(obj.get("sessions"), &mut errors);
    input::check_keys(
        obj,
        &[
            "action",
            "clientRequestId",
            "groupId",
            "groupRevision",
            "sessions",
        ],
        &mut errors,
    );
    if errors.is_empty() && obj.contains_key("groupId") != obj.contains_key("groupRevision") {
        errors.push(issue(
            "groupRevision",
            "A group is confirmed with its revision",
        ));
    }
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let action = obj["action"].as_str().ok_or(Problem::Internal)?;
    let client = client.ok_or(Problem::Internal)?;
    let group = group.zip(group_revision);
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!(
            "cowork-session-lifecycle:{}:{}:{client}",
            ctx.tenant, ctx.user
        ))
        .execute(&mut *ctx.tx)
        .await?;
    let digest = sha256(
        &mut ctx.tx,
        &canonical(
            &company,
            action,
            group.as_ref().map(|(g, r)| (g.as_str(), *r)),
            &sessions,
        ),
    )
    .await?;
    let prior: Option<(String, String)> = sqlx::query_as(
        "SELECT request_digest,response::text FROM cowork_session_lifecycle_requests
          WHERE user_id=auth.current_user_id() AND client_request_id=$1::text::uuid",
    )
    .bind(&client)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    if let Some((stored, response)) = prior {
        if stored != digest {
            return Err(Problem::KeyReuse);
        }
        ctx.tx.commit().await?;
        let mut response = parse(&response)?;
        response["replayed"] = json!(true);
        return Ok(Entity(response).into_response());
    }
    crate::resources::ensure_company(&mut ctx.tx, &company).await?;
    let ids: Vec<String> = sessions.iter().map(|(i, _)| i.clone()).collect();
    if let Some((g, expected)) = &group {
        let (_, revision, members) = group_members(&mut ctx.tx, &company, g, true)
            .await?
            .ok_or(Problem::PreconditionFailed(GROUP_CHANGED, None))?;
        let mut a = members.clone();
        let mut b = ids.clone();
        a.sort();
        b.sort();
        if revision != *expected || a != b {
            return Err(Problem::PreconditionFailed(GROUP_CHANGED, Some(revision)));
        }
    }
    let locked: Vec<(String, i32, bool, Option<String>)> = sqlx::query_as(
        "SELECT s.id::text,s.metadata_revision,s.archived_at IS NOT NULL,
                auth.cowork_session_role(s.tenant_id,s.id)
           FROM cowork_sessions s
          WHERE s.company_id=$1::text::uuid AND s.id=ANY($2::text[]::uuid[])
          ORDER BY s.id FOR UPDATE OF s",
    )
    .bind(&company)
    .bind(&ids)
    .fetch_all(&mut *ctx.tx)
    .await?;
    if locked.len() != sessions.len() {
        return Err(Problem::PreconditionFailed(SET_CHANGED, None));
    }
    for (id, rev) in &sessions {
        let Some((_, current, archived, role)) = locked.iter().find(|r| &r.0 == id) else {
            return Err(Problem::PreconditionFailed(SET_CHANGED, None));
        };
        if !matches!(role.as_deref(), Some("owner" | "manager")) {
            return Err(Problem::ForbiddenDetail(
                "You no longer own or manage one of the reviewed sessions. Nothing changed.",
            ));
        }
        if current != rev || ineligible(action, role.as_deref(), *archived).is_some() {
            return Err(Problem::PreconditionFailed(SET_CHANGED, Some(*current)));
        }
    }
    match action {
        "archive" => {
            sqlx::query(
                "UPDATE cowork_sessions SET archived_at=now(),archived_by=auth.current_user_id(),
                        metadata_revision=metadata_revision+1
                  WHERE id=ANY($1::text[]::uuid[])",
            )
            .bind(&ids)
            .execute(&mut *ctx.tx)
            .await?;
        }
        "restore" => {
            sqlx::query(
                "UPDATE cowork_sessions SET archived_at=NULL,archived_by=NULL,
                        metadata_revision=metadata_revision+1
                  WHERE id=ANY($1::text[]::uuid[])",
            )
            .bind(&ids)
            .execute(&mut *ctx.tx)
            .await?;
        }
        _ => {
            sqlx::query(
                "INSERT INTO cowork_session_deletions (tenant_id,session_id,deleted_by)
                 SELECT $1::text::uuid,x,auth.current_user_id() FROM unnest($2::text[]::uuid[]) x",
            )
            .bind(&ctx.tenant)
            .bind(&ids)
            .execute(&mut *ctx.tx)
            .await?;
        }
    }
    let bump = i32::from(action != "delete");
    let applied_at: String = sqlx::query_scalar(concat!("SELECT ", iso!("now()")))
        .fetch_one(&mut *ctx.tx)
        .await?;
    let response = json!({
        "action": action,
        "group": group.as_ref().map(|(g, r)| json!({"id": g, "revision": r})),
        "sessions": sessions
            .iter()
            .map(|(i, r)| json!({"id": i, "metadataRevision": r + bump}))
            .collect::<Vec<_>>(),
        "appliedAt": applied_at,
        "replayed": false,
    });
    sqlx::query(
        "INSERT INTO cowork_session_lifecycle_requests
           (tenant_id,user_id,client_request_id,request_digest,response)
         VALUES ($1::text::uuid,auth.current_user_id(),$2::text::uuid,$3,$4::jsonb)",
    )
    .bind(&ctx.tenant)
    .bind(&client)
    .bind(&digest)
    .bind(response.to_string())
    .execute(&mut *ctx.tx)
    .await?;
    ctx.tx.commit().await?;
    Ok(Entity(response).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn consequences_name_the_scope_and_reversibility() {
        assert!(consequence("archive", 1).starts_with("1 session move"));
        assert!(consequence("restore", 3).starts_with("3 sessions return"));
        let d = consequence("delete", 2);
        assert!(d.contains("cannot be undone") && d.contains("7 days"));
    }

    #[test]
    fn only_an_owner_or_manager_may_act_on_a_session_in_the_right_state() {
        assert_eq!(ineligible("archive", Some("owner"), false), None);
        assert_eq!(ineligible("delete", Some("manager"), true), None);
        assert!(ineligible("archive", Some("participant"), false).is_some());
        assert!(ineligible("archive", None, false).is_some());
        assert!(ineligible("archive", Some("owner"), true).is_some());
        assert!(ineligible("restore", Some("owner"), false).is_some());
        assert_eq!(ineligible("restore", Some("manager"), true), None);
    }

    #[test]
    fn reviewed_sessions_are_exact_and_distinct() {
        let id = "0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b";
        let mut errors = vec![];
        let ok = reviewed_sessions(Some(&json!([{"id":id,"metadataRevision":2}])), &mut errors);
        assert!(errors.is_empty(), "{errors:?}");
        assert_eq!(ok, vec![(id.to_string(), 2)]);
        for (bad, path) in [
            (json!([]), "sessions"),
            (json!([{"id":id}]), "sessions.0.metadataRevision"),
            (json!([{"id":"x","metadataRevision":0}]), "sessions.0.id"),
            (
                json!([{"id":id,"metadataRevision":0,"title":"t"}]),
                "sessions.0",
            ),
            (
                json!([{"id":id,"metadataRevision":0},{"id":id,"metadataRevision":0}]),
                "sessions.1",
            ),
        ] {
            let mut errors = vec![];
            reviewed_sessions(Some(&bad), &mut errors);
            assert!(
                errors.iter().any(|e| e["path"] == path),
                "{bad}: {errors:?}"
            );
        }
    }

    #[test]
    fn a_retry_matches_only_the_same_request() {
        let s = vec![("a".to_string(), 1)];
        let a = canonical("c", "archive", None, &s);
        assert_eq!(a, canonical("c", "archive", None, &s));
        assert_ne!(a, canonical("c", "delete", None, &s));
        assert_ne!(a, canonical("c", "archive", Some(("g", 1)), &s));
        assert_ne!(a, canonical("c", "archive", None, &[("a".to_string(), 2)]));
    }
}
