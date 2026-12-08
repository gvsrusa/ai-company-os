//! The terms of one recurring revision: strict parsing, the schedule they name and the preview of
//! what would run, digested into the basis an approval must present.
use super::super::oneshot::terms::{self as one, Fold, iso};
use super::cron::Cron;
use super::schedule::{self, Instant, Rule, Schedule};
use super::{
    MAX_AUTHORITY_DAYS, MAX_CUMULATIVE_MICROS, MAX_INTERVAL_SECONDS, MIN_SPACING_SECONDS, Tx,
    refused,
};
use crate::{
    http::Problem,
    resources::{input, valid_dto_uuid},
    tenants::issue,
};
use axum::http::StatusCode;
use chrono::{DateTime, Duration, NaiveDateTime, Utc};
use serde_json::{Map, Value, json};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::resources::routines) enum When {
    Cron(String),
    Interval { seconds: i64, anchor: NaiveDateTime },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::resources::routines) enum Context {
    Fresh,
    Continuing {
        session: String,
        /// `None`: the session's latest revision at each occurrence; `Some(r)`: pinned at r.
        pinned: Option<i32>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::resources::routines) struct Terms {
    pub project: String,
    pub agent: String,
    pub title: String,
    pub instruction: String,
    pub when: When,
    pub zone: String,
    pub fold: Fold,
    pub ends: DateTime<Utc>,
    pub missed: &'static str,
    pub context: Context,
    pub occurrence_cap: i64,
    pub cumulative_cap: i64,
}

const KEYS: [&str; 12] = [
    "projectId",
    "agentId",
    "title",
    "instruction",
    "schedule",
    "timeZone",
    "fold",
    "endsAt",
    "missedTrigger",
    "context",
    "occurrenceCapMicros",
    "cumulativeCapMicros",
];

fn micros(obj: &Map<String, Value>, k: &str, max: i64, errors: &mut Vec<Value>) -> i64 {
    match obj.get(k) {
        None => 0,
        Some(v) => match v.as_i64().filter(|_| v.is_i64() || v.is_u64()) {
            Some(n) if (0..=max).contains(&n) => n,
            _ => {
                errors.push(issue(k, &format!("Expected an integer from 0 to {max}")));
                0
            }
        },
    }
}

/// The terms as submitted (`extra` names further keys the caller accepts, e.g. the basis).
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
    let when = match obj.get("schedule").and_then(Value::as_object) {
        Some(s) if s.get("kind") == Some(&json!("cron")) && s.len() == 2 => {
            match s.get("expression").and_then(Value::as_str) {
                Some(e) => match Cron::parse(e) {
                    Ok(_) => Some(When::Cron(e.to_owned())),
                    Err(why) => {
                        errors.push(issue("schedule.expression", &why));
                        None
                    }
                },
                None => {
                    errors.push(issue("schedule.expression", "Expected a cron expression"));
                    None
                }
            }
        }
        Some(s) if s.get("kind") == Some(&json!("interval")) && s.len() == 3 => {
            let seconds = s
                .get("everySeconds")
                .filter(|v| v.is_i64() || v.is_u64())
                .and_then(Value::as_i64)
                .filter(|n| (MIN_SPACING_SECONDS..=MAX_INTERVAL_SECONDS).contains(n));
            let anchor = s
                .get("anchorLocalTime")
                .and_then(Value::as_str)
                .and_then(one::local_time);
            if seconds.is_none() {
                errors.push(issue(
                    "schedule.everySeconds",
                    &format!(
                        "Expected whole seconds from {MIN_SPACING_SECONDS} to {MAX_INTERVAL_SECONDS}"
                    ),
                ));
            }
            if anchor.is_none() {
                errors.push(issue(
                    "schedule.anchorLocalTime",
                    "Expected a local date and time as YYYY-MM-DDTHH:MM",
                ));
            }
            seconds
                .zip(anchor)
                .map(|(seconds, anchor)| When::Interval { seconds, anchor })
        }
        _ => {
            errors.push(issue(
                "schedule",
                "Expected {kind:'cron', expression} or {kind:'interval', everySeconds, anchorLocalTime}",
            ));
            None
        }
    };
    let zone = match obj.get("timeZone").and_then(Value::as_str) {
        Some(z) if one::zone_name(z) => z.to_owned(),
        _ => {
            errors.push(issue(
                "timeZone",
                "Expected an IANA time zone such as Europe/Berlin",
            ));
            String::new()
        }
    };
    let fold = match obj.get("fold") {
        None | Some(Value::Null) => Fold::Earlier,
        Some(Value::String(s)) if s == "earlier" => Fold::Earlier,
        Some(Value::String(s)) if s == "later" => Fold::Later,
        Some(_) => {
            errors.push(issue("fold", "Expected earlier or later"));
            Fold::Earlier
        }
    };
    let ends = obj
        .get("endsAt")
        .and_then(Value::as_str)
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .map(|d| d.with_timezone(&Utc));
    if ends.is_none() {
        errors.push(issue("endsAt", "Expected an ISO 8601 timestamp"));
    }
    let missed = match obj.get("missedTrigger") {
        None => "skip",
        Some(Value::String(s)) if s == "skip" => "skip",
        Some(Value::String(s)) if s == "catch_up_once" => "catch_up_once",
        Some(_) => {
            errors.push(issue("missedTrigger", "Expected skip or catch_up_once"));
            "skip"
        }
    };
    let context = match obj.get("context") {
        None => Some(Context::Fresh),
        Some(Value::Object(c)) if c.len() == 1 && c.get("kind") == Some(&json!("fresh")) => {
            Some(Context::Fresh)
        }
        Some(Value::Object(c)) if c.get("kind") == Some(&json!("continuing")) => {
            let session = c
                .get("sessionId")
                .and_then(Value::as_str)
                .filter(|s| valid_dto_uuid(s))
                .map(str::to_ascii_lowercase);
            let pinned = match (c.get("boundary"), c.get("pinnedRevision")) {
                (Some(b), None) if b == "latest" && c.len() == 3 => Some(None),
                (Some(b), Some(r)) if b == "pinned" && c.len() == 4 => r
                    .as_i64()
                    .filter(|n| (0..=i64::from(i32::MAX)).contains(n) && r.is_u64())
                    .map(|n| Some(n as i32)),
                _ => None,
            };
            match (session, pinned) {
                (Some(session), Some(pinned)) => Some(Context::Continuing { session, pinned }),
                _ => {
                    errors.push(issue(
                        "context",
                        "Expected {kind:'continuing', sessionId, boundary:'latest'} or {kind:'continuing', sessionId, boundary:'pinned', pinnedRevision}",
                    ));
                    None
                }
            }
        }
        Some(_) => {
            errors.push(issue(
                "context",
                "Expected {kind:'fresh'} or a continuing conversation",
            ));
            None
        }
    };
    let occurrence_cap = micros(
        obj,
        "occurrenceCapMicros",
        super::super::oneshot::MAX_SPEND_MICROS,
        &mut errors,
    );
    let cumulative_cap = micros(
        obj,
        "cumulativeCapMicros",
        MAX_CUMULATIVE_MICROS,
        &mut errors,
    );
    if cumulative_cap < occurrence_cap {
        errors.push(issue(
            "cumulativeCapMicros",
            "Must be at least the per-occurrence cap",
        ));
    }
    let keys: Vec<&str> = KEYS.iter().chain(extra).copied().collect();
    input::check_keys(obj, &keys, &mut errors);
    match (when, ends, context) {
        (Some(when), Some(ends), Some(context)) if errors.is_empty() => Ok(Terms {
            project,
            agent,
            title,
            instruction,
            when,
            zone,
            fold,
            ends,
            missed,
            context,
            occurrence_cap,
            cumulative_cap,
        }),
        _ => Err(errors),
    }
}

