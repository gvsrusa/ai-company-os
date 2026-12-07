//! `GET /v1/companies/{company_id}/cowork/work` (DECISIONS §4, 03): the company's task inbox.
//! The same views and order as a project's Tasks tab (ADR-0144), across the company's projects,
//! with each task's latest entry transition and latest run. Paged by a signed keyset cursor bound
//! to the caller and every filter, so it is refused for another actor, company, view or project.
use super::*;
use crate::tenants::issue;
use regex::Regex;
use std::sync::LazyLock;

const ACTIVE: &[&str] = &[
    "failed",
    "blocked",
    "in_review",
    "running",
    "ready",
    "proposed",
];
const FINISHED: &[&str] = &["accepted", "cancelled"];
const STATES: &[&str] = &[
    "proposed",
    "ready",
    "running",
    "blocked",
    "in_review",
    "accepted",
    "failed",
    "cancelled",
];
static TIME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2})?$").unwrap()
});

#[cfg_attr(test, derive(Debug, PartialEq))]
struct Filters {
    finished: bool,
    state: Option<String>,
    project: Option<String>,
    cursor: Option<String>,
    limit: i64,
}

impl Filters {
    fn parse(raw: &str) -> Result<Self, Problem> {
        let fields = query::fields(raw);
        let mut errors = Vec::new();
        let cursor = match fields.get("cursor") {
            Some(Value::String(s)) => {
                if s.is_empty() {
                    errors.push(issue(
                        "cursor",
                        "Too small: expected string to have >=1 characters",
                    ));
                }
                if s.chars().count() > 512 {
                    errors.push(issue(
                        "cursor",
                        "Too big: expected string to have <=512 characters",
                    ));
                }
                Some(s.clone())
            }
            Some(_) => {
                errors.push(issue(
                    "cursor",
                    "Invalid input: expected string, received array",
                ));
                None
            }
            None => None,
        };
        let limit = query::integer(&fields, "limit", 50, 1, Some(100), &mut errors);
        for (field, values) in [("view", &["active", "finished"][..]), ("state", STATES)] {
            if let Some(v) = fields.get(field)
                && !v.as_str().is_some_and(|s| values.contains(&s))
            {
                let options = values
                    .iter()
                    .map(|s| json!(s).to_string())
                    .collect::<Vec<_>>()
                    .join("|");
                errors.push(issue(
                    field,
                    &format!("Invalid option: expected one of {options}"),
                ));
            }
        }
        let project = fields
            .contains_key("project")
            .then(|| query::uuid(&fields, "project", &mut errors))
            .flatten()
            .map(str::to_ascii_lowercase);
        input::check_keys(
            &fields,
            &["view", "state", "project", "cursor", "limit"],
            &mut errors,
        );
        let finished = fields.get("view").and_then(Value::as_str) == Some("finished");
        let state = fields.get("state").and_then(Value::as_str);
        if errors.is_empty()
            && let Some(state) = state
            && !(if finished { FINISHED } else { ACTIVE }).contains(&state)
        {
            let view = if finished { "finished" } else { "active" };
            errors.push(issue(
                "state",
                &format!("state must be one of the {view} view's states"),
            ));
        }
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        Ok(Self {
            finished,
            state: state.map(Into::into),
            project,
            cursor,
            limit,
        })
    }

    fn order(&self) -> &'static [&'static str] {
        if self.finished { FINISHED } else { ACTIVE }
    }

    /// The cursor's scope: the caller, tenant, company and every filter that shapes the list.
    fn scope_key(&self, ctx: &TenantScope, company: &str) -> String {
        format!(
            "cowork-work:{}:{}:{company}:{}:{}:{}",
            ctx.tenant,
            ctx.user,
            if self.finished { "finished" } else { "active" },
            self.state.as_deref().unwrap_or("*"),
            self.project.as_deref().unwrap_or("*"),
        )
    }
}

/// The position a cursor resumes after: the last row's rank, `updated_at` and id.
fn position(raw: &str, ranks: usize) -> Option<(i32, String, String)> {
    let pos: Value = serde_json::from_str(raw).ok()?;
    let rank = pos["r"]
        .as_i64()
        .filter(|r| (0..ranks as i64).contains(r))?;
    let ts = pos["ts"].as_str().filter(|s| TIME.is_match(s))?;
    let id = pos["id"]
        .as_str()
        .filter(|s| uuid::Uuid::try_parse(s).is_ok())?;
    Some((rank as i32, ts.into(), id.into()))
}

pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    page(&app, &headers, &company, raw.as_deref().unwrap_or(""))
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn page(
    app: &App,
    headers: &HeaderMap,
    company: &str,
    raw: &str,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "project.read").await?;
    let company = uuid_param("companyId", company)?;
    let q = Filters::parse(raw)?;
    let order = q.order();
    let scope_key = q.scope_key(&ctx, &company);
    let after = q
        .cursor
        .as_deref()
        .map(|c| {
            app.cursors
                .open(&scope_key, c)
                .and_then(|raw| position(&raw, order.len()))
                .ok_or(Problem::Cursor)
        })
        .transpose()?;
    ensure_company(&mut ctx.tx, &company).await?;
    if let Some(project) = &q.project {
        sqlx::query("SELECT 1 FROM projects WHERE id=$1::text::uuid AND company_id=$2::text::uuid")
            .bind(project)
            .bind(&company)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
    }
    let states: Vec<&str> = q
        .state
        .as_deref()
        .map_or_else(|| order.to_vec(), |s| vec![s]);
    let rows = sqlx::query(include_str!("work.sql"))
        .bind(&company)
        .bind(&q.project)
        .bind(order)
        .bind(&states)
        .bind(after.as_ref().map(|a| &a.1))
        .bind(after.as_ref().map(|a| a.0))
        .bind(after.as_ref().map(|a| &a.2))
        .bind(q.limit + 1)
        .bind(runs::PAGE_SIZE as i32)
        .fetch_all(&mut *ctx.tx)
        .await?;
    let counted: Vec<(String, i64)> = sqlx::query_as(
        "SELECT t.state,count(*) FROM tasks t JOIN projects p ON p.id=t.project_id
          WHERE t.company_id=$1::text::uuid AND p.company_id=$1::text::uuid
            AND ($2::text IS NULL OR p.id=$2::text::uuid) AND t.state=ANY($3::text[])
          GROUP BY t.state",
    )
    .bind(&company)
    .bind(&q.project)
    .bind(&states)
    .fetch_all(&mut *ctx.tx)
    .await?;
    let observed: String = sqlx::query_scalar(
        r#"SELECT to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')"#,
    )
    .fetch_one(&mut *ctx.tx)
    .await?;
    ctx.tx.commit().await?;
    let limit = q.limit as usize;
    let mut items = Vec::new();
    let mut next = None;
    for row in rows.iter().take(limit) {
        let dto: Value =
            serde_json::from_str(row.try_get("dto")?).map_err(|_| Problem::Internal)?;
        items.push(dto);
        if items.len() == limit && rows.len() > limit {
            let pos = json!({"r":row.try_get::<i32,_>("rank")?,"ts":row.try_get::<&str,_>("ts")?,"id":row.try_get::<&str,_>("id")?});
            next = Some(app.cursors.seal(&scope_key, &pos.to_string()));
        }
    }
    let counts = states
        .iter()
        .map(|s| {
            let n = counted.iter().find(|(c, _)| c == s).map_or(0, |(_, n)| *n);
            json!({"state":s,"count":n})
        })
        .collect::<Vec<_>>();
    Ok(
        Entity(json!({"items":items,"counts":counts,"nextCursor":next,"observedAt":observed}))
            .into_response(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bad(raw: &str) -> Vec<String> {
        match Filters::parse(raw) {
            Err(Problem::InvalidInput(_, v)) => v
                .as_array()
                .unwrap()
                .iter()
                .map(|i| i["path"].as_str().unwrap_or("").to_string())
                .collect(),
            _ => panic!("expected a validation problem for {raw}"),
        }
    }

    #[test]
    fn defaults_to_the_active_view_with_fifty_rows() {
        let f = Filters::parse("").ok().expect("parses");
        assert_eq!(
            f,
            Filters {
                finished: false,
                state: None,
                project: None,
                cursor: None,
                limit: 50
            }
        );
        assert_eq!(f.order(), ACTIVE);
    }

    #[test]
    fn accepts_a_view_state_project_and_limit() {
        let f = Filters::parse(
            "view=finished&state=accepted&project=0B9E6A3C-1D2E-4F50-8A6B-7C8D9E0F1A2B&limit=5",
        )
        .ok()
        .expect("parses");
        assert!(f.finished);
        assert_eq!(f.state.as_deref(), Some("accepted"));
        assert_eq!(
            f.project.as_deref(),
            Some("0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b")
        );
        assert_eq!(f.limit, 5);
        assert_eq!(f.order(), FINISHED);
    }

    #[test]
    fn refuses_unknown_keys_values_and_states_outside_the_view() {
        assert_eq!(bad("view=created"), ["view"]);
        assert_eq!(bad("state=accepted"), ["state"]);
        assert_eq!(bad("view=finished&state=running"), ["state"]);
        assert_eq!(bad("project=nope"), ["project"]);
        assert_eq!(bad("limit=0"), ["limit"]);
        assert_eq!(bad("limit=101"), ["limit"]);
        assert_eq!(bad("cursor="), ["cursor"]);
        assert_eq!(bad("since=2026-01-01T00:00:00Z"), ["(body)"]);
    }

    #[test]
    fn reads_only_well_formed_positions() {
        let ok = r#"{"r":2,"ts":"2026-12-07 10:00:00.123+00","id":"0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b"}"#;
        assert_eq!(
            position(ok, 6),
            Some((
                2,
                "2026-12-07 10:00:00.123+00".into(),
                "0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b".into()
            ))
        );
        // A rank outside the view (a finished cursor replayed on the active view and back).
        assert_eq!(position(ok, 2), None);
        assert_eq!(
            position(
                r#"{"r":0,"ts":"yesterday","id":"0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b"}"#,
                6
            ),
            None
        );
        assert_eq!(
            position(r#"{"r":0,"ts":"2026-12-07 10:00:00+00","id":"x"}"#, 6),
            None
        );
        assert_eq!(position("not json", 6), None);
    }
}
