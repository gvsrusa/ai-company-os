use super::*;
use axum::http::StatusCode;
use regex::Regex;
use std::sync::LazyLock;
use url::Url;

pub(super) mod verify;

const COLUMNS: [(&str, &str); 5] = [
    ("baseUrl", "base_url"),
    ("credentialRef", "credential_ref"),
    ("pricePer1kPromptMicros", "price_per_1k_prompt_micros"),
    (
        "pricePer1kCompletionMicros",
        "price_per_1k_completion_micros",
    ),
    ("storeCompletions", "store_completions"),
];
static HTTP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^http://(127\.0\.0\.1|localhost|\[::1\])(:[0-9]{1,5})?(/[^?#]*)?$").unwrap()
});
fn allowed_url(s: &str) -> bool {
    if s.encode_utf16().count() > 500 || s.chars().any(input::js_whitespace) {
        return false;
    }
    let Some(url) = Url::parse(s).ok() else {
        return false;
    };
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return false;
    }
    if let Some(https) = s.strip_prefix("https://") {
        let host = https.split('/').next().unwrap_or("");
        return !host.is_empty() && !host.contains(['?', '#', '@']) && url.has_host();
    }
    HTTP.is_match(s) && matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
}
fn rejected(message: &'static str) -> Problem {
    Problem::InvalidInput(message, json!([issue("baseUrl", message)]))
}
fn db_error(e: sqlx::Error) -> Problem {
    match e.as_database_error().and_then(|d| d.code()).as_deref() {
        Some("23505") => Problem::ResourceConflict(
            "A model endpoint with this alias already exists in the company.",
        ),
        Some("23514") => rejected("The base URL is not allowed."),
        _ => e.into(),
    }
}

/// Retention consent for stored completions (ADR-0088 addendum, 07a). The acknowledgement names
/// the company, the destination and the endpoint revision the person reviewed (null when
/// creating); the actor is always the authenticated user, never a body field.
const ACK: &str = "retentionAcknowledgement";
const ACK_REQUIRED: &str = "Stored completions need an explicit retention acknowledgement.";

fn acknowledgement(v: &Value, errors: &mut Vec<Value>) -> Option<Value> {
    let Some(obj) = v.as_object() else {
        errors.push(issue(
            ACK,
            &format!(
                "Invalid input: expected object, received {}",
                type_name(Some(v))
            ),
        ));
        return None;
    };
    let before = errors.len();
    let mut extra = Vec::new();
    input::check_keys(
        obj,
        &["acknowledged", "companyId", "baseUrl", "reviewedVersion"],
        &mut extra,
    );
    if !extra.is_empty() {
        errors.push(issue(ACK, "Unrecognized keys in the acknowledgement"));
    }
    if obj.get("acknowledged") != Some(&json!(true)) {
        errors.push(issue(
            &format!("{ACK}.acknowledged"),
            "Invalid input: expected true",
        ));
    }
    let company = obj
        .get("companyId")
        .and_then(Value::as_str)
        .and_then(crate::http::parsed_uuid);
    if company.is_none() {
        errors.push(issue(&format!("{ACK}.companyId"), "must be a UUID"));
    }
    let base = obj.get("baseUrl").and_then(Value::as_str);
    if !base.is_some_and(allowed_url) {
        errors.push(issue(
            &format!("{ACK}.baseUrl"),
            "must be an https URL, or http on a loopback host (127.0.0.1, localhost, [::1])",
        ));
    }
    let reviewed = match obj.get("reviewedVersion") {
        Some(Value::Null) => Value::Null,
        Some(n)
            if n.as_i64()
                .is_some_and(|n| (1..=i64::from(i32::MAX)).contains(&n)) =>
        {
            n.clone()
        }
        _ => {
            errors.push(issue(
                &format!("{ACK}.reviewedVersion"),
                "expected a positive integer version, or null when creating",
            ));
            Value::Null
        }
    };
    if errors.len() > before {
        return None;
    }
    Some(json!({
        "companyId": company.map(|u| u.to_string()),
        "baseUrl": base,
        "reviewedVersion": reviewed,
    }))
}

