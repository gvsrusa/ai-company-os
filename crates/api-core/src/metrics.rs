//! Prometheus text format 0.0.4. The caller supplies matched route templates only.
use std::{collections::BTreeMap, fmt::Write};
pub const BUCKETS: [f64; 11] = [
    0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0,
];

#[derive(Default)]
struct Histogram {
    buckets: [u64; 12],
    sum: f64,
}
#[derive(Default)]
pub struct HttpMetrics {
    requests: BTreeMap<(String, String, String), u64>,
    durations: BTreeMap<(String, String), Histogram>,
}
pub fn escape(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
}
fn sample(v: f64) -> String {
    if v.is_finite() {
        v.to_string()
    } else {
        "NaN".into()
    }
}
impl HttpMetrics {
    pub fn observe(&mut self, route: &str, method: &str, status: i32, seconds: f64) {
        let method = match method {
            "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS" => method,
            _ => "OTHER",
        };
        let class = if (100..600).contains(&status) {
            format!("{}xx", status / 100)
        } else {
            "other".into()
        };
        *self
            .requests
            .entry((route.into(), method.into(), class))
            .or_default() += 1;
        let h = self
            .durations
            .entry((route.into(), method.into()))
            .or_default();
        let slot = BUCKETS
            .iter()
            .position(|b| seconds <= *b)
            .unwrap_or(BUCKETS.len());
        h.buckets[slot] += 1;
        h.sum += seconds;
    }
    pub fn render(&self) -> String {
        let mut s = String::from(
            "# HELP http_requests_total HTTP requests answered by the API, by route template, method and status class.\n# TYPE http_requests_total counter\n",
        );
        for ((route, method, class), n) in &self.requests {
            writeln!(s,"http_requests_total{{route=\"{}\",method=\"{method}\",status_class=\"{class}\"}} {n}",escape(route)).unwrap();
        }
        s.push_str("# HELP http_request_duration_seconds Time to answer an HTTP request, by route template and method.\n# TYPE http_request_duration_seconds histogram\n");
        for ((route, method), h) in &self.durations {
            let labels = format!("route=\"{}\",method=\"{method}\"", escape(route));
            let mut total = 0;
            for (b, count) in BUCKETS.into_iter().zip(h.buckets) {
                total += count;
                writeln!(
                    s,
                    "http_request_duration_seconds_bucket{{{labels},le=\"{b}\"}} {total}"
                )
                .unwrap();
            }
            total += h.buckets[BUCKETS.len()];
            writeln!(
                s,
                "http_request_duration_seconds_bucket{{{labels},le=\"+Inf\"}} {total}"
            )
            .unwrap();
            writeln!(
                s,
                "http_request_duration_seconds_sum{{{labels}}} {}",
                sample(h.sum)
            )
            .unwrap();
            writeln!(s, "http_request_duration_seconds_count{{{labels}}} {total}").unwrap();
        }
        s
    }
}

pub struct PoolSample {
    pub total: u32,
    pub idle: u32,
    pub waiting: u32,
    pub max: u32,
}
pub struct OperationalSample {
    pub outbox: i64,
    pub oldest_ms: Option<f64>,
    pub relay_ms: Option<f64>,
    pub scheduler_ms: Option<f64>,
    pub observed_ms: f64,
}

/// ADR-0196: upper bounds (seconds) of the private-job phase histograms; the database aggregates
/// with the same bounds in milliseconds (`auth.pool_job_phase_metrics`).
pub const POOL_PHASE_BUCKETS: [f64; 13] = [
    0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 30.0, 60.0, 120.0, 300.0, 600.0,
];

/// One aggregate row of `auth.pool_job_phase_metrics()`: a phase of private pool jobs of one
/// kind (and bounded detail), or (phase `slots`) a gauge of waiting hosted activity slots.
pub struct PoolPhaseRow {
    pub phase: String,
    pub kind: String,
    pub detail: String,
    pub count: i64,
    /// Rows that carry a duration; `buckets` and `sum_ms` cover only these.
    pub timed: i64,
    pub sum_ms: f64,
    /// Cumulative counts per `POOL_PHASE_BUCKETS` bound.
    pub buckets: Vec<i64>,
    /// Poll transactions recorded on `observed` rows.
    pub polls: i64,
}

/// Bounded label values only: job kinds and details come from database CHECK constraints, but a
/// value outside the expected alphabet is folded to "other" rather than trusted.
fn bounded(v: &str) -> &str {
    if !v.is_empty() && v.len() <= 40 && v.bytes().all(|b| b.is_ascii_lowercase() || b == b'_') {
        v
    } else {
        "other"
    }
}

