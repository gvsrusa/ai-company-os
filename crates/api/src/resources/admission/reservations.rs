//! The admission claim every run passes before its workflow is started (ADR-0221).
//!
//! Called in the run's tenant transaction. Lock order: fleet stop (shared), company row FOR SHARE
//! (the pause guard's lock), the company spend lock, then (inside `auth.admission_decide`) the
//! deployment capacity lock. The spend envelope is computed from this tenant's own rows while the
//! company spend lock is held, so two admissions of one company cannot both use the same headroom.
use super::super::Tx;
use crate::http::Problem;
use serde_json::Value;
use sqlx::Row;
use std::sync::OnceLock;

/// Deployment admission settings, read once from the environment.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Config {
    /// Execution slots shared by every tenant of this deployment.
    pub capacity: i32,
    /// Slots kept for tenants using fewer than this many slots (tenants that are not bursting).
    pub headroom: i32,
    /// How long a waiting request may wait before it expires visibly.
    pub deadline_seconds: i32,
}

impl Config {
    pub(crate) const DEFAULT: Config = Config {
        capacity: 32,
        headroom: 4,
        deadline_seconds: 86_400,
    };

    pub(crate) fn parse(
        capacity: Option<&str>,
        headroom: Option<&str>,
        deadline: Option<&str>,
    ) -> Result<Self, String> {
        let num = |raw: Option<&str>,
                   name: &str,
                   default: i32,
                   min: i32,
                   max: i32|
         -> Result<i32, String> {
            match raw {
                None => Ok(default),
                Some(s) => s
                    .trim()
                    .parse::<i32>()
                    .ok()
                    .filter(|v| (min..=max).contains(v))
                    .ok_or_else(|| format!("{name} must be an integer between {min} and {max}")),
            }
        };
        let capacity = num(
            capacity,
            "ADMISSION_CAPACITY",
            Self::DEFAULT.capacity,
            1,
            100_000,
        )?;
        let headroom = num(
            headroom,
            "ADMISSION_HEADROOM",
            Self::DEFAULT.headroom.min(capacity - 1),
            0,
            capacity - 1,
        )?;
        let deadline_seconds = num(
            deadline,
            "ADMISSION_DEADLINE_SECONDS",
            Self::DEFAULT.deadline_seconds,
            1,
            2_592_000,
        )?;
        Ok(Self {
            capacity,
            headroom,
            deadline_seconds,
        })
    }

    pub(crate) fn get() -> Self {
        static CONFIG: OnceLock<Config> = OnceLock::new();
        *CONFIG.get_or_init(|| {
            let var = |k: &str| std::env::var(k).ok();
            Self::parse(
                var("ADMISSION_CAPACITY").as_deref(),
                var("ADMISSION_HEADROOM").as_deref(),
                var("ADMISSION_DEADLINE_SECONDS").as_deref(),
            )
            .unwrap_or_else(|e| {
                eprintln!("Admission configuration ignored ({e}); using the defaults");
                Self::DEFAULT
            })
        })
    }
}

/// The disposition of one request, as `auth.admission_decide` recorded it.
#[derive(Debug)]
pub(crate) struct Admission {
    pub state: String,
    pub reason: Option<String>,
    pub deadline: Option<String>,
}

/// What binds an unattended run's envelope, and the hold reason when it leaves nothing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Bound {
    Unauthorized,
    Occurrence,
    Company,
    Mandate,
    Project,
    Run,
    Parent,
}
impl Bound {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Unauthorized => "unauthorized",
            Self::Occurrence => "occurrence",
            Self::Company => "company",
            Self::Mandate => "mandate",
            Self::Project => "project",
            Self::Run => "run",
            Self::Parent => "parent",
        }
    }
    fn exhausted(self) -> &'static str {
        match self {
            Self::Mandate => "mandate_exhausted",
            Self::Project => "project_cap",
            Self::Parent => "parent_exhausted",
            _ => "budget_exhausted",
        }
    }
}

/// The lowest applicable remaining amount. Without an owner authorization (or with a zero
/// per-occurrence limit) unattended paid work gets **$0**: free calls still run, every paid call
/// is refused at the effect. With one, an envelope of zero or less holds the request.
pub(crate) fn envelope(
    per_occurrence: Option<i64>,
    candidates: &[(Bound, Option<i64>)],
) -> (i64, Bound, Option<&'static str>) {
    let Some(per) = per_occurrence.filter(|p| *p > 0) else {
        return (0, Bound::Unauthorized, None);
    };
    let (bound, amount) = candidates
        .iter()
        .filter_map(|(b, v)| v.map(|v| (*b, v)))
        .fold((Bound::Occurrence, per), |(b0, v0), (b, v)| {
            if v < v0 { (b, v) } else { (b0, v0) }
        });
    if amount <= 0 {
        (0, bound, Some(bound.exhausted()))
    } else {
        (amount, bound, None)
    }
}

