//! The terms of a one-shot routine: strict parsing, the local-time resolution (DST fold and gap
//! made explicit) and the preview of what would run, with the basis digest the approval pins.
use super::{MAX_LEAD_DAYS, MAX_SPEND_MICROS, MAX_WINDOW_DAYS, Tx, refused};
use crate::{
    http::Problem,
    resources::{input, runtime_config, valid_dto_uuid},
    tenants::issue,
};
use axum::http::StatusCode;
use chrono::{DateTime, Duration, NaiveDateTime, Utc};
use serde_json::{Map, Value, json};
use sqlx::Row;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::resources::routines) enum Fold {
    Earlier,
    Later,
}
impl Fold {
    pub(in crate::resources::routines) fn as_str(self) -> &'static str {
        match self {
            Self::Earlier => "earlier",
            Self::Later => "later",
        }
    }
}

#[derive(Debug)]
pub(in crate::resources::routines) struct Terms {
    pub project: String,
    pub agent: String,
    pub title: String,
    pub instruction: String,
    pub local: NaiveDateTime,
    pub zone: String,
    pub fold: Option<Fold>,
    pub expires: DateTime<Utc>,
    pub spend: i64,
    pub missed: &'static str,
}

const KEYS: [&str; 11] = [
    "projectId",
    "agentId",
    "title",
    "instruction",
    "localTime",
    "timeZone",
    "fold",
    "expiresAt",
    "spendLimitMicros",
    "missedTrigger",
    "context",
];

/// `YYYY-MM-DDTHH:MM`, a wall-clock minute without offset.
pub(in crate::resources::routines) fn local_time(s: &str) -> Option<NaiveDateTime> {
    let b = s.as_bytes();
    let shape = b.len() == 16
        && b.iter().enumerate().all(|(i, c)| match i {
            4 | 7 => *c == b'-',
            10 => *c == b'T',
            13 => *c == b':',
            _ => c.is_ascii_digit(),
        });
    shape
        .then(|| NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M").ok())
        .flatten()
}

/// An IANA zone name as written (`Area/Location…` or `UTC`); existence is checked by the database.
pub(in crate::resources::routines) fn zone_name(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && (s == "UTC"
            || (s.contains('/')
                && !s.starts_with('/')
                && !s.ends_with('/')
                && !s.contains("//")
                && s.bytes().next().is_some_and(|b| b.is_ascii_uppercase())
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"/_+-".contains(&b))))
}

