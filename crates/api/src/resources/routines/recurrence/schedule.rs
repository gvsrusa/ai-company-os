//! The instants a recurring schedule names, read against the database's IANA zone data.
//!
//! - Cron: each local wall minute the expression names is resolved in the zone. A wall time the
//!   clocks skip (DST gap) names no instant and is reported as skipped. A wall time the clocks show
//!   twice (DST fold) names one instant, the reviewed fold's, once.
//! - Interval: the approved anchor instant plus whole multiples of a fixed elapsed duration. DST
//!   moves the local reading, never the elapsed spacing.
use super::super::oneshot::terms::{Fold, iso};
use super::{Tx, cron::Cron};
use crate::http::Problem;
use chrono::{DateTime, Duration, NaiveDateTime, Utc};
use serde_json::{Value, json};

#[derive(Clone, Debug)]
pub(in crate::resources::routines) enum Rule {
    Cron(Cron),
    Interval { seconds: i64, anchor: DateTime<Utc> },
}

#[derive(Clone, Debug)]
pub(in crate::resources::routines) struct Schedule {
    pub rule: Rule,
    pub zone: String,
    pub fold: Fold,
}

/// One instant the schedule names, with how the zone's clock reads it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::resources::routines) struct Instant {
    pub at: DateTime<Utc>,
    pub local: NaiveDateTime,
    pub offset: i32,
    /// The zone's clock shows this wall time twice; `fold` says which one was used.
    pub repeated: bool,
}

impl Instant {
    pub(super) fn json(&self, fold: Fold) -> Value {
        json!({"at": iso(self.at), "localTime": self.local.format("%Y-%m-%dT%H:%M").to_string(),
               "utcOffsetSeconds": self.offset,
               "fold": if self.repeated { Some(fold.as_str()) } else { None }})
    }
}

/// What a search found: instants in order, and cron wall times the zone skipped on the way.
#[derive(Debug, Default)]
pub(in crate::resources::routines) struct Found {
    pub instants: Vec<Instant>,
    pub gaps: Vec<NaiveDateTime>,
    /// The search stopped at its limit before reaching `through`.
    pub truncated: bool,
}

/// Wall-clock reading of `at` in the zone.
pub(super) async fn local_of(
    tx: &mut Tx,
    at: DateTime<Utc>,
    zone: &str,
) -> Result<NaiveDateTime, Problem> {
    Ok(
        sqlx::query_scalar("SELECT ($1::timestamptz AT TIME ZONE $2)")
            .bind(at)
            .bind(zone)
            .fetch_one(&mut **tx)
            .await?,
    )
}

/// Every instant per local wall time (none in a gap, two in a fold), as 19a resolves one time.
async fn resolve_many(
    tx: &mut Tx,
    locals: &[NaiveDateTime],
    zone: &str,
) -> Result<Vec<(NaiveDateTime, DateTime<Utc>, i32)>, Problem> {
    Ok(sqlx::query_as(
        "WITH l AS (SELECT DISTINCT unnest($1::timestamp[]) AS l),
              o AS (SELECT DISTINCT l.l, (x AT TIME ZONE $2) - (x AT TIME ZONE 'UTC') AS off
                      FROM l, LATERAL (VALUES ((l.l AT TIME ZONE $2) - interval '1 day'),
                                              (l.l AT TIME ZONE $2),
                                              ((l.l AT TIME ZONE $2) + interval '1 day')) v(x)),
              c AS (SELECT DISTINCT l, (l - off) AT TIME ZONE 'UTC' AS cand, off FROM o)
         SELECT l, cand, extract(epoch FROM off)::int FROM c
          WHERE (cand AT TIME ZONE $2) = l ORDER BY l, cand",
    )
    .bind(locals)
    .bind(zone)
    .fetch_all(&mut **tx)
    .await?)
}

/// Pick, per local wall time, the instant the schedule uses (pure; see `resolve_many`).
pub(super) fn choose(
    locals: &[NaiveDateTime],
    resolved: &[(NaiveDateTime, DateTime<Utc>, i32)],
    fold: Fold,
) -> (Vec<Instant>, Vec<NaiveDateTime>) {
    let mut instants = vec![];
    let mut gaps = vec![];
    for l in locals {
        let c: Vec<_> = resolved.iter().filter(|(x, _, _)| x == l).collect();
        match c.as_slice() {
            [] => gaps.push(*l),
            [one] => instants.push(Instant {
                at: one.1,
                local: *l,
                offset: one.2,
                repeated: false,
            }),
            [first, .., last] => {
                let pick = if fold == Fold::Earlier { first } else { last };
                instants.push(Instant {
                    at: pick.1,
                    local: *l,
                    offset: pick.2,
                    repeated: true,
                });
            }
        }
    }
    (instants, gaps)
}

/// Interval instants `anchor + k·seconds` strictly after `after` (k ≥ 0), up to `limit`.
pub(super) fn interval_after(
    anchor: DateTime<Utc>,
    seconds: i64,
    after: DateTime<Utc>,
    through: Option<DateTime<Utc>>,
    limit: usize,
) -> (Vec<DateTime<Utc>>, bool) {
    let mut k = if after < anchor {
        0
    } else {
        (after - anchor).num_seconds() / seconds.max(1) + 1
    };
    let mut out = vec![];
    loop {
        let at = anchor + Duration::seconds(seconds.max(1) * k);
        if through.is_some_and(|t| at > t) {
            return (out, false);
        }
        if out.len() == limit {
            return (out, true);
        }
        if at > after {
            out.push(at);
        }
        k += 1;
    }
}