impl Terms {
    /// The terms as the API shows and stores them (normalized).
    pub(in crate::resources::routines) fn json(&self) -> Value {
        json!({
            "projectId": self.project, "agentId": self.agent, "title": self.title,
            "instruction": self.instruction, "schedule": self.when_json(), "timeZone": self.zone,
            "fold": self.fold.as_str(), "endsAt": iso(self.ends), "missedTrigger": self.missed,
            "context": self.context_json(), "occurrenceCapMicros": self.occurrence_cap,
            "cumulativeCapMicros": self.cumulative_cap,
        })
    }
    pub(super) fn when_json(&self) -> Value {
        match &self.when {
            When::Cron(e) => json!({"kind": "cron", "expression": e}),
            When::Interval { seconds, anchor } => {
                json!({"kind": "interval", "everySeconds": seconds,
                "anchorLocalTime": anchor.format("%Y-%m-%dT%H:%M").to_string()})
            }
        }
    }
    pub(super) fn context_json(&self) -> Value {
        match &self.context {
            Context::Fresh => json!({"kind": "fresh"}),
            Context::Continuing {
                session,
                pinned: None,
            } => json!({"kind": "continuing", "sessionId": session, "boundary": "latest"}),
            Context::Continuing {
                session,
                pinned: Some(r),
            } => {
                json!({"kind": "continuing", "sessionId": session, "boundary": "pinned", "pinnedRevision": r})
            }
        }
    }
}

