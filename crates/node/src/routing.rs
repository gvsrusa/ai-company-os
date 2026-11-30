use aicos_models::routing::{self, Fallback, Stats};
use napi::bindgen_prelude::{Either, Null, Utf16String};
use napi_derive::napi;

#[napi]
pub const ROUTE_MIN_SAMPLES: u32 = routing::MIN_SAMPLES;
#[napi]
pub const ROUTE_NEUTRAL_REVIEW_RATE: f64 = routing::NEUTRAL_REVIEW_RATE;

#[napi(object)]
pub struct RouteStats {
    pub route: Utf16String,
    pub samples: f64,
    pub success_rate: f64,
    pub p50_latency_ms: Option<Either<f64, Null>>,
    pub mean_cost_micros: f64,
    pub review_samples: Option<Either<f64, Null>>,
    pub review_accept_rate: Option<Either<f64, Null>>,
}

fn number(value: &Option<Either<f64, Null>>) -> Option<f64> {
    match value {
        Some(Either::A(n)) => Some(*n),
        _ => None,
    }
}

#[napi]
pub fn route_review_rate(samples: Option<f64>, acceptance: Option<f64>) -> f64 {
    routing::review_rate(samples, acceptance)
}

#[napi]
pub fn order_model_routes(
    routes: Vec<Utf16String>,
    observed: bool,
    stats: Vec<RouteStats>,
) -> Vec<Utf16String> {
    let stats = stats
        .iter()
        .map(|s| {
            (
                &*s.route,
                Stats {
                    samples: s.samples,
                    success: s.success_rate,
                    latency: number(&s.p50_latency_ms),
                    cost: s.mean_cost_micros,
                    reviews: number(&s.review_samples),
                    acceptance: number(&s.review_accept_rate),
                },
            )
        })
        .collect();
    routing::order(routes.iter().map(|s| &**s), observed, &stats)
        .into_iter()
        .map(|name| name.to_vec().into())
        .collect()
}

#[napi(object)]
pub struct FallbackDecision {
    pub fallback: bool,
    pub index: Option<f64>,
    pub route: Option<Utf16String>,
    pub reason: Option<Utf16String>,
}

#[napi]
pub fn next_model_fallback(
    routes: Vec<Utf16String>,
    index: f64,
    allowed: Vec<Utf16String>,
) -> FallbackDecision {
    let routes: Vec<_> = routes.iter().map(|s| &**s).collect();
    let allowed: Vec<_> = allowed.iter().map(|s| &**s).collect();
    let reason = match routing::fallback(&routes, index, &allowed) {
        Fallback::Next(i, name) => {
            return FallbackDecision {
                fallback: true,
                index: Some(i as f64),
                route: Some(name.to_vec().into()),
                reason: None,
            };
        }
        Fallback::Exhausted => "no further route is configured".encode_utf16().collect(),
        Fallback::Denied(name) => "the next route "
            .encode_utf16()
            .chain(name.iter().copied())
            .chain(" is not allowed by the execution policy".encode_utf16())
            .collect::<Vec<_>>(),
    };
    FallbackDecision {
        fallback: false,
        index: None,
        route: None,
        reason: Some(reason.into()),
    }
}
