use axum::{
    body::Body,
    extract::{Extension, Request},
    http::{HeaderName, HeaderValue, Method, StatusCode, header},
    middleware::Next,
    response::{IntoResponse, Response},
};
use base64::{Engine, engine::general_purpose::STANDARD_NO_PAD};
use serde_json::json;
use uuid::Uuid;

pub(crate) fn provider_client(
    trust: &aicos_outbound::tls::Trust,
) -> anyhow::Result<reqwest::Client> {
    use std::{env, time::Duration};
    let mut builder = reqwest::Client::builder()
        .use_preconfigured_tls(trust.builder().build()?)
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .referer(false)
        .connect_timeout(Duration::from_secs(10))
        .no_proxy();
    if aicos_outbound::tls::env_proxy_enabled() {
        // Undici gives lowercase environment variables precedence and uses http_proxy
        // as the HTTPS fallback. The default deployment bypasses environment proxies.
        let var = |lower, upper| env::var(lower).ok().or_else(|| env::var(upper).ok());
        let http = var("http_proxy", "HTTP_PROXY").filter(|s| !s.is_empty());
        let https = var("https_proxy", "HTTPS_PROXY")
            .filter(|s| !s.is_empty())
            .or_else(|| http.clone());
        let bypass =
            var("no_proxy", "NO_PROXY").and_then(|value| reqwest::NoProxy::from_string(&value));
        if let Some(url) = http {
            builder = builder.proxy(reqwest::Proxy::http(url)?.no_proxy(bypass.clone()));
        }
        if let Some(url) = https {
            builder = builder.proxy(reqwest::Proxy::https(url)?.no_proxy(bypass));
        }
    }
    Ok(builder.build()?)
}