pub(crate) async fn admit(tx: &mut Tx, run: &str, slot_seconds: i32) -> Result<Admission, Problem> {
    let existing: Option<(String, Option<String>, String)> = sqlx::query_as(
        r#"SELECT state, reason, to_char(deadline_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
             FROM admission_requests WHERE run_id=$1::text::uuid"#,
    )
    .bind(run)
    .fetch_optional(&mut **tx)
    .await?;
    if let Some((state, reason, deadline)) = &existing
        && !matches!(state.as_str(), "queued" | "held")
    {
        return Ok(Admission {
            state: state.clone(),
            reason: reason.clone(),
            deadline: Some(deadline.clone()),
        });
    }
    let r = sqlx::query(
        "SELECT r.company_id::text, r.project_id::text, r.task_id::text, r.mandate_id::text,
                r.review_of_run_id::text AS parent, r.created_at,
                (r.limits->>'maxCostMicros')::bigint AS run_cap,
                d.intent_id IS NULL AND NOT EXISTS (SELECT 1 FROM memberships m
                   WHERE m.tenant_id=r.tenant_id AND m.user_id=d.created_by AND m.role='service') AS attended
           FROM agent_runs r JOIN run_dispatches d ON d.run_id=r.id WHERE r.id=$1::text::uuid",
    )
    .bind(run)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    let company: String = r.try_get("company_id")?;
    let mandate: Option<String> = r.try_get("mandate_id")?;
    let parent: Option<String> = r.try_get("parent")?;
    let attended: bool = r.try_get("attended")?;

    // The pause guard's order: fleet stop (shared), then the company row FOR SHARE.
    let (fleet,): (bool,) = sqlx::query_as(
        "SELECT (SELECT stopped FROM platform_stop_state()) FROM (SELECT pg_advisory_xact_lock_shared(hashtextextended('aicos-fleet-stop',0))) l",
    )
    .fetch_one(&mut **tx)
    .await?;
    sqlx::query("SELECT 1 FROM companies WHERE id=$1::text::uuid FOR SHARE")
        .bind(&company)
        .fetch_one(&mut **tx)
        .await?;
    let paused: bool = sqlx::query_scalar(
        "SELECT coalesce((SELECT paused FROM company_admission_decisions WHERE company_id=$1::text::uuid ORDER BY generation DESC LIMIT 1), false)",
    )
    .bind(&company)
    .fetch_one(&mut **tx)
    .await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('aicos-admission-spend:'||$1,0))")
        .bind(&company)
        .execute(&mut **tx)
        .await?;

    let mut hold = if fleet {
        Some("fleet_stopped")
    } else if paused {
        Some("paused")
    } else {
        None
    };
    let (amount, bound) = if attended {
        (0, None)
    } else {
        let (amount, bound, exhausted) =
            unattended(tx, run, &company, mandate.as_deref(), parent.as_deref(), &r).await?;
        hold = hold.or(exhausted);
        (amount, Some(bound.as_str()))
    };
    let cfg = Config::get();
    let out: String = sqlx::query_scalar(
        "SELECT auth.admission_decide($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6::text::uuid,
            $7,$8,$9,$10,$11,$12,$13,$14,$15)::text",
    )
    .bind(&company)
    .bind(r.try_get::<String, _>("project_id")?)
    .bind(r.try_get::<String, _>("task_id")?)
    .bind(run)
    .bind(&mandate)
    .bind(&parent)
    .bind(attended)
    .bind(r.try_get::<chrono::DateTime<chrono::Utc>, _>("created_at")?)
    .bind(amount)
    .bind(bound.unwrap_or("none"))
    .bind(hold)
    .bind(cfg.capacity)
    .bind(cfg.headroom)
    .bind(cfg.deadline_seconds)
    .bind(slot_seconds.clamp(1, 2_592_000))
    .fetch_one(&mut **tx)
    .await?;
    let out: Value = serde_json::from_str(&out).map_err(|_| Problem::Internal)?;
    Ok(Admission {
        state: out["state"].as_str().ok_or(Problem::Internal)?.to_owned(),
        reason: out["reason"].as_str().map(str::to_owned),
        deadline: out["deadlineAt"].as_str().map(str::to_owned),
    })
}