pub(in crate::resources::routines) fn basis_shape(s: &str) -> bool {
    s.len() == 71
        && s.starts_with("sha256:")
        && s[7..]
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// The terms as submitted (`extra` names the further keys the caller accepts, e.g. the basis).
pub(in crate::resources::routines) fn parse(
    obj: &Map<String, Value>,
    extra: &[&str],
) -> Result<Terms, Vec<Value>> {
    let mut errors = Vec::new();
    let uuid = |k: &str, errors: &mut Vec<Value>| match obj.get(k).and_then(Value::as_str) {
        Some(s) if valid_dto_uuid(s) => s.to_ascii_lowercase(),
        _ => {
            errors.push(issue(k, "Invalid UUID"));
            String::new()
        }
    };
    let project = uuid("projectId", &mut errors);
    let agent = uuid("agentId", &mut errors);
    let title = input::text(obj.get("title"), "title", 1, 200, &mut errors)
        .unwrap_or_default()
        .to_owned();
    let instruction = input::text(obj.get("instruction"), "instruction", 1, 8000, &mut errors)
        .unwrap_or_default()
        .to_owned();
    let local = obj
        .get("localTime")
        .and_then(Value::as_str)
        .and_then(local_time);
    if local.is_none() {
        errors.push(issue(
            "localTime",
            "Expected a local date and time as YYYY-MM-DDTHH:MM",
        ));
    }
    let zone = match obj.get("timeZone").and_then(Value::as_str) {
        Some(z) if zone_name(z) => z.to_owned(),
        _ => {
            errors.push(issue(
                "timeZone",
                "Expected an IANA time zone such as Europe/Berlin",
            ));
            String::new()
        }
    };
    let fold = match obj.get("fold") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s == "earlier" => Some(Fold::Earlier),
        Some(Value::String(s)) if s == "later" => Some(Fold::Later),
        Some(_) => {
            errors.push(issue("fold", "Expected earlier or later"));
            None
        }
    };
    let expires = obj
        .get("expiresAt")
        .and_then(Value::as_str)
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .map(|d| d.with_timezone(&Utc));
    if expires.is_none() {
        errors.push(issue("expiresAt", "Expected an ISO 8601 timestamp"));
    }
    let spend = match obj.get("spendLimitMicros") {
        None => 0,
        Some(v) => match v.as_i64().filter(|_| v.is_i64() || v.is_u64()) {
            Some(n) if (0..=MAX_SPEND_MICROS).contains(&n) => n,
            _ => {
                errors.push(issue(
                    "spendLimitMicros",
                    &format!("Expected an integer from 0 to {MAX_SPEND_MICROS}"),
                ));
                0
            }
        },
    };
    let missed = match obj.get("missedTrigger") {
        None => "skip",
        Some(Value::String(s)) if s == "skip" => "skip",
        Some(Value::String(s)) if s == "catch_up_once" => "catch_up_once",
        Some(_) => {
            errors.push(issue("missedTrigger", "Expected skip or catch_up_once"));
            "skip"
        }
    };
    match obj.get("context") {
        None => {}
        Some(Value::Object(c)) if c.len() == 1 && c.get("kind") == Some(&json!("fresh")) => {}
        Some(_) => errors.push(issue(
            "context",
            "Only a fresh context ({kind:'fresh'}) is offered for a one-shot routine",
        )),
    }
    let keys: Vec<&str> = KEYS.iter().chain(extra).copied().collect();
    input::check_keys(obj, &keys, &mut errors);
    match (local, expires) {
        (Some(local), Some(expires)) if errors.is_empty() => Ok(Terms {
            project,
            agent,
            title,
            instruction,
            local,
            zone,
            fold,
            expires,
            spend,
            missed,
        }),
        _ => Err(errors),
    }
}

/// One UTC instant that shows `local` on the zone's clock, with the zone's offset then.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::resources::routines) struct Instant {
    pub at: DateTime<Utc>,
    pub offset: i32,
}

/// How the zone's clock shows a local time: once, twice (a DST fold) or never (a DST gap).
#[derive(Debug, PartialEq, Eq)]
pub(in crate::resources::routines) enum Resolution {
    Exact(Instant),
    Ambiguous(Instant, Instant),
    Nonexistent,
}

/// Every instant whose wall-clock time in the zone is `local`, read from the database's IANA
/// tz data: the zone's offsets a day either side are the only candidates.
pub(in crate::resources::routines) async fn resolve(
    tx: &mut Tx,
    local: NaiveDateTime,
    zone: &str,
) -> Result<Resolution, Problem> {
    let known: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name=$1)")
            .bind(zone)
            .fetch_one(&mut **tx)
            .await?;
    if !known {
        return Err(input::invalid(vec![issue(
            "timeZone",
            "Unknown IANA time zone",
        )]));
    }
    let found: Vec<(DateTime<Utc>, i32)> = sqlx::query_as(
        "WITH u AS (SELECT ($1::timestamp AT TIME ZONE $2) AS u),
              o AS (SELECT DISTINCT (x AT TIME ZONE $2) - (x AT TIME ZONE 'UTC') AS off
                      FROM u, LATERAL (VALUES (u.u - interval '1 day'), (u.u), (u.u + interval '1 day')) v(x)),
              c AS (SELECT DISTINCT ($1::timestamp - off) AT TIME ZONE 'UTC' AS cand, off FROM o)
         SELECT cand, extract(epoch FROM off)::int FROM c
          WHERE (cand AT TIME ZONE $2) = $1::timestamp ORDER BY cand",
    )
    .bind(local)
    .bind(zone)
    .fetch_all(&mut **tx)
    .await?;
    Ok(classify(&found))
}

pub(in crate::resources::routines) fn classify(found: &[(DateTime<Utc>, i32)]) -> Resolution {
    let i = |(at, offset): &(DateTime<Utc>, i32)| Instant {
        at: *at,
        offset: *offset,
    };
    match found {
        [] => Resolution::Nonexistent,
        [one] => Resolution::Exact(i(one)),
        [first, .., last] => Resolution::Ambiguous(i(first), i(last)),
    }
}

