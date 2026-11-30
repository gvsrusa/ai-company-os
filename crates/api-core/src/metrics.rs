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