/// Rejects an acknowledgement that does not match the write it accompanies.
fn check_acknowledgement(
    ack: &Value,
    company: &str,
    base_url: &str,
    reviewed: Option<i32>,
) -> Result<(), Problem> {
    let mut errors = Vec::new();
    if ack["companyId"].as_str() != Some(company) {
        errors.push(issue(
            &format!("{ACK}.companyId"),
            "must be the endpoint's company",
        ));
    }
    if ack["baseUrl"].as_str() != Some(base_url) {
        errors.push(issue(
            &format!("{ACK}.baseUrl"),
            "must be the base URL that will receive the stored calls",
        ));
    }
    match reviewed {
        None if !ack["reviewedVersion"].is_null() => errors.push(issue(
            &format!("{ACK}.reviewedVersion"),
            "must be null when creating an endpoint",
        )),
        Some(v) if ack["reviewedVersion"].as_i64() != Some(i64::from(v)) => {
            return Err(Problem::PreconditionFailed(
                "The retention acknowledgement was given for a different version of this endpoint. Reload, review and retry.",
                Some(v),
            ));
        }
        _ => {}
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(input::invalid(errors))
    }
}

fn acknowledgement_required(why: &str) -> Problem {
    Problem::InvalidInput(ACK_REQUIRED, json!([issue(ACK, why)]))
}

fn acknowledgement_unused() -> Problem {
    input::invalid(vec![issue(
        ACK,
        "only accepted when stored completions are on",
    )])
}

/// Whether the change audit holds a retention acknowledgement for this endpoint and destination.
/// Rows turned on before acknowledgements were recorded have none and need a review. Every path
/// that turns storage on, or moves it to another destination, records one, so a match on the
/// current destination is attributable consent.
async fn attributable(tx: &mut Tx, key: &str, base_url: &str) -> Result<bool, Problem> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM audit_events WHERE resource_type='model_endpoint' AND resource_id=$1::text::uuid
           AND action IN ('model_endpoint.created','model_endpoint.updated')
           AND event_metadata->'retentionAcknowledgement'->>'baseUrl'=$2)",
    )
    .bind(key)
    .bind(base_url)
    .fetch_one(&mut **tx)
    .await?)
}

