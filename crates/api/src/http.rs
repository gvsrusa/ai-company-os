use axum::{
    Json,
    extract::{Extension, Request},
    http::{HeaderName, HeaderValue, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
};
use serde_json::json;
use uuid::Uuid;

#[derive(Clone)]
pub struct RequestId(pub String);
pub fn parsed_uuid(s: &str) -> Option<Uuid> {
    let bytes = s.as_bytes();
    if bytes.len() != 36 || !matches!(bytes[14], b'1'..=b'8') || !b"89abAB".contains(&bytes[19]) {
        return None;
    }
    Uuid::try_parse(s)
        .ok()
        .filter(|u| u.hyphenated().to_string().eq_ignore_ascii_case(s))
}
pub async fn headers(mut req: Request, next: Next) -> Response {
    let id = req
        .headers()
        .get("x-request-id")
        .and_then(|h| h.to_str().ok())
        .and_then(parsed_uuid)
        .unwrap_or_else(Uuid::new_v4)
        .to_string();
    req.extensions_mut().insert(RequestId(id.clone()));
    let mut res = next.run(req).await;
    let headers = res.headers_mut();
    headers.insert(
        "x-request-id",
        HeaderValue::from_str(&id).expect("UUID is a header value"),
    );
    for (key, value) in [
        ("cache-control", "no-store"),
        ("x-content-type-options", "nosniff"),
        ("referrer-policy", "no-referrer"),
    ] {
        headers.insert(
            HeaderName::from_static(key),
            HeaderValue::from_static(value),
        );
    }
    res
}

pub enum Problem {
    Unauthorized,
    Missing,
    Internal,
    Unavailable,
    InvalidTenant,
    InvalidInput(&'static str, serde_json::Value),
    MalformedBody,
    LargeBody,
    Conflict,
    KeyReuse,
    Throttled,
}
impl Problem {
    pub fn response(self, id: &RequestId) -> Response {
        let (status, code, detail) = match &self {
            Self::Unauthorized => (
                StatusCode::UNAUTHORIZED,
                "unauthenticated",
                "A valid bearer token is required.",
            ),
            Self::Missing => (
                StatusCode::NOT_FOUND,
                "not_found",
                "The requested resource was not found.",
            ),
            Self::Internal => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "An unexpected error occurred.",
            ),
            Self::Unavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                "not_ready",
                "The service is temporarily unavailable. Try again shortly.",
            ),
            Self::InvalidInput(detail, _) => {
                (StatusCode::BAD_REQUEST, "validation_failed", *detail)
            }
            Self::MalformedBody => (
                StatusCode::BAD_REQUEST,
                "validation_failed",
                "The request could not be parsed.",
            ),
            Self::LargeBody => (
                StatusCode::PAYLOAD_TOO_LARGE,
                "payload_too_large",
                "The request body is too large.",
            ),
            Self::Conflict => (
                StatusCode::CONFLICT,
                "conflict",
                "This tenant slug is already in use.",
            ),
            Self::KeyReuse => (
                StatusCode::UNPROCESSABLE_ENTITY,
                "idempotency_key_reuse",
                "Idempotency-Key was already used with a different request.",
            ),
            Self::Throttled => (
                StatusCode::TOO_MANY_REQUESTS,
                "rate_limited",
                "Too many requests. Retry later.",
            ),
            Self::InvalidTenant => (
                StatusCode::BAD_REQUEST,
                "validation_failed",
                "tenantId must be a UUID",
            ),
        };
        let mut body = json!({"type":format!("urn:aicos:problem:{code}"),"title":match self { Self::KeyReuse => Some("Unprocessable Content"), Self::LargeBody => Some("Content Too Large"), _ => status.canonical_reason() },"status":status.as_u16(),"code":code,"detail":detail,"correlationId":id.0});
        if matches!(self, Self::InvalidTenant) {
            body["errors"] = json!([{"path":"tenantId","message":"must be a UUID"}]);
        }
        if let Self::InvalidInput(_, errors) = &self {
            body["errors"] = errors.clone();
        }
        let mut res = (status, Json(body)).into_response();
        res.headers_mut().insert(
            "content-type",
            HeaderValue::from_static("application/problem+json"),
        );
        if matches!(self, Self::Unavailable) {
            res.headers_mut()
                .insert("retry-after", HeaderValue::from_static("5"));
        }
        res
    }
}
impl From<sqlx::Error> for Problem {
    fn from(e: sqlx::Error) -> Self {
        match e {
            sqlx::Error::Io(_) | sqlx::Error::PoolTimedOut | sqlx::Error::PoolClosed => {
                Self::Unavailable
            }
            sqlx::Error::Database(e)
                if e.code().is_some_and(|c| {
                    c.starts_with("08") || matches!(c.as_ref(), "57P01" | "57P03")
                }) =>
            {
                Self::Unavailable
            }
            _ => Self::Internal,
        }
    }
}
pub async fn missing(Extension(id): Extension<RequestId>) -> Response {
    Problem::Missing.response(&id)
}