/// The schedule the terms name, with the interval's anchor resolved in the zone (a gap is
/// refused; a repeated anchor time uses the reviewed fold).
pub(super) async fn schedule_of(tx: &mut Tx, t: &Terms) -> Result<(Schedule, Value), Problem> {
    match &t.when {
        When::Cron(e) => Ok((
            Schedule {
                rule: Rule::Cron(
                    Cron::parse(e)
                        .map_err(|why| input::invalid(vec![issue("schedule.expression", &why)]))?,
                ),
                zone: t.zone.clone(),
                fold: t.fold,
            },
            Value::Null,
        )),
        When::Interval { seconds, anchor } => {
            let r = one::resolve(tx, *anchor, &t.zone).await?;
            let (i, fold) = one::pick(&r, Some(t.fold))?.ok_or(Problem::Internal)?;
            Ok((
                Schedule {
                    rule: Rule::Interval {
                        seconds: *seconds,
                        anchor: i.at,
                    },
                    zone: t.zone.clone(),
                    fold: t.fold,
                },
                json!({"localTime": anchor.format("%Y-%m-%dT%H:%M").to_string(), "at": iso(i.at),
                       "utcOffsetSeconds": i.offset, "fold": fold.map(Fold::as_str)}),
            ))
        }
    }
}

/// Unknown zones are refused before any schedule is read.
async fn known_zone(tx: &mut Tx, zone: &str) -> Result<(), Problem> {
    let known: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name=$1)")
            .bind(zone)
            .fetch_one(&mut **tx)
            .await?;
    if known {
        Ok(())
    } else {
        Err(input::invalid(vec![issue(
            "timeZone",
            "Unknown IANA time zone",
        )]))
    }
}

/// The current revision of the conversation `user` may still read in the project, or None.
pub(in crate::resources::routines) async fn session_revision(
    tx: &mut Tx,
    session: &str,
    project: &str,
    user: &str,
) -> Result<Option<i32>, Problem> {
    Ok(sqlx::query_scalar(
        "SELECT auth.routine_session_revision($1::text::uuid, $2::text::uuid, $3::text::uuid)",
    )
    .bind(session)
    .bind(project)
    .bind(user)
    .fetch_one(&mut **tx)
    .await?)
}

pub(in crate::resources::routines) struct Preview {
    pub dto: Value,
    pub schedule: Schedule,
    pub blocked: bool,
}