fn input_data(req: &Request, create: bool) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let mut errors = Vec::new();
    let mut out = json!({});
    let mut keys = Vec::new();
    if create {
        keys.push("alias");
        let alias = integration_input::string("alias", obj.get("alias"), &mut errors);
        if let Some(s) = alias {
            if !(2..=40).contains(&s.len())
                || s.starts_with('-')
                || !s
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
            {
                errors.push(issue(
                    "alias",
                    "lowercase letters, digits and dashes (2-40)",
                ));
            }
            out["alias"] = json!(s);
        }
    }
    for (key, _) in COLUMNS {
        keys.push(key);
        let v = obj.get(key);
        if !create && v.is_none() {
            continue;
        }
        match key {
            "baseUrl" => {
                if let Some(s) = integration_input::string(key, v, &mut errors) {
                    if s.chars().count() > 500 {
                        errors.push(issue(
                            key,
                            "Too big: expected string to have <=500 characters",
                        ));
                    }
                    if !allowed_url(s) {
                        errors.push(issue(key,"must be an https URL, or http on a loopback host (127.0.0.1, localhost, [::1])"));
                    }
                    out[key] = json!(s);
                }
            }
            "credentialRef" => {
                out[key] = match v {
                    Some(v) if !v.is_null() => {
                        json!(integration_input::secret_ref(key, Some(v), &mut errors))
                    }
                    _ => Value::Null,
                }
            }
            "storeCompletions" => match v {
                None => out[key] = json!(false),
                Some(v) if v.is_boolean() => out[key] = v.clone(),
                other => errors.push(issue(
                    key,
                    &format!(
                        "Invalid input: expected boolean, received {}",
                        type_name(other)
                    ),
                )),
            },
            _ => {
                if v.is_none() {
                    errors.push(issue(
                        key,
                        "Invalid input: expected number, received undefined",
                    ));
                }
                out[key] = json!(input::bounded_integer(
                    obj,
                    key,
                    0,
                    0,
                    1_000_000_000,
                    &mut errors
                ));
            }
        }
    }
    keys.push(ACK);
    if let Some(v) = obj.get(ACK)
        && let Some(ack) = acknowledgement(v, &mut errors)
    {
        out[ACK] = ack;
    }
    input::check_keys(obj, &keys, &mut errors);
    if !create && obj.is_empty() {
        errors.push(issue("(body)", "at least one field is required"));
    }
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(out)
}
async fn validate(
    app: &App,
    ctx: &mut TenantScope,
    company: &str,
    data: &Value,
) -> Result<(), Problem> {
    secrets::assert_references(
        app,
        &mut ctx.tx,
        &ctx.tenant,
        company,
        &[("credentialRef", data["credentialRef"].as_str())],
    )
    .await?;
    if !app.loopback_models
        && data["baseUrl"]
            .as_str()
            .and_then(|s| Url::parse(s).ok())
            .is_some_and(|url| matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")))
    {
        return Err(rejected(
            "Loopback model endpoints are disabled on this deployment.",
        ));
    }
    Ok(())
}

pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    insert(&app, &id, &company, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn insert(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "policy.manage").await?;
    let company = uuid_param("companyId", key)?;
    let data = input_data(&req, true)?;
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &data,
    )?;
    if let Some((code, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return write::response(code, body);
    }
    ensure_company(&mut ctx.tx, &company).await?;
    validate(app, &mut ctx, &company, &data).await?;
    let mut data = data;
    match (data["storeCompletions"] == true, data.get(ACK).cloned()) {
        (true, None) => {
            return Err(acknowledgement_required(
                "Confirm that the provider may keep prompts and completions under its own retention terms, or leave stored completions off.",
            ));
        }
        (false, Some(_)) => return Err(acknowledgement_unused()),
        (true, Some(ack)) => {
            check_acknowledgement(&ack, &company, data["baseUrl"].as_str().unwrap_or(""), None)?;
            data[ACK]["actorId"] = json!(ctx.user);
            data[ACK]["reason"] = json!("create");
            data[ACK]["resultingVersion"] = json!(1);
        }
        (false, None) => {}
    }
    let key:String=sqlx::query_scalar("INSERT INTO model_endpoints(tenant_id,company_id,alias,base_url,credential_ref,price_per_1k_prompt_micros,price_per_1k_completion_micros,store_completions,created_by)
        VALUES($1::text::uuid,$2::text::uuid,$3,$4,$5,$6,$7,$8,$9::text::uuid) RETURNING id::text")
        .bind(&ctx.tenant).bind(&company).bind(data["alias"].as_str()).bind(data["baseUrl"].as_str()).bind(data["credentialRef"].as_str())
        .bind(data["pricePer1kPromptMicros"].as_i64()).bind(data["pricePer1kCompletionMicros"].as_i64()).bind(data["storeCompletions"].as_bool())
        .bind(&ctx.user).fetch_one(&mut *ctx.tx).await.map_err(db_error)?;
    let dto = one(&mut ctx.tx, ENDPOINT, &key).await?;
    let payload = json!({"endpointId":key,"companyId":company,"alias":data["alias"]});
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "model_endpoint",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "model_endpoint.created",
        "ModelEndpointCreated",
        data,
        payload,
    )
    .await?;
    idem.store(&mut ctx.tx, &dto).await?;
    ctx.tx.commit().await?;
    write::response(StatusCode::CREATED, dto)
}
pub(super) async fn update(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    edit(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn edit(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "policy.manage").await?;
    let key = uuid_param("endpointId", key)?;
    let expected = write::expected(req.headers())?;
    let mut data = input_data(&req, false)?;
    let (company, version, prior_url, prior_store): (String, i32, String, bool) = sqlx::query_as(
        "SELECT company_id::text,version,base_url,store_completions FROM model_endpoints WHERE id=$1::text::uuid FOR UPDATE",
    )
    .bind(&key)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    if expected != i64::from(version) {
        return Err(Problem::PreconditionFailed(
            "The model endpoint changed since you loaded it. Reload and retry.",
            Some(version),
        ));
    }
    validate(app, &mut ctx, &company, &data).await?;
    // The prior setting comes from the locked row, never from the request.
    let store = data["storeCompletions"].as_bool().unwrap_or(prior_store);
    let url = data["baseUrl"].as_str().unwrap_or(&prior_url).to_owned();
    let ack = data.get(ACK).cloned();
    if !store {
        if ack.is_some() {
            return Err(acknowledgement_unused());
        }
    } else {
        let reason = if !prior_store {
            Some("enable")
        } else if url != prior_url {
            Some("destination")
        } else if !attributable(&mut ctx.tx, &key, &prior_url).await? {
            Some("review")
        } else {
            None
        };
        match (ack, reason) {
            (None, Some(why)) => {
                return Err(acknowledgement_required(match why {
                    "enable" => {
                        "Turning stored completions on needs an explicit retention acknowledgement."
                    }
                    "destination" => {
                        "Changing the base URL while stored completions are on needs a new retention acknowledgement for that destination."
                    }
                    _ => {
                        "Stored completions on this endpoint were turned on without a recorded retention acknowledgement. Review and acknowledge them, or turn them off."
                    }
                }));
            }
            (Some(ack), why) => {
                check_acknowledgement(&ack, &company, &url, Some(version))?;
                data[ACK]["actorId"] = json!(ctx.user);
                data[ACK]["reason"] = json!(why.unwrap_or("reaffirm"));
            }
            (None, None) => {}
        }
    }
    let version:i32=sqlx::query_scalar("UPDATE model_endpoints SET base_url=coalesce(p->>'baseUrl',base_url),credential_ref=CASE WHEN p ? 'credentialRef' THEN p->>'credentialRef' ELSE credential_ref END,
        price_per_1k_prompt_micros=coalesce((p->>'pricePer1kPromptMicros')::int,price_per_1k_prompt_micros), price_per_1k_completion_micros=coalesce((p->>'pricePer1kCompletionMicros')::int,price_per_1k_completion_micros),
        store_completions=coalesce((p->>'storeCompletions')::boolean,store_completions) FROM (VALUES($2::text::jsonb)) patch(p) WHERE id=$1::text::uuid RETURNING version")
        .bind(&key).bind(data.to_string()).fetch_one(&mut *ctx.tx).await.map_err(db_error)?;
    let changed: Vec<_> = COLUMNS
        .iter()
        .filter(|(k, _)| data.get(k).is_some())
        .map(|(_, c)| *c)
        .collect();
    data["changed"] = json!(changed);
    data["fromVersion"] = json!(expected);
    data["toVersion"] = json!(version);
    if data.get(ACK).is_some() {
        data[ACK]["resultingVersion"] = json!(version);
    }
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "model_endpoint",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "model_endpoint.updated",
        "ModelEndpointUpdated",
        data,
        json!({"endpointId":key,"companyId":company,"version":version}),
    )
    .await?;
    let dto = one(&mut ctx.tx, ENDPOINT, &key).await?;
    ctx.tx.commit().await?;
    write::response(StatusCode::OK, dto)
}

#[cfg(test)]
mod tests {
    use super::*;

    const COMPANY: &str = "0b9d3c4e-1f2a-4b5c-8d6e-7f8091a2b3c4";
    const URL: &str = "https://llm.example.com/v1";

    fn parsed(v: Value) -> (Option<Value>, Vec<Value>) {
        let mut errors = Vec::new();
        (acknowledgement(&v, &mut errors), errors)
    }

    #[test]
    fn parses_a_strict_acknowledgement() {
        let (ack, errors) = parsed(
            json!({"acknowledged":true,"companyId":COMPANY,"baseUrl":URL,"reviewedVersion":null}),
        );
        assert!(errors.is_empty());
        assert_eq!(
            ack,
            Some(json!({"companyId":COMPANY,"baseUrl":URL,"reviewedVersion":null}))
        );
        for bad in [
            json!("yes"),
            json!({"acknowledged":false,"companyId":COMPANY,"baseUrl":URL,"reviewedVersion":1}),
            json!({"acknowledged":true,"companyId":"x","baseUrl":URL,"reviewedVersion":1}),
            json!({"acknowledged":true,"companyId":COMPANY,"baseUrl":"ftp://x","reviewedVersion":1}),
            json!({"acknowledged":true,"companyId":COMPANY,"baseUrl":URL,"reviewedVersion":0}),
            json!({"acknowledged":true,"companyId":COMPANY,"baseUrl":URL}),
            json!({"acknowledged":true,"companyId":COMPANY,"baseUrl":URL,"reviewedVersion":1,"actorId":COMPANY}),
        ] {
            let (ack, errors) = parsed(bad);
            assert!(ack.is_none() && !errors.is_empty());
        }
    }

    #[test]
    fn binds_company_destination_and_revision() {
        let ack = json!({"companyId":COMPANY,"baseUrl":URL,"reviewedVersion":3});
        assert!(check_acknowledgement(&ack, COMPANY, URL, Some(3)).is_ok());
        assert!(matches!(
            check_acknowledgement(&ack, COMPANY, URL, Some(4)),
            Err(Problem::PreconditionFailed(_, Some(4)))
        ));
        assert!(matches!(
            check_acknowledgement(&ack, COMPANY, "https://other.example.com/v1", Some(3)),
            Err(Problem::InvalidInput(..))
        ));
        assert!(matches!(
            check_acknowledgement(&ack, "1b9d3c4e-1f2a-4b5c-8d6e-7f8091a2b3c4", URL, Some(3)),
            Err(Problem::InvalidInput(..))
        ));
        assert!(matches!(
            check_acknowledgement(&ack, COMPANY, URL, None),
            Err(Problem::InvalidInput(..))
        ));
        let create = json!({"companyId":COMPANY,"baseUrl":URL,"reviewedVersion":null});
        assert!(check_acknowledgement(&create, COMPANY, URL, None).is_ok());
    }
}