/// The instant the routine is due at, given the resolution and the caller's fold choice.
/// `Ok(None)`: the time occurs twice and no fold was chosen.
pub(in crate::resources::routines) fn pick(
    r: &Resolution,
    fold: Option<Fold>,
) -> Result<Option<(Instant, Option<Fold>)>, Problem> {
    match (r, fold) {
        (Resolution::Nonexistent, _) => Err(refused(
            StatusCode::UNPROCESSABLE_ENTITY,
            "routine_time_nonexistent",
            "That local time does not occur in this time zone (the clocks skip it for daylight saving time). Choose another time.",
        )),
        (Resolution::Exact(i), _) => Ok(Some((*i, None))),
        (Resolution::Ambiguous(..), None) => Ok(None),
        (Resolution::Ambiguous(e, _), Some(Fold::Earlier)) => Ok(Some((*e, Some(Fold::Earlier)))),
        (Resolution::Ambiguous(_, l), Some(Fold::Later)) => Ok(Some((*l, Some(Fold::Later)))),
    }
}

/// The due instant and expiry must make a bounded, future window.
pub(in crate::resources::routines) fn window(
    due: DateTime<Utc>,
    expires: DateTime<Utc>,
    now: DateTime<Utc>,
) -> Result<(), Problem> {
    let mut errors = vec![];
    if due < now + Duration::minutes(1) {
        errors.push(issue("localTime", "Must be at least one minute from now"));
    } else if due > now + Duration::days(MAX_LEAD_DAYS) {
        errors.push(issue(
            "localTime",
            &format!("Must be at most {MAX_LEAD_DAYS} days from now"),
        ));
    }
    if expires <= due {
        errors.push(issue("expiresAt", "Must be after the scheduled time"));
    } else if expires > due + Duration::days(MAX_WINDOW_DAYS) {
        errors.push(issue(
            "expiresAt",
            &format!("Must be at most {MAX_WINDOW_DAYS} days after the scheduled time"),
        ));
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(input::invalid(errors))
    }
}