/// ADR-0196: private pool job wait metrics, from durable phase records (so they survive an API
/// restart; every API replica reports the same totals, so aggregate replicas with max, not sum).
pub fn render_pool_phases(rows: Option<&[PoolPhaseRow]>) -> String {
    let mut s = String::new();
    writeln!(s,"# HELP aicos_pool_metrics_up 1 when the database answered the private pool phase query.\n# TYPE aicos_pool_metrics_up gauge\naicos_pool_metrics_up {}",u8::from(rows.is_some())).unwrap();
    let Some(rows) = rows else { return s };
    let histograms: [(&str, &str, &[&str]); 3] = [
        (
            "aicos_pool_job_pickup_wait_seconds",
            "Time a private pool job waited to be leased (since queued or since its last lease ran out), by job kind.",
            &["leased"],
        ),
        (
            "aicos_pool_job_lease_held_seconds",
            "Time a private worker held a lease before it was answered, cancelled or ran out, by job kind and outcome.",
            &["completed", "failed", "cancelled", "lease_ran_out"],
        ),
        (
            "aicos_pool_job_completion_observation_lag_seconds",
            "Time between a private pool job finishing and the hosted activity observing it, by job kind.",
            &["observed"],
        ),
    ];
    for (name, help, phases) in histograms {
        writeln!(s, "# HELP {name} {help}\n# TYPE {name} histogram").unwrap();
        for r in rows
            .iter()
            .filter(|r| phases.contains(&r.phase.as_str()) && r.timed > 0)
        {
            let labels = if name == "aicos_pool_job_lease_held_seconds" {
                format!("kind=\"{}\",outcome=\"{}\"", bounded(&r.kind), r.phase)
            } else {
                format!("kind=\"{}\"", bounded(&r.kind))
            };
            for (b, n) in POOL_PHASE_BUCKETS.iter().zip(&r.buckets) {
                writeln!(s, "{name}_bucket{{{labels},le=\"{b}\"}} {n}").unwrap();
            }
            writeln!(s, "{name}_bucket{{{labels},le=\"+Inf\"}} {}", r.timed).unwrap();
            writeln!(s, "{name}_sum{{{labels}}} {}", sample(r.sum_ms / 1000.0)).unwrap();
            writeln!(s, "{name}_count{{{labels}}} {}", r.timed).unwrap();
        }
    }
    let counters: [(&str, &str, &str, &str); 5] = [
        (
            "aicos_pool_job_pickup_timeouts_total",
            "Private pool jobs no worker leased within the pickup timeout, by reason (passed_over: only workers of an incompatible release polled; no_worker: none took it).",
            "pickup_timeout",
            "reason",
        ),
        (
            "aicos_pool_job_lease_expiries_total",
            "Private pool job leases the platform saw run out without an answer, by job kind.",
            "lease_ran_out",
            "kind",
        ),
        (
            "aicos_pool_job_renewals_refused_total",
            "Private pool job leases with at least one refused renewal, by refusal (lease_lost, finished, cancelled).",
            "renewal_refused",
            "reason",
        ),
        (
            "aicos_pool_job_renewals_total",
            "Lease renewals the platform granted to private pool workers, by job kind.",
            "renewed",
            "kind",
        ),
        (
            "aicos_pool_job_wait_polls_total",
            "Poll transactions hosted activities made while waiting for private pool jobs they observed finishing, by job kind.",
            "observed",
            "kind",
        ),
    ];
    for (name, help, phase, label) in counters {
        writeln!(s, "# HELP {name} {help}\n# TYPE {name} counter").unwrap();
        let mut totals: BTreeMap<String, i64> = BTreeMap::new();
        for r in rows.iter().filter(|r| r.phase == phase) {
            let key = if label == "reason" {
                &r.detail
            } else {
                &r.kind
            };
            let add = if name == "aicos_pool_job_wait_polls_total" {
                r.polls
            } else {
                r.count
            };
            *totals.entry(bounded(key).to_owned()).or_default() += add;
        }
        for (value, n) in totals {
            writeln!(s, "{name}{{{label}=\"{value}\"}} {n}").unwrap();
        }
    }
    s.push_str("# HELP aicos_pool_activity_slots_waiting Hosted activity slots currently waiting on private pool jobs, by state (queued, leased, or finished in the last 60 s and not yet observed).\n# TYPE aicos_pool_activity_slots_waiting gauge\n");
    for state in ["queued", "leased", "unobserved"] {
        let n = rows
            .iter()
            .find(|r| r.phase == "slots" && r.detail == state)
            .map_or(0, |r| r.count);
        writeln!(
            s,
            "aicos_pool_activity_slots_waiting{{state=\"{state}\"}} {n}"
        )
        .unwrap();
    }
    s
}

