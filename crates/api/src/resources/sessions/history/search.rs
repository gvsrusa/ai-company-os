//! Literal search over the message bodies of the sessions the caller can see.
use super::*;

pub(super) const QUERY_MAX: usize = 200;
pub(super) const TERMS_MAX: usize = 5;
const LIMIT_MAX: i64 = 50;
/// Hits counted beyond this are reported as "more than".
const TOTAL_CAP: i64 = 1000;
const SNIPPET: i32 = 160;
const SNIPPET_LEAD: i32 = 60;

#[cfg_attr(test, derive(Debug))]
pub(super) struct SearchQuery {
    /// Distinct terms as typed (every one must occur in a hit, case-insensitively).
    pub terms: Vec<String>,
    pub project: Option<String>,
    pub session: Option<String>,
    pub include_archived: bool,
    pub cursor: Option<String>,
    pub limit: i64,
}

fn optional_uuid(
    fields: &Map<String, Value>,
    key: &str,
    errors: &mut Vec<Value>,
) -> Option<String> {
    fields
        .contains_key(key)
        .then(|| query::uuid(fields, key, errors).map(str::to_ascii_lowercase))
        .flatten()
}

pub(super) fn search_query(raw: &str) -> Result<SearchQuery, Problem> {
    let fields = query::fields(raw);
    let mut errors = Vec::new();
    let mut terms: Vec<String> = Vec::new();
    match fields.get("q") {
        Some(Value::String(s)) => {
            let q = s.trim_matches(input::js_whitespace);
            let len = q.chars().count();
            if !(2..=QUERY_MAX).contains(&len) {
                errors.push(issue(
                    "q",
                    &format!("Search for 2 to {QUERY_MAX} characters"),
                ));
            }
            for t in q.split(input::js_whitespace).filter(|t| !t.is_empty()) {
                if !terms.iter().any(|x| x.to_lowercase() == t.to_lowercase()) {
                    terms.push(t.to_string());
                }
            }
            if terms.len() > TERMS_MAX {
                errors.push(issue("q", &format!("Use at most {TERMS_MAX} words")));
            }
        }
        other => errors.push(issue(
            "q",
            &format!(
                "Invalid input: expected string, received {}",
                type_name(other)
            ),
        )),
    }
    let project = optional_uuid(&fields, "projectId", &mut errors);
    let session = optional_uuid(&fields, "sessionId", &mut errors);
    let include_archived = match fields.get("includeArchived") {
        None => false,
        Some(Value::String(s)) if s == "true" => true,
        Some(Value::String(s)) if s == "false" => false,
        Some(_) => {
            errors.push(issue("includeArchived", "Use true or false"));
            false
        }
    };
    let cursor = match fields.get("cursor") {
        Some(Value::String(s)) if !s.is_empty() && s.chars().count() <= 512 => Some(s.clone()),
        Some(_) => {
            errors.push(issue("cursor", "A cursor is 1 to 512 characters"));
            None
        }
        None => None,
    };
    let limit = query::integer(&fields, "limit", 20, 1, Some(LIMIT_MAX), &mut errors);
    input::check_keys(
        &fields,
        &[
            "q",
            "projectId",
            "sessionId",
            "includeArchived",
            "cursor",
            "limit",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(SearchQuery {
        terms,
        project,
        session,
        include_archived,
        cursor,
        limit,
    })
}

/// A LIKE pattern matching `term` literally anywhere (`\` escapes).
pub(super) fn contains_pattern(term: &str) -> String {
    let escaped = term
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_");
    format!("%{escaped}%")
}

/// The cursor's scope: the caller, the company and the exact query (terms and filters). A cursor
/// of another query, person, company or tenant does not open.
pub(super) fn search_scope(tenant: &str, user: &str, company: &str, q: &SearchQuery) -> String {
    let terms: Vec<String> = q.terms.iter().map(|t| t.to_lowercase()).collect();
    format!(
        "cowork-session-search:{tenant}:{user}:{company}:{}",
        json!({
            "terms": terms,
            "project": q.project,
            "session": q.session,
            "archived": q.include_archived,
        })
    )
}

/// The fixed window and position `{until, ts, id}` of an opened cursor.
fn position(raw: &str) -> Option<(String, String, String)> {
    let v: Value = serde_json::from_str(raw).ok()?;
    let ok = |s: &str| s.len() == 27 && s.ends_with('Z') && chrono_like(s);
    let until = v["until"].as_str().filter(|s| ok(s))?;
    let ts = v["ts"].as_str().filter(|s| ok(s))?;
    let id = v["id"]
        .as_str()
        .filter(|s| uuid::Uuid::try_parse(s).is_ok())?;
    Some((until.into(), ts.into(), id.into()))
}

/// `YYYY-MM-DDTHH:MM:SS.ffffffZ`.
fn chrono_like(s: &str) -> bool {
    let b = s.as_bytes();
    b.iter().enumerate().all(|(i, c)| match i {
        4 | 7 => *c == b'-',
        10 => *c == b'T',
        13 | 16 => *c == b':',
        19 => *c == b'.',
        26 => *c == b'Z',
        _ => c.is_ascii_digit(),
    })
}

/// Hit predicates shared by the count and the page: company, filters, the fixed window and one
/// literal pattern per term (`$6` is the array of patterns).
fn hits_from(terms: usize) -> String {
    let mut cond = String::new();
    for k in 1..=terms {
        cond.push_str(&format!(
            " AND lower(m.body) LIKE lower(($6::text[])[{k}]) ESCAPE '\\'"
        ));
    }
    format!(
        "FROM cowork_sessions s
          JOIN projects p ON p.tenant_id=s.tenant_id AND p.id=s.project_id
          JOIN cowork_session_messages m ON m.tenant_id=s.tenant_id AND m.session_id=s.id
         WHERE s.company_id=$1::text::uuid
           AND ($2::text IS NULL OR s.project_id=$2::text::uuid)
           AND ($3::text IS NULL OR s.id=$3::text::uuid)
           AND ($4::boolean OR s.archived_at IS NULL)
           AND m.created_at <= $5::text::timestamptz{cond}"
    )
}

static COUNT: LazyLock<Vec<String>> = LazyLock::new(|| {
    (0..=TERMS_MAX)
        .map(|n| {
            format!(
                "SELECT count(*)::bigint FROM (SELECT 1 {} LIMIT {}) c",
                hits_from(n),
                TOTAL_CAP + 1
            )
        })
        .collect()
});

static PAGE: LazyLock<Vec<String>> = LazyLock::new(|| {
    (0..=TERMS_MAX)
        .map(|n| {
            format!(
                "SELECT m.id::text,{},
                    json_build_object('sessionId',s.id,'sessionTitle',s.title,
                      'project',json_build_object('id',p.id,'name',p.name),
                      'archived',s.archived_at IS NOT NULL,
                      'messageId',m.id,'sequence',m.sequence,'authorId',m.author_id,
                      'createdAt',{},
                      'snippet',(SELECT json_build_object('text',substr(m.body,x.start,{SNIPPET}),
                                   'truncatedStart',x.start>1,
                                   'truncatedEnd',x.start+{SNIPPET}-1<char_length(m.body))
                                   FROM (SELECT greatest(1,strpos(lower(m.body),lower($7))-{SNIPPET_LEAD}) AS start) x))::text
                  {}
                  AND ($8::text IS NULL OR (m.created_at,m.id) < ($8::text::timestamptz,$9::text::uuid))
                ORDER BY m.created_at DESC, m.id DESC
                LIMIT $10",
                us!("m.created_at"),
                iso!("m.created_at"),
                hits_from(n),
            )
        })
        .collect()
});

/// `GET /v1/companies/{company_id}/cowork-session-search` (project.read):
/// `q` (literal words, all required), `sessionId?`, `projectId?`, `includeArchived?`, `cursor?`,
/// `limit?`. Newest hit first. The first page fixes the window's end: later pages and the total
/// never include messages sent after it, and every page applies the caller's current access.
pub(super) async fn search(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    run(&app, &headers, &company, raw.as_deref().unwrap_or(""))
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn run(
    app: &App,
    headers: &HeaderMap,
    company: &str,
    raw: &str,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "project.read").await?;
    let company = uuid_param("companyId", company)?;
    let q = search_query(raw)?;
    let scope_key = search_scope(&ctx.tenant, &ctx.user, &company, &q);
    let after = q
        .cursor
        .as_deref()
        .map(|c| {
            app.cursors
                .open(&scope_key, c)
                .and_then(|raw| position(&raw))
                .ok_or(Problem::Cursor)
        })
        .transpose()?;
    crate::resources::ensure_company(&mut ctx.tx, &company).await?;
    if let Some(p) = &q.project {
        sqlx::query("SELECT 1 FROM projects WHERE id=$1::text::uuid AND company_id=$2::text::uuid")
            .bind(p)
            .bind(&company)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
    }
    if let Some(s) = &q.session {
        sqlx::query(
            "SELECT 1 FROM cowork_sessions WHERE id=$1::text::uuid AND company_id=$2::text::uuid",
        )
        .bind(s)
        .bind(&company)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    }
    let until: String = match &after {
        Some((until, _, _)) => until.clone(),
        None => {
            sqlx::query_scalar(concat!("SELECT ", us!("clock_timestamp()")))
                .fetch_one(&mut *ctx.tx)
                .await?
        }
    };
    let patterns: Vec<String> = q.terms.iter().map(|t| contains_pattern(t)).collect();
    let n = q.terms.len();
    let total: i64 = sqlx::query_scalar(COUNT[n].as_str())
        .bind(&company)
        .bind(&q.project)
        .bind(&q.session)
        .bind(q.include_archived)
        .bind(&until)
        .bind(&patterns)
        .fetch_one(&mut *ctx.tx)
        .await?;
    let rows: Vec<(String, String, String)> = sqlx::query_as(PAGE[n].as_str())
        .bind(&company)
        .bind(&q.project)
        .bind(&q.session)
        .bind(q.include_archived)
        .bind(&until)
        .bind(&patterns)
        .bind(q.terms.first().map(String::as_str).unwrap_or(""))
        .bind(after.as_ref().map(|a| &a.1))
        .bind(after.as_ref().map(|a| &a.2))
        .bind(q.limit + 1)
        .fetch_all(&mut *ctx.tx)
        .await?;
    ctx.tx.commit().await?;
    let limit = q.limit as usize;
    let mut items = Vec::new();
    let mut next = None;
    for (mid, ts, dto) in rows.iter().take(limit) {
        items.push(parse(dto)?);
        if items.len() == limit && rows.len() > limit {
            next = Some(app.cursors.seal(
                &scope_key,
                &json!({"until":until,"ts":ts,"id":mid}).to_string(),
            ));
        }
    }
    Ok(Entity(json!({
        "items": items,
        "total": total.min(TOTAL_CAP),
        "totalCapped": total > TOTAL_CAP,
        "nextCursor": next,
    }))
    .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn queries_are_bounded_literal_and_strict() {
        let q = search_query("q=%20Export%20plan%20export%20")
            .ok()
            .expect("parses");
        assert_eq!(q.terms, vec!["Export", "plan"]);
        assert_eq!((q.limit, q.include_archived), (20, false));
        let q = search_query(
            "q=ab&sessionId=0B9E6A3C-1D2E-4F50-8A6B-7C8D9E0F1A2B&includeArchived=true&limit=50",
        )
        .ok()
        .expect("parses");
        assert_eq!(
            q.session.as_deref(),
            Some("0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b")
        );
        assert!(q.include_archived);
        for bad in [
            "",
            "q=a",
            "q=%20%20",
            "q=a%20b%20c%20d%20e%20f",
            "q=ok&limit=51",
            "q=ok&projectId=x",
            "q=ok&includeArchived=yes",
            "q=ok&cursor=",
            "q=ok&sort=new",
            "q=ok&q=again",
        ] {
            assert!(search_query(bad).is_err(), "{bad}");
        }
        assert!(search_query(&format!("q={}", "x".repeat(201))).is_err());
    }

    #[test]
    fn patterns_match_literally() {
        assert_eq!(contains_pattern("50%_off\\"), "%50\\%\\_off\\\\%");
        assert_eq!(contains_pattern("plain"), "%plain%");
    }

    #[test]
    fn cursors_are_bound_to_the_caller_company_and_exact_query() {
        let q = search_query("q=export").ok().unwrap();
        let other = search_query("q=import").ok().unwrap();
        let upper = search_query("q=EXPORT").ok().unwrap();
        let archived = search_query("q=export&includeArchived=true").ok().unwrap();
        let a = search_scope("t", "u", "c", &q);
        assert_eq!(a, search_scope("t", "u", "c", &upper));
        assert_ne!(a, search_scope("t", "u", "c", &other));
        assert_ne!(a, search_scope("t", "u", "c", &archived));
        assert_ne!(a, search_scope("t", "u2", "c", &q));
        assert_ne!(a, search_scope("t", "u", "c2", &q));
        assert_ne!(a, search_scope("t2", "u", "c", &q));
    }

    #[test]
    fn positions_are_well_formed_or_refused() {
        let id = "0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b";
        let ts = "2026-12-07T10:00:00.123456Z";
        assert!(position(&json!({"until":ts,"ts":ts,"id":id}).to_string()).is_some());
        assert!(position(&json!({"until":"now","ts":ts,"id":id}).to_string()).is_none());
        assert!(position(&json!({"until":ts,"ts":ts,"id":"x"}).to_string()).is_none());
        assert!(position("nope").is_none());
    }

    #[test]
    fn every_term_is_a_predicate_and_visibility_comes_from_the_session_join() {
        let sql = hits_from(3);
        assert_eq!(sql.matches("LIKE lower(($6::text[])").count(), 3);
        assert!(sql.contains("FROM cowork_sessions s"));
        assert!(COUNT[2].contains("LIMIT 1001"));
    }
}