pub(in crate::resources::routines) fn iso(t: DateTime<Utc>) -> String {
    t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// What would run, as the sponsor sees it before approving. `basis` digests every term and fact
/// shown (not the caller's permission to approve); a confirm must present the same basis.
pub(in crate::resources::routines) struct Preview {
    pub dto: Value,
    pub due: Option<(Instant, Option<Fold>)>,
    pub blocked: bool,
}

pub(in crate::resources::routines) async fn preview(
    tx: &mut Tx,
    company: &str,
    user: &str,
    role: &str,
    t: &Terms,
    now: DateTime<Utc>,
) -> Result<Preview, Problem> {
    let resolution = resolve(tx, t.local, &t.zone).await?;
    let due = pick(&resolution, t.fold)?;
    let candidates: Vec<Value> = match &resolution {
        Resolution::Ambiguous(e, l) => vec![
            json!({"fold":"earlier","dueAt":iso(e.at),"utcOffsetSeconds":e.offset}),
            json!({"fold":"later","dueAt":iso(l.at),"utcOffsetSeconds":l.offset}),
        ],
        _ => vec![],
    };
    if let Some((i, _)) = &due {
        window(i.at, t.expires, now)?;
    } else if let Resolution::Ambiguous(e, _) = &resolution {
        window(e.at, t.expires, now)?;
    }
    let f = facts(
        tx,
        company,
        &t.project,
        &t.agent,
        t.spend,
        due.map(|(i, _)| i.at),
        now,
    )
    .await?;
    let mut dto = json!({
        "terms": {
            "projectId": t.project, "agentId": t.agent, "title": t.title, "instruction": t.instruction,
            "localTime": t.local.format("%Y-%m-%dT%H:%M").to_string(), "timeZone": t.zone,
            "fold": due.and_then(|(_, f)| f).map(Fold::as_str),
            "expiresAt": iso(t.expires), "spendLimitMicros": t.spend, "missedTrigger": t.missed,
            "context": {"kind": "fresh"},
        },
        "schedule": {
            "localTime": t.local.format("%Y-%m-%dT%H:%M").to_string(), "timeZone": t.zone,
            "ambiguous": matches!(resolution, Resolution::Ambiguous(..)),
            "candidates": candidates,
            "fold": due.and_then(|(_, f)| f).map(Fold::as_str),
            "dueAt": due.map(|(i, _)| iso(i.at)),
            "utcOffsetSeconds": due.map(|(i, _)| i.offset),
        },
        "sponsor": {"userId": user, "role": role},
        "project": f.project,
        "employee": f.employee,
        "route": f.route,
        "reasoning": f.reasoning,
        "context": {"kind": "fresh"},
        "spend": {"requestedMicros": t.spend, "ownerApprovalRequired": t.spend > 0,
                  "companyAuthorization": f.authorization, "policyMaxCostMicros": f.policy_max,
                  "maximumMicros": f.maximum, "basis": f.spend_basis},
        "policyVersion": f.policy_version,
        "expiresAt": iso(t.expires),
        "missedTrigger": t.missed,
        "blockers": f.blockers,
    });
    let blocked = !dto["blockers"].as_array().is_some_and(Vec::is_empty);
    let basis = due.map(|_| digest(&dto));
    dto["basis"] = json!(basis);
    dto["canApprove"] = json!(basis.is_some() && !blocked && (t.spend == 0 || role == "owner"));
    Ok(Preview { dto, due, blocked })
}

/// The facts every routine preview shows about who and what would run: the project and its
/// objective, the employee, its route and location, supported reasoning, the company's unattended
/// spend authorization with the maximum a `spend` request may reach by `due_at`, and blockers.
pub(in crate::resources::routines) struct Facts {
    pub project: Value,
    pub employee: Value,
    pub route: Value,
    pub reasoning: Value,
    pub authorization: Value,
    pub policy_max: i64,
    pub maximum: i64,
    pub spend_basis: &'static str,
    pub policy_version: Value,
    pub blockers: Vec<Value>,
}

pub(in crate::resources::routines) async fn facts(
    tx: &mut Tx,
    company: &str,
    project: &str,
    agent: &str,
    spend: i64,
    due_at: Option<DateTime<Utc>>,
    now: DateTime<Utc>,
) -> Result<Facts, Problem> {
    let p = sqlx::query(
        "SELECT p.name, p.status, o.id::text AS objective_id, o.title AS objective_title
           FROM projects p LEFT JOIN objectives o ON o.tenant_id=p.tenant_id AND o.id=p.objective_id
          WHERE p.id=$1::text::uuid AND p.company_id=$2::text::uuid",
    )
    .bind(project)
    .bind(company)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::MissingDetail(
        "The project was not found in this company.",
    ))?;
    let a = sqlx::query(
        "SELECT a.name, a.version, a.status, a.model_routes, w.id::text AS pool_id, w.name AS pool_name
           FROM agents a LEFT JOIN worker_pools w ON w.tenant_id=a.tenant_id AND w.id=a.worker_pool_id
          WHERE a.id=$1::text::uuid AND a.company_id=$2::text::uuid",
    )
    .bind(agent)
    .bind(company)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::MissingDetail(
        "The AI employee was not found in this company.",
    ))?;
    let policy = runtime_config::policy(tx, company).await?;
    let allowed: Vec<String> =
        serde_json::from_value(policy["allowedModelRoutes"].clone()).unwrap_or_default();
    let configured: Vec<String> = a.try_get("model_routes")?;
    let routing = policy["routing"].as_str().unwrap_or("ordered").to_owned();
    let routes: Vec<String> = if routing == "ordered" {
        configured
            .first()
            .filter(|r| allowed.contains(r))
            .cloned()
            .into_iter()
            .collect()
    } else {
        configured
            .iter()
            .filter(|r| allowed.contains(r))
            .cloned()
            .collect()
    };
    let reasoning: Option<Vec<String>> = match routes.first() {
        None => None,
        Some(route) => sqlx::query_scalar(
            "SELECT reasoning_levels FROM model_capability_declarations
              WHERE company_id=$1::text::uuid AND route=$2 ORDER BY revision DESC LIMIT 1",
        )
        .bind(company)
        .bind(route)
        .fetch_optional(&mut **tx)
        .await?
        .flatten(),
    };
    let limits = sqlx::query(
        r#"SELECT version, per_occurrence_micros, rolling_24h_micros,
                  to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires, expires_at
             FROM company_admission_limits WHERE company_id=$1::text::uuid"#,
    )
    .bind(company)
    .fetch_optional(&mut **tx)
    .await?;
    let policy_max = policy["maxCostMicros"].as_i64().unwrap_or(0);
    let (authorization, maximum, spend_basis) = match &limits {
        None => (
            Value::Null,
            0,
            if spend == 0 {
                "none_requested"
            } else {
                "company_authorization_missing"
            },
        ),
        Some(l) => {
            let per: i64 = l.try_get("per_occurrence_micros")?;
            let rolling: i64 = l.try_get("rolling_24h_micros")?;
            let until: DateTime<Utc> = l.try_get("expires_at")?;
            let auth = json!({"version":l.try_get::<i32,_>("version")?,"perOccurrenceMicros":per,
                "rolling24hMicros":rolling,"expiresAt":l.try_get::<String,_>("expires")?});
            if spend == 0 {
                (auth, 0, "none_requested")
            } else if due_at.is_some_and(|d| until <= d) || until <= now {
                (auth, 0, "company_authorization_expires_before_due")
            } else {
                (
                    auth,
                    spend.min(per).min(rolling).min(policy_max).max(0),
                    "authorized",
                )
            }
        }
    };
    let mut blockers = vec![];
    let agent_name: String = a.try_get("name")?;
    match a.try_get::<&str, _>("status")? {
        "active" => {}
        "paused" => blockers
            .push(json!({"code":"agent_paused","message":format!("{agent_name} is paused.")})),
        _ => blockers
            .push(json!({"code":"agent_retired","message":format!("{agent_name} is retired.")})),
    }
    if p.try_get::<&str, _>("status")? == "archived" {
        blockers.push(json!({"code":"project_archived","message":"The project is archived."}));
    }
    if routes.is_empty() {
        blockers.push(json!({"code":"no_model_route","message":format!("None of {agent_name}'s models is allowed by the execution policy.")}));
    }
    let objective = match p.try_get::<Option<String>, _>("objective_id")? {
        Some(id) => json!({"id":id,"title":p.try_get::<Option<String>,_>("objective_title")?}),
        None => Value::Null,
    };
    let pool = match a.try_get::<Option<String>, _>("pool_id")? {
        Some(id) => json!({"id":id,"name":a.try_get::<Option<String>,_>("pool_name")?}),
        None => Value::Null,
    };
    Ok(Facts {
        project: json!({"id": project, "name": p.try_get::<String,_>("name")?, "objective": objective}),
        employee: json!({"id": agent, "name": agent_name, "version": a.try_get::<i32,_>("version")?,
                         "status": a.try_get::<String,_>("status")?}),
        route: json!({"routing": routing, "modelRoutes": routes,
                      "location": if pool.is_null() { "hosted" } else { "private" }, "workerPool": pool}),
        reasoning: json!({"applied": "provider_default", "supportedLevels": reasoning}),
        authorization,
        policy_max,
        maximum,
        spend_basis,
        policy_version: policy["version"].clone(),
        blockers,
    })
}