pub fn render_gauges(pool: Option<PoolSample>, ops: Option<OperationalSample>) -> String {
    let mut s = String::new();
    if let Some(p) = pool {
        s.push_str("# HELP db_pool_connections Database connections held by this API process, by state.\n# TYPE db_pool_connections gauge\n");
        for (name, num) in [
            ("total", p.total),
            ("idle", p.idle),
            ("busy", p.total.saturating_sub(p.idle)),
        ] {
            writeln!(s, "db_pool_connections{{state=\"{name}\"}} {num}").unwrap();
        }
        writeln!(s,"# HELP db_pool_max_connections Configured maximum pool size.\n# TYPE db_pool_max_connections gauge\ndb_pool_max_connections {}",p.max).unwrap();
        writeln!(s,"# HELP db_pool_waiting_requests Queries waiting for a free database connection.\n# TYPE db_pool_waiting_requests gauge\ndb_pool_waiting_requests {}",p.waiting).unwrap();
    }
    writeln!(s,"# HELP aicos_operational_metrics_up 1 when the database answered the operational metrics query.\n# TYPE aicos_operational_metrics_up gauge\naicos_operational_metrics_up {}",u8::from(ops.is_some())).unwrap();
    if let Some(op) = ops {
        let lag = op
            .oldest_ms
            .map_or(0.0, |t| ((op.observed_ms - t) / 1000.0).max(0.0));
        writeln!(s,"# HELP outbox_unpublished_events Outbox events not yet published (all tenants).\n# TYPE outbox_unpublished_events gauge\noutbox_unpublished_events {}",op.outbox).unwrap();
        writeln!(s,"# HELP outbox_lag_seconds Age of the oldest unpublished outbox event; 0 when none is pending.\n# TYPE outbox_lag_seconds gauge\noutbox_lag_seconds {}",sample(lag)).unwrap();
        s.push_str("# HELP outbox_relay_last_success_timestamp_seconds Unix time of the outbox relay's last successful pass.\n# TYPE outbox_relay_last_success_timestamp_seconds gauge\n");
        if let Some(t) = op.relay_ms {
            writeln!(
                s,
                "outbox_relay_last_success_timestamp_seconds {}",
                sample(t / 1000.0)
            )
            .unwrap();
        }
        s.push_str("# HELP reconciliation_scheduler_last_success_timestamp_seconds Unix time of the reconciliation scheduler's last successful pass.\n# TYPE reconciliation_scheduler_last_success_timestamp_seconds gauge\n");
        if let Some(t) = op.scheduler_ms {
            writeln!(
                s,
                "reconciliation_scheduler_last_success_timestamp_seconds {}",
                sample(t / 1000.0)
            )
            .unwrap();
        }
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(phase: &str, kind: &str, detail: &str, count: i64, timed: i64) -> PoolPhaseRow {
        PoolPhaseRow {
            phase: phase.into(),
            kind: kind.into(),
            detail: detail.into(),
            count,
            timed,
            sum_ms: 1500.0,
            buckets: vec![
                0, 0, 0, 0, 1, timed, timed, timed, timed, timed, timed, timed, timed,
            ],
            polls: 7,
        }
    }

    #[test]
    fn pool_phases_render_bounded_series() {
        let rows = [
            row("leased", "model_step", "", 2, 2),
            row("completed", "model_step", "", 2, 2),
            row("observed", "model_step", "completed", 2, 2),
            row("pickup_timeout", "model_step", "no_worker", 1, 1),
            row("renewal_refused", "publish", "lease_lost", 1, 0),
            row("lease_ran_out", "publish", "", 3, 3),
            row("slots", "", "queued", 4, 0),
            row("leased", "Evil\"} 1\nx", "", 1, 1),
        ];
        let s = render_pool_phases(Some(&rows));
        assert!(s.contains("aicos_pool_metrics_up 1"));
        assert!(
            s.contains("aicos_pool_job_pickup_wait_seconds_bucket{kind=\"model_step\",le=\"1\"} 1")
        );
        assert!(s.contains(
            "aicos_pool_job_pickup_wait_seconds_bucket{kind=\"model_step\",le=\"+Inf\"} 2"
        ));
        assert!(s.contains("aicos_pool_job_pickup_wait_seconds_sum{kind=\"model_step\"} 1.5"));
        assert!(s.contains(
            "aicos_pool_job_lease_held_seconds_count{kind=\"model_step\",outcome=\"completed\"} 2"
        ));
        assert!(s.contains(
            "aicos_pool_job_lease_held_seconds_count{kind=\"publish\",outcome=\"lease_ran_out\"} 3"
        ));
        assert!(s.contains(
            "aicos_pool_job_completion_observation_lag_seconds_count{kind=\"model_step\"} 2"
        ));
        assert!(s.contains("aicos_pool_job_pickup_timeouts_total{reason=\"no_worker\"} 1"));
        assert!(s.contains("aicos_pool_job_renewals_refused_total{reason=\"lease_lost\"} 1"));
        assert!(s.contains("aicos_pool_job_lease_expiries_total{kind=\"publish\"} 3"));
        assert!(s.contains("aicos_pool_job_wait_polls_total{kind=\"model_step\"} 7"));
        assert!(s.contains("aicos_pool_activity_slots_waiting{state=\"queued\"} 4"));
        assert!(s.contains("aicos_pool_activity_slots_waiting{state=\"leased\"} 0"));
        // An unexpected label value is folded, never echoed.
        assert!(s.contains("kind=\"other\""));
        assert!(!s.contains("Evil"));
    }

    #[test]
    fn pool_phases_report_a_failed_query() {
        assert_eq!(
            render_pool_phases(None).lines().last(),
            Some("aicos_pool_metrics_up 0")
        );
    }
}