/// Express computes a weak entity tag over the exact JSON bytes before handling HEAD.
pub struct Entity(pub serde_json::Value);
impl IntoResponse for Entity {
    fn into_response(self) -> Response {
        JsonBytes(aicos_js_json::stringify::ordinary(&self.0).into_bytes()).into_response()
    }
}
pub struct JsonBytes(pub Vec<u8>);
impl IntoResponse for JsonBytes {
    fn into_response(self) -> Response {
        let bytes = self.0;
        let sha = ring::digest::digest(&ring::digest::SHA1_FOR_LEGACY_USE_ONLY, &bytes);
        let tag = format!(
            "W/\"{:x}-{}\"",
            bytes.len(),
            STANDARD_NO_PAD.encode(sha.as_ref())
        );
        let length = bytes.len().to_string();
        (
            [
                (header::CONTENT_TYPE, "application/json; charset=utf-8"),
                (header::ETAG, &tag),
                (header::CONTENT_LENGTH, &length),
            ],
            bytes,
        )
            .into_response()
    }
}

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
    let conditional = if matches!(*req.method(), Method::GET | Method::HEAD)
        && !req
            .headers()
            .get(header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.split(',').any(|x| x.trim() == "no-cache"))
    {
        req.headers().get(header::IF_NONE_MATCH).cloned()
    } else {
        None
    };
    let mut res = next.run(req).await;
    if res
        .extensions()
        .get::<crate::resources::artifacts::RawArtifact>()
        .is_none()
        && res.status().is_success()
        && let Some(query) = conditional.as_ref().and_then(|v| v.to_str().ok())
        && let Some(etag) = res
            .headers()
            .get(header::ETAG)
            .and_then(|v| v.to_str().ok())
        && (query == "*"
            || query
                .split(',')
                .any(|s| s.trim().trim_start_matches("W/") == etag.trim_start_matches("W/")))
    {
        *res.status_mut() = StatusCode::NOT_MODIFIED;
        *res.body_mut() = Body::empty();
        for name in [
            header::CONTENT_LENGTH,
            header::CONTENT_TYPE,
            header::TRANSFER_ENCODING,
        ] {
            res.headers_mut().remove(name);
        }
    }
    let headers = res.headers_mut();
    headers.insert(
        "x-request-id",
        HeaderValue::from_str(&id).expect("UUID is a header value"),
    );
    headers
        .entry(header::CACHE_CONTROL)
        .or_insert(HeaderValue::from_static("no-store"));
    for (key, value) in [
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
    UnauthorizedDetail(&'static str),
    PoolUnauthorized,
    WebhookUnauthorized,
    PushDisabled,
    Missing,
    Internal,
    Unavailable,
    StoreDisabled,
    NotReadyDetail(String),
    PoolOffline(String),
    SecretVersionRequired,
    InvalidTenant,
    TenantRequired,
    Forbidden,
    ForbiddenMessage(String),
    ForbiddenDetail(&'static str),
    Cursor,
    ListCursor,
    ReviewCursor(&'static str),
    PreconditionRequired,
    CoordinatorRevisionRequired,
    CoordinatorChanged(String, i32),
    CoordinatorIneligible(String),
    CoordinationClosed(String),
    PreconditionFailed(&'static str, Option<i32>),
    ObjectiveMissing,
    InvitationNotOpen(&'static str),
    MissingDetail(&'static str),
    MissingFields(&'static str, serde_json::Value),
    InvalidDetail(&'static str),
    InvalidMessage(String),
    InvalidInput(&'static str, serde_json::Value),
    ValidationDetail(String, serde_json::Value),
    MediaType,
    MalformedBody,
    LargeBody,
    Conflict,
    StagingRequired,
    StagingStale(String),
    ArtifactAmbiguous(String, Vec<serde_json::Value>),
    ResourceConflict(&'static str),
    LifecycleConflict(String),
    PlanConflict(&'static str, String),
    ApprovalConflict(&'static str, String),
    PlanVersionChanged(String, Option<i32>),
    PlanReviewerIneligible(&'static str),
    OutcomeKnown(String),
    ContractEvidenceStale(String),
    SlugTaken(&'static str),
    FirstProjectExists,
    BlueprintPlanChanged,
    LimitBelowObligations(String),
    ReviewChanged(&'static str),
    ReviewConflict(&'static str, &'static str),
    ReviewTeammate(&'static str),
    QuestionAssignee(&'static str),
    ConflictFields(String, serde_json::Value),
    CodedConflict(&'static str, String, Option<serde_json::Value>),
    /// ADR-0207: a refusal with its own status and stable code (credential broker denials).
    Refused(StatusCode, &'static str, String),
    RunTerm {
        code: &'static str,
        detail: String,
        renewal_field: Option<&'static str>,
    },
    SummaryUnavailable(String, serde_json::Value),
    KeyReuse,
    NotComparable,
    VerificationScope(String, serde_json::Value),
    Throttled,
}
impl Problem {
    pub(crate) fn description(&self) -> (StatusCode, &'static str, &str) {
        match self {
            Self::RunTerm { code, detail, .. } => (
                if *code == "precondition_failed" {
                    StatusCode::PRECONDITION_FAILED
                } else {
                    StatusCode::CONFLICT
                },
                *code,
                detail.as_str(),
            ),
            Self::ReviewChanged(detail) => {
                (StatusCode::PRECONDITION_FAILED, "review_changed", *detail)
            }
            Self::ReviewConflict(code, detail) => (StatusCode::CONFLICT, *code, *detail),
            Self::QuestionAssignee(detail) => (
                StatusCode::CONFLICT,
                "question_assignee_ineligible",
                *detail,
            ),
            Self::ReviewTeammate(detail) => {
                (StatusCode::CONFLICT, "review_teammate_ineligible", *detail)
            }
            Self::WebhookUnauthorized => (
                StatusCode::UNAUTHORIZED,
                "unauthenticated",
                "Webhook signature verification failed.",
            ),
            Self::UnauthorizedDetail(detail) => {
                (StatusCode::UNAUTHORIZED, "unauthenticated", *detail)
            }
            Self::PoolUnauthorized => (
                StatusCode::UNAUTHORIZED,
                "unauthenticated",
                "A valid, active worker pool token is required.",
            ),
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
            Self::PushDisabled => (
                StatusCode::SERVICE_UNAVAILABLE,
                "push_not_configured",
                "Browser notifications are not set up on this deployment (no VAPID keys).",
            ),
            Self::NotReadyDetail(detail) => (
                StatusCode::SERVICE_UNAVAILABLE,
                "not_ready",
                detail.as_str(),
            ),
            Self::PoolOffline(detail) => (
                StatusCode::SERVICE_UNAVAILABLE,
                "pool_offline",
                detail.as_str(),
            ),
            Self::StoreDisabled => (
                StatusCode::SERVICE_UNAVAILABLE,
                "not_ready",
                "The secret store is not configured on this deployment (SECRET_STORE_MASTER_KEY_REF), so vault: secrets cannot be used.",
            ),
            Self::SecretVersionRequired => (
                StatusCode::PRECONDITION_REQUIRED,
                "precondition_required",
                "This secret already exists: replacing it requires If-Match with its current version.",
            ),
            Self::Unavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                "not_ready",
                "The service is temporarily unavailable. Try again shortly.",
            ),
            Self::ValidationDetail(detail, _) => (
                StatusCode::BAD_REQUEST,
                "validation_failed",
                detail.as_str(),
            ),
            Self::InvalidInput(detail, _) => {
                (StatusCode::BAD_REQUEST, "validation_failed", *detail)
            }
            Self::MediaType => (
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "bad_request",
                "Content-Type must be application/json.",
            ),
            // Nest wraps JSON syntax errors as HTTP 400, whose current registry code is tenant_context_required.
            Self::MalformedBody => (
                StatusCode::BAD_REQUEST,
                "tenant_context_required",
                "The request could not be parsed.",
            ),
            Self::LargeBody => (
                StatusCode::PAYLOAD_TOO_LARGE,
                "payload_too_large",
                "The request body is too large.",
            ),
            Self::StagingStale(detail) => (
                StatusCode::CONFLICT,
                "staging_evidence_stale",
                detail.as_str(),
            ),
            Self::StagingRequired => (
                StatusCode::CONFLICT,
                "staging_evidence_required",
                "This application promotes to production only an artifact verified in staging. Open the verified staging deployment’s trace and use “Promote this verified staging deployment” (POST /v1/deployments/{stagingDeploymentId}/promote-verified-staging).",
            ),
            Self::ArtifactAmbiguous(detail, _) => {
                (StatusCode::CONFLICT, "artifact_ambiguous", detail.as_str())
            }
            Self::ContractEvidenceStale(detail) => (
                StatusCode::CONFLICT,
                "contract_evidence_stale",
                detail.as_str(),
            ),
            Self::OutcomeKnown(detail) => (
                StatusCode::CONFLICT,
                "run_outcome_not_unknown",
                detail.as_str(),
            ),
            Self::PlanConflict(code, detail) | Self::ApprovalConflict(code, detail) => {
                (StatusCode::CONFLICT, *code, detail.as_str())
            }
            Self::PlanReviewerIneligible(detail) => {
                (StatusCode::CONFLICT, "plan_reviewer_ineligible", *detail)
            }
            Self::PlanVersionChanged(detail, _) => (
                StatusCode::PRECONDITION_FAILED,
                "precondition_failed",
                detail.as_str(),
            ),
            Self::LifecycleConflict(detail) => (StatusCode::CONFLICT, "conflict", detail.as_str()),
            Self::ResourceConflict(detail) | Self::SlugTaken(detail) => {
                (StatusCode::CONFLICT, "conflict", *detail)
            }
            Self::LimitBelowObligations(detail) => (
                StatusCode::CONFLICT,
                "spend_limit_below_obligations",
                detail.as_str(),
            ),
            Self::BlueprintPlanChanged => (
                StatusCode::CONFLICT,
                "blueprint_plan_changed",
                "The plan for this company changed since it was previewed, or the confirmation is for another company, version or policy choice. Nothing was changed; preview the plan again and confirm that version.",
            ),
            Self::SummaryUnavailable(detail, _) => (
                StatusCode::CONFLICT,
                "summary_not_reconstructable",
                detail.as_str(),
            ),
            Self::ConflictFields(detail, _) => (StatusCode::CONFLICT, "conflict", detail.as_str()),
            Self::CodedConflict(code, detail, _) => (StatusCode::CONFLICT, code, detail),
            Self::Refused(status, code, detail) => (*status, code, detail.as_str()),
            Self::FirstProjectExists => (
                StatusCode::CONFLICT,
                "first_project_exists",
                "This company already has a project, perhaps created by a teammate while this form was open. Nothing was created.",
            ),
            Self::Conflict => (
                StatusCode::CONFLICT,
                "conflict",
                "This tenant slug is already in use.",
            ),
            Self::VerificationScope(detail, _) => (
                StatusCode::UNPROCESSABLE_ENTITY,
                "verification_out_of_scope",
                detail,
            ),
            Self::NotComparable => (
                StatusCode::UNPROCESSABLE_ENTITY,
                "not_comparable",
                "Deployments of different applications cannot be compared.",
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
            Self::TenantRequired => (
                StatusCode::BAD_REQUEST,
                "tenant_context_required",
                "X-Tenant-Id header is required for this route.",
            ),
            Self::ForbiddenMessage(detail) => (StatusCode::FORBIDDEN, "forbidden", detail.as_str()),
            Self::ForbiddenDetail(detail) => (StatusCode::FORBIDDEN, "forbidden", *detail),
            Self::Forbidden => (
                StatusCode::FORBIDDEN,
                "forbidden",
                "Your role does not permit this action.",
            ),
            Self::CoordinatorRevisionRequired => (
                StatusCode::PRECONDITION_REQUIRED,
                "precondition_required",
                "If-Match with the current coordination revision is required.",
            ),
            Self::CoordinatorChanged(detail, _) => (
                StatusCode::PRECONDITION_FAILED,
                "task_coordinator_changed",
                detail.as_str(),
            ),
            Self::CoordinatorIneligible(detail) => (
                StatusCode::UNPROCESSABLE_ENTITY,
                "coordinator_not_eligible",
                detail.as_str(),
            ),
            Self::CoordinationClosed(detail) => (
                StatusCode::CONFLICT,
                "task_coordination_closed",
                detail.as_str(),
            ),
            Self::PreconditionRequired => (
                StatusCode::PRECONDITION_REQUIRED,
                "precondition_required",
                "If-Match with the current version ETag is required.",
            ),
            Self::PreconditionFailed(detail, _) => (
                StatusCode::PRECONDITION_FAILED,
                "precondition_failed",
                *detail,
            ),
            Self::InvitationNotOpen(detail) => {
                (StatusCode::CONFLICT, "invitation_not_open", *detail)
            }
            Self::MissingFields(detail, _) => (StatusCode::NOT_FOUND, "not_found", *detail),
            Self::MissingDetail(detail) => (StatusCode::NOT_FOUND, "not_found", *detail),
            Self::ObjectiveMissing => (
                StatusCode::NOT_FOUND,
                "not_found",
                "The objective was not found in this company.",
            ),
            Self::ListCursor => (
                StatusCode::BAD_REQUEST,
                "invalid_cursor",
                "The cursor is not valid for this list; start from page one.",
            ),
            Self::ReviewCursor(detail) => (StatusCode::BAD_REQUEST, "invalid_cursor", detail),
            Self::Cursor => (
                StatusCode::BAD_REQUEST,
                "invalid_cursor",
                "The pagination cursor is invalid.",
            ),
            Self::InvalidMessage(detail) => (StatusCode::BAD_REQUEST, "validation_failed", detail),
            Self::InvalidDetail(detail) => (StatusCode::BAD_REQUEST, "validation_failed", *detail),
            Self::InvalidTenant => (
                StatusCode::BAD_REQUEST,
                "validation_failed",
                "tenantId must be a UUID",
            ),
        }
    }

    pub fn response(self, id: &RequestId) -> Response {
        let (status, code, detail) = self.description();
        let mut body = json!({"type":format!("urn:aicos:problem:{code}"),"title":match status { StatusCode::UNPROCESSABLE_ENTITY => Some("Unprocessable Content"), StatusCode::PAYLOAD_TOO_LARGE => Some("Content Too Large"), _ => status.canonical_reason() },"status":status.as_u16(),"code":code,"detail":detail,"correlationId":id.0});
        if let Self::ArtifactAmbiguous(_, choices) = &self {
            body["choices"] = json!(choices);
        }
        if let Self::RunTerm {
            renewal_field: Some(field),
            ..
        } = &self
        {
            body["errors"] =
                json!([{"path":field,"message":"Renewing keeps this; change it instead."}]);
        }
        if let Self::QuestionAssignee(detail) = &self {
            body["errors"] = json!([{"path":"assigneeId","message":detail}]);
        }
        if let Self::ReviewTeammate(detail) = &self {
            body["errors"] = json!([{"path":"assigneeUserId","message":detail}]);
        }
        if let Self::PlanReviewerIneligible(detail) = &self {
            body["errors"] = json!([{"path":"assigneeId","message":detail}]);
        }
        if matches!(self, Self::InvalidTenant) {
            body["errors"] = json!([{"path":"tenantId","message":"must be a UUID"}]);
        }
        if let Self::InvalidInput(_, errors)
        | Self::VerificationScope(_, errors)
        | Self::MissingFields(_, errors)
        | Self::ValidationDetail(_, errors)
        | Self::SummaryUnavailable(_, errors)
        | Self::CodedConflict(_, _, Some(errors))
        | Self::ConflictFields(_, errors) = &self
        {
            body["errors"] = errors.clone();
        }
        if matches!(self, Self::SlugTaken(_)) {
            body["errors"] = json!([{"path":"slug","message":"This URL name is already taken. Choose another."}]);
        }
        let mut res = (status, Entity(body)).into_response();
        res.headers_mut().insert(
            "content-type",
            HeaderValue::from_static("application/problem+json; charset=utf-8"),
        );
        if let Self::PreconditionFailed(_, Some(version))
        | Self::CoordinatorChanged(_, version)
        | Self::PlanVersionChanged(_, Some(version)) = &self
        {
            res.headers_mut().insert(
                header::ETAG,
                HeaderValue::from_str(&format!("\"{version}\"")).expect("version tag"),
            );
        }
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
    let mut res = Problem::Missing.response(&id);
    res.extensions_mut().insert(crate::management::Unmatched);
    res
}