/// The envelope of an unattended run: the owner's per-occurrence limit, the company's rolling
/// 24 h remainder, the run's own cost ceiling, the mandate's cumulative remainder (descendants and
/// outstanding reservations included), the project's monthly remainder and the parent's remainder.
async fn unattended(
    tx: &mut Tx,
    run: &str,
    company: &str,
    mandate: Option<&str>,
    parent: Option<&str>,
    r: &sqlx::postgres::PgRow,
) -> Result<(i64, Bound, Option<&'static str>), Problem> {
    let limits: Option<(i64, i64)> = sqlx::query_as(
        "SELECT per_occurrence_micros, rolling_24h_micros FROM company_admission_limits
          WHERE company_id=$1::text::uuid AND expires_at > clock_timestamp()",
    )
    .bind(company)
    .fetch_optional(&mut **tx)
    .await?;
    let Some((per, rolling)) = limits else {
        return Ok(envelope(None, &[]));
    };
    // ADR-0231: a routine occurrence's approved bound caps the per-occurrence term ($0: unpaid).
    let routine: Option<i64> = sqlx::query_scalar(
        "SELECT r.spend_limit_micros FROM routine_occurrences o JOIN routines r ON r.tenant_id=o.tenant_id AND r.id=o.routine_id
          WHERE o.run_id=$1::text::uuid",
    )
    .bind(run)
    .fetch_optional(&mut **tx)
    .await?;
    let per = routine.map_or(per, |bound| per.min(bound));
    let company_used: i64 = sqlx::query_scalar(r#"SELECT coalesce(sum(CASE
            WHEN s.state = 'admitted' THEN greatest(s.reserved_micros, s.settled_micros + s.outstanding_micros)
            WHEN s.state = 'reconciliation_required' THEN s.settled_micros + s.outstanding_micros
            WHEN s.settled_at > clock_timestamp() - interval '24 hours' THEN s.settled_micros
            ELSE 0 END), 0)::bigint
           FROM admission_reservations s JOIN admission_requests q ON q.id=s.request_id
          WHERE q.company_id=$1::text::uuid AND s.resource_kind='spend' AND q.run_id<>$2::text::uuid"#)
    .bind(company)
    .bind(run)
    .fetch_one(&mut **tx)
    .await?;
    let mandate_left = match mandate {
        None => None,
        Some(m) => {
            let budget: Option<i64> = sqlx::query_scalar(
                "SELECT budget_micros FROM run_mandates WHERE id=$1::text::uuid AND status='active' AND expires_at > clock_timestamp()",
            )
            .bind(m)
            .fetch_optional(&mut **tx)
            .await?;
            // Envelopes of the mandate's unattended runs, plus what its other runs actually spent.
            let reserved: i64 = sqlx::query_scalar(r#"SELECT coalesce(sum(CASE
    WHEN s.state = 'admitted' THEN greatest(s.reserved_micros, s.settled_micros + s.outstanding_micros)
    WHEN s.state = 'reconciliation_required' THEN s.settled_micros + s.outstanding_micros
    ELSE s.settled_micros END), 0)::bigint FROM admission_reservations s JOIN admission_requests q ON q.id=s.request_id
                  WHERE q.mandate_id=$1::text::uuid AND s.resource_kind='spend' AND q.run_id<>$2::text::uuid"#)
            .bind(m)
            .bind(run)
            .fetch_one(&mut **tx)
            .await?;
            let spent: i64 = sqlx::query_scalar(
                "SELECT coalesce(sum(CASE WHEN x.state='settled' THEN x.settled_micros
                                          WHEN x.state IN ('held','ambiguous') THEN x.reserved_micros ELSE 0 END), 0)::bigint
                   FROM model_spend_reservations x JOIN agent_runs a ON a.id=x.agent_run_id
                  WHERE a.mandate_id=$1::text::uuid AND a.id<>$2::text::uuid
                    AND NOT EXISTS (SELECT 1 FROM admission_requests q JOIN admission_reservations s ON s.request_id=q.id
                                     WHERE q.run_id=a.id AND s.resource_kind='spend')",
            )
            .bind(m)
            .bind(run)
            .fetch_one(&mut **tx)
            .await?;
            Some(budget.map_or(0, |b| b - reserved - spent))
        }
    };
    let project_left: Option<i64> = sqlx::query_scalar(
        "SELECT l.limit_micros - coalesce(m.settled_micros,0) - coalesce(m.held_micros,0)
           FROM agent_runs r JOIN project_spend_limits l ON l.project_id=r.project_id
           LEFT JOIN project_spend_months m ON m.project_id=r.project_id
                AND m.month=date_trunc('month', now() AT TIME ZONE 'UTC')::date
          WHERE r.id=$1::text::uuid AND l.limit_micros IS NOT NULL
            AND l.effective_month <= date_trunc('month', now() AT TIME ZONE 'UTC')::date",
    )
    .bind(run)
    .fetch_optional(&mut **tx)
    .await?
    .flatten();
    let parent_left = match parent {
        None => None,
        Some(p) => {
            let own: Option<i64> = sqlx::query_scalar(
                "SELECT s.reserved_micros - s.settled_micros - s.outstanding_micros
                   FROM admission_requests q JOIN admission_reservations s ON s.request_id=q.id AND s.resource_kind='spend'
                  WHERE q.run_id=$1::text::uuid",
            )
            .bind(p)
            .fetch_optional(&mut **tx)
            .await?;
            match own {
                None => None,
                Some(own) => {
                    let siblings: i64 = sqlx::query_scalar(r#"SELECT coalesce(sum(CASE
    WHEN s.state = 'admitted' THEN greatest(s.reserved_micros, s.settled_micros + s.outstanding_micros)
    WHEN s.state = 'reconciliation_required' THEN s.settled_micros + s.outstanding_micros
    ELSE s.settled_micros END), 0)::bigint FROM admission_reservations s JOIN admission_requests q ON q.id=s.request_id
                          WHERE q.parent_id=$1::text::uuid AND s.resource_kind='spend' AND q.run_id<>$2::text::uuid"#)
                    .bind(p)
                    .bind(run)
                    .fetch_one(&mut **tx)
                    .await?;
                    Some(own - siblings)
                }
            }
        }
    };
    let run_cap: Option<i64> = r.try_get("run_cap")?;
    Ok(envelope(
        Some(per),
        &[
            (Bound::Company, Some(rolling - company_used)),
            (Bound::Run, run_cap),
            (Bound::Mandate, mandate_left),
            (Bound::Project, project_left),
            (Bound::Parent, parent_left),
        ],
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unauthorized_work_gets_zero_and_is_not_held() {
        assert_eq!(
            envelope(None, &[(Bound::Company, Some(5))]),
            (0, Bound::Unauthorized, None)
        );
        assert_eq!(envelope(Some(0), &[]), (0, Bound::Unauthorized, None));
    }

    #[test]
    fn the_lowest_applicable_bound_wins() {
        let (amount, bound, hold) = envelope(
            Some(1_000_000),
            &[
                (Bound::Company, Some(400_000)),
                (Bound::Run, Some(700_000)),
                (Bound::Mandate, None),
                (Bound::Parent, Some(250_000)),
            ],
        );
        assert_eq!((amount, bound, hold), (250_000, Bound::Parent, None));
        let (amount, bound, _) = envelope(Some(300_000), &[(Bound::Company, Some(9_000_000))]);
        assert_eq!((amount, bound), (300_000, Bound::Occurrence));
    }

    #[test]
    fn an_exhausted_bound_holds_with_its_reason() {
        assert_eq!(
            envelope(Some(1_000_000), &[(Bound::Company, Some(0))]),
            (0, Bound::Company, Some("budget_exhausted"))
        );
        assert_eq!(
            envelope(Some(1_000_000), &[(Bound::Mandate, Some(-5))]).2,
            Some("mandate_exhausted")
        );
        assert_eq!(
            envelope(Some(1_000_000), &[(Bound::Project, Some(0))]).2,
            Some("project_cap")
        );
        assert_eq!(
            envelope(Some(1_000_000), &[(Bound::Parent, Some(0))]).2,
            Some("parent_exhausted")
        );
    }

    #[test]
    fn config_bounds_and_defaults() {
        assert_eq!(Config::parse(None, None, None), Ok(Config::DEFAULT));
        let c = Config::parse(Some("16"), Some("4"), Some("60")).unwrap();
        assert_eq!((c.capacity, c.headroom, c.deadline_seconds), (16, 4, 60));
        assert!(Config::parse(Some("0"), None, None).is_err());
        assert!(Config::parse(Some("4"), Some("4"), None).is_err());
        assert_eq!(Config::parse(Some("1"), None, None).unwrap().headroom, 0);
        assert!(Config::parse(None, None, Some("0")).is_err());
    }
}