/// Instants strictly after `after` and at or before `through` (if given), at most `limit`.
pub(in crate::resources::routines) async fn instants(
    tx: &mut Tx,
    s: &Schedule,
    after: DateTime<Utc>,
    through: Option<DateTime<Utc>>,
    limit: usize,
) -> Result<Found, Problem> {
    match &s.rule {
        Rule::Interval { seconds, anchor } => {
            let (ats, truncated) = interval_after(*anchor, *seconds, after, through, limit);
            let readings: Vec<(NaiveDateTime, i32)> = sqlx::query_as(
                "SELECT (x AT TIME ZONE $2),
                        extract(epoch FROM (x AT TIME ZONE $2) - (x AT TIME ZONE 'UTC'))::int
                   FROM unnest($1::timestamptz[]) WITH ORDINALITY u(x, n) ORDER BY n",
            )
            .bind(&ats)
            .bind(&s.zone)
            .fetch_all(&mut **tx)
            .await?;
            Ok(Found {
                instants: ats
                    .into_iter()
                    .zip(readings)
                    .map(|(at, (local, offset))| Instant {
                        at,
                        local: super::cron::minute(local),
                        offset,
                        repeated: false,
                    })
                    .collect(),
                gaps: vec![],
                truncated,
            })
        }
        Rule::Cron(c) => {
            // Local minutes from a day before `after` (zones are within ±26 h of UTC), in chunks,
            // resolved in the zone; keep those after `after` in instant order.
            let mut found = Found::default();
            let mut from = local_of(tx, after, &s.zone).await? - Duration::days(1);
            let stop_local = match through {
                Some(t) => Some(local_of(tx, t, &s.zone).await? + Duration::days(1)),
                None => None,
            };
            let horizon = from + Duration::days(800);
            loop {
                let locals = c.after(from, 512, 400);
                if locals.is_empty() {
                    return Ok(found);
                }
                let resolved = resolve_many(tx, &locals, &s.zone).await?;
                let (mut got, gaps) = choose(&locals, &resolved, s.fold);
                got.sort_by_key(|i| i.at);
                for g in gaps {
                    if stop_local.is_none_or(|t| g <= t) && found.instants.len() < limit {
                        found.gaps.push(g);
                    }
                }
                for i in got {
                    if i.at <= after || found.instants.iter().any(|x| x.at == i.at) {
                        continue;
                    }
                    if through.is_some_and(|t| i.at > t) {
                        continue;
                    }
                    if found.instants.len() == limit {
                        found.truncated = true;
                        return Ok(found);
                    }
                    found.instants.push(i);
                }
                let last = *locals.last().unwrap_or(&from);
                if stop_local.is_some_and(|t| last > t) || last >= horizon {
                    return Ok(found);
                }
                from = last;
            }
        }
    }
}

/// The shortest spacing between consecutive instants, in seconds (None: fewer than two).
pub(super) fn min_spacing(v: &[Instant]) -> Option<i64> {
    v.windows(2)
        .map(|w| (w[1].at - w[0].at).num_seconds())
        .min()
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn local(s: &str) -> NaiveDateTime {
        NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M").unwrap()
    }

    #[test]
    fn a_gap_names_no_instant_and_a_fold_names_the_reviewed_one_once() {
        // America/New_York 2027: 02:30 on Mar 14 does not exist; 01:30 on Nov 7 occurs twice.
        let gap = local("2027-03-14T02:30");
        let fold = local("2027-11-07T01:30");
        let e = Utc.with_ymd_and_hms(2027, 11, 7, 5, 30, 0).unwrap();
        let l = Utc.with_ymd_and_hms(2027, 11, 7, 6, 30, 0).unwrap();
        let resolved = vec![(fold, e, -14400), (fold, l, -18000)];
        let (got, gaps) = choose(&[gap, fold], &resolved, Fold::Later);
        assert_eq!(gaps, vec![gap]);
        assert_eq!(got.len(), 1);
        assert_eq!(
            (got[0].at, got[0].offset, got[0].repeated),
            (l, -18000, true)
        );
        let (got, _) = choose(&[fold], &resolved, Fold::Earlier);
        assert_eq!(got[0].at, e);
        assert_eq!(got[0].json(Fold::Earlier)["fold"], json!("earlier"));
    }

    #[test]
    fn interval_arithmetic_is_elapsed_time_from_the_anchor() {
        let anchor = Utc.with_ymd_and_hms(2027, 3, 13, 12, 0, 0).unwrap();
        let day = 86_400;
        let (v, more) = interval_after(anchor, day, anchor - Duration::hours(1), None, 3);
        assert_eq!(
            v,
            vec![
                anchor,
                anchor + Duration::days(1),
                anchor + Duration::days(2)
            ]
        );
        assert!(more);
        // Strictly after: an instant equal to `after` is already accounted for.
        let (v, _) = interval_after(anchor, day, anchor + Duration::days(1), None, 1);
        assert_eq!(v, vec![anchor + Duration::days(2)]);
        // Bounded by `through`.
        let (v, more) = interval_after(
            anchor,
            900,
            anchor,
            Some(anchor + Duration::minutes(45)),
            100,
        );
        assert_eq!(v.len(), 3);
        assert!(!more);
        // A week offline at a daily interval: seven missed instants.
        let (v, _) = interval_after(
            anchor,
            day,
            anchor,
            Some(anchor + Duration::days(7) + Duration::hours(1)),
            10_000,
        );
        assert_eq!(v.len(), 7);
    }

    #[test]
    fn spacing_is_measured_between_instants() {
        let i = |m: i64| Instant {
            at: Utc.with_ymd_and_hms(2027, 1, 1, 0, 0, 0).unwrap() + Duration::minutes(m),
            local: local("2027-01-01T00:00"),
            offset: 0,
            repeated: false,
        };
        assert_eq!(min_spacing(&[i(0), i(30), i(45)]), Some(900));
        assert_eq!(min_spacing(&[i(0)]), None);
    }
}