/// What would run, as the sponsor sees it before approving: every term, the upcoming instants in
/// local time and UTC, how the zone's DST changes treat them before the end, the context, the
/// caps against the company's authorization, and blockers. Nothing is written.
pub(in crate::resources::routines) async fn preview(
    tx: &mut Tx,
    company: &str,
    user: &str,
    role: &str,
    t: &Terms,
    now: DateTime<Utc>,
) -> Result<Preview, Problem> {
    known_zone(tx, &t.zone).await?;
    let mut errors = vec![];
    if t.ends < now + Duration::minutes(1) {
        errors.push(issue("endsAt", "Must be at least one minute from now"));
    } else if t.ends > now + Duration::days(MAX_AUTHORITY_DAYS) {
        errors.push(issue(
            "endsAt",
            &format!("Must be at most {MAX_AUTHORITY_DAYS} days from now"),
        ));
    }
    if let When::Interval { anchor, .. } = &t.when {
        let lo = now.naive_utc() - Duration::days(366);
        let hi = now.naive_utc() + Duration::days(366);
        if *anchor < lo || *anchor > hi {
            errors.push(issue(
                "schedule.anchorLocalTime",
                "Must be within a year of now",
            ));
        }
    }
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let (schedule, anchor) = schedule_of(tx, t).await?;
    // Everything up to the end: the occurrences it allows, and the DST changes on the way.
    let all = schedule::instants(tx, &schedule, now, Some(t.ends), 10_000).await?;
    if all.instants.is_empty() {
        return Err(input::invalid(vec![issue(
            "schedule",
            "Names no time between now and the end of the authority",
        )]));
    }
    if let Some(gap) = schedule::min_spacing(&all.instants[..all.instants.len().min(500)])
        && gap < MIN_SPACING_SECONDS
    {
        return Err(input::invalid(vec![issue(
            "schedule",
            &format!(
                "Occurrences must be at least {} minutes apart (this schedule has {} s between two)",
                MIN_SPACING_SECONDS / 60,
                gap
            ),
        )]));
    }
    let upcoming: Vec<Value> = all
        .instants
        .iter()
        .take(5)
        .map(|i| i.json(t.fold))
        .collect();
    let repeated: Vec<Value> = all
        .instants
        .iter()
        .filter(|i| i.repeated)
        .take(20)
        .map(|i| i.json(t.fold))
        .collect();
    let skipped: Vec<String> = all
        .gaps
        .iter()
        .take(20)
        .map(|g| g.format("%Y-%m-%dT%H:%M").to_string())
        .collect();
    let first: &Instant = &all.instants[0];
    let context = match &t.context {
        Context::Fresh => json!({"kind": "fresh"}),
        Context::Continuing { session, pinned } => {
            let current = session_revision(tx, session, &t.project, user)
                .await?
                .ok_or(Problem::MissingDetail(
                    "The conversation was not found in this project, or you cannot read it.",
                ))?;
            if pinned.is_some_and(|p| p > current) {
                return Err(input::invalid(vec![issue(
                    "context.pinnedRevision",
                    &format!("The conversation has {current} messages; pin at most that"),
                )]));
            }
            json!({"kind": "continuing", "sessionId": session,
                   "boundary": if pinned.is_some() { "pinned" } else { "latest" },
                   "pinnedRevision": pinned, "currentRevision": current})
        }
    };
    let f = one::facts(
        tx,
        company,
        &t.project,
        &t.agent,
        t.occurrence_cap,
        Some(first.at),
        now,
    )
    .await?;
    let authorization_ends_first = f.authorization["expiresAt"]
        .as_str()
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .is_some_and(|e| e < t.ends);
    let mut dto = json!({
        "terms": t.json(),
        "schedule": {
            "kind": match t.when { When::Cron(_) => "cron", When::Interval { .. } => "interval" },
            "timeZone": t.zone, "fold": t.fold.as_str(), "anchor": anchor,
            "upcoming": upcoming, "occurrencesBeforeEnd": all.instants.len(),
            "countCapped": all.truncated,
            "dst": {"skippedLocalTimes": skipped, "repeatedLocalTimes": repeated},
            "endsAt": iso(t.ends),
        },
        "sponsor": {"userId": user, "role": role},
        "project": f.project,
        "employee": f.employee,
        "route": f.route,
        "reasoning": f.reasoning,
        "context": context,
        "spend": {
            "occurrenceCapMicros": t.occurrence_cap, "cumulativeCapMicros": t.cumulative_cap,
            "ownerApprovalRequired": t.occurrence_cap > 0 || t.cumulative_cap > 0,
            "companyAuthorization": f.authorization,
            "companyAuthorizationEndsFirst": authorization_ends_first,
            "policyMaxCostMicros": f.policy_max,
            "maximumPerOccurrenceMicros": f.maximum, "basis": f.spend_basis,
        },
        "policyVersion": f.policy_version,
        "endsAt": iso(t.ends),
        "missedTrigger": t.missed,
        "blockers": f.blockers,
    });
    let blocked = !dto["blockers"].as_array().is_some_and(Vec::is_empty);
    dto["basis"] = json!(digest(&dto));
    let paid = t.occurrence_cap > 0 || t.cumulative_cap > 0;
    dto["canApprove"] = json!(
        !blocked && matches!(role, "owner" | "admin" | "member") && (!paid || role == "owner")
    );
    Ok(Preview {
        dto,
        schedule,
        blocked,
    })
}

/// `sha256:` of the canonical JSON of everything the preview shows.
pub(in crate::resources::routines) fn digest(preview: &Value) -> String {
    let canonical = aicos_js_json::stringify::canonical(&json!(["recurring-routine v1", preview]));
    format!(
        "sha256:{}",
        hex::encode(ring::digest::digest(
            &ring::digest::SHA256,
            canonical.as_bytes()
        ))
    )
}

/// The refusal for an approval whose preview no longer matches.
pub(in crate::resources::routines) fn stale() -> Problem {
    refused(
        StatusCode::PRECONDITION_FAILED,
        "routine_preview_stale",
        "What this schedule would run changed since it was previewed (the employee, policy, project, spend authorization, conversation, time-zone rules or upcoming times). Preview it again and approve what is shown. Nothing was saved.",
    )
}

