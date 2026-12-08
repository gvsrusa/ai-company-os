//! ADR-0228 addendum (Cowork 14b): search message bodies and organize visible conversation history.
//!
//! Sessions stay private by default. A session is visible to its owner and to people the owner (or
//! a manager) explicitly added as participants; nothing else (company or project membership, a
//! group, a search) exposes one. Every read here goes through the session's RLS, so visibility
//! and deletion markers apply before hits, snippets, totals and pages are computed.
//!
//! - **Search** (`search`): literal terms over message bodies, in one session or across the visible
//!   sessions of one company, in a fixed window with a signed cursor.
//! - **Exact-message window** (`window`): the messages around one message, so a hit opens there.
//! - **Personal organization** (`organize`, `groups`): pins and their order, read position, named
//!   groups. One person's own state, never shared; any reader may keep it (`project.read`).
//! - **Shared lifecycle** (`sharing`, `lifecycle`): rename, participants, and archive, restore or
//!   delete of an exact reviewed set. Needs `task.write` and the owner or a manager of each
//!   session, checked again at the effect against the reviewed revisions.
mod groups;
mod lifecycle;
mod organize;
mod search;
mod sharing;
mod window;

use super::records::{self, iso, parse};
use crate::resources::{Tx, input, query, scope, uuid_param, valid_dto_uuid};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::{issue, type_name},
};
use axum::{
    Router,
    extract::{Extension, Path, RawQuery, Request, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, patch, post, put},
};
use serde_json::{Map, Value, json};
use std::sync::LazyLock;

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/companies/{company_id}/cowork-session-search",
            get(search::search),
        )
        .route(
            "/v1/cowork-sessions/{session_id}/message-window",
            get(window::window),
        )
        .route(
            "/v1/companies/{company_id}/cowork-session-history",
            get(organize::list),
        )
        .route(
            "/v1/companies/{company_id}/cowork-session-pins",
            put(organize::pins),
        )
        .route(
            "/v1/cowork-sessions/{session_id}/read-position",
            put(organize::read_position),
        )
        .route(
            "/v1/companies/{company_id}/cowork-session-groups",
            post(groups::create),
        )
        .route(
            "/v1/cowork-session-groups/{group_id}",
            patch(groups::update).delete(groups::remove),
        )
        .route(
            "/v1/cowork-sessions/{session_id}/sharing",
            get(sharing::read).patch(sharing::rename),
        )
        .route(
            "/v1/cowork-sessions/{session_id}/participants/{user_id}",
            put(sharing::put_participant).delete(sharing::remove_participant),
        )
        .route(
            "/v1/companies/{company_id}/cowork-session-lifecycle/preview",
            post(lifecycle::preview),
        )
        .route(
            "/v1/companies/{company_id}/cowork-session-lifecycle",
            post(lifecycle::apply),
        )
}

pub(super) const PINS_MAX: usize = 20;
pub(super) const GROUP_NAME_MAX: usize = 80;
pub(super) const GROUP_MEMBERS_MAX: usize = 100;
pub(super) const GROUPS_MAX: i64 = 50;
pub(super) const REVIEWED_MAX: usize = 100;

/// Microsecond UTC timestamp text, for keyset positions.
macro_rules! us {
    ($c:literal) => {
        concat!(
            "to_char(",
            $c,
            " AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')"
        )
    };
}
use us;

/// One session (`s`, its project `p`, the caller's preference row `pr`) as the organized history
/// shows it: the 14 session, its shared state and the caller's own state.
pub(super) static ITEM_JSON: LazyLock<String> = LazyLock::new(|| {
    format!(
        "json_build_object('session',({})::json,
           'shared',json_build_object('role',auth.cowork_session_role(s.tenant_id,s.id),
              'metadataRevision',s.metadata_revision,'archivedAt',{},
              'participantCount',(SELECT count(*)::int FROM cowork_session_participants pa
                                   WHERE pa.tenant_id=s.tenant_id AND pa.session_id=s.id)),
           'personal',json_build_object('pinRank',pr.pin_rank,
              'readSequence',coalesce(pr.read_sequence,0),
              'unread',greatest(s.revision-coalesce(pr.read_sequence,0),0)),
           'groupIds',coalesce((SELECT json_agg(gm.group_id ORDER BY gm.group_id)
                                  FROM cowork_session_group_members gm
                                 WHERE gm.tenant_id=s.tenant_id AND gm.session_id=s.id),'[]'::json))::text",
        *records::SESSION_JSON,
        iso!("s.archived_at"),
    )
});

/// The joins `ITEM_JSON` needs.
pub(super) const ITEM_FROM: &str = "FROM cowork_sessions s
      JOIN projects p ON p.tenant_id=s.tenant_id AND p.id=s.project_id
      LEFT JOIN cowork_session_preferences pr ON pr.tenant_id=s.tenant_id AND pr.session_id=s.id
       AND pr.user_id=auth.current_user_id()";

/// The caller's view of one visible session, locked for a shared change when `lock`.
pub(super) struct Shared {
    pub owner: String,
    pub metadata_revision: i32,
    pub role: Option<String>,
}

impl Shared {
    pub fn manages(&self) -> bool {
        matches!(self.role.as_deref(), Some("owner" | "manager"))
    }
}