/// `sha256:` of the canonical JSON of everything the preview shows.
pub(in crate::resources::routines) fn digest(preview: &Value) -> String {
    let canonical = aicos_js_json::stringify::canonical(&json!(["oneshot-routine v1", preview]));
    format!(
        "sha256:{}",
        hex::encode(ring::digest::digest(
            &ring::digest::SHA256,
            canonical.as_bytes()
        ))
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn body(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }
    fn valid() -> Value {
        json!({"projectId":"11111111-1111-4111-8111-111111111111","agentId":"22222222-2222-4222-8222-222222222222",
               "title":" Weekly digest ","instruction":"Summarize.","localTime":"2027-11-07T01:30",
               "timeZone":"America/New_York","expiresAt":"2027-11-07T08:00:00Z"})
    }

    #[test]
    fn defaults_are_zero_dollars_skip_and_fresh() {
        let t = parse(&body(valid()), &[]).unwrap();
        assert_eq!((t.spend, t.missed, t.fold), (0, "skip", None));
        assert_eq!(t.title, "Weekly digest");
    }

    #[test]
    fn strict_keys_and_bounds() {
        let mut v = valid();
        v["spendLimitMicros"] = json!(1_000_001);
        v["context"] = json!({"kind":"continuing"});
        v["extra"] = json!(1);
        v["localTime"] = json!("2027-11-07 01:30");
        v["timeZone"] = json!("EST5EDT");
        v["fold"] = json!("both");
        let errors = parse(&body(v), &[]).unwrap_err();
        let paths: Vec<_> = errors.iter().map(|e| e["path"].clone()).collect();
        for k in [
            "spendLimitMicros",
            "context",
            "(body)",
            "localTime",
            "timeZone",
            "fold",
        ] {
            assert!(paths.contains(&json!(k)), "{k} missing in {paths:?}");
        }
        let mut v = valid();
        v["spendLimitMicros"] = json!(1.5);
        assert!(parse(&body(v), &[]).is_err());
        let mut v = valid();
        v["previewBasis"] = json!("x");
        assert!(parse(&body(v.clone()), &[]).is_err());
        assert!(parse(&body(v), &["previewBasis"]).is_ok());
    }

    #[test]
    fn local_time_and_zone_shapes() {
        assert!(local_time("2027-03-14T02:30").is_some());
        assert!(local_time("2027-02-30T02:30").is_none());
        assert!(local_time("2027-03-14T24:00").is_none());
        assert!(local_time("2027-03-14T02:30:00").is_none());
        assert!(
            zone_name("Europe/Berlin")
                && zone_name("UTC")
                && zone_name("America/Argentina/Buenos_Aires")
        );
        assert!(
            !zone_name("utc")
                && !zone_name("EST")
                && !zone_name("+05:00")
                && !zone_name("Europe//Berlin")
        );
        assert!(basis_shape(&format!("sha256:{}", "a".repeat(64))));
        assert!(!basis_shape(&format!("sha256:{}", "A".repeat(64))));
    }

    #[test]
    fn folds_are_explicit_and_gaps_refused() {
        let e = Instant {
            at: Utc.with_ymd_and_hms(2027, 11, 7, 5, 30, 0).unwrap(),
            offset: -14400,
        };
        let l = Instant {
            at: Utc.with_ymd_and_hms(2027, 11, 7, 6, 30, 0).unwrap(),
            offset: -18000,
        };
        let r = classify(&[(e.at, e.offset), (l.at, l.offset)]);
        assert_eq!(r, Resolution::Ambiguous(e, l));
        assert_eq!(pick(&r, None).ok().unwrap(), None);
        assert_eq!(
            pick(&r, Some(Fold::Later)).ok().unwrap(),
            Some((l, Some(Fold::Later)))
        );
        assert_eq!(
            pick(&r, Some(Fold::Earlier)).ok().unwrap(),
            Some((e, Some(Fold::Earlier)))
        );
        // A fold choice on an unambiguous time is not recorded.
        assert_eq!(
            pick(&classify(&[(e.at, e.offset)]), Some(Fold::Later))
                .ok()
                .unwrap(),
            Some((e, None))
        );
        assert_eq!(
            pick(&classify(&[]), None).unwrap_err().description().1,
            "routine_time_nonexistent"
        );
    }

    #[test]
    fn the_window_is_future_and_bounded() {
        let now = Utc.with_ymd_and_hms(2026, 12, 8, 12, 0, 0).unwrap();
        let ok = |due: DateTime<Utc>, exp: DateTime<Utc>| window(due, exp, now).is_ok();
        assert!(ok(now + Duration::minutes(5), now + Duration::hours(1)));
        assert!(!ok(now, now + Duration::hours(1)));
        assert!(!ok(
            now + Duration::days(MAX_LEAD_DAYS + 1),
            now + Duration::days(MAX_LEAD_DAYS + 2)
        ));
        assert!(!ok(now + Duration::hours(1), now + Duration::hours(1)));
        assert!(!ok(
            now + Duration::hours(1),
            now + Duration::days(MAX_WINDOW_DAYS) + Duration::hours(2)
        ));
    }

    #[test]
    fn the_basis_changes_with_any_shown_fact() {
        let a = json!({"employee":{"version":1}});
        let b = json!({"employee":{"version":2}});
        assert_ne!(digest(&a), digest(&b));
        assert_eq!(digest(&a), digest(&json!({"employee":{"version":1}})));
        assert!(basis_shape(&digest(&a)));
    }
}