/// The terms of a stored revision, as `parse` would read them.
pub(super) fn from_row(
    r: &sqlx::postgres::PgRow,
    project: String,
    agent: String,
    title: String,
) -> Result<Terms, Problem> {
    use sqlx::Row;
    let when = match r.try_get::<&str, _>("schedule_kind")? {
        "cron" => When::Cron(r.try_get("cron")?),
        _ => When::Interval {
            seconds: i64::from(r.try_get::<i32, _>("interval_seconds")?),
            anchor: r.try_get("anchor_local")?,
        },
    };
    let context = match r.try_get::<Option<String>, _>("context_session_id")? {
        None => Context::Fresh,
        Some(session) => Context::Continuing {
            session,
            pinned: r.try_get("context_pinned_revision")?,
        },
    };
    Ok(Terms {
        project,
        agent,
        title,
        instruction: r.try_get("instruction")?,
        when,
        zone: r.try_get("time_zone")?,
        fold: if r.try_get::<&str, _>("fold")? == "later" {
            Fold::Later
        } else {
            Fold::Earlier
        },
        ends: r.try_get("ends_at")?,
        missed: if r.try_get::<&str, _>("missed_trigger")? == "catch_up_once" {
            "catch_up_once"
        } else {
            "skip"
        },
        context,
        occurrence_cap: r.try_get("occurrence_cap_micros")?,
        cumulative_cap: r.try_get("cumulative_cap_micros")?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }
    fn valid() -> Value {
        json!({"projectId":"11111111-1111-4111-8111-111111111111","agentId":"22222222-2222-4222-8222-222222222222",
               "title":" Weekday digest ","instruction":"Summarize.",
               "schedule":{"kind":"cron","expression":"30 7 * * 1-5"},
               "timeZone":"Europe/Berlin","endsAt":"2027-03-01T00:00:00Z"})
    }

    #[test]
    fn defaults_are_zero_dollars_skip_fresh_and_the_earlier_fold() {
        let t = parse(&body(valid()), &[]).unwrap();
        assert_eq!(
            (t.occurrence_cap, t.cumulative_cap, t.missed, t.fold),
            (0, 0, "skip", Fold::Earlier)
        );
        assert_eq!(t.context, Context::Fresh);
        assert_eq!(t.title, "Weekday digest");
        assert_eq!(t.json()["schedule"]["expression"], json!("30 7 * * 1-5"));
    }

    #[test]
    fn interval_and_continuing_context_shapes() {
        let mut v = valid();
        v["schedule"] =
            json!({"kind":"interval","everySeconds":3600,"anchorLocalTime":"2027-01-01T09:00"});
        v["context"] = json!({"kind":"continuing","sessionId":"33333333-3333-4333-8333-333333333333","boundary":"pinned","pinnedRevision":4});
        let t = parse(&body(v), &[]).unwrap();
        assert!(matches!(t.when, When::Interval { seconds: 3600, .. }));
        assert_eq!(
            t.context,
            Context::Continuing {
                session: "33333333-3333-4333-8333-333333333333".into(),
                pinned: Some(4)
            }
        );
        assert_eq!(t.context_json()["boundary"], json!("pinned"));
    }

    #[test]
    fn strict_keys_and_bounds() {
        let mut v = valid();
        v["schedule"] = json!({"kind":"cron","expression":"61 * * * *"});
        v["occurrenceCapMicros"] = json!(2_000_000);
        v["cumulativeCapMicros"] = json!(MAX_CUMULATIVE_MICROS + 1);
        v["context"] = json!({"kind":"continuing","sessionId":"x","boundary":"latest"});
        v["extra"] = json!(1);
        v["fold"] = json!("both");
        v["missedTrigger"] = json!("all");
        let paths: Vec<_> = parse(&body(v), &[])
            .unwrap_err()
            .iter()
            .map(|e| e["path"].clone())
            .collect();
        for k in [
            "schedule.expression",
            "occurrenceCapMicros",
            "cumulativeCapMicros",
            "context",
            "(body)",
            "fold",
            "missedTrigger",
        ] {
            assert!(paths.contains(&json!(k)), "{k} missing in {paths:?}");
        }
        let mut v = valid();
        v["schedule"] =
            json!({"kind":"interval","everySeconds":60,"anchorLocalTime":"2027-01-01T09:00"});
        assert!(parse(&body(v), &[]).is_err());
        let mut v = valid();
        v["occurrenceCapMicros"] = json!(500_000);
        v["cumulativeCapMicros"] = json!(100_000);
        assert!(parse(&body(v), &[]).is_err());
        let mut v = valid();
        v["previewBasis"] = json!("x");
        assert!(parse(&body(v.clone()), &[]).is_err());
        assert!(parse(&body(v), &["previewBasis"]).is_ok());
    }

    #[test]
    fn the_basis_changes_with_any_shown_fact() {
        let a = json!({"schedule":{"upcoming":["2027-01-01T09:00"]}});
        let b = json!({"schedule":{"upcoming":["2027-01-01T10:00"]}});
        assert_ne!(digest(&a), digest(&b));
        assert!(one::basis_shape(&digest(&a)));
    }
}