pub(super) async fn shared(tx: &mut Tx, session: &str, lock: bool) -> Result<Shared, Problem> {
    let sql = if lock {
        "SELECT s.owner_id::text,s.metadata_revision,auth.cowork_session_role(s.tenant_id,s.id)
           FROM cowork_sessions s WHERE s.id=$1::text::uuid FOR UPDATE OF s"
    } else {
        "SELECT s.owner_id::text,s.metadata_revision,auth.cowork_session_role(s.tenant_id,s.id)
           FROM cowork_sessions s WHERE s.id=$1::text::uuid"
    };
    let (owner, metadata_revision, role): (String, i32, Option<String>) = sqlx::query_as(sql)
        .bind(session)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    Ok(Shared {
        owner,
        metadata_revision,
        role,
    })
}

/// The ids of `ids` that are sessions of `company` the caller can see.
pub(super) async fn visible_sessions(
    tx: &mut Tx,
    company: &str,
    ids: &[String],
) -> Result<Vec<String>, Problem> {
    Ok(sqlx::query_scalar(
        "SELECT id::text FROM cowork_sessions
          WHERE company_id=$1::text::uuid AND id=ANY($2::text[]::uuid[])",
    )
    .bind(company)
    .bind(ids)
    .fetch_all(&mut **tx)
    .await?)
}

/// Every id of `ids` must be visible in `company`; the others are reported at `{key}.{n}`.
pub(super) async fn require_visible(
    tx: &mut Tx,
    company: &str,
    key: &str,
    ids: &[String],
) -> Result<(), Problem> {
    let seen = visible_sessions(tx, company, ids).await?;
    let errors: Vec<Value> = ids
        .iter()
        .enumerate()
        .filter(|(_, id)| !seen.contains(id))
        .map(|(n, _)| issue(&format!("{key}.{n}"), "No such session in this company"))
        .collect();
    if errors.is_empty() {
        Ok(())
    } else {
        Err(Problem::ValidationDetail(
            "A session is not one of yours in this company. Nothing changed.".into(),
            Value::Array(errors),
        ))
    }
}

/// A list of distinct session UUIDs (lowercased), `min..=max` long.
pub(super) fn uuid_list(
    v: Option<&Value>,
    key: &str,
    min: usize,
    max: usize,
    errors: &mut Vec<Value>,
) -> Vec<String> {
    let mut out = Vec::new();
    let Some(Value::Array(items)) = v else {
        errors.push(issue(
            key,
            &format!("Invalid input: expected array, received {}", type_name(v)),
        ));
        return out;
    };
    if items.len() < min {
        errors.push(issue(
            key,
            &format!("Too small: expected array to have >={min} items"),
        ));
    }
    if items.len() > max {
        errors.push(issue(
            key,
            &format!("Too big: expected array to have <={max} items"),
        ));
    }
    for (n, item) in items.iter().enumerate() {
        match item {
            Value::String(s) if valid_dto_uuid(s) => {
                let id = s.to_ascii_lowercase();
                if out.contains(&id) {
                    errors.push(issue(
                        &format!("{key}.{n}"),
                        "The same session is listed twice",
                    ));
                } else {
                    out.push(id);
                }
            }
            Value::String(_) => errors.push(issue(&format!("{key}.{n}"), "Invalid UUID")),
            other => errors.push(issue(
                &format!("{key}.{n}"),
                &format!(
                    "Invalid input: expected string, received {}",
                    type_name(Some(other))
                ),
            )),
        }
    }
    out
}

pub(super) fn bool_field(
    obj: &Map<String, Value>,
    key: &str,
    errors: &mut Vec<Value>,
) -> Option<bool> {
    match obj.get(key) {
        Some(Value::Bool(b)) => Some(*b),
        other => {
            errors.push(issue(
                key,
                &format!(
                    "Invalid input: expected boolean, received {}",
                    type_name(other)
                ),
            ));
            None
        }
    }
}

pub(super) fn etag(revision: i64) -> [(header::HeaderName, String); 1] {
    [(header::ETAG, format!("\"{revision}\""))]
}

pub(super) async fn sha256(tx: &mut Tx, text: &str) -> Result<String, Problem> {
    Ok(
        sqlx::query_scalar("SELECT 'sha256:'||encode(sha256(convert_to($1,'UTF8')),'hex')")
            .bind(text)
            .fetch_one(&mut **tx)
            .await?,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uuid_lists_are_bounded_distinct_and_typed() {
        let id = "0B9E6A3C-1D2E-4F50-8A6B-7C8D9E0F1A2B";
        let mut errors = vec![];
        let ok = uuid_list(Some(&json!([id])), "ids", 1, 2, &mut errors);
        assert!(errors.is_empty(), "{errors:?}");
        assert_eq!(ok, vec![id.to_ascii_lowercase()]);
        for (bad, path) in [
            (json!([]), "ids"),
            (json!([id, id]), "ids.1"),
            (json!(["x"]), "ids.0"),
            (json!([1]), "ids.0"),
            (json!("x"), "ids"),
            (
                json!([
                    id,
                    "0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2c",
                    "0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2d"
                ]),
                "ids",
            ),
        ] {
            let mut errors = vec![];
            uuid_list(Some(&bad), "ids", 1, 2, &mut errors);
            assert!(
                errors.iter().any(|e| e["path"] == path),
                "{bad}: {errors:?}"
            );
        }
    }

    #[test]
    fn item_json_carries_shared_and_personal_state_only_from_the_callers_rows() {
        let sql = ITEM_JSON.as_str();
        assert!(sql.contains("auth.cowork_session_role(s.tenant_id,s.id)"));
        assert!(ITEM_FROM.contains("pr.user_id=auth.current_user_id()"));
        assert!(sql.contains("'unread'"));
    }
}
