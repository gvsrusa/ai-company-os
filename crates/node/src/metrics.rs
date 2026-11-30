use aicos_api_core::metrics::{self, HttpMetrics, OperationalSample, PoolSample};
use napi_derive::napi;

#[napi]
#[derive(Default)]
pub struct NativeHttpMetrics(HttpMetrics);

#[napi]
impl NativeHttpMetrics {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self::default()
    }
    #[napi]
    pub fn observe(&mut self, route: String, method: String, status: i32, seconds: f64) {
        self.0.observe(&route, &method, status, seconds)
    }
    #[napi]
    pub fn render(&self) -> String {
        self.0.render()
    }
}
#[napi]
pub fn escape_metric_label(value: String) -> String {
    metrics::escape(&value)
}
#[napi(object)]
pub struct PoolGauges {
    pub total: u32,
    pub idle: u32,
    pub max: u32,
    pub waiting: u32,
}
#[napi(object)]
pub struct OperationalGauges {
    pub outbox: i64,
    pub observed_ms: f64,
    pub oldest_ms: Option<f64>,
    pub relay_ms: Option<f64>,
    pub scheduler_ms: Option<f64>,
}
#[napi]
pub fn render_metric_gauges(pool: Option<PoolGauges>, ops: Option<OperationalGauges>) -> String {
    metrics::render_gauges(
        pool.map(|p| PoolSample {
            total: p.total,
            idle: p.idle,
            waiting: p.waiting,
            max: p.max,
        }),
        ops.map(|o| OperationalSample {
            outbox: o.outbox,
            observed_ms: o.observed_ms,
            oldest_ms: o.oldest_ms,
            relay_ms: o.relay_ms,
            scheduler_ms: o.scheduler_ms,
        }),
    )
}
