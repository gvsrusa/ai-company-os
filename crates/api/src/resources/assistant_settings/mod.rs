//! ADR-0222 (Cowork 05b): manage an installed assistant (an employee) and the person's picker
//! defaults. Shared presentation and order are company records under `agent.manage`; remembered
//! model / permission / reasoning choices are personal to the caller and destination, and are
//! always returned resolved against the employee's current routes and the company's current
//! policy, never trusted as stored.
/// ISO-8601 UTC text of a timestamp column, as a static SQL fragment.
macro_rules! iso {
    ($c:literal) => {
        concat!(
            "to_char(",
            $c,
            " AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"
        )
    };
}
mod defaults;
mod duplicate;
mod resolve;
mod settings;

#[allow(unused_imports)] // the integrator's entry points (ADR-0222 §6)
pub(crate) use defaults::record_use;
#[allow(unused_imports)]
pub(crate) use resolve::{Facts, resolve};

use super::{Tx, ensure_company, input, scope, uuid_param};
use crate::{
    App,
    http::{Problem, RequestId},
    tenants::{issue, type_name},
};
use axum::{
    Router,
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::Response,
    routing::{get, post},
};
use serde_json::{Map, Value, json};

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/agents/{agent_id}/assistant-settings",
            get(settings::show).patch(settings::update),
        )
        .route(
            "/v1/companies/{company_id}/assistant-settings",
            get(settings::list),
        )
        .route(
            "/v1/companies/{company_id}/assistant-order",
            axum::routing::put(settings::reorder),
        )
        .route("/v1/agents/{agent_id}/duplicates", post(duplicate::create))
        .route(
            "/v1/companies/{company_id}/assistant-defaults",
            get(defaults::show).put(defaults::save),
        )
}

pub(super) const AVATARS: [&str; 4] = ["initials", "chip", "spark", "eye"];
pub(super) const SUGGESTIONS_MAX: usize = 6;
pub(super) const SUGGESTION_MAX: usize = 500;

/// Every employee of company `$1` with its settings, in picker order (retired ones last, with no
/// position). Employees with no settings row yet follow the placed ones, oldest first.
const SETTINGS: &str = concat!(
    "SELECT a.id::text, json_build_object(
      'agentId',a.id,'companyId',a.company_id,'slug',a.slug,'name',a.name,'roleTitle',a.role_title,
      'status',a.status,'agentVersion',a.version,'modelRoutes',a.model_routes,
      'revision',coalesce(s.revision,0),'avatar',coalesce(s.avatar,'initials'),'emoji',s.emoji,
      'suggestions',coalesce(s.suggestions,'{}'::text[]),
      'position',CASE WHEN a.status='retired' THEN NULL ELSE
        (row_number() OVER (PARTITION BY a.status='retired'
                            ORDER BY s.position NULLS LAST,a.created_at,a.id))::int-1 END,
      'template',CASE WHEN a.blueprint_key IS NULL THEN NULL ELSE
        json_build_object('versionId',a.blueprint_version_id,'roleKey',a.blueprint_key) END,
      'lineage',CASE WHEN l.id IS NULL THEN NULL ELSE json_build_object(
        'sourceAgentId',l.source_agent_id,'sourceName',src.name,
        'sourceAgentVersion',l.source_agent_version,
        'sourceSettingsRevision',l.source_settings_revision,
        'sourceInstructionsDigest',l.source_instructions_digest,
        'sourceTemplate',CASE WHEN l.source_blueprint_key IS NULL THEN NULL ELSE
          json_build_object('versionId',l.source_blueprint_version_id,'roleKey',l.source_blueprint_key) END,
        'duplicatedBy',l.duplicated_by,'duplicatedAt',",
    iso!("l.created_at"),
    ") END
    )::text
    FROM agents a
    LEFT JOIN assistant_settings s
      ON s.tenant_id=a.tenant_id AND s.company_id=a.company_id AND s.agent_id=a.id
    LEFT JOIN assistant_lineage l
      ON l.tenant_id=a.tenant_id AND l.company_id=a.company_id AND l.agent_id=a.id
    LEFT JOIN agents src
      ON src.tenant_id=l.tenant_id AND src.company_id=l.company_id AND src.id=l.source_agent_id
    WHERE a.company_id=$1::text::uuid
    ORDER BY a.status='retired', s.position NULLS LAST, a.created_at, a.id"
);

fn parse(raw: &str) -> Result<Value, Problem> {
    serde_json::from_str(raw).map_err(|_| Problem::Internal)
}

/// Every employee's settings in company order (retired last).
async fn all(tx: &mut Tx, company: &str) -> Result<Vec<Value>, Problem> {
    let rows: Vec<(String, String)> = sqlx::query_as(SETTINGS)
        .bind(company)
        .fetch_all(&mut **tx)
        .await?;
    rows.iter().map(|(_, j)| parse(j)).collect()
}

/// One employee's settings, as `all` would show it.
async fn one(tx: &mut Tx, company: &str, agent: &str) -> Result<Value, Problem> {
    all(tx, company)
        .await?
        .into_iter()
        .find(|s| {
            s["agentId"]
                .as_str()
                .is_some_and(|a| a.eq_ignore_ascii_case(agent))
        })
        .ok_or(Problem::Missing)
}

/// The company's list: non-retired employees in picker order with the order revision.
async fn list_body(tx: &mut Tx, company: &str) -> Result<Value, Problem> {
    let revision: Option<i32> =
        sqlx::query_scalar("SELECT revision FROM assistant_orders WHERE company_id=$1::text::uuid")
            .bind(company)
            .fetch_optional(&mut **tx)
            .await?;
    let items: Vec<Value> = all(tx, company)
        .await?
        .into_iter()
        .filter(|s| s["status"] != "retired")
        .collect();
    Ok(json!({"companyId":company,"orderRevision":revision.unwrap_or(0),"items":items}))
}

/// Serializes reorders and duplicates within one company.
async fn lock_order(tx: &mut Tx, company: &str) -> Result<i32, Problem> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('assistant-order:' || $1, 0))")
        .bind(company)
        .execute(&mut **tx)
        .await?;
    let revision: Option<i32> = sqlx::query_scalar(
        "SELECT revision FROM assistant_orders WHERE company_id=$1::text::uuid FOR UPDATE",
    )
    .bind(company)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(revision.unwrap_or(0))
}

/// Advances the company's order revision (creating it at 1).
async fn bump_order(tx: &mut Tx, tenant: &str, company: &str, user: &str) -> Result<i32, Problem> {
    Ok(sqlx::query_scalar(
        "INSERT INTO assistant_orders (tenant_id,company_id,revision,updated_by)
         VALUES ($1::text::uuid,$2::text::uuid,1,$3::text::uuid)
         ON CONFLICT (tenant_id,company_id) DO UPDATE
           SET revision=assistant_orders.revision+1,updated_by=EXCLUDED.updated_by,updated_at=now()
         RETURNING revision",
    )
    .bind(tenant)
    .bind(company)
    .bind(user)
    .fetch_one(&mut **tx)
    .await?)
}

fn stale(detail: String) -> Problem {
    Problem::Refused(
        StatusCode::PRECONDITION_FAILED,
        "precondition_failed",
        detail,
    )
}

/// One emoji: 1–8 non-ASCII, non-space code points (a single pictograph, possibly with
/// modifiers or joiners), at most 32 bytes.
pub(super) fn valid_emoji(s: &str) -> bool {
    let n = s.chars().count();
    (1..=8).contains(&n) && s.len() <= 32 && s.chars().all(|c| !c.is_ascii() && !c.is_whitespace())
}

/// Bounded prompt suggestions: at most 6, each 1–500 characters with no surrounding whitespace.
pub(super) fn suggestions(v: Option<&Value>, errors: &mut Vec<Value>) -> Option<Vec<String>> {
    let Some(items) = v.and_then(Value::as_array) else {
        errors.push(issue(
            "suggestions",
            &format!("Invalid input: expected array, received {}", type_name(v)),
        ));
        return None;
    };
    if items.len() > SUGGESTIONS_MAX {
        errors.push(issue(
            "suggestions",
            &format!("Too big: expected array to have <={SUGGESTIONS_MAX} items"),
        ));
    }
    let mut out = Vec::new();
    for (i, item) in items.iter().enumerate() {
        let path = format!("suggestions.{i}");
        let Some(s) = item.as_str() else {
            errors.push(issue(
                &path,
                &format!(
                    "Invalid input: expected string, received {}",
                    type_name(Some(item))
                ),
            ));
            continue;
        };
        let len = s.encode_utf16().count();
        if len == 0 || len > SUGGESTION_MAX {
            errors.push(issue(
                &path,
                &format!("A suggestion has 1 to {SUGGESTION_MAX} characters"),
            ));
        } else if s.starts_with(input::js_whitespace) || s.ends_with(input::js_whitespace) {
            errors.push(issue(
                &path,
                "A suggestion has no leading or trailing whitespace",
            ));
        }
        out.push(s.to_owned());
    }
    Some(out)
}

pub(super) fn uuid_field(
    obj: &Map<String, Value>,
    key: &str,
    nullable: bool,
    errors: &mut Vec<Value>,
) -> Option<String> {
    match obj.get(key) {
        Some(Value::Null) if nullable => None,
        Some(Value::String(s)) if super::valid_dto_uuid(s) => Some(s.to_ascii_lowercase()),
        Some(Value::String(_)) => {
            errors.push(issue(key, "Invalid UUID"));
            None
        }
        other => {
            errors.push(issue(
                key,
                &format!(
                    "Invalid input: expected string, received {}",
                    type_name(other)
                ),
            ));
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn emoji_is_one_pictograph_not_text() {
        for ok in ["🦊", "👩‍💻", "❤️", "🇯🇵"] {
            assert!(valid_emoji(ok), "{ok}");
        }
        for bad in ["", "A", "ok", "🦊 ", " 🦊", "🦊a", "🦊🦊🦊🦊🦊🦊🦊🦊🦊"]
        {
            assert!(!valid_emoji(bad), "{bad}");
        }
    }

    #[test]
    fn suggestions_are_bounded_text() {
        let mut errors = vec![];
        let ok = suggestions(
            Some(&json!(["Summarize this week", "Draft a reply"])),
            &mut errors,
        );
        assert!(errors.is_empty());
        assert_eq!(ok.unwrap().len(), 2);
        for bad in [
            Value::Array(vec![json!("a"); 7]),
            json!([""]),
            json!([" padded"]),
            json!(["x".repeat(501)]),
            json!([1]),
            json!("one"),
        ] {
            let mut errors = vec![];
            suggestions(Some(&bad), &mut errors);
            assert!(!errors.is_empty(), "{bad}");
        }
    }
}
